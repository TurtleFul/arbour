import { Database } from "../backend/database";
import { getDb } from "../backend/db/index";
import { user as userTable } from "../backend/db/schema";
import readline from "readline";
import { User } from "../backend/models/user";
import { ArbourServer } from "../backend/arbour-server";
import { log } from "../backend/log";
import { io } from "socket.io-client";
import type { BaseRes } from "../common/util-common";

console.log("== Arbour Reset Password Tool ==");

const server = new ArbourServer();

let nonTtyLineIterator: AsyncIterator<string> | null = null;

function closeNonTtyReader() {
    if (nonTtyLineIterator) {
        nonTtyLineIterator.return?.();
        nonTtyLineIterator = null;
    }
}

export const main = async () => {
    console.log("Connecting the database");
    try {
        await Database.init(server.config.dataDir);
    } catch (e) {
        if (e instanceof Error) {
            log.error("server", "Failed to connect to your database: " + e.message);
        }
        process.exit(1);
    }

    try {
        // No need to actually reset the password for testing, just make sure no connection problem. It is ok for now.
        if (!process.env.TEST_BACKEND) {
            const userRow = getDb().select().from(userTable).limit(1).get();
            if (!userRow) {
                throw new Error("user not found, have you installed?");
            }
            const user = new User(userRow);

            console.log("Found user: " + user.username);

            while (true) {
                let password = await question("New Password: ");
                if (!password) {
                    console.log("Password cannot be empty, please try again.");
                    continue;
                }
                let confirmPassword = await question("Confirm New Password: ");

                if (password === confirmPassword) {
                    await User.resetPassword(user.id, password);

                    // Reset all sessions by reset jwt secret
                    await server.initJWTSecret();

                    console.log("Password reset successfully.");

                    // Disconnect all other socket clients of the user
                    await disconnectAllSocketClients(user.username, password);

                    break;
                } else {
                    console.log("Passwords do not match, please try again.");
                }
            }
        }
    } catch (e) {
        if (e instanceof Error) {
            console.error("Error: " + e.message);
        }
        process.exitCode = 1;
    }

    closeNonTtyReader();
    await Database.close();

    console.log("Finished.");
};

/**
 * Prompt for a password without echoing clear text to the terminal.
 * Masks characters with `*` in TTY mode and handles backspace / Ctrl+C / bracketed paste.
 * @param prompt Prompt text to display
 * @returns User's entered password
 */
async function question(prompt: string): Promise<string> {
    if (!process.stdin.isTTY) {
        if (!nonTtyLineIterator) {
            const rl = readline.createInterface({ input: process.stdin });
            nonTtyLineIterator = rl[Symbol.asyncIterator]();
        }
        process.stdout.write(prompt);
        const next = await nonTtyLineIterator.next();
        process.stdout.write("\n");
        if (next.done) {
            throw new Error("Unexpected end of input");
        }
        return next.value;
    }

    return new Promise((resolve) => {
        process.stdout.write(prompt);
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.setEncoding("utf8");

        let password = "";

        const cleanup = () => {
            process.stdin.off("data", onData);
            process.stdin.setRawMode(false);
            process.stdin.pause();
        };

        const onData = (chunk: string) => {
            // Strip bracketed paste wrappers (\x1b[200~ ... \x1b[201~) and other ANSI escape sequences
            // while preserving the pasted text itself.
            const cleaned = chunk.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");

            for (const ch of cleaned) {
                if (ch === "\r" || ch === "\n") {
                    cleanup();
                    process.stdout.write("\n");
                    resolve(password);
                    return;
                }

                if (ch === "\u0003") {
                    cleanup();
                    process.stdout.write("\n");
                    process.exit(130);
                }

                if (ch === "\u007f" || ch === "\b") {
                    if (password.length > 0) {
                        password = password.slice(0, -1);
                        process.stdout.write("\b \b");
                    }
                    continue;
                }

                if (ch >= " ") {
                    password += ch;
                    process.stdout.write("*");
                }
            }
        };

        process.stdin.on("data", onData);
    });
}

function disconnectAllSocketClients(username: string, password: string): Promise<void> {
    return new Promise((resolve) => {
        const url = server.getLocalWebSocketURL();

        console.log("Connecting to " + url + " to disconnect all other socket clients");

        const socket = io(url, {
            reconnection: false,
            timeout: 5000,
            rejectUnauthorized: false,
        });

        let done = false;
        const finish = () => {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(guardTimer);
            resolve();
        };

        const guardTimer = setTimeout(() => {
            console.warn("Timed out disconnecting other socket clients.");
            socket.close();
            finish();
        }, 7000);

        socket.on("connect", () => {
            socket.emit(
                "login",
                {
                    username,
                    password,
                },
                (res: BaseRes) => {
                    if (res.ok) {
                        console.log("Logged in.");
                        socket.emit("disconnectOtherSocketClients");
                        setTimeout(() => socket.close(), 200);
                    } else {
                        console.warn("Login failed.");
                        console.warn("Please restart the server to disconnect all sessions.");
                        socket.close();
                    }
                },
            );
        });

        socket.on("connect_error", function () {
            console.warn("Failed to connect to " + url);
            console.warn("Please restart the server to disconnect all sessions manually.");
            finish();
        });
        socket.on("disconnect", () => {
            finish();
        });
    });
}

if (!process.env.TEST_BACKEND) {
    main();
}
