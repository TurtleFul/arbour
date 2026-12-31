import type {
    NotificationPayload,
    NotificationSettings,
    NtfyPriority,
} from "../../common/notifications";
import { ValidationError } from "../util-server";
import {
    sanitizeHeaderValue,
    validateHttpUrl,
    type NotificationProvider,
    type ProviderSendOptions,
    type ProviderSendResult,
} from "./provider";

const DEFAULT_TIMEOUT_MS = 10_000;

export function validateNtfyTopic(topic: string): string {
    const trimmed = topic.trim();
    if (!trimmed) {
        throw new ValidationError("ntfy topic is required");
    }
    if (!/^[^\s/]+$/.test(trimmed)) {
        throw new ValidationError("ntfy topic cannot contain spaces or slashes");
    }
    return trimmed;
}

export function resolveNtfyPriority(
    configured: NtfyPriority,
    payload: NotificationPayload,
): Exclude<NtfyPriority, "auto"> {
    if (configured !== "auto") {
        return configured;
    }

    switch (payload.event) {
        case "containerCrash":
        case "updateFailed":
            return "urgent";
        case "containerUnhealthy":
            return "high";
        case "hostStatus":
            return payload.severity === "error" || payload.severity === "warning"
                ? "high"
                : "default";
        case "selfUpdate":
            if (payload.severity === "error") {
                return "high";
            }
            return payload.severity === "info" ? "low" : "default";
        case "imageUpdateAvailable":
            return "low";
        case "containerRecovered":
        case "updateSucceeded":
        case "stackUpDown":
        case "test":
        default:
            return "default";
    }
}

export function resolveNtfyTags(payload: NotificationPayload): string {
    switch (payload.event) {
        case "containerCrash":
            return "rotating_light,skull";
        case "containerUnhealthy":
            return "warning";
        case "containerRecovered":
            return "white_check_mark";
        case "imageUpdateAvailable":
            return "package";
        case "updateSucceeded":
            return "white_check_mark,arrow_up";
        case "updateFailed":
            return "x,warning";
        case "selfUpdate":
            if (payload.severity === "error") {
                return "x,rocket";
            }
            if (payload.severity === "success") {
                return "white_check_mark,rocket";
            }
            return "rocket";
        case "hostStatus":
            return payload.severity === "error" || payload.severity === "warning"
                ? "rotating_light,electric_plug"
                : "white_check_mark,electric_plug";
        case "stackUpDown":
            return payload.severity === "warning" ? "stop_sign,whale" : "whale";
        case "test":
        default:
            return "bell";
    }
}

export function buildClickUrl(baseUrl: string, payload: NotificationPayload): string | null {
    const trimmed = baseUrl.trim().replace(/\/+$/, "");
    if (!trimmed) {
        return null;
    }
    try {
        validateHttpUrl(trimmed, "Click Base URL");
    } catch {
        return null;
    }
    if (payload.stack) {
        const stackPath = `/compose/${encodeURIComponent(payload.stack)}`;
        if (payload.hostEndpoint) {
            return `${trimmed}${stackPath}/${encodeURIComponent(payload.hostEndpoint)}`;
        }
        return `${trimmed}${stackPath}`;
    }
    return trimmed;
}

export class NtfyProvider implements NotificationProvider {
    readonly type = "ntfy" as const;

    isEnabled(settings: NotificationSettings): boolean {
        return settings.ntfy.enabled;
    }

    async send(
        payload: NotificationPayload,
        settings: NotificationSettings,
        options?: ProviderSendOptions,
    ): Promise<ProviderSendResult> {
        const ntfy = settings.ntfy;
        const parsedServer = validateHttpUrl(ntfy.serverUrl, "ntfy Server URL");
        const topic = validateNtfyTopic(ntfy.topic);
        const base = parsedServer.toString().replace(/\/+$/, "");
        const targetUrl = `${base}/${encodeURIComponent(topic)}`;

        const headers: Record<string, string> = {
            "Content-Type": "text/plain; charset=utf-8",
            Title: sanitizeHeaderValue(payload.title) || "Arbour Notification",
            Priority: resolveNtfyPriority(ntfy.priority, payload),
            Tags: resolveNtfyTags(payload),
        };

        if (ntfy.authType === "token") {
            const rawToken = ntfy.token.trim().replace(/^Bearer\s+/i, "");
            if (!rawToken) {
                throw new ValidationError(
                    "ntfy access token is required when authentication is set to Access Token",
                );
            }
            headers["Authorization"] = `Bearer ${sanitizeHeaderValue(rawToken)}`;
        } else if (ntfy.authType === "basic") {
            if (!ntfy.username.trim() && !ntfy.password) {
                throw new ValidationError(
                    "ntfy username or password is required when authentication is set to Basic",
                );
            }
            const encoded = Buffer.from(`${ntfy.username}:${ntfy.password}`, "utf-8").toString(
                "base64",
            );
            headers["Authorization"] = `Basic ${encoded}`;
        }

        const clickUrl = buildClickUrl(ntfy.clickBaseUrl, payload);
        if (clickUrl) {
            headers["Click"] = sanitizeHeaderValue(clickUrl);
        }

        const fetchFn = options?.fetchImpl ?? fetch;
        const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

        try {
            const res = await fetchFn(targetUrl, {
                method: "POST",
                headers,
                body: payload.message,
                signal: AbortSignal.timeout(timeoutMs),
            });

            if (res.ok) {
                return {
                    ok: true,
                    statusCode: res.status,
                    message: `ntfy notification delivered (HTTP ${res.status})`,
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
                message: `ntfy returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
            };
        } catch (err) {
            return {
                ok: false,
                message: `ntfy request failed: ${err instanceof Error ? err.message : String(err)}`,
            };
        }
    }
}
