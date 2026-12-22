import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec } from "./spawn";
import type { ExecOptions, ExecResult } from "./spawn";
import { log } from "./log";
import { getDb } from "./db/index";
import type { EventTrigger, SelfUpdateResultRecord } from "../common/types";

export const SELF_UPDATE_HEALTH_TIMEOUT_MS = 90_000;
export const SELF_UPDATE_ROLLBACK_HEALTH_TIMEOUT_MS = 60_000;
export const SELF_UPDATE_POLL_INTERVAL_MS = 2_000;
export const SELF_UPDATE_MAX_RESTART_COUNT = 2;
export const SELF_UPDATE_PULL_TIMEOUT_MS = 300_000;
export const SELF_UPDATE_UP_TIMEOUT_MS = 180_000;
export const SELF_UPDATE_RESULT_FILENAME = "self-update-result.json";
export const SELF_UPDATE_DB_BACKUP_FILENAME = "arbour.db.pre-update.bak";
export const SELF_UPDATE_HELPER_PREFIX = "arbour-self-updater-";
export const SELF_UPDATE_ROLLBACK_REPO = "arbour-rollback";

export interface DockerCli {
    exec(args: string[], options?: ExecOptions): Promise<ExecResult>;
}

export const defaultDockerCli: DockerCli = {
    exec: (args, options) => exec("docker", args, options),
};

export interface SelfDataMount {
    type: "bind" | "volume";
    source: string;
}

export interface SelfContainerInfo {
    containerId: string;
    imageId: string;
    imageRef: string;
    project: string;
    service: string;
    workingDir: string;
    configFiles: string[];
    dataMount: SelfDataMount | null;
}

export interface SelfUpdateSupport {
    supported: boolean;
    reason?: string;
}

export interface SelfUpdateHelperConfig {
    project: string;
    service: string;
    workingDir: string;
    configFiles: string[];
    imageRef: string;
    fromImageId: string;
    toImageId: string;
    toImageDigest?: string;
    rollbackTag: string;
    trigger: EventTrigger;
    dataDir: string;
    dbBackupPath?: string;
    resultPath: string;
    healthTimeoutMs?: number;
    rollbackHealthTimeoutMs?: number;
    pollIntervalMs?: number;
    healthcheckCmd?: string[];
}

export interface LaunchSelfUpdateResult {
    status: "handed_off" | "up_to_date";
    fromImageId: string;
    toImageId: string;
    helperContainerId?: string;
}

/**
 * Extract candidate 12-64 hex Docker container IDs from procfs and hostname.
 */
export function extractContainerIdCandidates(options?: {
    mountinfo?: string;
    cgroup?: string;
    hostname?: string;
}): string[] {
    const candidates: string[] = [];
    const add = (id: string | undefined) => {
        if (id && /^[a-f0-9]{12,64}$/i.test(id) && !candidates.includes(id)) {
            candidates.push(id);
        }
    };

    const readSafe = (filePath: string): string => {
        try {
            return fs.readFileSync(filePath, "utf-8");
        } catch {
            return "";
        }
    };

    const mountinfo =
        options?.mountinfo !== undefined ? options.mountinfo : readSafe("/proc/self/mountinfo");
    if (mountinfo) {
        const match = mountinfo.match(/\/(?:docker\/)?containers\/([a-f0-9]{64})\//i);
        add(match?.[1]);
    }

    const cgroup = options?.cgroup !== undefined ? options.cgroup : readSafe("/proc/self/cgroup");
    if (cgroup) {
        const match = cgroup.match(/([a-f0-9]{64})/i);
        add(match?.[1]);
    }

    const hostname = options?.hostname !== undefined ? options.hostname : os.hostname();
    add(hostname);

    return candidates;
}

interface RawDockerInspect {
    Id?: string;
    Image?: string;
    Config?: {
        Image?: string;
        Labels?: Record<string, string>;
    };
    Mounts?: Array<{
        Type?: string;
        Source?: string;
        Name?: string;
        Destination?: string;
    }>;
    State?: {
        Status?: string;
        Health?: {
            Status?: string;
        };
    };
    RestartCount?: number;
}

/**
 * Detect whether the current process is running inside a Docker container
 * and extract its Compose metadata and data volume mount.
 */
export async function detectSelfContainer(
    docker: DockerCli = defaultDockerCli,
    idCandidates?: string[],
): Promise<SelfContainerInfo | null> {
    const candidates = idCandidates ?? extractContainerIdCandidates();
    for (const candidate of candidates) {
        const res = await docker.exec(["inspect", candidate], { timeoutMs: 10_000 });
        if (res.exitCode !== 0 || !res.stdout.trim()) {
            continue;
        }
        try {
            const parsed = JSON.parse(res.stdout) as RawDockerInspect[];
            const entry = parsed[0];
            if (!entry?.Id) {
                continue;
            }
            const labels = entry.Config?.Labels ?? {};
            const configFilesRaw = labels["com.docker.compose.project.config_files"] ?? "";
            const configFiles = configFilesRaw
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);

            let dataMount: SelfDataMount | null = null;
            for (const mount of entry.Mounts ?? []) {
                if (mount.Destination === "/app/data") {
                    if (mount.Type === "bind" && mount.Source) {
                        dataMount = { type: "bind", source: mount.Source };
                    } else if (mount.Type === "volume" && mount.Name) {
                        dataMount = { type: "volume", source: mount.Name };
                    }
                    break;
                }
            }

            return {
                containerId: entry.Id,
                imageId: entry.Image ?? "",
                imageRef: entry.Config?.Image ?? "",
                project: labels["com.docker.compose.project"] ?? "",
                service: labels["com.docker.compose.service"] ?? "",
                workingDir: labels["com.docker.compose.project.working_dir"] ?? "",
                configFiles,
                dataMount,
            };
        } catch {
            // Try next candidate
        }
    }
    return null;
}

/**
 * Verify that the detected container has everything needed for safe self-updates.
 */
export function validateSelfUpdateSupport(info: SelfContainerInfo | null): SelfUpdateSupport {
    if (!info) {
        return {
            supported: false,
            reason: "Arbour is not running inside a Docker container.",
        };
    }
    if (!info.project || !info.service) {
        return {
            supported: false,
            reason: "Arbour was not started via Docker Compose (missing compose project/service labels).",
        };
    }
    if (!info.workingDir || info.configFiles.length === 0) {
        return {
            supported: false,
            reason: "Docker Compose working directory or config file labels are missing.",
        };
    }
    if (!info.imageRef) {
        return {
            supported: false,
            reason: "Unable to determine configured image reference for Arbour.",
        };
    }
    if (!info.imageId) {
        return {
            supported: false,
            reason: "Unable to determine current running image ID for rollback pinning.",
        };
    }
    return { supported: true };
}

/**
 * Build standard `docker compose -p <project> -f <file>...` base arguments.
 */
export function buildComposeArgs(
    project: string,
    configFiles: string[],
    extraArgs: string[],
): string[] {
    const args = ["compose", "-p", project];
    for (const file of configFiles) {
        args.push("-f", file);
    }
    args.push(...extraArgs);
    return args;
}

export function buildRollbackTag(project: string, service: string): string {
    const safeProject = project.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
    const safeService = service.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
    return `${SELF_UPDATE_ROLLBACK_REPO}:${safeProject}-${safeService}`;
}

export function buildHelperContainerName(project: string): string {
    const safeProject = project.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
    return `${SELF_UPDATE_HELPER_PREFIX}${safeProject}`;
}

/**
 * Snapshot the live SQLite database using VACUUM INTO (safe under WAL mode).
 * Returns the backup path on success, or undefined if no DB is active.
 */
export function backupSqliteDatabase(dataDir: string): string | undefined {
    const backupPath = path.join(dataDir, SELF_UPDATE_DB_BACKUP_FILENAME);
    try {
        const rawDb = getDb().$client;
        if (fs.existsSync(backupPath)) {
            fs.rmSync(backupPath, { force: true });
        }
        const escaped = backupPath.replace(/'/g, "''");
        rawDb.exec(`VACUUM INTO '${escaped}'`);
        return backupPath;
    } catch (e) {
        log.warn("selfUpdate", `SQLite pre-update backup skipped: ${e}`);
        return undefined;
    }
}

/**
 * Restore the SQLite database backup (cleaning stale -wal/-shm files).
 */
export function restoreSqliteDatabase(dataDir: string, backupPath?: string): boolean {
    if (!backupPath || !fs.existsSync(backupPath)) {
        return false;
    }
    const dbPath = path.join(dataDir, "arbour.db");
    try {
        for (const suffix of ["-wal", "-shm"]) {
            const sidecar = `${dbPath}${suffix}`;
            if (fs.existsSync(sidecar)) {
                fs.rmSync(sidecar, { force: true });
            }
        }
        fs.copyFileSync(backupPath, dbPath);
        return true;
    } catch (e) {
        log.error("selfUpdate", `Failed to restore SQLite backup: ${e}`);
        return false;
    }
}

export function writeSelfUpdateResult(resultPath: string, record: SelfUpdateResultRecord): void {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    const tmpPath = `${resultPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), "utf-8");
    fs.renameSync(tmpPath, resultPath);
}

/**
 * Read and consume the self-update result written by the detached helper container.
 */
export function consumeSelfUpdateResult(dataDir: string): SelfUpdateResultRecord | null {
    const resultPath = path.join(dataDir, SELF_UPDATE_RESULT_FILENAME);
    if (!fs.existsSync(resultPath)) {
        return null;
    }
    try {
        const raw = fs.readFileSync(resultPath, "utf-8");
        fs.rmSync(resultPath, { force: true });
        return JSON.parse(raw) as SelfUpdateResultRecord;
    } catch (e) {
        log.warn("selfUpdate", `Failed to read self-update result file: ${e}`);
        try {
            fs.rmSync(resultPath, { force: true });
        } catch {
            // ignore cleanup errors
        }
        return null;
    }
}

/**
 * Prepare and launch a detached self-update helper container using Arbour's own
 * currently running (known-good) image.
 */
export async function launchSelfUpdate(options: {
    selfInfo: SelfContainerInfo;
    dataDir: string;
    trigger: EventTrigger;
    toImageDigest?: string;
    docker?: DockerCli;
    skipBackup?: boolean;
}): Promise<LaunchSelfUpdateResult> {
    const docker = options.docker ?? defaultDockerCli;
    const { selfInfo, dataDir, trigger, toImageDigest } = options;

    const support = validateSelfUpdateSupport(selfInfo);
    if (!support.supported) {
        throw new Error(support.reason ?? "Self-update is not supported in this environment.");
    }

    // 1. Pull the latest image directly by image reference while Arbour is still healthy.
    // selfInfo.workingDir is a host path that may not exist inside the Arbour container,
    // so we must not pass it as cwd here (the detached helper mounts workingDir to run compose).
    const pullRes = await docker.exec(["pull", selfInfo.imageRef], {
        timeoutMs: SELF_UPDATE_PULL_TIMEOUT_MS,
    });
    if (pullRes.exitCode !== 0) {
        const detail = (pullRes.stderr || pullRes.stdout).trim();
        throw new Error(`Failed to pull Arbour image${detail ? `: ${detail}` : ""}`);
    }

    // 2. Check if the pulled image actually differs from the running image
    const imgInspect = await docker.exec(
        ["image", "inspect", selfInfo.imageRef, "--format", "{{.Id}}"],
        { timeoutMs: 15_000 },
    );
    if (imgInspect.exitCode !== 0 || !imgInspect.stdout.trim()) {
        throw new Error(`Failed to inspect pulled image '${selfInfo.imageRef}'`);
    }
    const toImageId = imgInspect.stdout.trim();
    if (toImageId === selfInfo.imageId) {
        return {
            status: "up_to_date",
            fromImageId: selfInfo.imageId,
            toImageId,
        };
    }

    // 3. Pin the known-good image locally so rollback is guaranteed available
    const rollbackTag = buildRollbackTag(selfInfo.project, selfInfo.service);
    const tagRes = await docker.exec(["tag", selfInfo.imageId, rollbackTag], {
        timeoutMs: 15_000,
    });
    if (tagRes.exitCode !== 0) {
        throw new Error(
            `Failed to pin rollback image '${rollbackTag}': ${(tagRes.stderr || tagRes.stdout).trim()}`,
        );
    }

    // 4. Snapshot SQLite database before handing off
    const localBackupPath = options.skipBackup ? undefined : backupSqliteDatabase(dataDir);

    const helperConfig: SelfUpdateHelperConfig = {
        project: selfInfo.project,
        service: selfInfo.service,
        workingDir: selfInfo.workingDir,
        configFiles: selfInfo.configFiles,
        imageRef: selfInfo.imageRef,
        fromImageId: selfInfo.imageId,
        toImageId,
        toImageDigest,
        rollbackTag,
        trigger,
        dataDir: "/app/data",
        dbBackupPath: localBackupPath ? `/app/data/${SELF_UPDATE_DB_BACKUP_FILENAME}` : undefined,
        resultPath: `/app/data/${SELF_UPDATE_RESULT_FILENAME}`,
        healthTimeoutMs: SELF_UPDATE_HEALTH_TIMEOUT_MS,
        rollbackHealthTimeoutMs: SELF_UPDATE_ROLLBACK_HEALTH_TIMEOUT_MS,
        pollIntervalMs: SELF_UPDATE_POLL_INTERVAL_MS,
        healthcheckCmd: ["/app/arbour", "--healthcheck"],
    };

    // 5. Spawn detached, self-removing helper container using our own known-good image
    const helperName = buildHelperContainerName(selfInfo.project);
    const runArgs = [
        "run",
        "-d",
        "--rm",
        "--name",
        helperName,
        "-v",
        "/var/run/docker.sock:/var/run/docker.sock",
        "-v",
        `${selfInfo.workingDir}:${selfInfo.workingDir}`,
    ];
    if (selfInfo.dataMount) {
        runArgs.push("-v", `${selfInfo.dataMount.source}:/app/data`);
    }
    runArgs.push(
        "-e",
        `ARBOUR_SELF_UPDATE_CONFIG=${JSON.stringify(helperConfig)}`,
        selfInfo.imageId,
        "/app/arbour",
        "--self-update-helper",
    );

    const runRes = await docker.exec(runArgs, { timeoutMs: 30_000 });
    if (runRes.exitCode !== 0) {
        // Clean up rollback tag since we never handed off
        await docker.exec(["rmi", rollbackTag], { timeoutMs: 15_000 }).catch(() => {});
        const detail = (runRes.stderr || runRes.stdout).trim();
        throw new Error(`Failed to launch self-update helper${detail ? `: ${detail}` : ""}`);
    }

    return {
        status: "handed_off",
        fromImageId: selfInfo.imageId,
        toImageId,
        helperContainerId: runRes.stdout.trim(),
    };
}

interface HealthWaitResult {
    healthy: boolean;
    reason?: string;
}

/**
 * Poll a compose service container until it passes healthcheck, fast-fails, or times out.
 */
async function waitForServiceHealthy(
    config: SelfUpdateHelperConfig,
    timeoutMs: number,
    docker: DockerCli,
    sleepFn: (ms: number) => Promise<void>,
): Promise<HealthWaitResult> {
    const pollMs = config.pollIntervalMs ?? SELF_UPDATE_POLL_INTERVAL_MS;
    const healthCmd = config.healthcheckCmd ?? ["/app/arbour", "--healthcheck"];
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        const psRes = await docker.exec(
            buildComposeArgs(config.project, config.configFiles, ["ps", "-q", config.service]),
            { cwd: config.workingDir, timeoutMs: 15_000 },
        );
        const containerId = psRes.stdout.trim().split(/\s+/)[0];
        if (!containerId) {
            await sleepFn(pollMs);
            continue;
        }

        const inspectRes = await docker.exec(["inspect", containerId], { timeoutMs: 10_000 });
        if (inspectRes.exitCode === 0 && inspectRes.stdout.trim()) {
            try {
                const parsed = JSON.parse(inspectRes.stdout) as RawDockerInspect[];
                const info = parsed[0];
                const status = info?.State?.Status ?? "";
                const health = info?.State?.Health?.Status ?? "";
                const restartCount = info?.RestartCount ?? 0;

                if (status === "exited" || status === "dead") {
                    return {
                        healthy: false,
                        reason: `Container entered '${status}' state during startup.`,
                    };
                }
                if (restartCount >= SELF_UPDATE_MAX_RESTART_COUNT) {
                    return {
                        healthy: false,
                        reason: `Container crash-looped (restart count: ${restartCount}).`,
                    };
                }
                if (health === "unhealthy") {
                    return {
                        healthy: false,
                        reason: "Container reported unhealthy status.",
                    };
                }
                if (status === "running") {
                    if (health === "healthy") {
                        return { healthy: true };
                    }
                    // Actively probe healthcheck inside the container instead of waiting 60s
                    const probeRes = await docker.exec(["exec", containerId, ...healthCmd], {
                        timeoutMs: 10_000,
                    });
                    if (probeRes.exitCode === 0) {
                        return { healthy: true };
                    }
                }
            } catch {
                // Retry on next poll
            }
        }

        await sleepFn(pollMs);
    }

    return {
        healthy: false,
        reason: `Healthcheck timed out after ${Math.round(timeoutMs / 1000)}s.`,
    };
}

/**
 * Core helper state machine executed inside the detached `--self-update-helper` container.
 * Recreates the Arbour container, verifies health within the timeout window, and
 * automatically rolls back image + SQLite database if anything goes wrong.
 */
export async function executeSelfUpdateHelper(
    config: SelfUpdateHelperConfig,
    deps?: {
        docker?: DockerCli;
        sleepFn?: (ms: number) => Promise<void>;
    },
): Promise<SelfUpdateResultRecord> {
    const docker = deps?.docker ?? defaultDockerCli;
    const sleepFn = deps?.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const healthTimeoutMs = config.healthTimeoutMs ?? SELF_UPDATE_HEALTH_TIMEOUT_MS;
    const rollbackTimeoutMs =
        config.rollbackHealthTimeoutMs ?? SELF_UPDATE_ROLLBACK_HEALTH_TIMEOUT_MS;

    const cleanupRollbackTag = async () => {
        await docker.exec(["rmi", config.rollbackTag], { timeoutMs: 15_000 }).catch(() => {});
    };

    const removeBackupFile = () => {
        if (config.dbBackupPath && fs.existsSync(config.dbBackupPath)) {
            try {
                fs.rmSync(config.dbBackupPath, { force: true });
            } catch {
                // ignore
            }
        }
    };

    const performRollback = async (failureReason: string): Promise<SelfUpdateResultRecord> => {
        log.error(
            "selfUpdateHelper",
            `Update failed (${failureReason}). Initiating automatic rollback...`,
        );

        // 1. Stop the failing container
        await docker
            .exec(buildComposeArgs(config.project, config.configFiles, ["stop", config.service]), {
                cwd: config.workingDir,
                timeoutMs: 60_000,
            })
            .catch(() => {});

        // 2. Restore SQLite database backup if available
        if (config.dbBackupPath) {
            restoreSqliteDatabase(config.dataDir, config.dbBackupPath);
        }

        // 3. Re-tag the pinned known-good image back to the compose image reference
        const retagRes = await docker.exec(["tag", config.rollbackTag, config.imageRef], {
            timeoutMs: 15_000,
        });

        let rollbackHealthy = false;
        let rollbackDetail = failureReason;

        if (retagRes.exitCode !== 0) {
            rollbackDetail = `${failureReason} (rollback re-tag failed: ${(retagRes.stderr || retagRes.stdout).trim()})`;
        } else {
            // 4. Recreate container from the restored local image without pulling
            const rollbackUp = await docker.exec(
                buildComposeArgs(config.project, config.configFiles, [
                    "up",
                    "-d",
                    "--no-deps",
                    "--force-recreate",
                    "--pull",
                    "never",
                    config.service,
                ]),
                { cwd: config.workingDir, timeoutMs: SELF_UPDATE_UP_TIMEOUT_MS },
            );

            if (rollbackUp.exitCode !== 0) {
                rollbackDetail = `${failureReason} (rollback up failed: ${(rollbackUp.stderr || rollbackUp.stdout).trim()})`;
            } else {
                const check = await waitForServiceHealthy(
                    config,
                    rollbackTimeoutMs,
                    docker,
                    sleepFn,
                );
                rollbackHealthy = check.healthy;
                if (!check.healthy && check.reason) {
                    rollbackDetail = `${failureReason} (rollback healthcheck: ${check.reason})`;
                }
            }
        }

        await cleanupRollbackTag();
        removeBackupFile();

        const record: SelfUpdateResultRecord = {
            status: rollbackHealthy ? "rolled_back" : "failed",
            fromImageId: config.fromImageId,
            toImageId: config.toImageId,
            toImageDigest: config.toImageDigest,
            trigger: config.trigger,
            reason: rollbackDetail,
            timestamp: Date.now(),
        };
        try {
            writeSelfUpdateResult(config.resultPath, record);
        } catch (e) {
            log.error("selfUpdateHelper", `Failed to write result file: ${e}`);
        }
        return record;
    };

    // Step 1: Recreate the service with the newly pulled image
    const upRes = await docker.exec(
        buildComposeArgs(config.project, config.configFiles, [
            "up",
            "-d",
            "--no-deps",
            config.service,
        ]),
        { cwd: config.workingDir, timeoutMs: SELF_UPDATE_UP_TIMEOUT_MS },
    );

    if (upRes.exitCode !== 0) {
        const detail = (upRes.stderr || upRes.stdout).trim();
        return await performRollback(`docker compose up failed${detail ? `: ${detail}` : ""}`);
    }

    // Step 2: Verify the new container comes up healthy within the timeout window
    const health = await waitForServiceHealthy(config, healthTimeoutMs, docker, sleepFn);
    if (!health.healthy) {
        return await performRollback(health.reason ?? "New container failed healthcheck.");
    }

    // Step 3: Success — record outcome and clean up rollback artifacts
    await cleanupRollbackTag();
    removeBackupFile();

    const record: SelfUpdateResultRecord = {
        status: "succeeded",
        fromImageId: config.fromImageId,
        toImageId: config.toImageId,
        toImageDigest: config.toImageDigest,
        trigger: config.trigger,
        timestamp: Date.now(),
    };
    try {
        writeSelfUpdateResult(config.resultPath, record);
    } catch (e) {
        log.error("selfUpdateHelper", `Failed to write result file: ${e}`);
    }
    return record;
}

/**
 * CLI entrypoint for `/app/arbour --self-update-helper`.
 * Reads JSON configuration from `ARBOUR_SELF_UPDATE_CONFIG`.
 */
export async function runSelfUpdateHelperFromEnv(): Promise<boolean> {
    const raw = process.env.ARBOUR_SELF_UPDATE_CONFIG;
    if (!raw) {
        console.error("ARBOUR_SELF_UPDATE_CONFIG environment variable is missing.");
        return false;
    }
    try {
        const config = JSON.parse(raw) as SelfUpdateHelperConfig;
        const result = await executeSelfUpdateHelper(config);
        return result.status === "succeeded";
    } catch (e) {
        console.error("Self-update helper crashed:", e);
        return false;
    }
}
