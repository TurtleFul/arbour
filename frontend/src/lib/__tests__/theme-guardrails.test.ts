import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const FRONTEND_SRC = path.resolve(import.meta.dir, "../..");

function collectSvelteFiles(dir: string): string[] {
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...collectSvelteFiles(full));
        } else if (entry.name.endsWith(".svelte")) {
            results.push(full);
        }
    }
    return results;
}

const svelteFiles = collectSvelteFiles(FRONTEND_SRC);

describe("Theme design-system guardrails", () => {
    test("no component combines text-dark/text-white with badge or bg-* utilities", () => {
        const violations: string[] = [];
        const classAttrRegex = /class="([^"]+)"/g;

        for (const file of svelteFiles) {
            const content = fs.readFileSync(file, "utf8");
            let match: RegExpExecArray | null;
            while ((match = classAttrRegex.exec(content)) !== null) {
                const classes = match[1].split(/\s+/);
                const hasBadgeOrBg = classes.some((c) => c === "badge" || c.startsWith("bg-"));
                const hasRawTextOverride = classes.some(
                    (c) => c === "text-dark" || c === "text-white",
                );
                if (hasBadgeOrBg && hasRawTextOverride) {
                    violations.push(`${path.relative(FRONTEND_SRC, file)}: class="${match[1]}"`);
                }
            }
        }

        expect(violations).toEqual([]);
    });

    test("component <style> blocks use CSS theme tokens instead of hardcoded hex colors", () => {
        const violations: string[] = [];
        const styleBlockRegex = /<style[^>]*>([\s\S]*?)<\/style>/gi;
        const hexColorRegex = /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i;

        for (const file of svelteFiles) {
            const content = fs.readFileSync(file, "utf8");
            let block: RegExpExecArray | null;
            while ((block = styleBlockRegex.exec(content)) !== null) {
                const lines = block[1].split("\n");
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    if (line.includes("theme-ignore")) {
                        continue;
                    }
                    if (hexColorRegex.test(line)) {
                        violations.push(`${path.relative(FRONTEND_SRC, file)}: ${line.trim()}`);
                    }
                }
            }
        }

        expect(violations).toEqual([]);
    });

    test("rules using --arbour-bg-header or --arbour-bg-header-active pair it with --arbour-text-on-header", () => {
        const violations: string[] = [];
        const styleBlockRegex = /<style[^>]*>([\s\S]*?)<\/style>/gi;
        const ruleRegex = /([^{}]+)\{([^{}]+)\}/g;

        for (const file of svelteFiles) {
            const content = fs.readFileSync(file, "utf8");
            let block: RegExpExecArray | null;
            while ((block = styleBlockRegex.exec(content)) !== null) {
                let rule: RegExpExecArray | null;
                while ((rule = ruleRegex.exec(block[1])) !== null) {
                    const selector = rule[1].trim();
                    const body = rule[2];
                    if (body.includes("theme-ignore")) {
                        continue;
                    }
                    const setsHeaderBg =
                        /background(?:-color)?\s*:\s*var\(--arbour-bg-header(?:-active)?\)/.test(
                            body,
                        );
                    const setsHeaderText = /color\s*:\s*var\(--arbour-text-on-header/.test(body);
                    if (setsHeaderBg && !setsHeaderText) {
                        violations.push(`${path.relative(FRONTEND_SRC, file)} (${selector})`);
                    }
                }
            }
        }

        expect(violations).toEqual([]);
    });
});
