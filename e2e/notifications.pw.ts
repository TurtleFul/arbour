import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test, expect } from "./fixtures";

interface CapturedReq {
    path: string;
    headers: http.IncomingHttpHeaders;
    body: string;
}

async function startCaptureServer(): Promise<{
    url: string;
    requests: CapturedReq[];
    close: () => Promise<void>;
}> {
    const requests: CapturedReq[] = [];
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => {
            body += String(chunk);
        });
        req.on("end", () => {
            requests.push({
                path: req.url ?? "/",
                headers: req.headers,
                body,
            });
            res.statusCode = 200;
            res.end("ok");
        });
    });

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

test.describe("Notifications settings & per-stack mute", () => {
    test("configures ntfy & webhook, sends real test notifications, persists settings, and shows per-stack mute only when enabled", async ({
        page,
        baseUrl,
        stacksDir,
        uniqueStackName,
    }) => {
        const stackName = uniqueStackName("notif-e2e");
        const stackDir = path.join(stacksDir, stackName);
        fs.mkdirSync(stackDir, { recursive: true });
        fs.writeFileSync(
            path.join(stackDir, "compose.yaml"),
            "services:\n  web:\n    image: busybox:stable\n    command: sleep 300\n",
            "utf-8",
        );

        const capture = await startCaptureServer();

        try {
            // 1. Ensure notifications start disabled and stack mute toggle is HIDDEN
            await page.goto(`${baseUrl}/settings/notifications`, { waitUntil: "domcontentloaded" });
            const masterToggle = page.locator("#notificationsEnabled");
            await expect(masterToggle).toBeVisible({ timeout: 15_000 });
            if (await masterToggle.isChecked()) {
                await masterToggle.uncheck();
                await page.locator("button[type='submit']").click();
            }

            await page.goto(`${baseUrl}/compose/${stackName}`, { waitUntil: "domcontentloaded" });
            await expect(page.locator("#stackNotificationsMuted")).toBeHidden();

            // 2. Configure ntfy + Generic Webhook + events + cooldown on Settings -> Notifications
            await page.goto(`${baseUrl}/settings/notifications`, { waitUntil: "domcontentloaded" });
            await expect(page.locator("#notificationsEnabled")).toBeVisible({ timeout: 15_000 });

            await page.locator("#notificationsEnabled").check();

            // Configure ntfy
            await page.locator("#ntfyEnabled").check();
            await page.locator("#ntfyServerUrl").fill(capture.url);
            await page.locator("#ntfyTopic").fill("arbour-e2e");
            await page.locator("#ntfyAuthType").selectOption("token");
            await page.locator("#ntfyToken").fill("tk_e2e_secret");
            await page.locator("#ntfyPriority").selectOption("auto");

            // Configure Generic Webhook
            await page.locator("#webhookEnabled").check();
            await page.locator("#webhookUrl").fill(`${capture.url}/hook`);
            await page.locator("#webhookAuthHeader").fill("Bearer wh_e2e_secret");
            await page.locator("#webhookSigningSecret").fill("wh_hmac_e2e");

            // Toggle an event checkbox & cooldown
            await page.locator("#event-stackUpDown").check();
            await page.locator("#notificationCooldown").fill("7");

            // Save settings
            await page.locator("button[type='submit']").click();
            await expect(page.locator("#ntfyToken")).toHaveValue("", { timeout: 10_000 });

            // Reload and verify persistence + secret masking
            await page.reload({ waitUntil: "domcontentloaded" });
            await expect(page.locator("#notificationsEnabled")).toBeChecked({ timeout: 15_000 });
            await expect(page.locator("#ntfyEnabled")).toBeChecked();
            await expect(page.locator("#ntfyTopic")).toHaveValue("arbour-e2e");
            await expect(page.locator("#webhookEnabled")).toBeChecked();
            await expect(page.locator("#webhookUrl")).toHaveValue(`${capture.url}/hook`);
            await expect(page.locator("#event-stackUpDown")).toBeChecked();
            await expect(page.locator("#notificationCooldown")).toHaveValue("7");

            // Send Test for both ntfy and webhook (verifying saved secrets are used!)
            const testButtons = page.getByRole("button", { name: "Send Test" });
            await expect(testButtons).toHaveCount(2);

            await testButtons.nth(0).click();
            await expect
                .poll(() => capture.requests.some((r) => r.path === "/arbour-e2e"), {
                    timeout: 10_000,
                })
                .toBe(true);
            const ntfyReq = capture.requests.find((r) => r.path === "/arbour-e2e")!;
            expect(ntfyReq.headers["authorization"]).toBe("Bearer tk_e2e_secret");

            await testButtons.nth(1).click();
            await expect
                .poll(() => capture.requests.some((r) => r.path === "/hook"), {
                    timeout: 10_000,
                })
                .toBe(true);
            const whReq = capture.requests.find((r) => r.path === "/hook")!;
            expect(whReq.headers["authorization"]).toBe("Bearer wh_e2e_secret");
            expect(whReq.headers["x-arbour-signature-256"]).toMatch(/^sha256=[a-f0-9]{64}$/);

            // 3. Visit stack page -> per-stack mute toggle IS now visible and persists
            await page.goto(`${baseUrl}/compose/${stackName}`, { waitUntil: "domcontentloaded" });
            const muteToggle = page.locator("#stackNotificationsMuted");
            await expect(muteToggle).toBeVisible({ timeout: 15_000 });
            await expect(muteToggle).not.toBeChecked();

            await muteToggle.check();
            await expect(muteToggle).toBeChecked();

            await page.reload({ waitUntil: "domcontentloaded" });
            await expect(page.locator("#stackNotificationsMuted")).toBeChecked({
                timeout: 15_000,
            });

            // 4. Disable notifications again and verify mute toggle disappears
            await page.goto(`${baseUrl}/settings/notifications`, { waitUntil: "domcontentloaded" });
            await page.locator("#notificationsEnabled").uncheck();
            await page.locator("button[type='submit']").click();
            await expect(page.locator("#notificationsEnabled")).not.toBeChecked();

            await page.goto(`${baseUrl}/compose/${stackName}`, { waitUntil: "domcontentloaded" });
            await expect(page.locator("#stackNotificationsMuted")).toBeHidden();
        } finally {
            await capture.close();
            fs.rmSync(stackDir, { recursive: true, force: true });
        }
    });
});
