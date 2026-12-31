import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures";

const THEMES = ["arbour", "dockge", "sundown", "retro", "unicorn", "almost-one-dark"] as const;

const ROUTES = [
    {
        name: "home",
        path: "/",
        readySelector: ".dashboard-home",
    },
    {
        name: "compose-new",
        path: "/compose",
        readySelector: ".cm-content",
    },
    {
        name: "compose-selected",
        path: "/compose/sample-app",
        readySelector: ".cm-content",
    },
    {
        name: "settings-general",
        path: "/settings/general",
        readySelector: "#primaryHostname",
    },
    {
        name: "settings-appearance",
        path: "/settings/appearance",
        readySelector: "#color-theme",
    },
    {
        name: "settings-security",
        path: "/settings/security",
        readySelector: "form",
    },
    {
        name: "settings-notifications",
        path: "/settings/notifications",
        readySelector: "#notificationsEnabled",
    },
    {
        name: "settings-api",
        path: "/settings/api",
        readySelector: "#apiMcpEnabled",
    },
    {
        name: "settings-about",
        path: "/settings/about",
        readySelector: ".shadow-box, main",
    },
    {
        name: "host-maintenance",
        path: "/agent",
        readySelector: ".tabs .artefact-tab",
    },
] as const;

const SAVE_SCREENSHOTS = process.env.ARBOUR_UI_SCREENSHOTS === "1";

test.describe("Multi-theme UI contrast & layout audit", () => {
    test("renders all routes across all 6 themes with WCAG AA contrast and intact layout", async ({
        page,
        baseUrl,
    }) => {
        test.setTimeout(180_000);

        // Enable API & MCP so /settings/api renders all scopes, badges, warning alert, and snippets
        await page.goto(`${baseUrl}/settings/api`, { waitUntil: "domcontentloaded" });
        const enableToggle = page.locator("#apiMcpEnabled");
        await expect(enableToggle).toBeVisible({ timeout: 15_000 });
        if (!(await enableToggle.isChecked())) {
            await enableToggle.check();
            await page.locator("button[type='submit']").click();
            await expect(enableToggle).toBeChecked();
        }

        const failures: string[] = [];

        for (const theme of THEMES) {
            await page.evaluate((t) => {
                if (t === "arbour") {
                    delete document.documentElement.dataset.theme;
                } else {
                    document.documentElement.dataset.theme = t;
                }
                localStorage.setItem("colorTheme", t);
            }, theme);

            for (const route of ROUTES) {
                await page.goto(`${baseUrl}${route.path}`, { waitUntil: "domcontentloaded" });
                await expect(page.locator("header").first()).toBeVisible({ timeout: 15_000 });
                // Guard against silent logout (e.g. rate-limit kicking us to the Login page)
                await expect(page.locator("#login-user")).not.toBeVisible();
                await expect(page.locator(route.readySelector).first()).toBeVisible({
                    timeout: 15_000,
                });
                await page.evaluate((t) => {
                    if (t === "arbour") {
                        delete document.documentElement.dataset.theme;
                    } else {
                        document.documentElement.dataset.theme = t;
                    }
                }, theme);
                await page.evaluate(async () => {
                    await new Promise<void>((resolve) =>
                        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
                    );
                });

                if (SAVE_SCREENSHOTS) {
                    const dir = path.resolve(
                        process.cwd(),
                        "test-results/theme-screenshots",
                        theme,
                    );
                    fs.mkdirSync(dir, { recursive: true });
                    await page.screenshot({
                        path: path.join(dir, `${route.name}.png`),
                        fullPage: true,
                    });
                }

                // 1. axe-core WCAG 2.1 AA color-contrast check
                const axeResults = await new AxeBuilder({ page })
                    .withRules(["color-contrast"])
                    .analyze();

                for (const violation of axeResults.violations) {
                    for (const node of violation.nodes) {
                        const target = node.target.join(" ");
                        const summary =
                            node.failureSummary?.replace(/\s+/g, " ").trim() ?? violation.help;
                        failures.push(
                            `[${theme} @ ${route.path}] color-contrast: ${target} — ${summary}`,
                        );
                    }
                }

                // 2. Checkbox aspect ratio check (catches flexbox squishing)
                const squishedCheckboxes = await page.evaluate(() => {
                    const bad: string[] = [];
                    const inputs =
                        document.querySelectorAll<HTMLInputElement>("input[type='checkbox']");
                    for (const input of inputs) {
                        if (input.closest(".form-switch")) {
                            continue;
                        }
                        const rect = input.getBoundingClientRect();
                        if (rect.width === 0 || rect.height === 0) {
                            continue;
                        }
                        if (Math.abs(rect.width - rect.height) > 2) {
                            bad.push(
                                `${input.id || input.className || "checkbox"} (${rect.width.toFixed(1)}x${rect.height.toFixed(1)})`,
                            );
                        }
                    }
                    return bad;
                });

                for (const cb of squishedCheckboxes) {
                    failures.push(`[${theme} @ ${route.path}] squished checkbox: ${cb}`);
                }

                // 3. Horizontal overflow check
                const overflow = await page.evaluate(() => {
                    return (
                        document.documentElement.scrollWidth - document.documentElement.clientWidth
                    );
                });
                if (overflow > 2) {
                    failures.push(`[${theme} @ ${route.path}] horizontal overflow: +${overflow}px`);
                }
            }
        }

        expect(failures, failures.join("\n")).toEqual([]);
    });
});
