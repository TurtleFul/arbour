import { Marked } from "marked";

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

const safeMarked = new Marked({
    renderer: {
        html({ text }) {
            return escapeHtml(text);
        },
        link({ href, title, tokens }) {
            const label = this.parser.parseInline(tokens);
            if (!href || !isSafeHttpUrl(href)) {
                return label;
            }
            const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
            return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer">${label}</a>`;
        },
        image({ href, title, text }) {
            if (!href || !isSafeHttpUrl(href)) {
                return escapeHtml(text || "");
            }
            const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
            return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text || "")}"${titleAttr} />`;
        },
    },
});

export function renderSafeMarkdown(markdown: string): string {
    return safeMarked.parse(markdown, { async: false }) as string;
}
