import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import sveltePlugin from "eslint-plugin-svelte";
import svelteParser from "svelte-eslint-parser";
import globals from "globals";

export default [
    eslint.configs.recommended,
    ...tseslint.configs.recommended,
    ...sveltePlugin.configs["flat/recommended"],
    {
        languageOptions: {
            globals: {
                ...globals.browser,
                ...globals.node,
                FRONTEND_VERSION: "readonly",
            },
        },
    },
    {
        files: ["**/*.svelte"],
        languageOptions: {
            parser: svelteParser,
            parserOptions: {
                parser: tseslint.parser,
            },
        },
    },
    {
        files: ["**/*.svelte.ts", "**/*.svelte.js"],
        languageOptions: {
            parser: tseslint.parser,
        },
    },
    {
        rules: {
            yoda: "error",
            camelcase: "off",
            "no-unused-vars": [
                "warn",
                {
                    args: "none",
                    caughtErrors: "none",
                },
            ],
            curly: "error",
            "no-var": "error",
            "no-constant-condition": [
                "error",
                {
                    checkLoops: false,
                },
            ],
            "no-extra-boolean-cast": "off",
            "no-unneeded-ternary": "error",
            "no-empty": [
                "error",
                {
                    allowEmptyCatch: true,
                },
            ],
            "no-control-regex": "off",
            "one-var": ["error", "never"],
            "@typescript-eslint/ban-ts-comment": [
                "error",
                {
                    "ts-ignore": true,
                    "ts-expect-error": "allow-with-description",
                    minimumDescriptionLength: 3,
                },
            ],
            "@typescript-eslint/consistent-type-imports": [
                "error",
                {
                    fixStyle: "separate-type-imports",
                },
            ],
            "@typescript-eslint/no-explicit-any": "warn",
            "@typescript-eslint/no-unused-vars": [
                "warn",
                {
                    args: "none",
                    caughtErrors: "none",
                },
            ],
            "prefer-const": "off",
            "svelte/no-navigation-without-resolve": "off",
        },
    },
    {
        files: ["**/*.ts", "**/*.svelte"],
        rules: {
            "no-unused-vars": "off",
        },
    },
    {
        ignores: [
            "node_modules/",
            "frontend-dist/",
            "data/",
            "stacks/",
            ".dagger/",
            "**/.svelte-kit/",
        ],
    },
];
