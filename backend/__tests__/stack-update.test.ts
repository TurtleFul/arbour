import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    Stack,
    COMPOSE_PULL_TIMEOUT_MS,
    COMPOSE_UP_TIMEOUT_MS,
    DOCKER_PRUNE_TIMEOUT_MS,
} from "../stack";
import type { HeadlessExecResult } from "../stack";
import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";
import { ValidationError } from "../util-server";
import { RUNNING, EXITED } from "../../common/util-common";

interface RecordedCmd {
    kind: "compose" | "docker";
    args: string[];
    actionLabel: string;
    timeoutMs: number;
    startedAt: number;
    finishedAt: number;
}

interface RunnerBehavior {
    delayMs?: number;
    failOnMatch?: string;
    failMessage?: string;
}

function makeMockServer(stacksDir: string): ArbourServer {
    return {
        stacksDir,
        enableConsole: false,
    } as unknown as ArbourServer;
}

function createTempStackDir(stackName: string): { tmpDir: string; cleanup: () => void } {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-update-test-"));
    const stackDir = path.join(tmpDir, stackName);
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(
        path.join(stackDir, "compose.yaml"),
        "services:\n  app:\n    image: nginx:latest\n  worker:\n    image: alpine:latest\n",
    );
    return {
        tmpDir,
        cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    };
}

/**
 * Harness subclass of Stack that intercepts both headless and terminal command
 * runners so we can verify exact command sequences, timeouts, locking, and
 * error propagation across manual UI, headless API, and auto-update paths.
 */
class InstrumentedStack extends Stack {
    readonly commands: RecordedCmd[] = [];
    updateDataCalls = 0;
    updateImageInfosCalls = 0;
    inFlightCount = 0;
    maxConcurrentCommands = 0;
    behavior: RunnerBehavior = {};

    setServiceState(service: string, state: string) {
        this._services.set(service, {
            name: service,
            containerName: service,
            image: `${service}:latest`,
            imageId: "sha256:aaa",
            imageVersion: "1.0",
            state,
            status: state === "running" ? "Up 1m" : "Exited (0)",
            health: "",
            recreateNecessary: false,
            imageUpdateAvailable: true,
            remoteImageDigest: "sha256:bbb",
            lastImageCheck: null,
        });
    }

    setStackStatus(status: number) {
        this._status = status;
    }

    override async updateData(): Promise<void> {
        this.updateDataCalls++;
    }

    override async updateImageInfos(): Promise<void> {
        this.updateImageInfosCalls++;
    }

    private makeInstrumentedRunner(isTerminal: boolean) {
        const execute = async (
            kind: "compose" | "docker",
            args: string[],
            actionLabel: string,
            timeoutMs: number,
        ): Promise<HeadlessExecResult> => {
            const startedAt = Date.now();
            this.inFlightCount++;
            this.maxConcurrentCommands = Math.max(this.maxConcurrentCommands, this.inFlightCount);
            try {
                if (this.behavior.delayMs && this.behavior.delayMs > 0) {
                    await Bun.sleep(this.behavior.delayMs);
                }
                const joined = args.join(" ");
                const finishedAt = Date.now();
                this.commands.push({ kind, args, actionLabel, timeoutMs, startedAt, finishedAt });

                if (this.behavior.failOnMatch && joined.includes(this.behavior.failOnMatch)) {
                    throw new Error(
                        this.behavior.failMessage ??
                            (isTerminal
                                ? `Failed to ${actionLabel}, please check the terminal output for more information.`
                                : `Failed to ${actionLabel}: simulated failure`),
                    );
                }
                return {
                    exitCode: 0,
                    stdout: `${kind}:${joined}\n`,
                    stderr: "",
                    durationMs: finishedAt - startedAt,
                };
            } finally {
                this.inFlightCount--;
            }
        };

        return {
            runCompose: (args: string[], actionLabel: string, timeoutMs: number) =>
                execute("compose", args, actionLabel, timeoutMs),
            runDocker: (args: string[], actionLabel: string, timeoutMs: number) =>
                execute("docker", args, actionLabel, timeoutMs),
        };
    }

    protected override createHeadlessRunner() {
        return this.makeInstrumentedRunner(false);
    }

    protected override createTerminalRunner(_socket: ArbourSocket) {
        return this.makeInstrumentedRunner(true);
    }
}

const fakeSocket = { endpoint: "" } as unknown as ArbourSocket;

describe("Stack update cycle — unified pipeline & timeouts", () => {
    test("autoUpdateService uses generous pull/up timeouts instead of 60s default", async () => {
        const { tmpDir, cleanup } = createTempStackDir("ha-timeout");
        try {
            const stack = new InstrumentedStack(makeMockServer(tmpDir), "ha-timeout");
            stack.setServiceState("app", "running");

            const updated = await stack.autoUpdateService("app");
            expect(updated).toBe(true);
            expect(stack.commands).toHaveLength(2);
            expect(stack.commands[0].args).toEqual(["pull", "app"]);
            expect(stack.commands[0].timeoutMs).toBe(COMPOSE_PULL_TIMEOUT_MS);
            expect(stack.commands[0].timeoutMs).toBeGreaterThanOrEqual(300_000);
            expect(stack.commands[1].args).toEqual(["up", "-d", "--no-deps", "app"]);
            expect(stack.commands[1].timeoutMs).toBe(COMPOSE_UP_TIMEOUT_MS);
            expect(stack.commands[1].timeoutMs).toBeGreaterThanOrEqual(180_000);
            // applyUpdates refreshes image info once after all services in the stack finish
            expect(stack.updateImageInfosCalls).toBe(0);
        } finally {
            cleanup();
        }
    });

    test("manual updateService and headless updateServiceHeadless share identical pull -> up -> refresh -> prune steps", async () => {
        const { tmpDir, cleanup } = createTempStackDir("parity-svc");
        try {
            const manualStack = new InstrumentedStack(makeMockServer(tmpDir), "parity-svc");
            const headlessStack = new InstrumentedStack(makeMockServer(tmpDir), "parity-svc");

            await manualStack.updateService(fakeSocket, "app", true, true);
            await headlessStack.updateServiceHeadless("app", true, true);

            const summarize = (s: InstrumentedStack) =>
                s.commands.map((c) => ({
                    kind: c.kind,
                    args: c.args,
                    timeoutMs: c.timeoutMs,
                }));

            expect(summarize(manualStack)).toEqual([
                { kind: "compose", args: ["pull", "app"], timeoutMs: COMPOSE_PULL_TIMEOUT_MS },
                {
                    kind: "compose",
                    args: ["up", "-d", "--remove-orphans", "app"],
                    timeoutMs: COMPOSE_UP_TIMEOUT_MS,
                },
                {
                    kind: "docker",
                    args: ["image", "prune", "-f", "-a"],
                    timeoutMs: DOCKER_PRUNE_TIMEOUT_MS,
                },
            ]);
            expect(summarize(headlessStack)).toEqual(summarize(manualStack));
            expect(manualStack.updateImageInfosCalls).toBe(1);
            expect(headlessStack.updateImageInfosCalls).toBe(1);
        } finally {
            cleanup();
        }
    });

    test("manual stack update and headless updateHeadless skip up when stack is stopped", async () => {
        const { tmpDir, cleanup } = createTempStackDir("stopped-stack");
        try {
            const manualStack = new InstrumentedStack(makeMockServer(tmpDir), "stopped-stack");
            manualStack.setStackStatus(EXITED);
            const headlessStack = new InstrumentedStack(makeMockServer(tmpDir), "stopped-stack");
            headlessStack.setStackStatus(EXITED);

            await manualStack.update(fakeSocket, true, false);
            await headlessStack.updateHeadless(true, false);

            expect(manualStack.commands.map((c) => c.args)).toEqual([
                ["pull"],
                ["image", "prune", "-f"],
            ]);
            expect(headlessStack.commands.map((c) => c.args)).toEqual([
                ["pull"],
                ["image", "prune", "-f"],
            ]);
            expect(manualStack.updateDataCalls).toBe(1);
            expect(headlessStack.updateDataCalls).toBe(1);
            expect(manualStack.updateImageInfosCalls).toBe(0);
            expect(headlessStack.updateImageInfosCalls).toBe(0);
        } finally {
            cleanup();
        }
    });

    test("stack update runs pull -> up -> updateImageInfos when stack is running", async () => {
        const { tmpDir, cleanup } = createTempStackDir("running-stack");
        try {
            const stack = new InstrumentedStack(makeMockServer(tmpDir), "running-stack");
            stack.setStackStatus(RUNNING);

            await stack.updateHeadless(false, false);

            expect(stack.commands.map((c) => c.args)).toEqual([
                ["pull"],
                ["up", "-d", "--remove-orphans"],
            ]);
            expect(stack.updateDataCalls).toBe(1);
            expect(stack.updateImageInfosCalls).toBe(1);
        } finally {
            cleanup();
        }
    });

    test("pull failure aborts before up, image refresh, or prune across all paths", async () => {
        const { tmpDir, cleanup } = createTempStackDir("pull-fail");
        try {
            const manualStack = new InstrumentedStack(makeMockServer(tmpDir), "pull-fail");
            manualStack.behavior = { failOnMatch: "pull" };
            await expect(manualStack.updateService(fakeSocket, "app", true, false)).rejects.toThrow(
                /Failed to pull/,
            );
            expect(manualStack.commands.map((c) => c.args)).toEqual([["pull", "app"]]);
            expect(manualStack.updateImageInfosCalls).toBe(0);

            const autoStack = new InstrumentedStack(makeMockServer(tmpDir), "pull-fail");
            autoStack.setServiceState("app", "running");
            autoStack.behavior = { failOnMatch: "pull" };
            expect(await autoStack.autoUpdateService("app")).toBe(false);
            expect(autoStack.commands.map((c) => c.args)).toEqual([["pull", "app"]]);
        } finally {
            cleanup();
        }
    });

    test("up failure aborts before image refresh or prune across all paths", async () => {
        const { tmpDir, cleanup } = createTempStackDir("up-fail");
        try {
            const headlessStack = new InstrumentedStack(makeMockServer(tmpDir), "up-fail");
            headlessStack.behavior = { failOnMatch: "up -d" };
            await expect(headlessStack.updateServiceHeadless("app", true, false)).rejects.toThrow(
                /Failed to restart/,
            );
            expect(headlessStack.commands.map((c) => c.args)).toEqual([
                ["pull", "app"],
                ["up", "-d", "--remove-orphans", "app"],
            ]);
            expect(headlessStack.updateImageInfosCalls).toBe(0);

            const autoStack = new InstrumentedStack(makeMockServer(tmpDir), "up-fail");
            autoStack.setServiceState("app", "running");
            autoStack.behavior = { failOnMatch: "up -d" };
            expect(await autoStack.autoUpdateService("app")).toBe(false);
            expect(autoStack.commands.map((c) => c.args)).toEqual([
                ["pull", "app"],
                ["up", "-d", "--no-deps", "app"],
            ]);
        } finally {
            cleanup();
        }
    });

    test("autoUpdateService skips stopped services without running pull or up", async () => {
        const { tmpDir, cleanup } = createTempStackDir("auto-stopped");
        try {
            const stack = new InstrumentedStack(makeMockServer(tmpDir), "auto-stopped");
            stack.setServiceState("app", "exited");
            expect(await stack.autoUpdateService("app")).toBe(false);
            expect(stack.commands).toHaveLength(0);
        } finally {
            cleanup();
        }
    });

    test("rejects unsafe service names across manual, headless, and auto-update paths", async () => {
        const { tmpDir, cleanup } = createTempStackDir("unsafe-svc");
        try {
            const stack = new InstrumentedStack(makeMockServer(tmpDir), "unsafe-svc");
            await expect(
                stack.updateService(fakeSocket, "--privileged", false, false),
            ).rejects.toBeInstanceOf(ValidationError);
            await expect(
                stack.updateServiceHeadless("app;rm", false, false),
            ).rejects.toBeInstanceOf(ValidationError);
            // autoUpdateService catches errors and returns false without executing anything
            expect(await stack.autoUpdateService("--privileged")).toBe(false);
            expect(stack.commands).toHaveLength(0);
        } finally {
            cleanup();
        }
    });
});

describe("Stack update cycle — concurrency & per-stack locking", () => {
    test("concurrent autoUpdateService and manual updateService on the same stack never overlap", async () => {
        const { tmpDir, cleanup } = createTempStackDir("race-homeassistant");
        try {
            const autoStack = new InstrumentedStack(makeMockServer(tmpDir), "race-homeassistant");
            const manualStack = new InstrumentedStack(makeMockServer(tmpDir), "race-homeassistant");
            autoStack.setServiceState("app", "running");
            autoStack.behavior = { delayMs: 25 };
            manualStack.behavior = { delayMs: 25 };

            const [autoOk, manualCode] = await Promise.all([
                autoStack.autoUpdateService("app"),
                manualStack.updateService(fakeSocket, "app", false, false),
            ]);

            expect(autoOk).toBe(true);
            expect(manualCode).toBe(0);

            // Auto-update acquired lock first; its entire pull+up must finish before manual pull starts
            const autoEnd = Math.max(...autoStack.commands.map((c) => c.finishedAt));
            const manualStart = Math.min(...manualStack.commands.map((c) => c.startedAt));
            expect(autoEnd).toBeLessThanOrEqual(manualStart);
        } finally {
            cleanup();
        }
    });

    test("concurrent manual updateService and headless updateServiceHeadless on the same stack are serialized", async () => {
        const { tmpDir, cleanup } = createTempStackDir("race-manual-api");
        try {
            const s1 = new InstrumentedStack(makeMockServer(tmpDir), "race-manual-api");
            const s2 = new InstrumentedStack(makeMockServer(tmpDir), "race-manual-api");
            s1.behavior = { delayMs: 20 };
            s2.behavior = { delayMs: 20 };

            await Promise.all([
                s1.updateService(fakeSocket, "app", false, false),
                s2.updateServiceHeadless("app", false, false),
            ]);

            const s1End = Math.max(...s1.commands.map((c) => c.finishedAt));
            const s2Start = Math.min(...s2.commands.map((c) => c.startedAt));
            expect(s1End).toBeLessThanOrEqual(s2Start);
        } finally {
            cleanup();
        }
    });

    test("failed update releases stack lock so subsequent updates succeed", async () => {
        const { tmpDir, cleanup } = createTempStackDir("lock-release-err");
        try {
            const failingStack = new InstrumentedStack(makeMockServer(tmpDir), "lock-release-err");
            const nextStack = new InstrumentedStack(makeMockServer(tmpDir), "lock-release-err");
            failingStack.behavior = { delayMs: 20, failOnMatch: "pull" };
            nextStack.behavior = { delayMs: 10 };

            const p1 = failingStack.updateServiceHeadless("app", false, false);
            const p2 = nextStack.updateServiceHeadless("app", false, false);

            await expect(p1).rejects.toThrow(/Failed to pull/);
            const res2 = await p2;
            expect(res2.exitCode).toBe(0);
            expect(nextStack.commands.map((c) => c.args)).toEqual([
                ["pull", "app"],
                ["up", "-d", "--remove-orphans", "app"],
            ]);
        } finally {
            cleanup();
        }
    });

    test("updates on different stacks run concurrently without blocking each other", async () => {
        const { tmpDir: tmpA, cleanup: cleanupA } = createTempStackDir("stack-a");
        const { tmpDir: tmpB, cleanup: cleanupB } = createTempStackDir("stack-b");
        try {
            const stackA = new InstrumentedStack(makeMockServer(tmpA), "stack-a");
            const stackB = new InstrumentedStack(makeMockServer(tmpB), "stack-b");
            stackA.behavior = { delayMs: 40 };
            stackB.behavior = { delayMs: 40 };

            const startedAt = Date.now();
            await Promise.all([
                stackA.updateServiceHeadless("app", false, false),
                stackB.updateServiceHeadless("app", false, false),
            ]);
            const elapsed = Date.now() - startedAt;

            // Each stack takes ~80ms (2 commands x 40ms); serialized would be >= 160ms
            expect(elapsed).toBeLessThan(150);
        } finally {
            cleanupA();
            cleanupB();
        }
    });
});
