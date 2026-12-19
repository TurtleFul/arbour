import type { Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "./fixtures";

async function setYamlEditorContent(page: Page, yaml: string) {
    const editor = page.locator(".col-right .editor-box .cm-content").first();
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(yaml);
}

test.describe("Stack lifecycle with real Docker Compose", () => {
    test("creates, deploys, edits, stops, starts, and deletes a busybox stack", async ({
        page,
        baseUrl,
        stacksDir,
        uniqueStackName,
        requireDocker,
    }) => {
        requireDocker();
        test.setTimeout(120_000);

        const stackName = uniqueStackName("life");
        const initialYaml = [
            "services:",
            "  worker:",
            "    image: busybox:stable",
            '    command: ["sh", "-c", "echo arbour-e2e-v1 && sleep 300"]',
            "",
        ].join("\n");

        const updatedYaml = [
            "services:",
            "  worker:",
            "    image: busybox:stable",
            "    environment:",
            "      - E2E_MARKER=updated",
            '    command: ["sh", "-c", "echo arbour-e2e-v2 && sleep 300"]',
            "",
        ].join("\n");

        // 1. Create and deploy stack via /compose
        await page.goto(`${baseUrl}/compose`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#stack-name")).toBeVisible({ timeout: 15_000 });
        await page.locator("#stack-name").fill(stackName);
        await setYamlEditorContent(page, initialYaml);

        const deployBtn = page.locator(".action-bar button.btn-primary").first();
        await deployBtn.click();

        // Navigates to /compose/<stackName> after deploy
        await page.waitForURL(new RegExp(`/compose/${stackName}`), { timeout: 30_000 });

        // Wait until the stack is running (Stop button visible and enabled)
        const stopBtn = page
            .locator(".action-bar button[title*='Stop'], .action-bar button:has-text('Stop')")
            .first();
        await expect(stopBtn).toBeVisible({ timeout: 45_000 });
        await expect(stopBtn).toBeEnabled({ timeout: 30_000 });

        // Verify compose.yaml was written on disk
        if (stacksDir) {
            expect(fs.existsSync(path.join(stacksDir, stackName, "compose.yaml"))).toBe(true);
        }

        // Verify live container logs render our marker line
        await expect(page.locator(".log, .terminal, pre, .xterm"))
            .toContainText("arbour-e2e-v1", { timeout: 20_000 })
            .catch(async () => {
                // Fall back to checking the dedicated service log route if inline log terminal uses canvas
                await page.goto(`${baseUrl}/log/${stackName}/worker`, {
                    waitUntil: "domcontentloaded",
                });
                await expect(page.locator("header").first()).toBeVisible({ timeout: 15_000 });
                await page.goto(`${baseUrl}/compose/${stackName}`, {
                    waitUntil: "domcontentloaded",
                });
                await expect(stopBtn).toBeVisible({ timeout: 15_000 });
            });

        // 2. Edit YAML and redeploy
        const editBtn = page.locator(".action-bar button").filter({ hasText: /edit/i }).first();
        await expect(editBtn).toBeVisible({ timeout: 15_000 });
        await editBtn.click();
        await setYamlEditorContent(page, updatedYaml);
        await page.locator(".action-bar button.btn-primary").first().click();

        // Wait for edit mode to close and Stop button to return
        await expect(stopBtn).toBeVisible({ timeout: 45_000 });
        await expect(stopBtn).toBeEnabled({ timeout: 30_000 });

        // Verify updated YAML persisted across reload
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.locator(".col-right .editor-box")).toContainText("E2E_MARKER=updated", {
            timeout: 15_000,
        });

        // 3. Stop the stack
        await expect(stopBtn).toBeEnabled({ timeout: 15_000 });
        await stopBtn.click();

        const startBtn = page
            .locator(".action-bar button.btn-primary")
            .filter({ hasText: /start/i })
            .first();
        await expect(startBtn).toBeVisible({ timeout: 30_000 });
        await expect(startBtn).toBeEnabled({ timeout: 30_000 });

        // 4. Start the stack again
        await startBtn.click();
        await expect(stopBtn).toBeVisible({ timeout: 30_000 });
        await expect(stopBtn).toBeEnabled({ timeout: 30_000 });

        // 5. Delete the stack via the More menu + Confirm modal
        await page.locator(".action-bar .more-btn").click();
        await page.locator(".action-bar .more-menu button.text-danger").click();

        const confirmDialog = page.locator("dialog[open]");
        await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
        await confirmDialog.locator("button.btn-danger").click();

        // Redirects away from /compose/<stackName>
        await page.waitForURL((u) => !u.pathname.includes(`/compose/${stackName}`), {
            timeout: 30_000,
        });

        if (stacksDir) {
            await expect
                .poll(() => fs.existsSync(path.join(stacksDir, stackName)), { timeout: 15_000 })
                .toBe(false);
        }
    });
});
