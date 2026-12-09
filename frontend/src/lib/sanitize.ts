const HTML_ESCAPE_MAP: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
};

export function escapeHtml(input: string): string {
    return input.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function isSafeHttpUrl(url: string): boolean {
    if (!url || typeof url !== "string") {
        return false;
    }
    try {
        const parsed = new URL(url.trim());
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}
