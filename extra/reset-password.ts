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

export const main = async () => {
    // Check if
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
    }

    await Database.close();

    console.log("Finished.");
};

/**
 * Prompt for a password without echoing clear text to the terminal.
 * Masks characters with `*` in TTY mode and handles backspace / Ctrl+C.
 * @param prompt Prompt text to display
 * @returns User's entered password
 */
function question(prompt : string) : Promise<string> {
    if (!process.stdin.isTTY) {
        return new Promise((resolve) => {
            const rl = readline.createInterface({
                input: process.stdin,
            });
            process.stdout.write(prompt);
            rl.once("line", (answer) => {
                rl.close();
                process.stdout.write("\n");
                resolve(answer);
            });
        });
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

        const onData = (chunk : string) => {
            // Ignore ANSI escape sequences (e.g. arrow keys)
            if (chunk.startsWith("\u001b")) {
                return;
            }

            for (const ch of chunk) {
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

function disconnectAllSocketClients(username : string, password : string) : Promise<void> {
    return new Promise((resolve) => {
        const url = server.getLocalWebSocketURL();

        console.log("Connecting to " + url + " to disconnect all other socket clients");

        // Disconnect all socket connections
        const socket = io(url, {
            reconnection: false,
            timeout: 5000,
        });
        socket.on("connect", () => {
            socket.emit("login", {
                username,
                password,
            }, (res : BaseRes) => {
                if (res.ok) {
                    console.log("Logged in.");
                    socket.emit("disconnectOtherSocketClients");
                } else {
                    console.warn("Login failed.");
                    console.warn("Please restart the server to disconnect all sessions.");
                }
                socket.close();
            });
        });

        socket.on("connect_error", function () {
            // The localWebSocketURL is not guaranteed to be working for some complicated Uptime Kuma setup
            // Ask the user to restart the server manually
            console.warn("Failed to connect to " + url);
            console.warn("Please restart the server to disconnect all sessions manually.");
            resolve();
        });
        socket.on("disconnect", () => {
            resolve();
        });
    });
}

if (!process.env.TEST_BACKEND) {
    main();
}
