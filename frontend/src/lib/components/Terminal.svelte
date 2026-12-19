<script lang="ts">
    import { onMount, onDestroy } from "svelte";
    import { Terminal as XTerm } from "@xterm/xterm";
    import { FitAddon } from "@xterm/addon-fit";
    import { socketStore } from "#lib/stores/socket.svelte";
    import type { SocketRes } from "#lib/types";
    import { TERMINAL_COLS, TERMINAL_ROWS } from "../../../../common/util-common";

    const {
        name,
        endpoint,
        rows = TERMINAL_ROWS,
        cols = TERMINAL_COLS,
        mode = "displayOnly",
        timestampMode = "full",
        onhasdata = undefined,
    }: {
        name: string;
        endpoint: string;
        stackName?: string;
        serviceName?: string;
        shell?: string;
        rows?: number;
        cols?: number;
        mode?: "displayOnly" | "mainTerminal" | "interactive";
        timestampMode?: "full" | "short" | "none";
        onhasdata?: () => void;
    } = $props();

    const ISO_TS_RE = /\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
    const APACHE_TS_RE = /\[\d{2}\/\w+\/\d{4}:(\d{2}:\d{2}:\d{2}) [+-]\d{4}\]/g;
    const SPACE_DATE_TS_RE = /\d{4}[-/]\d{2}[-/]\d{2} (\d{2}:\d{2}:\d{2})(?:\.\d+)?/g;

    let terminalEl: HTMLDivElement;
    let terminal: XTerm;
    let fitAddon: FitAddon;
    let resizeObserver: ResizeObserver | undefined;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let lastRows = 0;
    let lastCols = 0;
    let terminalInputBuffer = "";
    let cursorPosition = 0;
    // Plain (non-reactive) flags, won't re-trigger $effect. Set on the first
    // successful fit+bind (once the container has a size), not in onMount.
    let mounted = false;
    let boundEndpoint = "";
    let boundName = "";

    function makeTimestampTransform(m: string): ((data: string) => string) | null {
        if (m === "full") {
            return null;
        }
        if (m === "none") {
            return (data) =>
                data.replace(ISO_TS_RE, "").replace(APACHE_TS_RE, "").replace(SPACE_DATE_TS_RE, "");
        }
        return (data) =>
            data
                .replace(ISO_TS_RE, (_, t: string) => t)
                .replace(APACHE_TS_RE, (_, t: string) => t)
                .replace(SPACE_DATE_TS_RE, (_, t: string) => t);
    }

    function clearTerminal() {
        terminal.clear();
        terminalInputBuffer = "";
        cursorPosition = 0;
    }

    function resetTerminal() {
        terminal.reset();
        terminalInputBuffer = "";
        cursorPosition = 0;
    }

    function removeInput() {
        const backspaceCount = terminalInputBuffer.length;
        terminal.write("\b \b".repeat(backspaceCount));
        cursorPosition = 0;
        terminalInputBuffer = "";
    }

    function bind(ep?: string, n?: string) {
        const resolvedEndpoint = ep ?? endpoint;
        const resolvedName = n ?? name;
        if (resolvedName) {
            if (boundName && (boundName !== resolvedName || boundEndpoint !== resolvedEndpoint)) {
                socketStore.unbindTerminal(boundEndpoint, boundName, terminal);
            }
            boundEndpoint = resolvedEndpoint;
            boundName = resolvedName;
            socketStore.bindTerminal(resolvedEndpoint, resolvedName, terminal);
        }
    }

    function rebind() {
        socketStore.setTerminalTransform(name, makeTimestampTransform(timestampMode));
        clearTerminal();
        bind();
    }

    function updateTerminalSize() {
        // Fitting against a hidden or not-yet-laid-out container (e.g. a dialog
        // before showModal()) yields a garbage 1–2 column terminal, so only fit
        // when the element has real dimensions.
        if (!terminalEl.clientWidth || !terminalEl.clientHeight) {
            return;
        }
        if (!fitAddon) {
            fitAddon = new FitAddon();
            terminal.loadAddon(fitAddon);
        }
        fitAddon.fit();
    }

    function mainTerminalConfig() {
        terminal.onKey((e) => {
            const code = e.key.charCodeAt(0);

            if (e.key === "\r") {
                if (terminalInputBuffer.length === 0) {
                    return;
                }
                const buffer = terminalInputBuffer;
                removeInput();
                socketStore.emitAgent(
                    endpoint,
                    "terminalInput",
                    name,
                    buffer + e.key,
                    (res: { ok?: boolean; msg?: string }) => {
                        if (res && !res.ok && res.msg) {
                            socketStore.toastError(res.msg);
                        }
                    },
                );
            } else if (code === 127) {
                if (cursorPosition > 0) {
                    terminal.write("\b \b");
                    cursorPosition--;
                    terminalInputBuffer = terminalInputBuffer.slice(0, -1);
                }
            } else if (e.key === "[A" || e.key === "[B") {
                // UP/DOWN — no-op
            } else if (e.key === "") {
                socketStore.emitAgent(endpoint, "terminalInput", name, e.key);
                removeInput();
            } else {
                cursorPosition++;
                terminalInputBuffer += e.key;
                terminal.write(e.key);
            }
        });
    }

    function interactiveTerminalConfig() {
        terminal.onKey((e) => {
            socketStore.emitAgent(
                endpoint,
                "terminalInput",
                name,
                e.key,
                (res: { ok: boolean; msg: string }) => {
                    if (!res.ok) {
                        socketStore.toastError(res.msg);
                    }
                },
            );
        });
    }

    $effect(() => {
        const mode_ = timestampMode; // track reactively
        const ep_ = endpoint;
        const name_ = name;
        if (!mounted) {
            return;
        } // skip initial run — onMount handles setup
        socketStore.setTerminalTransform(name_, makeTimestampTransform(mode_));
        if (name_ !== boundName || ep_ !== boundEndpoint) {
            bind(ep_, name_);
        } else {
            terminal.reset();
            bind(ep_, name_);
        }
    });

    onMount(() => {
        terminal = new XTerm({
            fontSize: 14,
            fontFamily: "'JetBrains Mono', monospace",
            cursorBlink: mode !== "displayOnly",
            cols,
            rows,
        });

        if (mode === "mainTerminal") {
            mainTerminalConfig();
        } else if (mode === "interactive") {
            interactiveTerminalConfig();
        }

        terminal.open(terminalEl);

        if (mode !== "displayOnly") {
            terminal.focus();
        }

        terminal.onCursorMove(() => onhasdata?.());

        // Defer the first fit + bind until the container actually has a size —
        // inside a dialog the element is 0×0 until showModal() runs, and binding
        // earlier replays the buffer into a mis-sized terminal. The observer also
        // handles window resizes and layout changes afterwards.
        resizeObserver = new ResizeObserver(() => {
            if (!terminalEl.clientWidth || !terminalEl.clientHeight) {
                return;
            }
            if (!mounted) {
                updateTerminalSize();
                lastRows = terminal.rows;
                lastCols = terminal.cols;
                mounted = true;
                socketStore.setTerminalTransform(name, makeTimestampTransform(timestampMode));
                bind();
                if (mode === "mainTerminal") {
                    socketStore.emitAgent(endpoint, "mainTerminal", name, (res: SocketRes) => {
                        if (!res.ok) {
                            socketStore.toastRes(res);
                        }
                    });
                }
                return;
            }
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                if (!terminalEl?.clientWidth || !terminalEl?.clientHeight) {
                    return;
                }
                updateTerminalSize();
                if (
                    mode !== "displayOnly" &&
                    (terminal.rows !== lastRows || terminal.cols !== lastCols)
                ) {
                    lastRows = terminal.rows;
                    lastCols = terminal.cols;
                    socketStore.emitAgent(
                        endpoint,
                        "terminalResize",
                        name,
                        terminal.rows,
                        terminal.cols,
                    );
                }
            }, 50);
        });
        resizeObserver.observe(terminalEl);
    });

    onDestroy(() => {
        clearTimeout(resizeTimer);
        resizeObserver?.disconnect();
        // Pass this instance so other consumers of the same terminal name (e.g. an
        // inline log behind a closing modal) keep their stream; unbindTerminal only
        // leaves server-side and clears the transform when the last one detaches.
        socketStore.unbindTerminal(boundEndpoint || endpoint, boundName || name, terminal);
        terminal?.dispose();
    });

    export { clearTerminal, resetTerminal, bind, rebind, updateTerminalSize };
</script>

<div class="terminal-wrap">
    <div bind:this={terminalEl} class="main-terminal"></div>
</div>

<style>
    .terminal-wrap {
        background-color: #000; /* theme-ignore: xterm canvas background */
        padding: 10px;
        height: 100%;
    }

    .main-terminal {
        height: 100%;
    }

    :global(.terminal-wrap .xterm) {
        height: 100%;
    }
</style>
