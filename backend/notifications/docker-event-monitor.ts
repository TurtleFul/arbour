import { log } from "../log";
import type { NotificationEventKey, NotificationSeverity } from "../../common/notifications";

export interface DockerMonitorEvent {
    event: NotificationEventKey;
    severity: NotificationSeverity;
    title: string;
    message: string;
    stack: string;
    service: string;
    container: string;
    details?: Record<string, unknown>;
}

interface DockerEventJson {
    Type?: string;
    Action?: string;
    status?: string;
    id?: string;
    Actor?: {
        ID?: string;
        Attributes?: Record<string, string>;
    };
}

interface SuppressionRecord {
    activeCount: number;
    graceUntil: number;
}

export interface DockerEventMonitorOptions {
    /** Grace window (ms) after an intentional Arbour action completes to still absorb async Docker events. */
    intentionalGraceMs?: number;
    /** Window (ms) to suppress duplicate `die` crash alert immediately after an `oom` event for the same container. */
    oomDedupeMs?: number;
    /** Initial reconnect delay (ms) if `docker events` exits unexpectedly. */
    initialBackoffMs?: number;
    /** Maximum reconnect delay (ms). */
    maxBackoffMs?: number;
    /** Injectable time source for tests. */
    now?: () => number;
    /** Injectable subprocess spawner for tests. */
    spawnProcess?: () => DockerEventProcess;
}

export interface DockerEventProcess {
    stdout: ReadableStream<Uint8Array> | null;
    exited: Promise<number>;
    kill: () => void;
}

/**
 * Watches `docker events --filter type=container --format {{json .}}` and
 * emits normalized notification events for Docker Compose stack containers
 * (identified by the `com.docker.compose.project` label).
 *
 * Suppresses false crash alerts and noisy per-container up/down alerts while
 * Arbour itself is performing intentional stack/service lifecycle operations.
 */
export class DockerEventMonitor {
    private running = false;
    private proc: DockerEventProcess | null = null;
    private restartTimer: ReturnType<typeof setTimeout> | null = null;
    private backoffMs: number;
    private readonly initialBackoffMs: number;
    private readonly maxBackoffMs: number;
    private readonly intentionalGraceMs: number;
    private readonly oomDedupeMs: number;
    private readonly now: () => number;
    private readonly spawnProcess: () => DockerEventProcess;
    private readonly onEvent: (ev: DockerMonitorEvent) => void;

    /** Intentional operations keyed by `${stack}:${service}` (or `${stack}:*` for stack-wide ops). */
    private intentionalOps: Map<string, SuppressionRecord> = new Map();
    /** Services currently known to be in an unhealthy state (`${stack}:${service}`). */
    private unhealthyServices: Set<string> = new Set();
    /** Recent OOM container IDs -> timestamp, to avoid double-alerting when `die` follows `oom`. */
    private recentOomContainers: Map<string, number> = new Map();

    constructor(onEvent: (ev: DockerMonitorEvent) => void, options?: DockerEventMonitorOptions) {
        this.onEvent = onEvent;
        this.intentionalGraceMs = options?.intentionalGraceMs ?? 5_000;
        this.oomDedupeMs = options?.oomDedupeMs ?? 10_000;
        this.initialBackoffMs = options?.initialBackoffMs ?? 2_000;
        this.maxBackoffMs = options?.maxBackoffMs ?? 60_000;
        this.backoffMs = this.initialBackoffMs;
        this.now = options?.now ?? (() => Date.now());
        this.spawnProcess =
            options?.spawnProcess ??
            (() => {
                const spawned = Bun.spawn(
                    ["docker", "events", "--filter", "type=container", "--format", "{{json .}}"],
                    {
                        stdout: "pipe",
                        stderr: "ignore",
                    },
                );
                return {
                    stdout: spawned.stdout,
                    exited: spawned.exited,
                    kill: () => {
                        try {
                            spawned.kill();
                        } catch {
                            // ignore
                        }
                    },
                };
            });
    }

    isRunning(): boolean {
        return this.running;
    }

    start(): void {
        if (this.running) {
            return;
        }
        this.running = true;
        this.backoffMs = this.initialBackoffMs;
        log.info("notifications", "Starting Docker container event monitor");
        this.spawnLoop();
    }

    stop(): void {
        if (!this.running) {
            return;
        }
        this.running = false;
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        if (this.proc) {
            const p = this.proc;
            this.proc = null;
            p.kill();
        }
        log.info("notifications", "Stopped Docker container event monitor");
    }

    /**
     * Mark an intentional Arbour operation on a stack or service. Returns a
     * release function that starts the post-completion grace window.
     */
    beginIntentionalOp(stackName: string, serviceName = ""): () => void {
        const key = this.suppressionKey(stackName, serviceName);
        const rec = this.intentionalOps.get(key) ?? { activeCount: 0, graceUntil: 0 };
        rec.activeCount += 1;
        this.intentionalOps.set(key, rec);

        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            const current = this.intentionalOps.get(key);
            if (!current) {
                return;
            }
            current.activeCount = Math.max(0, current.activeCount - 1);
            current.graceUntil = Math.max(current.graceUntil, this.now() + this.intentionalGraceMs);
        };
    }

    isSuppressed(stackName: string, serviceName: string): boolean {
        const ts = this.now();
        return (
            this.isKeySuppressed(this.suppressionKey(stackName, ""), ts) ||
            (serviceName !== "" &&
                this.isKeySuppressed(this.suppressionKey(stackName, serviceName), ts))
        );
    }

    private suppressionKey(stackName: string, serviceName: string): string {
        return `${stackName}:${serviceName || "*"}`;
    }

    private isKeySuppressed(key: string, ts: number): boolean {
        const rec = this.intentionalOps.get(key);
        if (!rec) {
            return false;
        }
        if (rec.activeCount > 0 || ts < rec.graceUntil) {
            return true;
        }
        this.intentionalOps.delete(key);
        return false;
    }

    private spawnLoop(): void {
        if (!this.running) {
            return;
        }

        let proc: DockerEventProcess;
        try {
            proc = this.spawnProcess();
        } catch (err) {
            log.warn(
                "notifications",
                `Failed to spawn docker events: ${err instanceof Error ? err.message : String(err)}`,
            );
            this.scheduleRestart();
            return;
        }

        this.proc = proc;
        const startedAt = this.now();

        if (proc.stdout) {
            this.readStream(proc.stdout).catch((err) => {
                if (this.running) {
                    log.debug(
                        "notifications",
                        `Docker events stream closed: ${err instanceof Error ? err.message : String(err)}`,
                    );
                }
            });
        }

        proc.exited
            .then((exitCode) => {
                if (this.proc === proc) {
                    this.proc = null;
                }
                if (!this.running) {
                    return;
                }
                // Reset backoff if the stream stayed alive for at least 30 seconds
                if (this.now() - startedAt > 30_000) {
                    this.backoffMs = this.initialBackoffMs;
                }
                log.debug(
                    "notifications",
                    `docker events exited with code ${exitCode}; restarting in ${this.backoffMs}ms`,
                );
                this.scheduleRestart();
            })
            .catch(() => {
                if (this.proc === proc) {
                    this.proc = null;
                }
                if (this.running) {
                    this.scheduleRestart();
                }
            });
    }

    private scheduleRestart(): void {
        if (!this.running || this.restartTimer) {
            return;
        }
        const delay = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            this.spawnLoop();
        }, delay);
        this.restartTimer.unref?.();
    }

    private async readStream(stream: ReadableStream<Uint8Array>): Promise<void> {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        try {
            while (this.running) {
                const { value, done } = await reader.read();
                if (done) {
                    break;
                }
                buffer += decoder.decode(value, { stream: true });
                let nlIdx = buffer.indexOf("\n");
                while (nlIdx !== -1) {
                    const line = buffer.slice(0, nlIdx).trim();
                    buffer = buffer.slice(nlIdx + 1);
                    if (line) {
                        this.handleRawLine(line);
                    }
                    nlIdx = buffer.indexOf("\n");
                }
            }
            const remaining = (buffer + decoder.decode()).trim();
            if (remaining && this.running) {
                this.handleRawLine(remaining);
            }
        } finally {
            try {
                reader.releaseLock();
            } catch {
                // ignore
            }
        }
    }

    /**
     * Parse and process a single JSON line from `docker events`.
     * Public for direct deterministic unit testing.
     */
    handleRawLine(line: string): void {
        let parsed: DockerEventJson;
        try {
            parsed = JSON.parse(line) as DockerEventJson;
        } catch {
            return;
        }

        if (parsed.Type && parsed.Type !== "container") {
            return;
        }

        const attrs = parsed.Actor?.Attributes ?? {};
        const stack = attrs["com.docker.compose.project"];
        if (!stack) {
            // Only monitor Docker Compose stacks visible in Arbour, ignoring standalone containers
            return;
        }

        const service = attrs["com.docker.compose.service"] || attrs["name"] || "";
        const container =
            attrs["name"] || parsed.Actor?.ID?.slice(0, 12) || parsed.id?.slice(0, 12) || "";
        const containerId = parsed.Actor?.ID || parsed.id || container;
        const rawAction = parsed.Action || parsed.status || "";
        const serviceKey = `${stack}:${service}`;

        // Healthcheck transitions (Docker emits "health_status: unhealthy" / "health_status: healthy")
        if (rawAction.startsWith("health_status:")) {
            const healthState = rawAction.slice("health_status:".length).trim().toLowerCase();
            if (healthState === "unhealthy") {
                this.unhealthyServices.add(serviceKey);
                this.onEvent({
                    event: "containerUnhealthy",
                    severity: "warning",
                    title: `Unhealthy: ${stack}/${service}`,
                    message: `Container ${container} (${stack}/${service}) failed its healthcheck and is now unhealthy.`,
                    stack,
                    service,
                    container,
                    details: { healthStatus: "unhealthy" },
                });
            } else if (healthState === "healthy" && this.unhealthyServices.has(serviceKey)) {
                this.unhealthyServices.delete(serviceKey);
                this.onEvent({
                    event: "containerRecovered",
                    severity: "success",
                    title: `Recovered: ${stack}/${service}`,
                    message: `Container ${container} (${stack}/${service}) is healthy again.`,
                    stack,
                    service,
                    container,
                    details: { healthStatus: "healthy" },
                });
            }
            return;
        }

        // OOM kill
        if (rawAction === "oom") {
            this.pruneOldOoms();
            this.recentOomContainers.set(containerId, this.now());
            this.onEvent({
                event: "containerCrash",
                severity: "error",
                title: `OOM Killed: ${stack}/${service}`,
                message: `Container ${container} (${stack}/${service}) was killed due to out-of-memory (OOM).`,
                stack,
                service,
                container,
                details: { oom: true },
            });
            return;
        }

        // Container exited / crashed
        if (rawAction === "die") {
            this.pruneOldOoms();
            const oomTs = this.recentOomContainers.get(containerId);
            if (oomTs !== undefined && this.now() - oomTs < this.oomDedupeMs) {
                this.recentOomContainers.delete(containerId);
                return;
            }

            if (this.isSuppressed(stack, service)) {
                return;
            }

            const exitCodeRaw = attrs["exitCode"];
            const exitCode = exitCodeRaw !== undefined ? Number(exitCodeRaw) : 0;

            if (!Number.isNaN(exitCode) && exitCode !== 0) {
                this.onEvent({
                    event: "containerCrash",
                    severity: "error",
                    title: `Container Crashed: ${stack}/${service}`,
                    message: `Container ${container} (${stack}/${service}) exited unexpectedly with code ${exitCode}.`,
                    stack,
                    service,
                    container,
                    details: { exitCode },
                });
            } else {
                this.onEvent({
                    event: "stackUpDown",
                    severity: "warning",
                    title: `Container Stopped: ${stack}/${service}`,
                    message: `Container ${container} (${stack}/${service}) stopped (exit code 0).`,
                    stack,
                    service,
                    container,
                    details: { state: "stopped", exitCode: 0 },
                });
            }
            return;
        }

        // Container started
        if (rawAction === "start") {
            if (this.isSuppressed(stack, service)) {
                return;
            }
            this.onEvent({
                event: "stackUpDown",
                severity: "info",
                title: `Container Started: ${stack}/${service}`,
                message: `Container ${container} (${stack}/${service}) started.`,
                stack,
                service,
                container,
                details: { state: "started" },
            });
        }
    }

    private pruneOldOoms(): void {
        const cutoff = this.now() - this.oomDedupeMs;
        for (const [id, ts] of this.recentOomContainers) {
            if (ts < cutoff) {
                this.recentOomContainers.delete(id);
            }
        }
    }
}
