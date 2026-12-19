import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect } from "./fixtures";

test.describe("Host maintenance & Docker resources", () => {
    test("displays live containers, images, networks, volumes and container inspect", async ({
        page,
        baseUrl,
        uniqueStackName,
        registerCleanupProject,
        requireDocker,
    }) => {
        requireDocker();
        test.setTimeout(90_000);

        const stackName = uniqueStackName("maint");
        const tmpComposeDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-maint-"));
        registerCleanupProject(stackName, tmpComposeDir);

        const containerName = `${stackName}-probe`;
        const volumeName = `${stackName}_data`;

        try {
            const composeContent = [
                "services:",
                "  probe:",
                "    image: busybox:stable",
                `    container_name: ${containerName}`,
                '    command: ["sleep", "300"]',
                "    volumes:",
                "      - data:/data",
                "volumes:",
                "  data:",
                "",
            ].join("\n");
            fs.writeFileSync(path.join(tmpComposeDir, "compose.yaml"), composeContent);

            const up = spawnSync("docker", ["compose", "-p", stackName, "up", "-d"], {
                cwd: tmpComposeDir,
                encoding: "utf-8",
                timeout: 45_000,
            });
            expect(up.status, `docker compose up failed: ${up.stderr}`).toBe(0);

            // 1. Open Host Maintenance (/agent) and verify tabs render live Docker resources
            await page.goto(`${baseUrl}/agent`, { waitUntil: "domcontentloaded" });
            await expect(page.locator(".tabs .artefact-tab").first()).toBeVisible({
                timeout: 15_000,
            });

            const tabs = page.locator(".tabs .artefact-tab");
            const tabCount = await tabs.count();
            expect(tabCount).toBeGreaterThanOrEqual(4);

            // Click through each artefact tab and check expected test resources
            // Containers tab (verify our probe container is listed)
            await tabs
                .filter({ hasText: /container/i })
                .first()
                .click();
            await expect(page.locator(".tab-content")).toContainText(containerName, {
                timeout: 20_000,
            });

            // Images tab (verify busybox image is listed)
            await tabs.filter({ hasText: /image/i }).first().click();
            await expect(page.locator(".tab-content")).toContainText("busybox", {
                timeout: 20_000,
            });

            // Networks tab (verify stack default network is listed)
            await tabs
                .filter({ hasText: /network/i })
                .first()
                .click();
            await expect(page.locator(".tab-content")).toContainText(`${stackName}_default`, {
                timeout: 20_000,
            });

            // Volumes tab (verify stack volume is listed)
            await tabs
                .filter({ hasText: /volume/i })
                .first()
                .click();
            await expect(page.locator(".tab-content")).toContainText(volumeName, {
                timeout: 20_000,
            });

            // 2. Container inspect page renders details for our probe container
            await page.goto(`${baseUrl}/inspect/${containerName}`, {
                waitUntil: "domcontentloaded",
            });
            await expect(page.locator("header").first()).toBeVisible({ timeout: 15_000 });
            await expect(page.locator("main")).toContainText(`"/${containerName}"`, {
                timeout: 20_000,
            });
            await expect(page.locator("main")).toContainText('"Status": "running"', {
                timeout: 10_000,
            });
        } finally {
            fs.rmSync(tmpComposeDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
