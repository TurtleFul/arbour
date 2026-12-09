import { defineConfig, devices } from "@playwright/test";
import { AUTH_STATE_PATH } from "./e2e/helpers/server";

const isCI = !!process.env.CI;

export default defineConfig({
    testDir: "./e2e",
    globalSetup: "./e2e/global-setup.ts",
    timeout: 60_000,
    expect: {
        timeout: 10_000,
    },
    fullyParallel: false,
    forbidOnly: isCI,
    retries: isCI ? 2 : 0,
    workers: 1,
    reporter: isCI
        ? [[ "github" ], [ "html", { open: "never" }]]
        : [[ "list" ], [ "html", { open: "never" }]],
    use: {
        viewport: {
            width: 1280,
            height: 800,
        },
        trace: "on-first-retry",
        screenshot: "only-on-failure",
    },
    projects: [
        {
            name: "setup",
            testMatch: /auth\.setup\.ts/,
            use: { ...devices["Desktop Chrome"] },
        },
        {
            name: "chromium",
            testMatch: /.*\.pw\.ts/,
            testIgnore: /auth\.pw\.ts/,
            dependencies: [ "setup" ],
            use: {
                ...devices["Desktop Chrome"],
                storageState: AUTH_STATE_PATH,
            },
        },
        {
            name: "chromium-unauth",
            testMatch: /auth\.pw\.ts/,
            use: { ...devices["Desktop Chrome"] },
        },
    ],
});
