import { Marked } from "marked";
import { escapeHtml, isSafeHttpUrl } from "./sanitize";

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
