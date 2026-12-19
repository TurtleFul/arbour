import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const TEST_RESULTS_DIR = path.resolve(process.cwd(), "test-results");
export const SHARED_STATE_PATH = path.join(TEST_RESULTS_DIR, ".e2e-server.json");
export const AUTH_STATE_PATH = path.join(TEST_RESULTS_DIR, ".auth", "admin.json");

export const E2E_ADMIN_USER = "admin";
export const E2E_ADMIN_PASS = "ArbourE2EPass123!";

export interface SharedServerState {
    baseUrl: string;
    dataDir: string;
    stacksDir: string;
    tmpDir: string;
    external: boolean;
}

export interface RunningServer extends SharedServerState {
    port: number;
    proc: ChildProcess;
    stop: () => Promise<void>;
    getLogs: () => string;
}

export async function findFreePort(): Promise<number> {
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

export async function waitForServer(
    url: string,
    timeoutMs = 25_000,
    getLogs?: () => string,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(url);
            if (res.ok) {
                return;
            }
        } catch {
            // not ready yet
        }
        await new Promise((r) => setTimeout(r, 200));
    }
    const tail = getLogs ? `\nServer logs:\n${getLogs()}` : "";
    throw new Error(`Arbour server at ${url} did not start within ${timeoutMs}ms${tail}`);
}

export async function startArbourServer(options?: {
    prefix?: string;
    seedSampleStack?: boolean;
    env?: Record<string, string>;
}): Promise<RunningServer> {
    const port = await findFreePort();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), options?.prefix ?? "arbour-e2e-"));
    const dataDir = path.join(tmpDir, "data");
    const stacksDir = path.join(tmpDir, "stacks");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(stacksDir, { recursive: true });

    if (options?.seedSampleStack) {
        const sampleDir = path.join(stacksDir, "sample-app");
        fs.mkdirSync(sampleDir, { recursive: true });
        fs.writeFileSync(
            path.join(sampleDir, "compose.yaml"),
            "services:\n  web:\n    image: nginx:alpine\n",
        );
    }

    const logChunks: string[] = [];
    const appendLog = (chunk: Buffer) => {
        logChunks.push(chunk.toString());
        if (logChunks.length > 200) {
            logChunks.shift();
        }
    };

    const proc = spawn(
        "bun",
        [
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
                NODE_ENV: "production",
                ARBOUR_HIDE_LOG: "error_console,error_autoupdate",
                ...options?.env,
            },
            stdio: "pipe",
        },
    );

    proc.stdout?.on("data", appendLog);
    proc.stderr?.on("data", appendLog);

    const getLogs = () => logChunks.join("");
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        await waitForServer(baseUrl, 25_000, getLogs);
    } catch (err) {
        proc.kill("SIGKILL");
        fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
        });
        throw err;
    }

    const stop = async () => {
        if (proc.exitCode === null && !proc.killed) {
            proc.kill("SIGTERM");
            const exited = await Promise.race([
                new Promise<boolean>((resolve) => proc.once("exit", () => resolve(true))),
                new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
            ]);
            if (!exited) {
                proc.kill("SIGKILL");
                await new Promise<void>((resolve) => proc.once("exit", () => resolve()));
            }
        }
        if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, {
                recursive: true,
                force: true,
            });
        }
    };

    return {
        baseUrl,
        port,
        tmpDir,
        dataDir,
        stacksDir,
        external: false,
        proc,
        stop,
        getLogs,
    };
}

export function writeSharedServerState(state: SharedServerState): void {
    fs.mkdirSync(TEST_RESULTS_DIR, { recursive: true });
    fs.writeFileSync(SHARED_STATE_PATH, JSON.stringify(state, null, 2));
}

export function getSharedServerState(): SharedServerState {
    if (process.env.ARBOUR_UI_URL) {
        return {
            baseUrl: process.env.ARBOUR_UI_URL.replace(/\/+$/, ""),
            dataDir: "",
            stacksDir: "",
            tmpDir: "",
            external: true,
        };
    }
    if (!fs.existsSync(SHARED_STATE_PATH)) {
        throw new Error(
            `Shared E2E server state not found at ${SHARED_STATE_PATH}. Did globalSetup run?`,
        );
    }
    return JSON.parse(fs.readFileSync(SHARED_STATE_PATH, "utf-8")) as SharedServerState;
}

let cachedDockerAvailable: boolean | null = null;

export function isDockerAvailable(): boolean {
    if (cachedDockerAvailable !== null) {
        return cachedDockerAvailable;
    }
    const info = spawnSync("docker", ["info"], { stdio: "ignore" });
    const compose = spawnSync("docker", ["compose", "version"], { stdio: "ignore" });
    cachedDockerAvailable = info.status === 0 && compose.status === 0;
    return cachedDockerAvailable;
}

export function cleanupComposeProject(projectName: string, cwd?: string): void {
    if (!isDockerAvailable()) {
        return;
    }
    if (cwd && fs.existsSync(cwd)) {
        spawnSync("docker", ["compose", "-p", projectName, "down", "-v", "--remove-orphans"], {
            cwd,
            stdio: "ignore",
            timeout: 30_000,
        });
    }
    // Also remove any containers matching the compose project label in case the directory was already deleted
    const ps = spawnSync(
        "docker",
        ["ps", "-aq", "--filter", `label=com.docker.compose.project=${projectName}`],
        {
            encoding: "utf-8",
            timeout: 15_000,
        },
    );
    const ids = (ps.stdout ?? "").trim().split(/\s+/).filter(Boolean);
    if (ids.length > 0) {
        spawnSync("docker", ["rm", "-f", "-v", ...ids], {
            stdio: "ignore",
            timeout: 30_000,
        });
    }
    const nets = spawnSync(
        "docker",
        ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
        {
            encoding: "utf-8",
            timeout: 15_000,
        },
    );
    const netIds = (nets.stdout ?? "").trim().split(/\s+/).filter(Boolean);
    if (netIds.length > 0) {
        spawnSync("docker", ["network", "rm", ...netIds], {
            stdio: "ignore",
            timeout: 15_000,
        });
    }
    const vols = spawnSync(
        "docker",
        ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${projectName}`],
        {
            encoding: "utf-8",
            timeout: 15_000,
        },
    );
    const volIds = (vols.stdout ?? "").trim().split(/\s+/).filter(Boolean);
    if (volIds.length > 0) {
        spawnSync("docker", ["volume", "rm", "-f", ...volIds], {
            stdio: "ignore",
            timeout: 15_000,
        });
    }
}
