import type {
    NotificationPayload,
    NotificationProviderType,
    NotificationSettings,
} from "../../common/notifications";
import { ValidationError } from "../util-server";

export interface ProviderSendResult {
    ok: boolean;
    statusCode?: number;
    message: string;
}

export interface ProviderSendOptions {
    fetchImpl?: typeof fetch;
    appVersion?: string;
    timeoutMs?: number;
}

export interface NotificationProvider {
    readonly type: NotificationProviderType;
    isEnabled(settings: NotificationSettings): boolean;
    send(
        payload: NotificationPayload,
        settings: NotificationSettings,
        options?: ProviderSendOptions,
    ): Promise<ProviderSendResult>;
}

/**
 * Validate that a URL string is a well-formed http:// or https:// URL.
 * Allows local/LAN/Docker hostnames since self-hosted homelab servers
 * (e.g. http://ntfy:80, http://192.168.1.10:8080) are common targets.
 */
export function validateHttpUrl(rawUrl: string, fieldName: string): URL {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new ValidationError(`${fieldName} is required`);
    }
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new ValidationError(`${fieldName} must be a valid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ValidationError(`${fieldName} must use http:// or https://`);
    }
    if (!parsed.hostname) {
        throw new ValidationError(`${fieldName} must include a hostname`);
    }
    return parsed;
}

/**
 * Sanitize a string for safe use as an HTTP header value (strips CR/LF and
 * converts non-Latin1 characters to safe ASCII equivalents so `fetch` never
 * rejects headers with a ByteString error).
 */
export function sanitizeHeaderValue(value: string): string {
    return value
        .replace(/[\r\n]+/g, " ")
        .replace(/[—–]/g, "-")
        .replace(/[^\x20-\x7E]/g, "")
        .trim();
}
