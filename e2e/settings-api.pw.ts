import { test, expect } from "./fixtures";

test.describe("Settings & API/MCP persistence", () => {
    test("persists general settings, appearance theme, and API/MCP configuration across reload", async ({
        page,
        baseUrl,
    }) => {
        // 1. General settings: update primaryHostname and verify persistence
        await page.goto(`${baseUrl}/settings/general`, { waitUntil: "domcontentloaded" });
        const hostnameInput = page.locator("#primaryHostname");
        await expect(hostnameInput).toBeVisible({ timeout: 15_000 });
        await hostnameInput.fill("arbour-e2e.local");
        await page.locator("button[type='submit']").click();

        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.locator("#primaryHostname")).toHaveValue("arbour-e2e.local", {
            timeout: 15_000,
        });

        // Reset primaryHostname cleanly
        await page.locator("#primaryHostname").fill("");
        await page.locator("button[type='submit']").click();

        // 2. Appearance settings: switch theme and verify data-theme + persistence
        await page.goto(`${baseUrl}/settings/appearance`, { waitUntil: "domcontentloaded" });
        const themeSelect = page.locator("#color-theme");
        await expect(themeSelect).toBeVisible({ timeout: 15_000 });
        await themeSelect.selectOption("dockge");
        await expect
            .poll(async () => {
                return await page.evaluate(() => document.body.dataset.theme);
            })
            .toBe("dockge");

        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.locator("#color-theme")).toHaveValue("dockge", { timeout: 15_000 });

        // Reset back to default arbour theme
        await page.locator("#color-theme").selectOption("arbour");

        // 3. API & MCP settings: enable, save, reload, verify endpoints render & respond
        await page.goto(`${baseUrl}/settings/api`, { waitUntil: "domcontentloaded" });
        const apiToggle = page.locator("#apiMcpEnabled");
        await expect(apiToggle).toBeVisible({ timeout: 15_000 });

        if (!(await apiToggle.isChecked())) {
            await apiToggle.check();
        }
        await page.locator("button[type='submit']").click();

        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiMcpEnabled")).toBeChecked({ timeout: 15_000 });
        await expect(page.locator("#mcp-endpoint-url")).toBeVisible({ timeout: 15_000 });
        await expect(page.locator("#openapi-url")).toBeVisible({ timeout: 15_000 });

        const openApiUrl = await page.locator("#openapi-url").inputValue();
        expect(openApiUrl).toContain("/api/v1/openapi.json");

        // Verify the OpenAPI spec endpoint actually serves valid JSON
        const res = await page.request.get(`${baseUrl}/api/v1/openapi.json`);
        expect(res.ok()).toBe(true);
        const spec = await res.json();
        expect(spec.openapi).toBeTruthy();
    });
});
