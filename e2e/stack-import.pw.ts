import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect } from "./fixtures";

test.describe("Unmanaged stack discovery & import", () => {
    test("discovers an external compose project and imports it into stacksDir", async ({
        page,
        baseUrl,
        stacksDir,
        uniqueStackName,
        registerCleanupProject,
        requireDocker,
    }) => {
        requireDocker();
        test.setTimeout(90_000);

        const stackName = uniqueStackName("imp");
        const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-unmanaged-"));
        registerCleanupProject(stackName, externalDir);

        try {
            const composeContent = [
                "services:",
                "  sleeper:",
                "    image: busybox:stable",
                '    command: ["sleep", "300"]',
                "",
            ].join("\n");
            fs.writeFileSync(path.join(externalDir, "compose.yaml"), composeContent);

            // Launch an unmanaged compose project outside Arbour's stacksDir
            const up = spawnSync("docker", ["compose", "-p", stackName, "up", "-d"], {
                cwd: externalDir,
                encoding: "utf-8",
                timeout: 45_000,
            });
            expect(up.status, `docker compose up failed: ${up.stderr}`).toBe(0);

            // Navigate directly to the unmanaged stack page (or refresh until Arbour's stack list picks it up)
            await page.goto(`${baseUrl}/compose/${stackName}`, { waitUntil: "domcontentloaded" });

            const importBtn = page.getByRole("button", { name: /import/i });
            await expect(importBtn).toBeVisible({ timeout: 30_000 });
            await importBtn.click();

            // Confirm import dialog
            const confirmDialog = page.locator("dialog[open]");
            await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
            await confirmDialog.locator("button.btn-primary, button.btn-danger").first().click();

            // Stack is now managed by Arbour: action bar and compose editor appear
            await expect(page.locator(".action-bar")).toBeVisible({ timeout: 20_000 });
            await expect(page.locator(".col-right .editor-box")).toContainText("busybox:stable", {
                timeout: 15_000,
            });

            // Verify compose.yaml was copied into stacksDir/<stackName>/
            if (stacksDir) {
                const importedFile = path.join(stacksDir, stackName, "compose.yaml");
                expect(fs.existsSync(importedFile)).toBe(true);
                expect(fs.readFileSync(importedFile, "utf-8")).toContain("busybox:stable");
            }
        } finally {
            // Cleanup external temp dir after docker teardown runs in fixture
            fs.rmSync(externalDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
