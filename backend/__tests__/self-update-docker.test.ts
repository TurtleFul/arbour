import { describe, test, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec } from "../spawn";
import {
    buildComposeArgs,
    buildRollbackTag,
    consumeSelfUpdateResult,
    executeSelfUpdateHelper,
    launchSelfUpdate,
} from "../self-update";
import type { SelfUpdateHelperConfig } from "../self-update";

async function isDockerAvailable(): Promise<boolean> {
    const res = await exec("docker", ["info"], { timeoutMs: 5_000 });
    return res.exitCode === 0;
}

async function buildSimImage(
    buildDir: string,
    tag: string,
    dockerfileContent: string,
): Promise<string> {
    const dfPath = path.join(buildDir, `Dockerfile.${tag.replace(/[^a-z0-9]/gi, "_")}`);
    fs.writeFileSync(dfPath, dockerfileContent);
    const buildRes = await exec("docker", ["build", "-q", "-f", dfPath, "-t", tag, buildDir], {
        timeoutMs: 60_000,
    });
    if (buildRes.exitCode !== 0) {
        throw new Error(`Failed to build sim image ${tag}: ${buildRes.stderr || buildRes.stdout}`);
    }
    const idRes = await exec("docker", ["image", "inspect", tag, "--format", "{{.Id}}"], {
        timeoutMs: 10_000,
    });
    return idRes.stdout.trim();
}

describe("Self-update real-Docker end-to-end rollback verification", () => {
    test(
        "launchSelfUpdate runs real docker pull even when host workingDir does not exist in-container",
        async () => {
            if (!(await isDockerAvailable())) {
                return;
            }

            // Ensure busybox:stable is present and read its real local image ID
            const pullSeed = await exec("docker", ["pull", "busybox:stable"], {
                timeoutMs: 60_000,
            });
            expect(pullSeed.exitCode).toBe(0);
            const idRes = await exec(
                "docker",
                ["image", "inspect", "busybox:stable", "--format", "{{.Id}}"],
                { timeoutMs: 10_000 },
            );
            const imageId = idRes.stdout.trim();
            expect(imageId).toMatch(/^sha256:/);

            // workingDir intentionally points to a host path that does NOT exist locally,
            // mirroring the real Arbour container where the host compose dir is not mounted.
            const res = await launchSelfUpdate({
                selfInfo: {
                    containerId: "a".repeat(64),
                    imageId,
                    imageRef: "busybox:stable",
                    project: "arbour-real-pull-test",
                    service: "arbour",
                    workingDir: "/nonexistent-host-path-not-in-container",
                    configFiles: ["/nonexistent-host-path-not-in-container/compose.yaml"],
                    dataMount: null,
                },
                dataDir: os.tmpdir(),
                trigger: "manual",
                skipBackup: true,
            });

            expect(res.status).toBe("up_to_date");
            expect(res.toImageId).toBe(imageId);
        },
        { timeout: 60_000 },
    );

    test(
        "upgrades healthy v2, rolls back crashing v2 with DB restore, and rolls back unhealthy v2",
        async () => {
            if (!(await isDockerAvailable())) {
                return;
            }

            const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const project = `arbour-su-test-${suffix}`;
            const liveImageRef = `arbour-su-sim-${suffix}:latest`;
            const v1Tag = `arbour-su-sim-${suffix}:v1-good`;
            const v2GoodTag = `arbour-su-sim-${suffix}:v2-good`;
            const v2CrashTag = `arbour-su-sim-${suffix}:v2-crash`;
            const v2UnhealthyTag = `arbour-su-sim-${suffix}:v2-unhealthy`;
            const rollbackTag = buildRollbackTag(project, "arbour");

            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-su-docker-"));
            const dataDir = path.join(tmpDir, "data");
            fs.mkdirSync(dataDir, { recursive: true });
            const composeFile = path.join(tmpDir, "compose.yaml");
            fs.writeFileSync(
                composeFile,
                `services:
  arbour:
    image: ${liveImageRef}
    restart: "no"
`,
            );

            try {
                // Build lightweight busybox-based simulation images
                const v1Id = await buildSimImage(
                    tmpDir,
                    v1Tag,
                    `FROM busybox:stable
RUN printf '#!/bin/sh\\nexit 0\\n' > /healthcheck.sh && chmod +x /healthcheck.sh
CMD ["sh", "-c", "echo v1-running; sleep 300"]
`,
                );
                const v2GoodId = await buildSimImage(
                    tmpDir,
                    v2GoodTag,
                    `FROM busybox:stable
RUN printf '#!/bin/sh\\nexit 0\\n' > /healthcheck.sh && chmod +x /healthcheck.sh
CMD ["sh", "-c", "echo v2-good-running; sleep 300"]
`,
                );
                const v2CrashId = await buildSimImage(
                    tmpDir,
                    v2CrashTag,
                    `FROM busybox:stable
RUN printf '#!/bin/sh\\nexit 1\\n' > /healthcheck.sh && chmod +x /healthcheck.sh
CMD ["sh", "-c", "echo v2-crashing; exit 1"]
`,
                );
                const v2UnhealthyId = await buildSimImage(
                    tmpDir,
                    v2UnhealthyTag,
                    `FROM busybox:stable
RUN printf '#!/bin/sh\\nexit 1\\n' > /healthcheck.sh && chmod +x /healthcheck.sh
CMD ["sh", "-c", "echo v2-unhealthy; sleep 300"]
`,
                );

                const getRunningImageId = async () => {
                    const ps = await exec(
                        "docker",
                        buildComposeArgs(project, [composeFile], ["ps", "-q", "arbour"]),
                        { cwd: tmpDir },
                    );
                    const cid = ps.stdout.trim();
                    if (!cid) {
                        return "";
                    }
                    const insp = await exec("docker", ["inspect", cid, "--format", "{{.Image}}"]);
                    return insp.stdout.trim();
                };

                const makeHelperConfig = (
                    fromId: string,
                    toId: string,
                    healthTimeoutMs = 15_000,
                ): SelfUpdateHelperConfig => ({
                    project,
                    service: "arbour",
                    workingDir: tmpDir,
                    configFiles: [composeFile],
                    imageRef: liveImageRef,
                    fromImageId: fromId,
                    toImageId: toId,
                    rollbackTag,
                    trigger: "manual",
                    dataDir,
                    dbBackupPath: path.join(dataDir, "arbour.db.pre-update.bak"),
                    resultPath: path.join(dataDir, "self-update-result.json"),
                    healthTimeoutMs,
                    rollbackHealthTimeoutMs: 15_000,
                    pollIntervalMs: 300,
                    healthcheckCmd: ["/healthcheck.sh"],
                });

                // Start initial v1-good container
                await exec("docker", ["tag", v1Tag, liveImageRef]);
                const initUp = await exec(
                    "docker",
                    buildComposeArgs(
                        project,
                        [composeFile],
                        ["up", "-d", "--pull", "never", "arbour"],
                    ),
                    { cwd: tmpDir },
                );
                expect(initUp.exitCode).toBe(0);
                expect(await getRunningImageId()).toBe(v1Id);

                // Scenario 1: v1-good -> v2-good succeeds
                await exec("docker", ["tag", v1Id, rollbackTag]);
                await exec("docker", ["tag", v2GoodTag, liveImageRef]);
                fs.writeFileSync(path.join(dataDir, "arbour.db"), "db-v1");
                fs.writeFileSync(path.join(dataDir, "arbour.db.pre-update.bak"), "db-v1");

                const resGood = await executeSelfUpdateHelper(makeHelperConfig(v1Id, v2GoodId));
                expect(resGood.status).toBe("succeeded");
                expect(await getRunningImageId()).toBe(v2GoodId);
                expect(consumeSelfUpdateResult(dataDir)?.status).toBe("succeeded");
                expect(fs.existsSync(path.join(dataDir, "arbour.db.pre-update.bak"))).toBe(false);

                // Scenario 2: v2-good -> v2-crash automatically rolls back to v2-good & restores DB
                await exec("docker", ["tag", v2GoodId, rollbackTag]);
                await exec("docker", ["tag", v2CrashTag, liveImageRef]);
                fs.writeFileSync(path.join(dataDir, "arbour.db"), "db-corrupted-by-bad-v2");
                fs.writeFileSync(path.join(dataDir, "arbour.db.pre-update.bak"), "db-clean-v2good");

                const resCrash = await executeSelfUpdateHelper(
                    makeHelperConfig(v2GoodId, v2CrashId),
                );
                expect(resCrash.status).toBe("rolled_back");
                expect(await getRunningImageId()).toBe(v2GoodId);
                expect(fs.readFileSync(path.join(dataDir, "arbour.db"), "utf-8")).toBe(
                    "db-clean-v2good",
                );
                expect(consumeSelfUpdateResult(dataDir)?.status).toBe("rolled_back");

                // Scenario 3: v2-good -> v2-unhealthy times out and automatically rolls back to v2-good
                await exec("docker", ["tag", v2GoodId, rollbackTag]);
                await exec("docker", ["tag", v2UnhealthyTag, liveImageRef]);
                fs.writeFileSync(path.join(dataDir, "arbour.db"), "db-unhealthy");
                fs.writeFileSync(path.join(dataDir, "arbour.db.pre-update.bak"), "db-good-pre-3");

                const resUnhealthy = await executeSelfUpdateHelper(
                    makeHelperConfig(v2GoodId, v2UnhealthyId, 2_500),
                );
                expect(resUnhealthy.status).toBe("rolled_back");
                expect(resUnhealthy.reason).toContain("timed out");
                expect(await getRunningImageId()).toBe(v2GoodId);
                expect(fs.readFileSync(path.join(dataDir, "arbour.db"), "utf-8")).toBe(
                    "db-good-pre-3",
                );
            } finally {
                await exec(
                    "docker",
                    buildComposeArgs(project, [composeFile], ["down", "--remove-orphans"]),
                    { cwd: tmpDir, timeoutMs: 30_000 },
                ).catch(() => {});
                await exec(
                    "docker",
                    [
                        "rmi",
                        "-f",
                        liveImageRef,
                        v1Tag,
                        v2GoodTag,
                        v2CrashTag,
                        v2UnhealthyTag,
                        rollbackTag,
                    ],
                    { timeoutMs: 30_000 },
                ).catch(() => {});
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        },
        { timeout: 120_000 },
    );
});
