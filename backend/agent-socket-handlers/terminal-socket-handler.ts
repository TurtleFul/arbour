import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";
import { callbackError, callbackResult, checkLogin, ValidationError } from "../util-server";
import { log } from "../log";
import { InteractiveTerminal, MainTerminal, Terminal } from "../terminal";
import { AgentSocketHandler } from "../agent-socket-handler";
import type { AgentSocket } from "../../common/agent-socket";

export class TerminalSocketHandler extends AgentSocketHandler {
    create(socket: ArbourSocket, server: ArbourServer, agentSocket: AgentSocket) {
        agentSocket.on("terminalInput", async (terminalName: unknown, cmd: unknown, callback) => {
            try {
                checkLogin(socket);

                if (typeof terminalName !== "string") {
                    throw new Error("Terminal name must be a string.");
                }

                if (typeof cmd !== "string") {
                    throw new Error("Command must be a string.");
                }

                let terminal = Terminal.getTerminal(terminalName);
                if (terminal instanceof InteractiveTerminal) {
                    //log.debug("terminalInput", "Terminal found, writing to terminal.");
                    terminal.write(cmd);
                } else {
                    throw new Error("Terminal not found or it is not a Interactive Terminal.");
                }
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // Main Terminal
        agentSocket.on("mainTerminal", async (terminalName: unknown, callback) => {
            try {
                checkLogin(socket);

                // Throw an error if console is not enabled
                if (!server.config.enableConsole) {
                    throw new ValidationError("Console is not enabled.");
                }

                // TODO: Reset the name here, force one main terminal for now
                terminalName = "console";

                if (typeof terminalName !== "string") {
                    throw new ValidationError("Terminal name must be a string.");
                }

                log.debug("mainTerminal", "Terminal name: " + terminalName);

                let terminal = Terminal.getTerminal(terminalName);

                if (!terminal) {
                    terminal = new MainTerminal(server, terminalName);
                    terminal.rows = 50;
                    log.debug("mainTerminal", "Terminal created");
                }

                terminal.join(socket);
                terminal.start();

                callbackResult(
                    {
                        ok: true,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // Check if MainTerminal is enabled
        agentSocket.on("checkMainTerminal", async (callback) => {
            try {
                checkLogin(socket);
                callbackResult(
                    {
                        ok: server.config.enableConsole,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // Join Output Terminal
        agentSocket.on("terminalJoin", async (terminalName: unknown, callback) => {
            if (typeof callback !== "function") {
                log.debug("console", "Callback is not a function.");
                return;
            }

            try {
                checkLogin(socket);
                if (typeof terminalName !== "string") {
                    throw new ValidationError("Terminal name must be a string.");
                }

                const terminal = Terminal.getTerminal(terminalName);
                // Re-subscribe this socket in case it previously left (e.g. modal close/rebind).
                // socketList is keyed by socket.id so calling join twice is idempotent.
                terminal?.join(socket);

                const buffer: string = terminal?.getBuffer() ?? "";

                if (!buffer) {
                    log.debug("console", "No buffer found.");
                }

                callback({
                    ok: true,
                    buffer,
                });
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // Join Output Terminal
        agentSocket.on("terminalLeave", async (terminalName: unknown, callback) => {
            if (typeof callback !== "function") {
                log.debug("console", "Callback is not a function.");
                return;
            }

            try {
                checkLogin(socket);
                if (typeof terminalName !== "string") {
                    throw new ValidationError("Terminal name must be a string.");
                }

                const terminal = Terminal.getTerminal(terminalName);
                if (terminal) {
                    terminal.leave(socket);
                }

                callback({
                    ok: true,
                });
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // Resize Terminal
        agentSocket.on(
            "terminalResize",
            async (terminalName: unknown, rows: unknown, cols: unknown) => {
                try {
                    checkLogin(socket);
                    if (typeof terminalName !== "string") {
                        throw new Error("Terminal name must be a string.");
                    }

                    if (typeof rows !== "number" || !Number.isFinite(rows) || rows <= 0) {
                        throw new Error("Rows must be a positive finite number.");
                    }
                    if (typeof cols !== "number" || !Number.isFinite(cols) || cols <= 0) {
                        throw new Error("Cols must be a positive finite number.");
                    }

                    let terminal = Terminal.getTerminal(terminalName);

                    // log.info("terminal", terminal);
                    if (terminal instanceof Terminal) {
                        terminal.resize(cols, rows);
                    } else {
                        throw new Error(`${terminalName} Terminal not found.`);
                    }
                } catch (e) {
                    log.warn(
                        "terminalResize",
                        // @ts-expect-error e is typed as unknown in the catch clause
                        `Error on ${terminalName}: ${e.message}`,
                    );
                }
            },
        );
    }
}
