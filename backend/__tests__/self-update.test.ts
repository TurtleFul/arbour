import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "./helpers";
import { closeDb, getDb, initDb } from "../db/index";
import {
    backupSqliteDatabase,
    buildComposeArgs,
    buildHelperContainerName,
    buildRollbackTag,
    consumeSelfUpdateResult,
    detectSelfContainer,
    executeSelfUpdateHelper,
    extractContainerIdCandidates,
    launchSelfUpdate,
    restoreSqliteDatabase,
    validateSelfUpdateSupport,
} from "../self-update";
import type { DockerCli, SelfContainerInfo, SelfUpdateHelperConfig } from "../self-update";
import type { ExecResult } from "../spawn";
import { Stack } from "../stack";
import { ValidationError } from "../util-server";
import type { ArbourServer } from "../arbour-server";

function ok(stdout = "", stderr = ""): ExecResult {
    return { exitCode: 0, stdout, stderr };
}

function fail(stderr = "error", exitCode = 1): ExecResult {
    return { exitCode, stdout: "", stderr };
}

/**
 * Wrap a mock DockerCli so it enforces real Bun.spawn/posix_spawn invariants
 * (e.g. throwing ENOENT if `options.cwd` does not exist on disk).
 */
function strictMockDocker(
    handler: (args: string[], options?: { cwd?: string }) => Promise<ExecResult>,
): DockerCli {
    return {
        exec: async (args, options) => {
            if (options?.cwd && !fs.existsSync(options.cwd)) {
                throw new Error(
                    `ENOENT: no such file or directory, posix_spawn 'docker' (cwd=${options.cwd})`,
                );
            }
            return await handler(args, options);
        },
    };
}

const SAMPLE_SELF: SelfContainerInfo = {
    containerId: "a".repeat(64),
    imageId: "sha256:oldimage111",
    imageRef: "ghcr.io/turtleful/arbour:latest",
    project: "arbour-prod",
    service: "arbour",
    workingDir: "/opt/arbour",
    configFiles: ["/opt/arbour/compose.yaml"],
    dataMount: { type: "bind", source: "/opt/arbour/data" },
};

describe("Self-update detection & preflight validation", () => {
    test("extractContainerIdCandidates parses mountinfo, cgroup, and hex hostname", () => {
        const id1 = "a".repeat(64);
        const id2 = "b".repeat(64);
        const ids = extractContainerIdCandidates({
            mountinfo: `123 456 8:1 /var/lib/docker/containers/${id1}/resolv.conf /etc/resolv.conf rw`,
            cgroup: `0::/docker/${id2}`,
            hostname: "1234567890ab",
        });
        expect(ids).toEqual([id1, id2, "1234567890ab"]);

        const nonContainer = extractContainerIdCandidates({
            mountinfo: "",
            cgroup: "",
            hostname: "macbook-pro.local",
        });
        expect(nonContainer).toEqual([]);
    });

    test("detectSelfContainer extracts compose labels and /app/data mount", async () => {
        const mockDocker: DockerCli = {
            exec: async (args) => {
                if (args[0] === "inspect") {
                    return ok(
                        JSON.stringify([
                            {
                                Id: "c".repeat(64),
                                Image: "sha256:current123",
                                Config: {
                                    Image: "ghcr.io/turtleful/arbour:latest",
                                    Labels: {
                                        "com.docker.compose.project": "my-arbour",
                                        "com.docker.compose.service": "arbour",
                                        "com.docker.compose.project.working_dir": "/srv/arbour",
                                        "com.docker.compose.project.config_files":
                                            "/srv/arbour/compose.yaml, /srv/arbour/override.yaml",
                                    },
                                },
                                Mounts: [
                                    {
                                        Type: "volume",
                                        Name: "arbour_data",
                                        Destination: "/app/data",
                                    },
                                ],
                            },
                        ]),
                    );
                }
                return fail();
            },
        };

        const info = await detectSelfContainer(mockDocker, ["c".repeat(64)]);
        expect(info).toEqual({
            containerId: "c".repeat(64),
            imageId: "sha256:current123",
            imageRef: "ghcr.io/turtleful/arbour:latest",
            project: "my-arbour",
            service: "arbour",
            workingDir: "/srv/arbour",
            configFiles: ["/srv/arbour/compose.yaml", "/srv/arbour/override.yaml"],
            dataMount: { type: "volume", source: "arbour_data" },
        });
        expect(validateSelfUpdateSupport(info)).toEqual({ supported: true });
    });

    test("validateSelfUpdateSupport rejects bare-metal and non-compose containers", () => {
        expect(validateSelfUpdateSupport(null).supported).toBe(false);
        expect(
            validateSelfUpdateSupport({ ...SAMPLE_SELF, project: "", service: "" }).supported,
        ).toBe(false);
        expect(validateSelfUpdateSupport({ ...SAMPLE_SELF, configFiles: [] }).supported).toBe(
            false,
        );
    });

    test("Stack hides Arbour's own compose project from stack listing and rejects direct getStack", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-self-hide-"));
        try {
            for (const name of ["my-arbour", "other-app"]) {
                const dir = path.join(tmpDir, name);
                fs.mkdirSync(dir);
                fs.writeFileSync(
                    path.join(dir, "compose.yaml"),
                    "services:\n  app:\n    image: alpine:latest\n",
                );
            }

            const mockServer = { stacksDir: tmpDir } as unknown as ArbourServer;
            Stack.setSelfProjectName("my-arbour");
            expect(Stack.isSelfStack("my-arbour")).toBe(true);
            expect(Stack.isSelfStack("other-app")).toBe(false);

            await expect(Stack.getStack(mockServer, "my-arbour")).rejects.toBeInstanceOf(
                ValidationError,
            );

            const list = await Stack.getStackList(mockServer, false);
            expect(list.has("my-arbour")).toBe(false);
            expect(list.has("other-app")).toBe(true);
        } finally {
            Stack.setSelfProjectName(null);
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe("SQLite backup and restore", () => {
    let tmpDir: string;

    beforeEach(() => {
        const db = initDb(":memory:");
        runMigrations(db.$client);
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-db-bak-"));
    });

    afterEach(() => {
        closeDb();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test("backupSqliteDatabase creates valid VACUUM INTO snapshot and restoreSqliteDatabase restores it", () => {
        const raw = getDb().$client;
        raw.exec(
            "INSERT INTO setting (key, value, type) VALUES ('bakTest', '\"original\"', 'test')",
        );

        const backupPath = backupSqliteDatabase(tmpDir);
        expect(backupPath).toBeTruthy();
        expect(fs.existsSync(backupPath!)).toBe(true);

        // Simulate corrupted/migrated DB + sidecar WAL files
        const dbPath = path.join(tmpDir, "arbour.db");
        fs.writeFileSync(dbPath, "corrupted-after-bad-migration");
        fs.writeFileSync(`${dbPath}-wal`, "stale-wal");
        fs.writeFileSync(`${dbPath}-shm`, "stale-shm");

        expect(restoreSqliteDatabase(tmpDir, backupPath)).toBe(true);
        expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
        expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
        expect(fs.readFileSync(dbPath)).toEqual(fs.readFileSync(backupPath!));
    });
});

describe("launchSelfUpdate", () => {
    test("returns up_to_date without spawning helper when pulled image matches current image", async () => {
        const calls: string[][] = [];
        const mockDocker = strictMockDocker(async (args) => {
            calls.push(args);
            if (args[0] === "image" && args[1] === "inspect") {
                return ok(`${SAMPLE_SELF.imageId}\n`);
            }
            return ok();
        });

        const res = await launchSelfUpdate({
            selfInfo: SAMPLE_SELF,
            dataDir: os.tmpdir(),
            trigger: "manual",
            docker: mockDocker,
            skipBackup: true,
        });

        expect(res.status).toBe("up_to_date");
        expect(calls.some((c) => c[0] === "run")).toBe(false);
        expect(calls.some((c) => c[0] === "tag")).toBe(false);
    });

    test("pins rollback tag and launches detached --rm helper using own known-good image", async () => {
        const calls: string[][] = [];
        const cwds: Array<string | undefined> = [];
        const mockDocker = strictMockDocker(async (args, opts) => {
            calls.push(args);
            cwds.push(opts?.cwd);
            if (args[0] === "image" && args[1] === "inspect") {
                return ok("sha256:newimage222\n");
            }
            if (args[0] === "run") {
                return ok("helper-container-123\n");
            }
            return ok();
        });

        const res = await launchSelfUpdate({
            selfInfo: SAMPLE_SELF,
            dataDir: os.tmpdir(),
            trigger: "scheduled",
            toImageDigest: "sha256:remotedigest",
            docker: mockDocker,
            skipBackup: true,
        });

        expect(res.status).toBe("handed_off");
        expect(res.helperContainerId).toBe("helper-container-123");

        // Pull must use `docker pull <imageRef>` without a host cwd (which may not exist in-container)
        expect(calls[0]).toEqual(["pull", SAMPLE_SELF.imageRef]);
        expect(cwds.every((c) => c === undefined)).toBe(true);

        const rollbackTag = buildRollbackTag(SAMPLE_SELF.project, SAMPLE_SELF.service);
        expect(calls).toContainEqual(["tag", SAMPLE_SELF.imageId, rollbackTag]);

        const runCall = calls.find((c) => c[0] === "run")!;
        expect(runCall).toContain("-d");
        expect(runCall).toContain("--rm");
        expect(runCall).toContain(buildHelperContainerName(SAMPLE_SELF.project));
        expect(runCall).toContain("/var/run/docker.sock:/var/run/docker.sock");
        expect(runCall).toContain(`${SAMPLE_SELF.workingDir}:${SAMPLE_SELF.workingDir}`);
        expect(runCall).toContain("/opt/arbour/data:/app/data");
        expect(runCall).toContain(SAMPLE_SELF.imageId);
        expect(runCall).toContain("--self-update-helper");
    });

    test("cleans up rollback tag if docker run fails (leaving Arbour untouched)", async () => {
        const calls: string[][] = [];
        const mockDocker = strictMockDocker(async (args) => {
            calls.push(args);
            if (args[0] === "image" && args[1] === "inspect") {
                return ok("sha256:newimage222\n");
            }
            if (args[0] === "run") {
                return fail("Conflict. Container name already in use");
            }
            return ok();
        });

        await expect(
            launchSelfUpdate({
                selfInfo: SAMPLE_SELF,
                dataDir: os.tmpdir(),
                trigger: "manual",
                docker: mockDocker,
                skipBackup: true,
            }),
        ).rejects.toThrow(/Failed to launch self-update helper/);

        const rollbackTag = buildRollbackTag(SAMPLE_SELF.project, SAMPLE_SELF.service);
        expect(calls).toContainEqual(["rmi", rollbackTag]);
    });
});

describe("executeSelfUpdateHelper state machine", () => {
    const noSleep = async () => {};

    function makeConfig(tmpDir: string): SelfUpdateHelperConfig {
        return {
            project: "arbour-prod",
            service: "arbour",
            workingDir: "/opt/arbour",
            configFiles: ["/opt/arbour/compose.yaml"],
            imageRef: "ghcr.io/turtleful/arbour:latest",
            fromImageId: "sha256:v1",
            toImageId: "sha256:v2",
            toImageDigest: "sha256:v2digest",
            rollbackTag: "arbour-rollback:arbour-prod-arbour",
            trigger: "immediate",
            dataDir: tmpDir,
            dbBackupPath: path.join(tmpDir, "arbour.db.pre-update.bak"),
            resultPath: path.join(tmpDir, "self-update-result.json"),
            healthTimeoutMs: 100,
            rollbackHealthTimeoutMs: 100,
            pollIntervalMs: 1,
            healthcheckCmd: ["/app/arbour", "--healthcheck"],
        };
    }

    test("happy path: up -d -> healthcheck passes -> writes succeeded & cleans up backup/tag", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-helper-ok-"));
        try {
            const cfg = makeConfig(tmpDir);
            fs.writeFileSync(cfg.dbBackupPath!, "backup-bytes");

            const calls: string[][] = [];
            const mockDocker: DockerCli = {
                exec: async (args) => {
                    calls.push(args);
                    if (args.includes("ps") && args.includes("-q")) {
                        return ok("new-cid-1\n");
                    }
                    if (args[0] === "inspect") {
                        return ok(
                            JSON.stringify([
                                { State: { Status: "running", Health: { Status: "starting" } } },
                            ]),
                        );
                    }
                    if (args[0] === "exec") {
                        return ok(); // --healthcheck passed
                    }
                    return ok();
                },
            };

            const result = await executeSelfUpdateHelper(cfg, {
                docker: mockDocker,
                sleepFn: noSleep,
            });

            expect(result.status).toBe("succeeded");
            expect(fs.existsSync(cfg.dbBackupPath!)).toBe(false);
            expect(calls).toContainEqual(["rmi", cfg.rollbackTag]);

            const consumed = consumeSelfUpdateResult(tmpDir);
            expect(consumed?.status).toBe("succeeded");
            expect(consumed?.toImageId).toBe("sha256:v2");
            expect(consumeSelfUpdateResult(tmpDir)).toBeNull();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test("crash/exited container triggers automatic rollback, restores DB, and verifies v1 health", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-helper-crash-"));
        try {
            const cfg = makeConfig(tmpDir);
            fs.writeFileSync(path.join(tmpDir, "arbour.db"), "corrupted-v2-db");
            fs.writeFileSync(cfg.dbBackupPath!, "clean-v1-db");

            let rolledBack = false;
            const calls: string[][] = [];
            const mockDocker: DockerCli = {
                exec: async (args) => {
                    calls.push(args);
                    if (args.includes("--pull") && args.includes("never")) {
                        rolledBack = true;
                        return ok();
                    }
                    if (args.includes("ps") && args.includes("-q")) {
                        return ok(rolledBack ? "v1-cid\n" : "v2-cid\n");
                    }
                    if (args[0] === "inspect") {
                        return ok(
                            JSON.stringify([
                                rolledBack
                                    ? {
                                          State: {
                                              Status: "running",
                                              Health: { Status: "healthy" },
                                          },
                                      }
                                    : { State: { Status: "exited" }, RestartCount: 1 },
                            ]),
                        );
                    }
                    return ok();
                },
            };

            const result = await executeSelfUpdateHelper(cfg, {
                docker: mockDocker,
                sleepFn: noSleep,
            });

            expect(result.status).toBe("rolled_back");
            expect(result.reason).toContain("exited");
            expect(fs.readFileSync(path.join(tmpDir, "arbour.db"), "utf-8")).toBe("clean-v1-db");
            expect(calls).toContainEqual(["tag", cfg.rollbackTag, cfg.imageRef]);
            expect(calls).toContainEqual(
                buildComposeArgs(cfg.project, cfg.configFiles, [
                    "up",
                    "-d",
                    "--no-deps",
                    "--force-recreate",
                    "--pull",
                    "never",
                    cfg.service,
                ]),
            );
            expect(calls).toContainEqual(["rmi", cfg.rollbackTag]);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test("healthcheck timeout triggers automatic rollback", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-helper-timeout-"));
        try {
            const cfg = makeConfig(tmpDir);
            cfg.healthTimeoutMs = 30;
            cfg.pollIntervalMs = 5;

            let rolledBack = false;
            const mockDocker: DockerCli = {
                exec: async (args) => {
                    if (args.includes("--pull") && args.includes("never")) {
                        rolledBack = true;
                        return ok();
                    }
                    if (args.includes("ps") && args.includes("-q")) {
                        return ok("cid-1\n");
                    }
                    if (args[0] === "inspect") {
                        return ok(
                            JSON.stringify([
                                {
                                    State: {
                                        Status: "running",
                                        Health: { Status: rolledBack ? "healthy" : "starting" },
                                    },
                                },
                            ]),
                        );
                    }
                    if (args[0] === "exec") {
                        return rolledBack ? ok() : fail("not ready");
                    }
                    return ok();
                },
            };

            const result = await executeSelfUpdateHelper(cfg, { docker: mockDocker });
            expect(result.status).toBe("rolled_back");
            expect(result.reason).toContain("timed out");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test("compose up failure immediately triggers rollback", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-helper-upfail-"));
        try {
            const cfg = makeConfig(tmpDir);
            let rolledBack = false;
            const mockDocker: DockerCli = {
                exec: async (args) => {
                    if (args.includes("up") && !args.includes("--pull")) {
                        return fail("port 5001 already allocated");
                    }
                    if (args.includes("--pull") && args.includes("never")) {
                        rolledBack = true;
                        return ok();
                    }
                    if (args.includes("ps") && args.includes("-q")) {
                        return ok("v1-cid\n");
                    }
                    if (args[0] === "inspect") {
                        return ok(
                            JSON.stringify([
                                { State: { Status: "running", Health: { Status: "healthy" } } },
                            ]),
                        );
                    }
                    return ok();
                },
            };

            const result = await executeSelfUpdateHelper(cfg, {
                docker: mockDocker,
                sleepFn: noSleep,
            });
            expect(rolledBack).toBe(true);
            expect(result.status).toBe("rolled_back");
            expect(result.reason).toContain("docker compose up failed");
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
