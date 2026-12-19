import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const VARS_SCSS_PATH = path.resolve(import.meta.dir, "../../styles/vars.scss");

type RGB = { r: number; g: number; b: number; a: number };

const REQUIRED_TOKENS = [
    "--arbour-primary",
    "--arbour-secondary",
    "--arbour-info",
    "--arbour-success",
    "--arbour-danger",
    "--arbour-warning",
    "--arbour-maintenance",
    "--arbour-selection-bg",
    "--arbour-selection-color",
    "--arbour-bg-body",
    "--arbour-bg",
    "--arbour-bg-deep",
    "--arbour-bg-input-group",
    "--arbour-border",
    "--arbour-bg-header",
    "--arbour-bg-header-active",
    "--arbour-text",
    "--arbour-text-muted",
    "--arbour-text-subtle",
    "--arbour-text-on-primary",
    "--arbour-text-on-success",
    "--arbour-text-on-info",
    "--arbour-text-on-warning",
    "--arbour-text-on-danger",
    "--arbour-text-on-maintenance",
    "--arbour-text-on-header",
] as const;

const CONTRAST_PAIRS: Array<{ label: string; fg: string; bg: string; minRatio: number }> = [
    { label: "text on bg", fg: "--arbour-text", bg: "--arbour-bg", minRatio: 4.5 },
    { label: "text on bg-body", fg: "--arbour-text", bg: "--arbour-bg-body", minRatio: 4.5 },
    {
        label: "text on bg-input-group",
        fg: "--arbour-text",
        bg: "--arbour-bg-input-group",
        minRatio: 4.5,
    },
    { label: "text-muted on bg", fg: "--arbour-text-muted", bg: "--arbour-bg", minRatio: 4.5 },
    {
        label: "text-muted on bg-body",
        fg: "--arbour-text-muted",
        bg: "--arbour-bg-body",
        minRatio: 4.5,
    },
    { label: "text-subtle on bg", fg: "--arbour-text-subtle", bg: "--arbour-bg", minRatio: 4.5 },
    {
        label: "text-on-header on bg-header",
        fg: "--arbour-text-on-header",
        bg: "--arbour-bg-header",
        minRatio: 4.5,
    },
    {
        label: "text-on-header on bg-header-active",
        fg: "--arbour-text-on-header",
        bg: "--arbour-bg-header-active",
        minRatio: 4.5,
    },
    {
        label: "selection-color on selection-bg",
        fg: "--arbour-selection-color",
        bg: "--arbour-selection-bg",
        minRatio: 4.5,
    },
    {
        label: "text-on-primary on primary",
        fg: "--arbour-text-on-primary",
        bg: "--arbour-primary",
        minRatio: 4.5,
    },
    {
        label: "text-on-success on success",
        fg: "--arbour-text-on-success",
        bg: "--arbour-success",
        minRatio: 4.5,
    },
    {
        label: "text-on-info on info",
        fg: "--arbour-text-on-info",
        bg: "--arbour-info",
        minRatio: 4.5,
    },
    {
        label: "text-on-warning on warning",
        fg: "--arbour-text-on-warning",
        bg: "--arbour-warning",
        minRatio: 4.5,
    },
    {
        label: "text-on-danger on danger",
        fg: "--arbour-text-on-danger",
        bg: "--arbour-danger",
        minRatio: 4.5,
    },
    {
        label: "text-on-maintenance on maintenance",
        fg: "--arbour-text-on-maintenance",
        bg: "--arbour-maintenance",
        minRatio: 4.5,
    },
];

function parseThemes(scss: string): Map<string, Record<string, string>> {
    const cleaned = scss.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

    const themes = new Map<string, Record<string, string>>();
    const blockRegex = /(:root|\[data-theme="([^"]+)"\])\s*\{([\s\S]*?)\}/g;

    let match: RegExpExecArray | null;
    while ((match = blockRegex.exec(cleaned)) !== null) {
        const themeName = match[2] ?? "arbour";
        const body = match[3];
        const vars: Record<string, string> = {};
        const declRegex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
        let decl: RegExpExecArray | null;
        while ((decl = declRegex.exec(body)) !== null) {
            vars[decl[1]] = decl[2].trim();
        }
        themes.set(themeName, vars);
    }

    return themes;
}

function resolveVar(
    name: string,
    themeVars: Record<string, string>,
    rootVars: Record<string, string>,
    depth = 0,
): string {
    if (depth > 10) {
        throw new Error(`Circular CSS var reference: ${name}`);
    }
    const raw = themeVars[name] ?? rootVars[name];
    if (!raw) {
        throw new Error(`Missing CSS token: ${name}`);
    }
    const varRef = /^var\((--[a-z0-9-]+)\)$/i.exec(raw);
    if (varRef) {
        return resolveVar(varRef[1], themeVars, rootVars, depth + 1);
    }
    return raw;
}

function parseColor(value: string): RGB {
    const hex3 = /^#([0-9a-f]{3})$/i.exec(value);
    if (hex3) {
        const [r, g, b] = hex3[1].split("").map((c) => parseInt(c + c, 16));
        return { r, g, b, a: 1 };
    }
    const hex6 = /^#([0-9a-f]{6})$/i.exec(value);
    if (hex6) {
        const h = hex6[1];
        return {
            r: parseInt(h.slice(0, 2), 16),
            g: parseInt(h.slice(2, 4), 16),
            b: parseInt(h.slice(4, 6), 16),
            a: 1,
        };
    }
    const rgba =
        /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(value);
    if (rgba) {
        return {
            r: Number(rgba[1]),
            g: Number(rgba[2]),
            b: Number(rgba[3]),
            a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
        };
    }
    throw new Error(`Unsupported color format: '${value}'`);
}

function compositeOver(fg: RGB, bg: RGB): RGB {
    if (fg.a >= 1) {
        return fg;
    }
    const a = fg.a;
    return {
        r: Math.round(fg.r * a + bg.r * (1 - a)),
        g: Math.round(fg.g * a + bg.g * (1 - a)),
        b: Math.round(fg.b * a + bg.b * (1 - a)),
        a: 1,
    };
}

function relativeLuminance(c: RGB): number {
    const channel = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

function contrastRatio(fgColor: RGB, bgColor: RGB): number {
    const fg = compositeOver(fgColor, bgColor);
    const l1 = relativeLuminance(fg);
    const l2 = relativeLuminance(bgColor);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
}

const scssSource = fs.readFileSync(VARS_SCSS_PATH, "utf8");
const themes = parseThemes(scssSource);
const rootVars = themes.get("arbour") ?? {};

describe("Theme token contract & WCAG 2.1 AA contrast", () => {
    test("discovers all themes from vars.scss", () => {
        expect(themes.size).toBeGreaterThanOrEqual(6);
        expect(themes.has("arbour")).toBe(true);
        expect(themes.has("dockge")).toBe(true);
    });

    for (const [themeName, themeVars] of themes.entries()) {
        describe(`theme: ${themeName}`, () => {
            test("defines all required semantic tokens", () => {
                const missing = REQUIRED_TOKENS.filter((token) => !(token in themeVars));
                expect(missing).toEqual([]);
            });

            for (const pair of CONTRAST_PAIRS) {
                test(`${pair.label} meets ${pair.minRatio}:1 contrast`, () => {
                    const fgRaw = resolveVar(pair.fg, themeVars, rootVars);
                    const bgRaw = resolveVar(pair.bg, themeVars, rootVars);
                    const ratio = contrastRatio(parseColor(fgRaw), parseColor(bgRaw));
                    expect(ratio).toBeGreaterThanOrEqual(pair.minRatio);
                });
            }
        });
    }
});
