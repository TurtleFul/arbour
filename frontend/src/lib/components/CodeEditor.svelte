<script lang="ts">
    import { onMount, onDestroy } from "svelte";
    import {
        EditorView,
        keymap,
        lineNumbers,
        highlightActiveLine,
        highlightActiveLineGutter,
        drawSelection,
    } from "@codemirror/view";
    import { EditorState, Compartment } from "@codemirror/state";
    import {
        HighlightStyle,
        syntaxHighlighting,
        indentOnInput,
        bracketMatching,
        foldGutter,
        foldKeymap,
    } from "@codemirror/language";
    import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
    import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
    import {
        closeBrackets,
        closeBracketsKeymap,
        autocompletion,
        completionKeymap,
    } from "@codemirror/autocomplete";
    import { tags } from "@lezer/highlight";
    import { yaml } from "@codemirror/lang-yaml";
    import { json } from "@codemirror/lang-json";
    import { themeStore } from "#lib/stores/theme.svelte";

    let {
        value = $bindable(""),
        lang = "yaml" as "yaml" | "json" | "env",
        isReadonly = false,
        onfocus = undefined,
        onblur = undefined,
    }: {
        value?: string;
        lang?: "yaml" | "json" | "env";
        isReadonly?: boolean;
        onfocus?: () => void;
        onblur?: () => void;
    } = $props();

    let editorEl: HTMLDivElement;
    let view: EditorView;
    let lastEditorValue = "";

    const langComp = new Compartment();
    const editableComp = new Compartment();
    const readOnlyComp = new Compartment();
    const editorThemeComp = new Compartment();

    const arbourHighlight = HighlightStyle.define([
        { tag: tags.keyword, color: "var(--arbour-primary)" },
        { tag: tags.bool, color: "var(--arbour-primary)" },
        { tag: tags.tagName, color: "var(--arbour-primary)" },
        { tag: tags.string, color: "var(--arbour-code-string, var(--arbour-warning))" },
        { tag: tags.number, color: "var(--arbour-code-number, var(--arbour-danger))" },
        { tag: tags.propertyName, color: "var(--arbour-code-key, var(--arbour-info))" },
        { tag: tags.attributeName, color: "var(--arbour-code-key, var(--arbour-info))" },
        { tag: tags.labelName, color: "var(--arbour-code-key, var(--arbour-info))" },
        { tag: tags.typeName, color: "var(--arbour-maintenance)" },
        { tag: tags.variableName, color: "var(--arbour-text)" },
        { tag: tags.null, color: "var(--arbour-code-muted, var(--arbour-text-muted))" },
        {
            tag: tags.comment,
            color: "var(--arbour-code-muted, var(--arbour-text-muted))",
            fontStyle: "italic",
        },
        { tag: tags.meta, color: "var(--arbour-code-muted, var(--arbour-text-muted))" },
        { tag: tags.operator, color: "var(--arbour-code-muted, var(--arbour-text-subtle))" },
        { tag: tags.punctuation, color: "var(--arbour-code-muted, var(--arbour-text-subtle))" },
        {
            tag: tags.link,
            color: "var(--arbour-code-key, var(--arbour-info))",
            textDecoration: "underline",
        },
    ]);

    const baseTheme = EditorView.theme({
        "&": { height: "100%" },
        ".cm-content": { fontFamily: "'JetBrains Mono', monospace", fontSize: "14px" },
        ".cm-gutterElement": { fontFamily: "'JetBrains Mono', monospace", fontSize: "14px" },
    });

    const selectionTheme = EditorView.theme({
        "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
            backgroundColor: "var(--arbour-selection-bg) !important",
        },
        "&.cm-focused .cm-selectionLayer .cm-selectionBackground": {
            backgroundColor: "var(--arbour-selection-bg) !important",
        },
        "& .cm-content ::selection": { backgroundColor: "transparent !important" },
        "& .cm-line ::selection": { backgroundColor: "transparent !important" },
        "& ::selection": { backgroundColor: "transparent !important" },
    });

    const editorTheme = EditorView.theme({
        "&": { backgroundColor: "var(--arbour-bg-deep)", color: "var(--arbour-text)" },
        ".cm-content": { caretColor: "var(--arbour-primary)" },
        ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--arbour-primary)" },
        ".cm-gutters": {
            backgroundColor: "var(--arbour-bg)",
            color: "var(--arbour-text-muted)",
            borderRight: "1px solid var(--arbour-border)",
        },
        ".cm-lineNumbers .cm-gutterElement": { color: "var(--arbour-text-muted)" },
        ".cm-activeLineGutter": { backgroundColor: "var(--arbour-bg-header)" },
        ".cm-activeLine": {
            backgroundColor: "color-mix(in srgb, var(--arbour-primary) 5%, transparent)",
        },
        ".cm-matchingBracket": {
            color: "var(--arbour-primary) !important",
            backgroundColor: "color-mix(in srgb, var(--arbour-primary) 15%, transparent)",
        },
        ".cm-tooltip": {
            backgroundColor: "var(--arbour-bg)",
            border: "1px solid var(--arbour-border)",
            color: "var(--arbour-text)",
        },
        ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
            backgroundColor: "var(--arbour-bg-header-active)",
        },
    });

    function themeExtensions(_theme: string) {
        return [editorTheme, syntaxHighlighting(arbourHighlight)];
    }

    function getLangExtension(l: string) {
        if (l === "yaml" || l === "env") {
            return yaml();
        }
        if (l === "json") {
            return json();
        }
        return [];
    }

    $effect(() => {
        const l = lang;
        if (!view) {
            return;
        }
        view.dispatch({ effects: langComp.reconfigure(getLangExtension(l)) });
    });

    $effect(() => {
        const theme = themeStore.colorTheme;
        if (!view) {
            return;
        }
        view.dispatch({ effects: editorThemeComp.reconfigure(themeExtensions(theme)) });
    });

    $effect(() => {
        const ro = isReadonly;
        if (!view) {
            return;
        }
        view.dispatch({
            effects: [
                editableComp.reconfigure(EditorView.editable.of(!ro)),
                readOnlyComp.reconfigure(EditorState.readOnly.of(ro)),
            ],
        });
    });

    // Replace only the changed range (common prefix/suffix stripped) so CodeMirror
    // maps selection and scroll position through external updates instead of
    // resetting them, e.g. when a poll delivers a compose file changed on disk.
    function minimalDiff(current: string, next: string) {
        let from = 0;
        const minLen = Math.min(current.length, next.length);
        while (from < minLen && current[from] === next[from]) {
            from++;
        }
        let curEnd = current.length;
        let nextEnd = next.length;
        while (curEnd > from && nextEnd > from && current[curEnd - 1] === next[nextEnd - 1]) {
            curEnd--;
            nextEnd--;
        }
        return { from, to: curEnd, insert: next.slice(from, nextEnd) };
    }

    $effect(() => {
        const next = value; // read first so this effect always tracks `value`, even
        // on the initial run before `view` is assigned
        if (!view || next === lastEditorValue) {
            return;
        }
        const current = view.state.doc.toString();
        if (current !== next) {
            view.dispatch({ changes: minimalDiff(current, next) });
        }
        lastEditorValue = next;
    });

    onMount(() => {
        view = new EditorView({
            state: EditorState.create({
                doc: value,
                extensions: [
                    baseTheme,
                    selectionTheme,
                    editorThemeComp.of(themeExtensions(themeStore.colorTheme)),
                    lineNumbers(),
                    highlightActiveLine(),
                    highlightActiveLineGutter(),
                    foldGutter(),
                    drawSelection(),
                    history(),
                    indentOnInput(),
                    bracketMatching(),
                    closeBrackets(),
                    autocompletion(),
                    highlightSelectionMatches(),
                    EditorView.lineWrapping,
                    langComp.of(getLangExtension(lang)),
                    editableComp.of(EditorView.editable.of(!isReadonly)),
                    readOnlyComp.of(EditorState.readOnly.of(isReadonly)),
                    keymap.of([
                        ...closeBracketsKeymap,
                        ...defaultKeymap,
                        ...searchKeymap,
                        ...historyKeymap,
                        ...foldKeymap,
                        ...completionKeymap,
                        indentWithTab,
                    ]),
                    EditorView.updateListener.of((update) => {
                        if (update.docChanged) {
                            lastEditorValue = update.state.doc.toString();
                            value = lastEditorValue;
                        }
                        if (update.focusChanged) {
                            if (update.view.hasFocus) {
                                onfocus?.();
                            } else {
                                onblur?.();
                            }
                        }
                    }),
                ],
            }),
            parent: editorEl,
        });
        lastEditorValue = value;
    });

    onDestroy(() => view?.destroy());
</script>

<div class={["code-editor", { "code-editor-readonly": isReadonly }]} bind:this={editorEl}></div>

<style>
    .code-editor {
        height: 100%;
        overflow: auto;
        border-radius: var(--arbour-radius);
    }

    :global(.code-editor .cm-editor) {
        height: 100%;
        border-radius: var(--arbour-radius);
    }

    :global(.code-editor .cm-editor .cm-scroller) {
        border-radius: var(--arbour-radius);
    }

    .code-editor-readonly :global(.cm-editor) {
        background-color: transparent;
        color: var(--arbour-text);
    }

    .code-editor-readonly :global(.cm-gutters) {
        display: none;
    }

    .code-editor-readonly :global(.cm-activeLine) {
        background-color: transparent;
    }

    .code-editor-readonly :global(.cm-cursor) {
        display: none;
    }
</style>
