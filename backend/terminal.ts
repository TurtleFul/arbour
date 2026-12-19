import type { ArbourServer } from "./arbour-server";
import * as os from "node:os";
import { LimitQueue } from "./utils/limit-queue";
import type { ArbourSocket } from "./util-server";
import { ValidationError } from "./util-server";
import { PROGRESS_TERMINAL_ROWS, TERMINAL_COLS, TERMINAL_ROWS } from "../common/util-common";
import { log } from "./log";

/**
 * Terminal for running commands, no user interaction
 */
export class Terminal {
    protected static terminalMap: Map<string, Terminal> = new Map();

    protected _proc?: Bun.Subprocess;
    protected server: ArbourServer;
    protected buffer: LimitQueue<string> = new LimitQueue(100, 256 * 1024, (s) =>
        Buffer.byteLength(s, "utf8"),
    );
    protected _name: string;
    protected forceKillTimer?: ReturnType<typeof setTimeout>;

    protected file: string;
    protected args: string[];
    protected cwd: string;
    protected callback?: (exitCode: number) => void;

    protected _rows: number = TERMINAL_ROWS;
    protected _cols: number = TERMINAL_COLS;

    public enableKeepAlive: boolean = false;
    public showExitStatus: boolean = false;
    protected keepAliveInterval?: NodeJS.Timeout;
    protected kickDisconnectedClientsInterval?: NodeJS.Timeout;

    protected socketList: Record<string, ArbourSocket> = {};

    constructor(
        server: ArbourServer,
        name: string,
        file: string,
        args: string | string[],
        cwd: string,
    ) {
        this.server = server;
        this._name = name;
        this.file = file;
        this.args = Array.isArray(args) ? args : [args];
        this.cwd = cwd;

        const existing = Terminal.terminalMap.get(this.name);
        if (existing && existing !== this) {
            existing.close();
        }
        Terminal.terminalMap.set(this.name, this);
    }

    get rows() {
        return this._rows;
    }

    set rows(rows: number) {
        this._rows = rows;
    }

    get cols() {
        return this._cols;
    }

    set cols(cols: number) {
        this._cols = cols;
    }

    public start() {
        log.debug("Terminal", "Terminal " + this.name + " starting");

        if (this._proc) {
            return;
        }

        this.kickDisconnectedClientsInterval = setInterval(() => {
            for (const socketID in this.socketList) {
                const socket = this.socketList[socketID];
                if (!socket.connected) {
                    log.debug(
                        "Terminal",
                        "Kicking disconnected client " + socket.id + " from terminal " + this.name,
                    );
                    this.leave(socket);
                }
            }
        }, 60 * 1000);

        if (this.enableKeepAlive) {
            log.debug("Terminal", "Keep alive enabled for terminal " + this.name);

            this.keepAliveInterval = setInterval(() => {
                const numClients = Object.keys(this.socketList).length;

                if (numClients === 0) {
                    log.debug("Terminal", "Terminal " + this.name + " has no client, closing...");
                    this.close();
                } else {
                    log.debug(
                        "Terminal",
                        "Terminal " + this.name + " has " + numClients + " client(s)",
                    );
                }
            }, 60 * 1000);
        } else {
            log.debug("Terminal", "Keep alive disabled for terminal " + this.name);
        }

        try {
            const cmdLine = this.file + " " + this.args.join(" ") + "\r\n";
            this.buffer.pushItem(cmdLine);
            for (const socketID in this.socketList) {
                const socket = this.socketList[socketID];
                socket.emitAgent("terminalWrite", this.name, cmdLine);
            }

            const decoder = new TextDecoder("utf-8");
            const proc = Bun.spawn([this.file, ...this.args], {
                cwd: this.cwd,
                env: {
                    ...process.env,
                    TERM: "xterm-256color",
                },
                terminal: {
                    cols: this._cols,
                    rows: this._rows,
                    data: (_terminal, data) => {
                        const text = decoder.decode(data, { stream: true });
                        if (text) {
                            this.onData(text);
                        }
                    },
                },
            });
            this._proc = proc;

            void proc.exited.then((exitCode) => {
                const tail = decoder.decode();
                if (tail) {
                    this.onData(tail);
                }
                try {
                    proc.terminal?.close();
                } catch {
                    // ignore if already closed
                }
                if (this._proc === proc) {
                    this.exit({ exitCode });
                }
            });
        } catch (error) {
            if (error instanceof Error) {
                clearInterval(this.keepAliveInterval);

                log.error("Terminal", "Failed to start terminal: " + error.message);
                const parsed = Number(error.message.split(" ").pop());
                const exitCode = Number.isFinite(parsed) ? parsed : 1;
                this.exit({
                    exitCode,
                });
            }
        }
    }

    protected onData(data: string) {
        this.buffer.pushItem(data);

        for (const socketID in this.socketList) {
            const socket = this.socketList[socketID];
            socket.emitAgent("terminalWrite", this.name, data);
        }
    }

    protected exit = (res: { exitCode: number; signal?: number | undefined }) => {
        if (this.showExitStatus) {
            const statusLine =
                res.exitCode === 0
                    ? "\r\n\x1b[32m✔ Done\x1b[0m\r\n"
                    : `\r\n\x1b[31m✖ Exited with code ${res.exitCode}\x1b[0m\r\n`;
            this.onData(statusLine);
        }

        for (const socketID in this.socketList) {
            const socket = this.socketList[socketID];
            socket.emitAgent("terminalExit", this.name, res.exitCode);
        }

        this.socketList = {};

        Terminal.terminalMap.delete(this.name);
        log.debug("Terminal", "Terminal " + this.name + " exited with code " + res.exitCode);

        clearInterval(this.keepAliveInterval);
        clearInterval(this.kickDisconnectedClientsInterval);
        if (this.forceKillTimer) {
            clearTimeout(this.forceKillTimer);
            this.forceKillTimer = undefined;
        }

        this._proc = undefined;

        if (this.callback) {
            this.callback(res.exitCode);
        }
    };

    public onExit(callback: (exitCode: number) => void) {
        this.callback = callback;
    }

    public join(socket: ArbourSocket) {
        log.debug("Terminal", "Terminal " + this.name + " socket " + socket.id + " joining");

        this.socketList[socket.id] = socket;
    }

    public leave(socket: ArbourSocket) {
        log.debug("Terminal", "Terminal " + this.name + " socket " + socket.id + " leaving");

        delete this.socketList[socket.id];
    }

    public get name() {
        return this._name;
    }

    getBuffer(): string {
        if (this.buffer.length === 0) {
            return "";
        }
        return this.buffer.join("");
    }

    public resize(cols: number, rows: number) {
        if (!Number.isFinite(cols) || !Number.isFinite(rows)) {
            return;
        }
        const safeCols = Math.min(500, Math.max(1, Math.floor(cols)));
        const safeRows = Math.min(500, Math.max(1, Math.floor(rows)));
        this._cols = safeCols;
        this._rows = safeRows;
        this._proc?.terminal?.resize(safeCols, safeRows);
    }

    close() {
        clearInterval(this.keepAliveInterval);
        clearInterval(this.kickDisconnectedClientsInterval);
        if (!this._proc) {
            Terminal.terminalMap.delete(this.name);
            return;
        }
        const proc = this._proc;
        try {
            proc.kill("SIGTERM");
        } catch {
            // ignore if already exited
        }
        if (!this.forceKillTimer) {
            this.forceKillTimer = setTimeout(() => {
                this.forceKillTimer = undefined;
                if (this._proc === proc) {
                    try {
                        proc.kill("SIGKILL");
                    } catch {
                        // ignore
                    }
                    try {
                        proc.terminal?.close();
                    } catch {
                        // ignore
                    }
                    this._proc = undefined;
                    if (Terminal.terminalMap.get(this.name) === this) {
                        Terminal.terminalMap.delete(this.name);
                    }
                }
            }, 5_000);
            this.forceKillTimer.unref?.();
        }
    }

    public static getTerminal(name: string): Terminal | undefined {
        return Terminal.terminalMap.get(name);
    }

    public static getOrCreateTerminal(
        server: ArbourServer,
        name: string,
        file: string,
        args: string | string[],
        cwd: string,
    ): Terminal {
        let terminal = Terminal.getTerminal(name);
        if (!terminal) {
            terminal = new Terminal(server, name, file, args, cwd);
        }
        return terminal;
    }

    public static exec(
        server: ArbourServer,
        socket: ArbourSocket | undefined,
        terminalName: string,
        file: string,
        args: string | string[],
        cwd: string,
        timeoutMs = 600_000,
    ): Promise<number> {
        return new Promise((resolve, reject) => {
            if (Terminal.terminalMap.has(terminalName)) {
                reject(
                    new ValidationError(
                        "Another operation is already running, please try again later.",
                    ),
                );
                return;
            }

            let terminal = new Terminal(server, terminalName, file, args, cwd);
            terminal.rows = PROGRESS_TERMINAL_ROWS;
            terminal.showExitStatus = true;

            if (socket) {
                terminal.join(socket);
            }

            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            if (timeoutMs > 0) {
                timer = setTimeout(() => {
                    if (!settled) {
                        settled = true;
                        terminal.close();
                        reject(new Error(`Terminal command timed out after ${timeoutMs}ms`));
                    }
                }, timeoutMs);
                timer.unref?.();
            }

            terminal.onExit((exitCode: number) => {
                if (timer) {
                    clearTimeout(timer);
                }
                if (!settled) {
                    settled = true;
                    resolve(exitCode);
                }
            });
            terminal.start();
        });
    }

    public static getTerminalCount() {
        return Terminal.terminalMap.size;
    }

    /**
     * Close every open terminal and kill its underlying process.
     * Used on server shutdown so no spawned PTYs outlive the server.
     */
    public static closeAll() {
        for (const terminal of Terminal.terminalMap.values()) {
            terminal.close();
        }
        Terminal.terminalMap.clear();
    }
}

/**
 * Interactive terminal — used for container exec
 */
export class InteractiveTerminal extends Terminal {
    public write(input: string) {
        this._proc?.terminal?.write(input);
    }
}

/**
 * User interactive terminal — bash or powershell console (behind ARBOUR_ENABLE_CONSOLE flag).
 */
export class MainTerminal extends InteractiveTerminal {
    constructor(server: ArbourServer, name: string) {
        if (!server.config.enableConsole) {
            throw new Error("Console is not enabled.");
        }

        let shell;
        if (os.platform() === "win32") {
            if (Bun.which("pwsh.exe") !== null) {
                shell = "pwsh.exe";
            } else {
                shell = "powershell.exe";
            }
        } else {
            shell = "bash";
        }
        super(server, name, shell, [], server.stacksDir);
    }
}
