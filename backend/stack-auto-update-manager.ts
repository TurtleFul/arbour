import { log } from "./log";
import { getDb } from "./db/index";
import { stackAutoUpdate as stackAutoUpdateTable } from "./db/schema";
import { eq } from "drizzle-orm";
import { Stack } from "./stack";
import type { ArbourServer } from "./arbour-server";
import type { StackAutoUpdateSettings } from "../common/types";
import { logServiceEvent } from "./service-event-logger";
import type { EventTrigger, AutoUpdateMode } from "./db/schema";
import { ValidationError } from "./util-server";

/**
 * Normalize a cron schedule to standard 5-field format (minute hour day month weekday).
 * Pre-existing 6-field expressions (with a leading seconds field) have their seconds field
 * dropped so they remain valid under `Bun.cron`.
 */
export function normalizeCronSchedule(schedule: string): string {
    const parts = schedule.trim().split(/\s+/);
    if (parts.length === 6) {
        return parts.slice(1).join(" ");
    }
    return parts.join(" ");
}

export class StackAutoUpdateManager {
    private cronJobs: Map<string, Bun.CronJob> = new Map();
    private server: ArbourServer;

    constructor(server: ArbourServer) {
        this.server = server;
    }

    async init() {
        const db = getDb();
        const rows = db.select().from(stackAutoUpdateTable).all();
        for (const row of rows) {
            if (row.mode === "scheduled" && row.schedule) {
                const normalized = normalizeCronSchedule(row.schedule);
                if (normalized !== row.schedule) {
                    db.update(stackAutoUpdateTable)
                        .set({ schedule: normalized })
                        .where(eq(stackAutoUpdateTable.stackName, row.stackName))
                        .run();
                    log.info(
                        "autoUpdate",
                        `Migrated cron schedule for stack '${row.stackName}': '${row.schedule}' -> '${normalized}'`,
                    );
                }
                this.scheduleCron(row.stackName, normalized);
            }
        }
        log.info("autoUpdate", `Initialized ${rows.length} auto-update settings`);
    }

    async getSettings(stackName: string): Promise<StackAutoUpdateSettings> {
        const db = getDb();
        const row = db
            .select()
            .from(stackAutoUpdateTable)
            .where(eq(stackAutoUpdateTable.stackName, stackName))
            .get();
        return {
            mode: (row?.mode ?? "disabled") as AutoUpdateMode,
            schedule: row?.schedule ?? null,
        };
    }

    async setSettings(stackName: string, settings: StackAutoUpdateSettings): Promise<void> {
        const validModes: AutoUpdateMode[] = ["disabled", "immediate", "scheduled"];
        if (!validModes.includes(settings.mode)) {
            throw new ValidationError(`Invalid auto-update mode: ${String(settings.mode)}`);
        }
        let scheduleToSave: string | null = settings.schedule ?? null;
        if (settings.mode === "scheduled") {
            if (!settings.schedule || !settings.schedule.trim()) {
                throw new ValidationError("Cron schedule is required for scheduled mode");
            }
            const normalized = normalizeCronSchedule(settings.schedule);
            try {
                Bun.cron.parse(normalized);
            } catch (e) {
                throw new ValidationError(
                    `Invalid cron schedule: ${e instanceof Error ? e.message : String(e)}`,
                );
            }
            scheduleToSave = normalized;
        }

        const db = getDb();
        db.insert(stackAutoUpdateTable)
            .values({ stackName, mode: settings.mode, schedule: scheduleToSave })
            .onConflictDoUpdate({
                target: stackAutoUpdateTable.stackName,
                set: { mode: settings.mode, schedule: scheduleToSave },
            })
            .run();

        this.unscheduleCron(stackName);

        if (settings.mode === "scheduled" && scheduleToSave) {
            this.scheduleCron(stackName, scheduleToSave);
        }

        if (settings.mode === "immediate") {
            this.runScheduledUpdate(stackName, "immediate").catch((e) => {
                log.error("autoUpdate", `Immediate auto-update failed for '${stackName}': ${e}`);
            });
        }
    }

    stopAll() {
        for (const job of this.cronJobs.values()) {
            job.stop();
        }
        this.cronJobs.clear();
    }

    async deleteSettings(stackName: string): Promise<void> {
        const db = getDb();
        this.unscheduleCron(stackName);
        db.delete(stackAutoUpdateTable).where(eq(stackAutoUpdateTable.stackName, stackName)).run();
    }

    /** Called after updateImageInfos() for immediate-mode stacks. */
    async onImageUpdateDetected(stack: Stack): Promise<void> {
        const settings = await this.getSettings(stack.name);
        if (settings.mode !== "immediate") {
            return;
        }
        await this.applyUpdates(stack, "immediate");
    }

    protected scheduleCron(stackName: string, schedule: string) {
        try {
            const job = Bun.cron(schedule, async () => {
                await this.runScheduledUpdate(stackName, "scheduled");
            });
            this.cronJobs.set(stackName, job);
            log.info("autoUpdate", `Scheduled cron for stack '${stackName}': ${schedule}`);
        } catch (e) {
            log.error(
                "autoUpdate",
                `Invalid cron schedule for stack '${stackName}': ${schedule} — ${e}`,
            );
        }
    }

    private unscheduleCron(stackName: string) {
        const existing = this.cronJobs.get(stackName);
        if (existing) {
            existing.stop();
            this.cronJobs.delete(stackName);
        }
    }

    protected async runScheduledUpdate(stackName: string, trigger: EventTrigger) {
        log.info("autoUpdate", `Running scheduled update for stack '${stackName}'`);
        try {
            const stack = await Stack.getStack(this.server, stackName);
            await stack.updateImageInfos();
            await this.applyUpdates(stack, trigger);
        } catch (e) {
            log.error("autoUpdate", `Scheduled update failed for stack '${stackName}': ${e}`);
            logServiceEvent(stackName, "", "update", trigger, false);
            this.server.notificationManager
                ?.notifyUpdateOutcome({
                    stackName,
                    trigger,
                    success: false,
                    errorMessage: e instanceof Error ? e.message : String(e),
                })
                .catch(() => {});
        }
    }

    protected async applyUpdates(stack: Stack, trigger: EventTrigger): Promise<void> {
        const services = stack.getServicesWithAvailableImageUpdates();
        if (services.length === 0) {
            return;
        }

        log.info(
            "autoUpdate",
            `Stack '${stack.name}': ${services.length} service(s) have image updates`,
        );

        let anyUpdated = false;
        for (const serviceData of services) {
            const updated = this.server.notificationManager
                ? await this.server.notificationManager.runIntentionalOp(
                      stack.name,
                      serviceData.name,
                      () => stack.autoUpdateService(serviceData.name),
                  )
                : await stack.autoUpdateService(serviceData.name);
            logServiceEvent(stack.name, serviceData.name, "update", trigger, updated);
            this.server.notificationManager
                ?.notifyUpdateOutcome({
                    stackName: stack.name,
                    serviceName: serviceData.name,
                    trigger,
                    success: updated,
                })
                .catch(() => {});
            if (updated) {
                anyUpdated = true;
            }
        }

        if (anyUpdated) {
            await stack.updateImageInfos();
            this.server.sendStackList();
        }
    }
}
