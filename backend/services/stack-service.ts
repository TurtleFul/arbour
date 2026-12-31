import type { ArbourServer } from "../arbour-server";
import type { EventTrigger, AutoUpdateMode } from "../db/schema";
import { Stack } from "../stack";
import type { HeadlessExecResult, StackLogsResult } from "../stack";
import { deployStackWithRollback } from "../deploy-stack";
import { logServiceEvent, getServiceEvents } from "../service-event-logger";
import type { ServiceEventEntry } from "../service-event-logger";
import { assertSafeDockerArg, ValidationError } from "../util-server";
import { exec } from "../spawn";
import { log } from "../log";
import type { SimpleStackData, StackData, StatsData } from "../../common/types";
import type { HostInfo } from "../host-connection-pool";

export type StackAction = "deploy" | "start" | "stop" | "restart" | "down" | "update";
export type ServiceAction = "start" | "stop" | "restart" | "recreate" | "update";

export interface StackDetailResponse extends Omit<StackData, "composeENV"> {
    composeENV?: string;
    envRedacted: boolean;
}

export interface StackActionOptions {
    pruneAfterUpdate?: boolean;
    pruneAllAfterUpdate?: boolean;
    trigger?: EventTrigger;
}

export interface SaveStackInput {
    name: string;
    composeYAML: string;
    composeENV?: string;
    isAdd: boolean;
    deploy?: boolean;
    trigger?: EventTrigger;
}

export function isLocalHost(host: string): boolean {
    return host === "" || host === "local";
}

export class StackService {
    private server: ArbourServer;

    constructor(server: ArbourServer) {
        this.server = server;
    }

    listHosts(): HostInfo[] {
        return this.server.hostPool.listHosts();
    }

    async listStacks(host: string): Promise<SimpleStackData[]> {
        if (isLocalHost(host)) {
            const list = await Stack.getStackList(this.server, true);
            const result: SimpleStackData[] = [];
            for (const [, stack] of list) {
                result.push(stack.getSimpleData(""));
            }
            return result;
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            stackList?: Record<string, SimpleStackData>;
        }>(host, "getStackList", [], 30_000);
        return Object.values(res.stackList ?? {});
    }

    async getStack(
        host: string,
        stackName: string,
        options: { includeEnv: boolean },
    ): Promise<StackDetailResponse> {
        let data: StackData;
        if (isLocalHost(host)) {
            const stack = await Stack.getStack(this.server, stackName);
            data = await stack.getData("");
        } else {
            const res = await this.server.hostPool.callHost<{ ok: boolean; stack: StackData }>(
                host,
                "getStack",
                [stackName],
                30_000,
            );
            data = res.stack;
        }

        if (!options.includeEnv) {
            const redacted: StackDetailResponse = {
                ...data,
                envRedacted: true,
            };
            delete redacted.composeENV;
            return redacted;
        }

        return {
            ...data,
            envRedacted: false,
        };
    }

    async saveStack(
        host: string,
        input: SaveStackInput,
    ): Promise<{ stack: StackDetailResponse; deployed: boolean; execResult?: HeadlessExecResult }> {
        const trigger = input.trigger ?? "api";

        if (typeof input.name !== "string" || input.name.trim() === "") {
            throw new ValidationError("Stack name must be a non-empty string");
        }
        if (typeof input.composeYAML !== "string") {
            throw new ValidationError("composeYAML must be a string");
        }
        // Preserve existing .env when updating a stack without specifying composeENV.
        const hasExplicitEnv = typeof input.composeENV === "string";
        const composeENV: string | undefined = hasExplicitEnv
            ? input.composeENV
            : input.isAdd
              ? ""
              : undefined;

        if (isLocalHost(host)) {
            const stack = new Stack(this.server, input.name, input.composeYAML, composeENV);
            await stack.save(input.isAdd);

            let execResult: HeadlessExecResult | undefined;
            if (input.deploy) {
                await this.server.notificationManager.runIntentionalOp(stack.name, "", () =>
                    deployStackWithRollback({
                        isAdd: input.isAdd,
                        deploy: async () => {
                            execResult = await stack.deployHeadless();
                        },
                        rollback: async () => {
                            try {
                                await stack.deleteHeadless({ forceCleanup: true });
                            } catch (cleanupError) {
                                log.error(
                                    "stack-service",
                                    `Rollback of '${stack.name}' failed: ${cleanupError}`,
                                );
                            }
                            this.server.sendStackList();
                        },
                    }),
                );
                logServiceEvent(stack.name, "", "deploy", trigger, true);
                this.server.notificationManager
                    ?.notifyStackLifecycle({
                        stackName: stack.name,
                        action: "deploy",
                        trigger,
                    })
                    .catch(() => {});
            }

            this.server.sendStackList();
            const refreshed = await Stack.getStack(this.server, stack.name, false);
            const data = await refreshed.getData("");
            return {
                stack: { ...data, envRedacted: false },
                deployed: Boolean(input.deploy),
                execResult,
            };
        }

        // Remote host
        let remoteEnv = composeENV;
        if (remoteEnv === undefined) {
            const existing = await this.getStack(host, input.name, { includeEnv: true });
            remoteEnv = existing.composeENV ?? "";
        }
        const eventName = input.deploy ? "deployStack" : "saveStack";
        await this.server.hostPool.callHost(
            host,
            eventName,
            [input.name, input.composeYAML, remoteEnv, input.isAdd],
            180_000,
        );
        const detail = await this.getStack(host, input.name, { includeEnv: false });
        return {
            stack: detail,
            deployed: Boolean(input.deploy),
        };
    }

    async deleteStack(
        host: string,
        stackName: string,
    ): Promise<{ execResult?: HeadlessExecResult }> {
        if (typeof stackName !== "string" || stackName.trim() === "") {
            throw new ValidationError("Stack name must be a non-empty string");
        }

        if (isLocalHost(host)) {
            const stack = await Stack.getStack(this.server, stackName);
            let execResult: HeadlessExecResult;
            try {
                execResult = await this.server.notificationManager.runIntentionalOp(
                    stack.name,
                    "",
                    () => stack.deleteHeadless(),
                );
            } catch (e) {
                this.server.sendStackList();
                throw e;
            }
            await this.server.autoUpdateManager.deleteSettings(stack.name);
            this.server.notificationManager.deleteStackMute(stack.name);
            this.server.sendStackList();
            return { execResult };
        }

        await this.server.hostPool.callHost(host, "deleteStack", [stackName], 120_000);
        return {};
    }

    async runStackAction(
        host: string,
        stackName: string,
        action: StackAction,
        options: StackActionOptions = {},
    ): Promise<{ execResult?: HeadlessExecResult }> {
        const trigger = options.trigger ?? "api";

        if (isLocalHost(host)) {
            const stack = await Stack.getStack(this.server, stackName);
            let execResult: HeadlessExecResult;
            try {
                execResult = await this.server.notificationManager.runIntentionalOp(
                    stack.name,
                    "",
                    async () => {
                        switch (action) {
                            case "deploy":
                                return await stack.deployHeadless();
                            case "start":
                                return await stack.startHeadless();
                            case "stop":
                                return await stack.stopHeadless();
                            case "restart":
                                return await stack.restartHeadless();
                            case "down":
                                return await stack.downHeadless();
                            case "update":
                                return await stack.updateHeadless(
                                    Boolean(options.pruneAfterUpdate),
                                    Boolean(options.pruneAllAfterUpdate),
                                );
                            default:
                                throw new ValidationError(
                                    `Unsupported stack action: ${String(action)}`,
                                );
                        }
                    },
                );
            } catch (err) {
                if (!(err instanceof ValidationError)) {
                    logServiceEvent(stack.name, "", action, trigger, false);
                    if (action === "update") {
                        this.server.notificationManager
                            ?.notifyUpdateOutcome({
                                stackName: stack.name,
                                trigger,
                                success: false,
                                errorMessage: err instanceof Error ? err.message : String(err),
                            })
                            .catch(() => {});
                    }
                }
                throw err;
            }
            logServiceEvent(stack.name, "", action, trigger, true);
            if (action === "update") {
                this.server.notificationManager
                    ?.notifyUpdateOutcome({
                        stackName: stack.name,
                        trigger,
                        success: true,
                    })
                    .catch(() => {});
            } else if (
                action === "deploy" ||
                action === "start" ||
                action === "stop" ||
                action === "down"
            ) {
                this.server.notificationManager
                    ?.notifyStackLifecycle({
                        stackName: stack.name,
                        action,
                        trigger,
                    })
                    .catch(() => {});
            }
            this.server.sendStackList();
            return { execResult };
        }

        // Remote host
        switch (action) {
            case "deploy": {
                const existing = await this.getStack(host, stackName, { includeEnv: true });
                await this.server.hostPool.callHost(
                    host,
                    "deployStack",
                    [stackName, existing.composeYAML, existing.composeENV ?? "", false],
                    180_000,
                );
                break;
            }
            case "start":
                await this.server.hostPool.callHost(host, "startStack", [stackName], 120_000);
                break;
            case "stop":
                await this.server.hostPool.callHost(host, "stopStack", [stackName], 120_000);
                break;
            case "restart":
                await this.server.hostPool.callHost(host, "restartStack", [stackName], 120_000);
                break;
            case "down":
                await this.server.hostPool.callHost(host, "downStack", [stackName], 120_000);
                break;
            case "update":
                await this.server.hostPool.callHost(
                    host,
                    "updateStack",
                    [
                        stackName,
                        Boolean(options.pruneAfterUpdate),
                        Boolean(options.pruneAllAfterUpdate),
                    ],
                    300_000,
                );
                break;
            default:
                throw new ValidationError(`Unsupported stack action: ${String(action)}`);
        }
        return {};
    }

    async runServiceAction(
        host: string,
        stackName: string,
        serviceName: string,
        action: ServiceAction,
        options: StackActionOptions = {},
    ): Promise<{ execResult?: HeadlessExecResult }> {
        const trigger = options.trigger ?? "api";
        assertSafeDockerArg(serviceName, "service");

        if (isLocalHost(host)) {
            const stack = await Stack.getStack(this.server, stackName);
            let execResult: HeadlessExecResult;
            try {
                execResult = await this.server.notificationManager.runIntentionalOp(
                    stack.name,
                    serviceName,
                    async () => {
                        switch (action) {
                            case "start":
                                return await stack.startServiceHeadless(serviceName);
                            case "stop":
                                return await stack.stopServiceHeadless(serviceName);
                            case "restart":
                                return await stack.restartServiceHeadless(serviceName);
                            case "recreate":
                                return await stack.recreateServiceHeadless(serviceName);
                            case "update":
                                return await stack.updateServiceHeadless(
                                    serviceName,
                                    Boolean(options.pruneAfterUpdate),
                                    Boolean(options.pruneAllAfterUpdate),
                                );
                            default:
                                throw new ValidationError(
                                    `Unsupported service action: ${String(action)}`,
                                );
                        }
                    },
                );
            } catch (err) {
                if (!(err instanceof ValidationError)) {
                    logServiceEvent(stack.name, serviceName, action, trigger, false);
                    if (action === "update") {
                        this.server.notificationManager
                            ?.notifyUpdateOutcome({
                                stackName: stack.name,
                                serviceName,
                                trigger,
                                success: false,
                                errorMessage: err instanceof Error ? err.message : String(err),
                            })
                            .catch(() => {});
                    }
                }
                throw err;
            }
            logServiceEvent(stack.name, serviceName, action, trigger, true);
            if (action === "update") {
                this.server.notificationManager
                    ?.notifyUpdateOutcome({
                        stackName: stack.name,
                        serviceName,
                        trigger,
                        success: true,
                    })
                    .catch(() => {});
            } else if (action === "start" || action === "stop") {
                this.server.notificationManager
                    ?.notifyStackLifecycle({
                        stackName: stack.name,
                        serviceName,
                        action,
                        trigger,
                    })
                    .catch(() => {});
            }
            this.server.sendStackList();
            return { execResult };
        }

        // Remote host
        switch (action) {
            case "start":
                await this.server.hostPool.callHost(
                    host,
                    "startService",
                    [stackName, serviceName],
                    120_000,
                );
                break;
            case "stop":
                await this.server.hostPool.callHost(
                    host,
                    "stopService",
                    [stackName, serviceName],
                    120_000,
                );
                break;
            case "restart":
                await this.server.hostPool.callHost(
                    host,
                    "restartService",
                    [stackName, serviceName],
                    120_000,
                );
                break;
            case "recreate":
                await this.server.hostPool.callHost(
                    host,
                    "recreateService",
                    [stackName, serviceName],
                    180_000,
                );
                break;
            case "update":
                await this.server.hostPool.callHost(
                    host,
                    "updateService",
                    [
                        stackName,
                        serviceName,
                        Boolean(options.pruneAfterUpdate),
                        Boolean(options.pruneAllAfterUpdate),
                    ],
                    300_000,
                );
                break;
            default:
                throw new ValidationError(`Unsupported service action: ${String(action)}`);
        }
        return {};
    }

    async getStackLogs(
        host: string,
        stackName: string,
        options?: { service?: string; tail?: number; since?: string },
    ): Promise<StackLogsResult> {
        if (isLocalHost(host)) {
            const stack = await Stack.getStack(this.server, stackName);
            return await stack.getLogs(options);
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            logs: string;
            truncated: boolean;
        }>(host, "getStackLogs", [stackName, options ?? {}], 30_000);
        return {
            logs: res.logs ?? "",
            truncated: Boolean(res.truncated),
        };
    }

    async getStackEvents(
        host: string,
        stackName: string,
        serviceName = "",
    ): Promise<ServiceEventEntry[]> {
        if (isLocalHost(host)) {
            return getServiceEvents(stackName, serviceName);
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            events?: ServiceEventEntry[];
        }>(host, "getServiceEventLog", [stackName, serviceName], 15_000);
        return res.events ?? [];
    }

    async getStackStats(host: string, stackName: string): Promise<Record<string, StatsData>> {
        if (isLocalHost(host)) {
            const stack = await Stack.getStack(this.server, stackName);
            const statsMap = await stack.getServiceStats();
            return Object.fromEntries(statsMap);
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            serviceStats?: Record<string, StatsData>;
        }>(host, "updateServiceStats", [stackName], 30_000);
        return res.serviceStats ?? {};
    }

    async inspectContainer(host: string, containerName: string): Promise<unknown> {
        assertSafeDockerArg(containerName, "containerName");

        if (isLocalHost(host)) {
            const res = await exec("docker", ["inspect", containerName], { timeoutMs: 15_000 });
            if (res.exitCode !== 0) {
                throw new Error(
                    `Failed to inspect container '${containerName}': ${(res.stderr || res.stdout).trim()}`,
                );
            }
            const parsed = JSON.parse(res.stdout);
            return Array.isArray(parsed) ? parsed[0] : parsed;
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            inspectData?: unknown;
            data?: unknown;
        }>(host, "containerInspect", [containerName], 15_000);
        const raw = res.inspectData ?? res.data;
        if (typeof raw === "string") {
            if (raw.trim() === "") {
                return null;
            }
            try {
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) ? (parsed[0] ?? null) : (parsed ?? null);
            } catch {
                return raw;
            }
        }
        return Array.isArray(raw) ? (raw[0] ?? null) : (raw ?? null);
    }

    async getAutoUpdate(
        host: string,
        stackName: string,
    ): Promise<{ mode: AutoUpdateMode; schedule: string | null }> {
        if (isLocalHost(host)) {
            return await this.server.autoUpdateManager.getSettings(stackName);
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            settings?: { mode: AutoUpdateMode; schedule: string | null };
        }>(host, "getStackAutoUpdate", [stackName], 15_000);
        return res.settings ?? { mode: "disabled", schedule: null };
    }

    async setAutoUpdate(
        host: string,
        stackName: string,
        settings: { mode: AutoUpdateMode; schedule?: string | null },
    ): Promise<void> {
        if (isLocalHost(host)) {
            await this.server.autoUpdateManager.setSettings(stackName, {
                mode: settings.mode,
                schedule: settings.schedule ?? null,
            });
            return;
        }

        await this.server.hostPool.callHost(
            host,
            "setStackAutoUpdate",
            [stackName, { mode: settings.mode, schedule: settings.schedule ?? null }],
            15_000,
        );
    }

    async getStackNotificationSettings(
        host: string,
        stackName: string,
    ): Promise<{ muted: boolean }> {
        if (isLocalHost(host)) {
            return this.server.notificationManager.getStackSettings(stackName);
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            settings?: { muted: boolean };
        }>(host, "getStackNotificationSettings", [stackName], 15_000);
        return res.settings ?? { muted: false };
    }

    async setStackNotificationSettings(
        host: string,
        stackName: string,
        muted: boolean,
    ): Promise<{ muted: boolean }> {
        if (isLocalHost(host)) {
            return this.server.notificationManager.setStackMuted(stackName, muted);
        }

        const res = await this.server.hostPool.callHost<{
            ok: boolean;
            settings?: { muted: boolean };
        }>(host, "setStackNotificationSettings", [stackName, { muted }], 15_000);
        return res.settings ?? { muted };
    }
}
