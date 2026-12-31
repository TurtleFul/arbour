import crypto from "node:crypto";
import type { NotificationPayload, NotificationSettings } from "../../common/notifications";
import {
    sanitizeHeaderValue,
    validateHttpUrl,
    type NotificationProvider,
    type ProviderSendOptions,
    type ProviderSendResult,
} from "./provider";

const DEFAULT_TIMEOUT_MS = 10_000;

export function computeWebhookSignature(secret: string, body: string): string {
    const digest = crypto.createHmac("sha256", secret).update(body, "utf-8").digest("hex");
    return `sha256=${digest}`;
}

export function buildWebhookBody(payload: NotificationPayload): string {
    const outbound: Record<string, unknown> = {
        event: payload.event,
        severity: payload.severity,
        title: payload.title,
        message: payload.message,
        host: payload.host,
        timestamp: payload.timestamp,
    };
    if (payload.stack !== undefined) {
        outbound.stack = payload.stack;
    }
    if (payload.service !== undefined) {
        outbound.service = payload.service;
    }
    if (payload.container !== undefined) {
        outbound.container = payload.container;
    }
    if (payload.trigger !== undefined) {
        outbound.trigger = payload.trigger;
    }
    if (payload.details !== undefined) {
        outbound.details = payload.details;
    }
    return JSON.stringify(outbound);
}

export class WebhookProvider implements NotificationProvider {
    readonly type = "webhook" as const;

    isEnabled(settings: NotificationSettings): boolean {
        return settings.webhook.enabled;
    }

    async send(
        payload: NotificationPayload,
        settings: NotificationSettings,
        options?: ProviderSendOptions,
    ): Promise<ProviderSendResult> {
        const webhook = settings.webhook;
        const parsed = validateHttpUrl(webhook.url, "Webhook URL");
        const body = buildWebhookBody(payload);

        const headers: Record<string, string> = {};

        // Apply custom headers first so reserved Arbour headers cannot be silently broken
        for (const header of webhook.customHeaders) {
            const name = header.name.trim();
            if (!name || /[\r\n:]/.test(name)) {
                continue;
            }
            headers[name] = sanitizeHeaderValue(header.value);
        }

        headers["Content-Type"] = "application/json";
        headers["User-Agent"] = `Arbour/${options?.appVersion ?? "0.0.0"}`;
        headers["X-Arbour-Event"] = payload.event;

        if (webhook.authHeader.trim()) {
            headers["Authorization"] = sanitizeHeaderValue(webhook.authHeader);
        }

        if (webhook.signingSecret) {
            headers["X-Arbour-Signature-256"] = computeWebhookSignature(
                webhook.signingSecret,
                body,
            );
        }

        const fetchFn = options?.fetchImpl ?? fetch;
        const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

        try {
            const res = await fetchFn(parsed.toString(), {
                method: "POST",
                headers,
                body,
                signal: AbortSignal.timeout(timeoutMs),
            });

            if (res.ok) {
                return {
                    ok: true,
                    statusCode: res.status,
                    message: `Webhook delivered (HTTP ${res.status})`,
                };
            }

            let detail = "";
            try {
                detail = (await res.text()).trim().slice(0, 200);
            } catch {
                // ignore body read errors
            }
            return {
                ok: false,
                statusCode: res.status,
                message: `Webhook returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
            };
        } catch (err) {
            return {
                ok: false,
                message: `Webhook request failed: ${err instanceof Error ? err.message : String(err)}`,
            };
        }
    }
}
