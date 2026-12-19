import { test, expect } from "@playwright/test";
import { startArbourServer } from "./helpers/server";
import type { RunningServer } from "./helpers/server";

test.describe("Authentication & first-run setup", () => {
    let server: RunningServer;

    test.beforeAll(async () => {
        server = await startArbourServer({ prefix: "arbour-e2e-auth-" });
    });

    test.afterAll(async () => {
        if (server) {
            await server.stop();
        }
    });

    test("completes setup, logout, rejects bad password, logs in, and changes password", async ({
        page,
    }) => {
        test.setTimeout(90_000);

        const username = "e2eadmin";
        const initialPass = "InitialPass123!";
        const updatedPass = "UpdatedPass456!";

        // 1. Fresh server redirects to /setup
        await page.goto(server.baseUrl, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#setup-user")).toBeVisible({ timeout: 15_000 });

        // 2. Password mismatch shows validation error
        await page.locator("#setup-user").fill(username);
        await page.locator("#setup-pass").fill(initialPass);
        await page.locator("#setup-repeat").fill("DifferentPass123!");

        // Floating labels on /setup must leave clear vertical space above input/select text
        for (const id of ["setup-language", "setup-user"]) {
            await expect
                .poll(
                    async () => {
                        return await page.evaluate((inputId) => {
                            const input = document.getElementById(inputId)!;
                            const label = document.querySelector(`label[for="${inputId}"]`)!;
                            const range = document.createRange();
                            range.selectNodeContents(label);
                            const labelTextRect = range.getBoundingClientRect();
                            const inputRect = input.getBoundingClientRect();
                            const paddingTop = parseFloat(getComputedStyle(input).paddingTop);
                            return inputRect.top + paddingTop - labelTextRect.bottom;
                        }, id);
                    },
                    { message: `floating label gap for #${id}`, timeout: 2_000 },
                )
                .toBeGreaterThanOrEqual(4);
        }

        await page.locator("button[type='submit']").click();
        await expect(page.locator("#setup-user")).toBeVisible();

        // 3. Matching password completes setup and logs in
        await page.locator("#setup-repeat").fill(initialPass);
        await page.locator("button[type='submit']").click();
        await page.waitForURL((u) => !u.pathname.includes("/setup"), { timeout: 15_000 });
        await expect(page.locator("header").first()).toBeVisible({ timeout: 15_000 });

        // 4. Logout from /settings/security
        await page.goto(`${server.baseUrl}/settings/security`, { waitUntil: "domcontentloaded" });
        const logoutBtn = page.getByRole("button", { name: /logout/i });
        await expect(logoutBtn).toBeVisible({ timeout: 15_000 });
        await logoutBtn.click();
        await expect(page.locator("#login-user")).toBeVisible({ timeout: 15_000 });

        // 5. Bad password is rejected and stays on login form
        await page.locator("#login-user").fill(username);
        await page.locator("#login-pass").fill("WrongPassword999!");

        await expect
            .poll(
                async () => {
                    return await page.evaluate(() => {
                        const input = document.getElementById("login-user")!;
                        const label = document.querySelector('label[for="login-user"]')!;
                        const range = document.createRange();
                        range.selectNodeContents(label);
                        const labelTextRect = range.getBoundingClientRect();
                        const inputRect = input.getBoundingClientRect();
                        const paddingTop = parseFloat(getComputedStyle(input).paddingTop);
                        return inputRect.top + paddingTop - labelTextRect.bottom;
                    });
                },
                { message: "floating label gap for #login-user", timeout: 2_000 },
            )
            .toBeGreaterThanOrEqual(4);

        await page.locator("button[type='submit']").click();
        await expect(page.locator("#login-user")).toBeVisible();
        await expect
            .poll(async () => {
                return await page.evaluate(() => localStorage.getItem("token"));
            })
            .toBeNull();

        // 6. Valid login succeeds
        await page.locator("#login-pass").fill(initialPass);
        await page.locator("button[type='submit']").click();
        await expect(page.locator("#login-user")).toBeHidden({ timeout: 15_000 });
        await expect
            .poll(
                async () => {
                    return await page.evaluate(() => localStorage.getItem("token"));
                },
                { timeout: 10_000 },
            )
            .toBeTruthy();

        // 7. Change password on /settings/security
        await page.goto(`${server.baseUrl}/settings/security`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#current-password")).toBeVisible({ timeout: 15_000 });
        await page.locator("#current-password").fill(initialPass);
        await page.locator("#new-password").fill(updatedPass);
        await page.locator("#repeat-new-password").fill(updatedPass);
        await page.getByRole("button", { name: /update password/i }).click();

        // Wait for inputs to clear after successful password change
        await expect(page.locator("#current-password")).toHaveValue("", { timeout: 10_000 });

        // 8. Logout and verify old password fails while new password succeeds
        await page.getByRole("button", { name: /logout/i }).click();
        await expect(page.locator("#login-user")).toBeVisible({ timeout: 15_000 });

        await page.locator("#login-user").fill(username);
        await page.locator("#login-pass").fill(initialPass);
        await page.locator("button[type='submit']").click();
        await expect(page.locator("#login-user")).toBeVisible();
        await expect
            .poll(async () => {
                return await page.evaluate(() => localStorage.getItem("token"));
            })
            .toBeNull();

        await page.locator("#login-pass").fill(updatedPass);
        await page.locator("button[type='submit']").click();
        await expect(page.locator("#login-user")).toBeHidden({ timeout: 15_000 });
        await expect
            .poll(
                async () => {
                    return await page.evaluate(() => localStorage.getItem("token"));
                },
                { timeout: 10_000 },
            )
            .toBeTruthy();
    });
});
