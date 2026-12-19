import { test as setup, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
    AUTH_STATE_PATH,
    E2E_ADMIN_PASS,
    E2E_ADMIN_USER,
    getSharedServerState,
} from "./helpers/server";

setup("authenticate admin user and save storageState", async ({ page }) => {
    const { baseUrl } = getSharedServerState();

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#setup-user, #login-pass, .dashboard-home", { timeout: 15_000 });

    if (page.url().includes("/setup") || (await page.locator("#setup-user").isVisible())) {
        await page.locator("#setup-user").fill(E2E_ADMIN_USER);
        await page.locator("#setup-pass").fill(E2E_ADMIN_PASS);
        await page.locator("#setup-repeat").fill(E2E_ADMIN_PASS);
        await page.locator("button[type='submit']").click();
        await page.waitForURL((u) => !u.pathname.includes("/setup"), { timeout: 15_000 });
    } else if (await page.locator("#login-pass").isVisible()) {
        await page.locator("#login-user").fill(E2E_ADMIN_USER);
        await page.locator("#login-pass").fill(E2E_ADMIN_PASS);
        await page.locator("button[type='submit']").click();
    }

    await expect(page.locator("header").first()).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(
            async () => {
                return await page.evaluate(() => localStorage.getItem("token"));
            },
            { timeout: 10_000 },
        )
        .toBeTruthy();

    fs.mkdirSync(path.dirname(AUTH_STATE_PATH), { recursive: true });
    await page.context().storageState({ path: AUTH_STATE_PATH });
});
