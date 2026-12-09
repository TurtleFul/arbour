import { test as base, expect } from "@playwright/test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    cleanupComposeProject,
    getSharedServerState,
    isDockerAvailable,
} from "./helpers/server";

type ArbourFixtures = {
    baseUrl: string;
    stacksDir: string;
    uniqueStackName: (prefix?: string) => string;
    registerCleanupProject: (projectName: string, cwd?: string) => void;
    requireDocker: () => void;
};

export const test = base.extend<ArbourFixtures>({
    // eslint-disable-next-line no-empty-pattern
    baseUrl: async ({}, use) => {
        const state = getSharedServerState();
        await use(state.baseUrl);
    },

    // eslint-disable-next-line no-empty-pattern
    stacksDir: async ({}, use) => {
        const state = getSharedServerState();
        await use(state.stacksDir);
    },

    registerCleanupProject: async ({ stacksDir }, use) => {
        const projects: Array<{ name: string; cwd?: string }> = [];
        await use((projectName: string, cwd?: string) => {
            projects.push({
                name: projectName,
                cwd,
            });
        });

        for (const p of projects) {
            const targetDir = p.cwd ?? (stacksDir ? path.join(stacksDir, p.name) : undefined);
            cleanupComposeProject(p.name, targetDir);
            if (stacksDir) {
                const managedDir = path.join(stacksDir, p.name);
                if (fs.existsSync(managedDir)) {
                    fs.rmSync(managedDir, {
                        recursive: true,
                        force: true,
                    });
                }
            }
        }
    },

    uniqueStackName: async ({ registerCleanupProject }, use) => {
        await use((prefix = "stack") => {
            const suffix = crypto.randomBytes(4).toString("hex");
            const name = `e2e-${prefix}-${suffix}`.toLowerCase();
            registerCleanupProject(name);
            return name;
        });
    },

    // eslint-disable-next-line no-empty-pattern
    requireDocker: async ({}, use, testInfo) => {
        await use(() => {
            if (!isDockerAvailable()) {
                if (process.env.CI) {
                    throw new Error("Docker / docker compose is required in CI for this E2E test");
                }
                testInfo.skip(true, "Docker daemon or docker compose is not available locally");
            }
        });
    },
});

export { expect };
