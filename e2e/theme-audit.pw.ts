import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const THEMES = [
    "arbour",
    "dockge",
    "sundown",
    "retro",
    "unicorn",
    "almost-one-dark",
] as const;

const ROUTES = [
    { name: "home",
        path: "/" },
    { name: "compose-new",
        path: "/compose" },
    { name: "compose-selected",
        path: "/compose/sample-app" },
    { name: "settings-general",
        path: "/settings/general" },
    { name: "settings-appearance",
        path: "/settings/appearance" },
    { name: "settings-security",
        path: "/settings/security" },
    { name: "settings-api",
        path: "/settings/api" },
    { name: "settings-about",
        path: "/settings/about" },
    { name: "host-maintenance",
        path: "/agent" },
] as const;

const SAVE_SCREENSHOTS = process.env.ARBOUR_UI_SCREENSHOTS === "1";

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

async function waitForServer(url: string, timeoutMs = 20_000): Promise<void> {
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
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Arbour server at ${url} did not start within ${timeoutMs}ms`);
}

let serverProc: ChildProcess | null = null;
let tmpDir = "";
let baseUrl = "";

test.describe("Multi-theme UI contrast & layout audit", () => {
    test.beforeAll(async () => {
        if (process.env.ARBOUR_UI_URL) {
            baseUrl = process.env.ARBOUR_UI_URL.replace(/\/+$/, "");
            return;
        }

        const port = await findFreePort();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-ui-audit-"));
        const dataDir = path.join(tmpDir, "data");
        const stacksDir = path.join(tmpDir, "stacks");
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(stacksDir, { recursive: true });

        // Seed a minimal compose stack so StackList renders real items
        const sampleDir = path.join(stacksDir, "sample-app");
        fs.mkdirSync(sampleDir, { recursive: true });
        fs.writeFileSync(
            path.join(sampleDir, "compose.yaml"),
            "services:\n  web:\n    image: nginx:alpine\n"
        );

        serverProc = spawn(
            "bun",
            [ "./backend/index.ts", "--port", String(port), "--dataDir", dataDir, "--stacksDir", stacksDir ],
            {
                cwd: process.cwd(),
                env: {
                    ...process.env,
                    NODE_ENV: "production",
                    ARBOUR_HIDE_LOG: "error_console,error_autoupdate",
                },
                stdio: "pipe",
            }
        );

        baseUrl = `http://127.0.0.1:${port}`;
        await waitForServer(baseUrl);
    });

    test.afterAll(async () => {
        if (serverProc) {
            serverProc.kill("SIGTERM");
            await new Promise((r) => setTimeout(r, 500));
            if (!serverProc.killed) {
                serverProc.kill("SIGKILL");
            }
            serverProc = null;
        }
        if (tmpDir && fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true,
                force: true });
        }
    });

    test("renders all routes across all 6 themes with WCAG AA contrast and intact layout", async ({ page }) => {
        test.setTimeout(180_000);

        // Initial setup (or login if already initialized)
        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });

        // Wait for either /setup or main UI
        await page.waitForSelector("#setup-user, .shadow-box, header", { timeout: 15_000 });
        if (page.url().includes("/setup") || await page.locator("#setup-user").isVisible()) {
            await page.locator("#setup-user").fill("admin");
            await page.locator("#setup-pass").fill("AuditPass123!");
            await page.locator("#setup-repeat").fill("AuditPass123!");
            await page.locator("button[type='submit']").click();
            await page.waitForURL((u) => !u.pathname.includes("/setup"), { timeout: 15_000 });
            await page.waitForSelector("header", { timeout: 15_000 });
        }

        // Enable API & MCP so /settings/api renders all scopes, badges, warning alert, and snippets
        await page.goto(`${baseUrl}/settings/api`, { waitUntil: "domcontentloaded" });
        const enableToggle = page.locator("#apiMcpEnabled");
        await enableToggle.waitFor({ state: "visible",
            timeout: 15_000 });
        if (!(await enableToggle.isChecked())) {
            await enableToggle.check();
            await page.locator("button[type='submit']").click();
            await page.waitForTimeout(400);
        }

        const failures: string[] = [];

        for (const theme of THEMES) {
            // Apply theme cleanly using the same mechanism as themeStore
            await page.evaluate((t) => {
                if (t === "arbour") {
                    delete document.documentElement.dataset.theme;
                } else {
                    document.documentElement.dataset.theme = t;
                }
                localStorage.setItem("theme", t);
            }, theme);

            for (const route of ROUTES) {
                await page.goto(`${baseUrl}${route.path}`, { waitUntil: "domcontentloaded" });
                await page.waitForSelector("header", { timeout: 15_000 });
                // Re-apply theme attribute after navigation just in case
                await page.evaluate((t) => {
                    if (t === "arbour") {
                        delete document.documentElement.dataset.theme;
                    } else {
                        document.documentElement.dataset.theme = t;
                    }
                }, theme);
                await page.waitForTimeout(250);

                if (SAVE_SCREENSHOTS) {
                    const dir = path.resolve(process.cwd(), "test-results/theme-screenshots", theme);
                    fs.mkdirSync(dir, { recursive: true });
                    await page.screenshot({ path: path.join(dir, `${route.name}.png`),
                        fullPage: true });
                }

                // 1. axe-core WCAG 2.1 AA color-contrast check
                const axeResults = await new AxeBuilder({ page })
                    .withRules([ "color-contrast" ])
                    .analyze();

                for (const violation of axeResults.violations) {
                    for (const node of violation.nodes) {
                        const target = node.target.join(" ");
                        const summary = node.failureSummary?.replace(/\s+/g, " ").trim() ?? violation.help;
                        failures.push(`[${theme} @ ${route.path}] color-contrast: ${target} — ${summary}`);
                    }
                }

                // 2. Checkbox aspect ratio check (catches flexbox squishing)
                const squishedCheckboxes = await page.evaluate(() => {
                    const bad: string[] = [];
                    const inputs = document.querySelectorAll<HTMLInputElement>("input[type='checkbox']");
                    for (const input of inputs) {
                        // Skip toggle switches (.form-switch) which are intentionally pill-shaped
                        if (input.closest(".form-switch")) {
                            continue;
                        }
                        const rect = input.getBoundingClientRect();
                        if (rect.width === 0 || rect.height === 0) {
                            continue;
                        }
                        if (Math.abs(rect.width - rect.height) > 2) {
                            bad.push(`${input.id || input.className || "checkbox"} (${rect.width.toFixed(1)}x${rect.height.toFixed(1)})`);
                        }
                    }
                    return bad;
                });

                for (const cb of squishedCheckboxes) {
                    failures.push(`[${theme} @ ${route.path}] squished checkbox: ${cb}`);
                }

                // 3. Horizontal overflow check
                const overflow = await page.evaluate(() => {
                    return document.documentElement.scrollWidth - document.documentElement.clientWidth;
                });
                if (overflow > 2) {
                    failures.push(`[${theme} @ ${route.path}] horizontal overflow: +${overflow}px`);
                }
            }
        }

        expect(failures, failures.join("\n")).toEqual([]);
    });
});
