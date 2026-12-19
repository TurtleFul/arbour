import { describe, expect, test } from "bun:test";
import { escapeHtml, isSafeHttpUrl } from "../sanitize";
import { renderSafeMarkdown } from "../markdown";

describe("escapeHtml", () => {
    test("escapes HTML metacharacters", () => {
        expect(escapeHtml('<script>alert("xss")</script>')).toBe(
            "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
        );
        expect(escapeHtml("a & b 'c'")).toBe("a &amp; b &#39;c&#39;");
    });

    test("leaves safe paths unchanged", () => {
        expect(escapeHtml("/opt/stacks/my-app_1")).toBe("/opt/stacks/my-app_1");
    });
});

describe("isSafeHttpUrl", () => {
    test("accepts http and https URLs", () => {
        expect(isSafeHttpUrl("https://example.com/changelog")).toBe(true);
        expect(isSafeHttpUrl("http://localhost:5001/test")).toBe(true);
    });

    test("rejects javascript, data, and invalid URLs", () => {
        expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
        expect(isSafeHttpUrl("  JAVASCRIPT:alert(1)")).toBe(false);
        expect(isSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
        expect(isSafeHttpUrl("")).toBe(false);
        expect(isSafeHttpUrl("not a url")).toBe(false);
    });
});

describe("renderSafeMarkdown", () => {
    test("escapes raw HTML tags and strips javascript: links", () => {
        const html = renderSafeMarkdown(
            "<script>alert(1)</script>\n\n[click](javascript:alert(2)) [ok](https://example.com)",
        );
        expect(html).not.toContain("<script>");
        expect(html).not.toContain("javascript:");
        expect(html).toContain("&lt;script&gt;");
        expect(html).toContain('href="https://example.com"');
    });

    test("sanitizes unsafe markdown image URLs and allows https images", () => {
        const html = renderSafeMarkdown(
            "![bad](javascript:alert(1)) ![data](data:image/svg+xml,<svg/>) ![ok](https://example.com/a.png)",
        );
        expect(html).not.toContain("javascript:");
        expect(html).not.toContain("data:image");
        expect(html).toContain('<img src="https://example.com/a.png" alt="ok" />');
    });
});
