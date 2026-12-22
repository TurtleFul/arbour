import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface FakeDockerRule {
    /** Prefix of `docker` arguments to match, e.g. "compose up" or "compose ls" */
    match: string;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    /** Optional artificial delay (ms) before exiting — useful for testing concurrency/locking */
    delayMs?: number;
}

export interface FakeDockerTimelineEntry {
    args: string[];
    startedAt: number;
    finishedAt: number;
    pid: number;
}

export interface FakeDockerHandle {
    binDir: string;
    setRules: (rules: FakeDockerRule[]) => void;
    getInvocations: () => string[][];
    getTimeline: () => FakeDockerTimelineEntry[];
    clearInvocations: () => void;
}

export interface TestServerHandle {
    baseUrl: string;
    host: string;
    port: number;
    dataDir: string;
    stacksDir: string;
    tmpDir: string;
    fakeDocker: FakeDockerHandle;
    getLogs: () => string;
    stop: () => Promise<void>;
}

async function findFreePort(): Promise<number> {
    return await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
        srv.on("error", reject);
    });
}

/**
 * Creates an executable fake `docker` binary in a temp directory.
 * It reads rules from a JSON config file and logs every invocation as JSON lines.
 */
export function createFakeDocker(
    tmpDir: string,
    initialRules: FakeDockerRule[] = [],
): FakeDockerHandle {
    const binDir = path.join(tmpDir, "fake-bin");
    const configPath = path.join(tmpDir, "fake-docker-rules.json");
    const logPath = path.join(tmpDir, "fake-docker-invocations.jsonl");
    const timelinePath = path.join(tmpDir, "fake-docker-timeline.jsonl");

    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(initialRules));
    fs.writeFileSync(logPath, "");
    fs.writeFileSync(timelinePath, "");

    const bunPath = process.execPath;
    const scriptPath = path.join(binDir, "docker");
    const script = `#!${bunPath}
import fs from "node:fs";

const args = process.argv.slice(2);
const joined = args.join(" ");
const configPath = ${JSON.stringify(configPath)};
const logPath = ${JSON.stringify(logPath)};
const timelinePath = ${JSON.stringify(timelinePath)};
const startedAt = Date.now();

function recordFinish() {
    try {
        fs.appendFileSync(
            timelinePath,
            JSON.stringify({ args, startedAt, finishedAt: Date.now(), pid: process.pid }) + "\\n",
        );
    } catch {
        // ignore log write errors during teardown
    }
}

try {
    fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");
} catch {
    // ignore log write errors during teardown
}

let rules = [];
try {
    rules = JSON.parse(fs.readFileSync(configPath, "utf-8"));
} catch {
    rules = [];
}

for (const rule of rules) {
    if (joined.startsWith(rule.match) || joined.includes(rule.match)) {
        if (rule.delayMs && rule.delayMs > 0) {
            await Bun.sleep(rule.delayMs);
        }
        if (rule.stdout) process.stdout.write(rule.stdout);
        if (rule.stderr) process.stderr.write(rule.stderr);
        recordFinish();
        process.exit(rule.exitCode ?? 0);
    }
}

// Sensible defaults for common Arbour docker/compose probes
if (args[0] === "compose" && args[1] === "version") {
    process.stdout.write("Docker Compose version v2.30.0\\n");
    recordFinish();
    process.exit(0);
}
if (args[0] === "compose" && args[1] === "ls") {
    process.stdout.write("[]\\n");
    recordFinish();
    process.exit(0);
}
if (args[0] === "compose" && args[1] === "ps") {
    process.stdout.write("");
    recordFinish();
    process.exit(0);
}
if (args[0] === "network" && args[1] === "ls") {
    process.stdout.write("bridge\\nhost\\nnone\\n");
    recordFinish();
    process.exit(0);
}
if (args[0] === "info") {
    process.stdout.write("{}\\n");
    recordFinish();
    process.exit(0);
}

recordFinish();
process.exit(0);
`;

    fs.writeFileSync(scriptPath, script, { mode: 0o755 });

    return {
        binDir,
        setRules(rules: FakeDockerRule[]) {
            fs.writeFileSync(configPath, JSON.stringify(rules));
        },
        getInvocations() {
            if (!fs.existsSync(logPath)) {
                return [];
            }
            return fs
                .readFileSync(logPath, "utf-8")
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line) as string[]);
        },
        getTimeline() {
            if (!fs.existsSync(timelinePath)) {
                return [];
            }
            return fs
                .readFileSync(timelinePath, "utf-8")
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line) as FakeDockerTimelineEntry);
        },
        clearInvocations() {
            fs.writeFileSync(logPath, "");
            fs.writeFileSync(timelinePath, "");
        },
    };
}

export async function spawnTestServer(options?: {
    prefix?: string;
    fakeDockerRules?: FakeDockerRule[];
    env?: Record<string, string>;
}): Promise<TestServerHandle> {
    const port = await findFreePort();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), options?.prefix ?? "arbour-int-"));
    const dataDir = path.join(tmpDir, "data");
    const stacksDir = path.join(tmpDir, "stacks");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(stacksDir, { recursive: true });

    const fakeDocker = createFakeDocker(tmpDir, options?.fakeDockerRules ?? []);
    const logChunks: string[] = [];

    const proc = Bun.spawn(
        [
            process.execPath,
            "./backend/index.ts",
            "--port",
            String(port),
            "--dataDir",
            dataDir,
            "--stacksDir",
            stacksDir,
        ],
        {
            cwd: process.cwd(),
            env: {
                ...process.env,
                NODE_ENV: "development",
                ARBOUR_HIDE_LOG: "error_console,error_autoupdate",
                PATH: `${fakeDocker.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
                ...options?.env,
            },
            stdout: "pipe",
            stderr: "pipe",
        },
    );

    const drainStream = async (stream: ReadableStream<Uint8Array> | null) => {
        if (!stream) {
            return;
        }
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                logChunks.push(decoder.decode(value, { stream: true }));
                if (logChunks.length > 200) {
                    logChunks.shift();
                }
            }
        } catch {
            // stream closed
        }
    };

    void drainStream(proc.stdout);
    void drainStream(proc.stderr);

    const host = `127.0.0.1:${port}`;
    const baseUrl = `http://${host}`;
    const getLogs = () => logChunks.join("");

    // Wait for server to accept HTTP connections
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(baseUrl);
            if (res.status < 500) {
                ready = true;
                break;
            }
        } catch {
            // not listening yet
        }
        await Bun.sleep(100);
    }

    if (!ready) {
        proc.kill();
        fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
        });
        throw new Error(`Test ArbourServer at ${baseUrl} did not start.\nLogs:\n${getLogs()}`);
    }

    const stop = async () => {
        try {
            proc.kill("SIGTERM");
            const exited = await Promise.race([
                proc.exited.then(() => true),
                Bun.sleep(2_000).then(() => false),
            ]);
            if (!exited) {
                proc.kill("SIGKILL");
                await proc.exited;
            }
        } catch {
            // already exited
        }
        fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
        });
    };

    return {
        baseUrl,
        host,
        port,
        dataDir,
        stacksDir,
        tmpDir,
        fakeDocker,
        getLogs,
        stop,
    };
}

export interface TestSocketClient {
    socket: Socket;
    emitAck: <T = Record<string, unknown>>(event: string, ...args: unknown[]) => Promise<T>;
    emitAgentAck: <T = Record<string, unknown>>(
        endpoint: string,
        event: string,
        ...args: unknown[]
    ) => Promise<T>;
    waitForEvent: <T = unknown>(
        event: string,
        predicate?: (payload: T) => boolean,
        timeoutMs?: number,
    ) => Promise<T>;
    close: () => void;
}

export async function connectSocket(
    baseUrl: string,
    timeoutMs = 10_000,
): Promise<TestSocketClient> {
    const socket = io(baseUrl, {
        transports: ["websocket"],
        reconnection: false,
        forceNew: true,
    });

    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.disconnect();
            reject(new Error(`Socket connection to ${baseUrl} timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        socket.once("connect", () => {
            clearTimeout(timer);
            resolve();
        });
        socket.once("connect_error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });

    const emitAck = <T = Record<string, unknown>>(
        event: string,
        ...args: unknown[]
    ): Promise<T> => {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`Ack timeout for event "${event}"`));
            }, timeoutMs);
            socket.emit(event, ...args, (res: T) => {
                clearTimeout(timer);
                resolve(res);
            });
        });
    };

    const emitAgentAck = <T = Record<string, unknown>>(
        endpoint: string,
        event: string,
        ...args: unknown[]
    ): Promise<T> => {
        return emitAck<T>("agent", endpoint, event, ...args);
    };

    const waitForEvent = <T = unknown>(
        event: string,
        predicate?: (payload: T) => boolean,
        waitMs = timeoutMs,
    ): Promise<T> => {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                socket.off(event, handler);
                reject(new Error(`Timed out waiting for event "${event}"`));
            }, waitMs);

            const handler = (payload: T) => {
                if (!predicate || predicate(payload)) {
                    clearTimeout(timer);
                    socket.off(event, handler);
                    resolve(payload);
                }
            };
            socket.on(event, handler);
        });
    };

    return {
        socket,
        emitAck,
        emitAgentAck,
        waitForEvent,
        close: () => {
            socket.disconnect();
        },
    };
}
