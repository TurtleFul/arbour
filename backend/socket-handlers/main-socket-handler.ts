// @ts-expect-error third-party module is untyped
import composerize from "composerize";
import { SocketHandler } from "../socket-handler.js";
import type { ArbourServer } from "../arbour-server";
import { log } from "../log";
import { getDb } from "../db/index";
import { user as userTable } from "../db/schema";
import { eq, and, or, isNull, ne } from "drizzle-orm";
import { loginRateLimiter, twoFaRateLimiter } from "../rate-limiter";
import {
    generatePasswordHash,
    needRehashPassword,
    shake256,
    SHAKE256_LENGTH,
    verifyPassword,
} from "../password-hash";
import { User } from "../models/user";
import type { ArbourSocket, JWTDecoded } from "../util-server";
import {
    callbackError,
    callbackResult,
    checkLogin,
    doubleCheckPassword,
    ValidationError,
} from "../util-server";
import { verifyTotp } from "../utils/totp";
import { passwordStrength } from "check-password-strength";
import jwt from "jsonwebtoken";
import { Settings } from "../settings";
import {
    getApiMcpSettings,
    listActiveGrants,
    revokeGrant,
    setApiMcpSettings,
} from "../services/oauth-service";
import type { ApiMcpSettings } from "../../common/api-scopes";

export class MainSocketHandler extends SocketHandler {
    create(socket: ArbourSocket, server: ArbourServer) {
        // ***************************
        // Public Socket API
        // ***************************

        // needSetup — client asks whether first-time setup is required
        socket.on("needSetup", (callback: (needSetup: boolean) => void) => {
            if (typeof callback === "function") {
                callback(server.needSetup);
            }
        });

        // Setup
        socket.on("setup", async (username, password, callback) => {
            try {
                if (typeof username !== "string" || !username.trim()) {
                    throw new Error("Username is required.");
                }
                if (
                    typeof password !== "string" ||
                    passwordStrength(password).value === "Too weak"
                ) {
                    throw new Error(
                        "Password is too weak. It should contain alphabetic and numeric characters. It must be at least 6 characters in length.",
                    );
                }

                const db = getDb();
                const hashedPassword = await generatePasswordHash(password);
                db.transaction((tx) => {
                    const countResult = db.$client
                        .query<{ count: number }, []>("SELECT COUNT(id) as count FROM user")
                        .get();
                    if (countResult && countResult.count !== 0) {
                        throw new Error(
                            "Arbour has been initialized. If you want to run setup again, please delete the database.",
                        );
                    }

                    tx.insert(userTable)
                        .values({
                            username,
                            password: hashedPassword,
                        })
                        .run();
                });

                server.needSetup = false;

                callbackResult(
                    {
                        ok: true,
                        msg: "successAdded",
                        msgi18n: true,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // Login by token
        socket.on("loginByToken", async (token, callback) => {
            const clientIP = await server.getClientIP(socket);

            log.info("auth", `Login by token. IP=${clientIP}`);

            try {
                const decoded = jwt.verify(token, server.jwtSecret, {
                    algorithms: ["HS256"],
                }) as JWTDecoded;

                log.info("auth", "Username from JWT: " + decoded.username);

                const userRow = getDb()
                    .select()
                    .from(userTable)
                    .where(
                        and(eq(userTable.username, decoded.username), eq(userTable.active, true)),
                    )
                    .get();
                const user = userRow ? new User(userRow) : null;

                if (user) {
                    // Check if the password changed
                    if (decoded.h !== shake256(user.password, SHAKE256_LENGTH)) {
                        throw new Error("The token is invalid due to password change or old token");
                    }

                    log.debug("auth", "afterLogin");
                    await server.afterLogin(socket, user);
                    log.debug("auth", "afterLogin ok");

                    log.info(
                        "auth",
                        `Successfully logged in user ${decoded.username}. IP=${clientIP}`,
                    );

                    callbackResult(
                        {
                            ok: true,
                        },
                        callback,
                    );
                } else {
                    log.info(
                        "auth",
                        `Inactive or deleted user ${decoded.username}. IP=${clientIP}`,
                    );

                    callbackResult(
                        {
                            ok: false,
                            msg: "authUserInactiveOrDeleted",
                            msgi18n: true,
                        },
                        callback,
                    );
                }
            } catch (error) {
                await loginRateLimiter.removeTokens(1);
                if (!(error instanceof Error)) {
                    console.error("Unknown error:", error);
                    return;
                }
                log.error("auth", `Invalid token. IP=${clientIP}`);
                if (error.message) {
                    log.error("auth", error.message + ` IP=${clientIP}`);
                }
                callbackResult(
                    {
                        ok: false,
                        msg: "authInvalidToken",
                        msgi18n: true,
                    },
                    callback,
                );
            }
        });

        // Login
        socket.on("login", async (data, callback) => {
            const clientIP = await server.getClientIP(socket);

            log.info("auth", `Login by username + password. IP=${clientIP}`);

            // Checking
            if (typeof callback !== "function") {
                return;
            }

            if (!data) {
                return;
            }

            // Login Rate Limit
            if (!(await loginRateLimiter.pass(callback))) {
                log.info(
                    "auth",
                    `Too many failed requests for user ${data.username}. IP=${clientIP}`,
                );
                return;
            }

            const user = await this.login(data.username, data.password);

            if (user) {
                if (!user.twofa_status) {
                    server.afterLogin(socket, user);

                    log.info(
                        "auth",
                        `Successfully logged in user ${data.username}. IP=${clientIP}`,
                    );

                    callback({
                        ok: true,
                        token: User.createJWT(user, server.jwtSecret),
                    });
                } else if (!data.token) {
                    log.info(
                        "auth",
                        `2FA token required for user ${data.username}. IP=${clientIP}`,
                    );

                    callback({
                        tokenRequired: true,
                    });
                } else {
                    if (!(await twoFaRateLimiter.pass(callback))) {
                        log.info(
                            "auth",
                            `Too many 2FA attempts for user ${data.username}. IP=${clientIP}`,
                        );
                        return;
                    }

                    const verify = verifyTotp(data.token, user.twofa_secret);

                    if (verify) {
                        // Atomically claim this OTP code so concurrent logins cannot replay the same code
                        const claimed = getDb()
                            .update(userTable)
                            .set({ twofa_last_token: data.token })
                            .where(
                                and(
                                    eq(userTable.id, user.id),
                                    or(
                                        isNull(userTable.twofa_last_token),
                                        ne(userTable.twofa_last_token, data.token),
                                    ),
                                ),
                            )
                            .returning({ id: userTable.id })
                            .all();

                        if (claimed.length > 0) {
                            await server.afterLogin(socket, user);

                            log.info(
                                "auth",
                                `Successfully logged in user ${data.username}. IP=${clientIP}`,
                            );

                            callback({
                                ok: true,
                                token: User.createJWT(user, server.jwtSecret),
                            });
                            return;
                        }
                    }

                    log.warn(
                        "auth",
                        `Invalid token provided for user ${data.username}. IP=${clientIP}`,
                    );

                    callback({
                        ok: false,
                        msg: "authInvalidToken",
                        msgi18n: true,
                    });
                }
            } else {
                log.warn(
                    "auth",
                    `Incorrect username or password for user ${data.username}. IP=${clientIP}`,
                );

                callback({
                    ok: false,
                    msg: "authIncorrectCreds",
                    msgi18n: true,
                });
            }
        });

        // Change Password
        socket.on("changePassword", async (password, callback) => {
            try {
                checkLogin(socket);

                if (
                    !password ||
                    typeof password !== "object" ||
                    typeof password.newPassword !== "string" ||
                    !password.newPassword
                ) {
                    throw new Error("Invalid new password");
                }

                if (passwordStrength(password.newPassword).value === "Too weak") {
                    throw new Error(
                        "Password is too weak. It should contain alphabetic and numeric characters. It must be at least 6 characters in length.",
                    );
                }

                let user = await doubleCheckPassword(socket, password.currentPassword);
                await user.resetPassword(password.newPassword);

                server.disconnectAllSocketClients(user.id, socket.id);

                callbackResult(
                    {
                        ok: true,
                        msg: "Password has been updated successfully.",
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("getSettings", async (callback) => {
            try {
                checkLogin(socket);
                const data = await Settings.getSettings("general");

                callbackResult(
                    {
                        ok: true,
                        data: data,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("setSettings", async (data, currentPassword, callback) => {
            try {
                checkLogin(socket);

                if (!data || typeof data !== "object") {
                    throw new ValidationError("Settings data must be an object");
                }

                // If currently is disabled auth, don't need to check
                // Disabled Auth + Want to Disable Auth => No Check
                // Disabled Auth + Want to Enable Auth => No Check
                // Enabled Auth + Want to Disable Auth => Check!!
                // Enabled Auth + Want to Enable Auth => No Check
                const currentDisabledAuth = await Settings.get("disableAuth");
                if (!currentDisabledAuth && data.disableAuth) {
                    await doubleCheckPassword(socket, currentPassword);
                }

                await Settings.setSettings("general", data);

                callbackResult(
                    {
                        ok: true,
                        msg: "Saved",
                    },
                    callback,
                );

                server.sendInfo(socket);
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // Disconnect all other socket clients of the user
        socket.on("disconnectOtherSocketClients", async () => {
            try {
                checkLogin(socket);
                server.disconnectAllSocketClients(socket.userID, socket.id);
            } catch (e) {
                if (e instanceof Error) {
                    log.warn("disconnectOtherSocketClients", e.message);
                }
            }
        });

        // composerize
        socket.on("composerize", async (dockerRunCommand: unknown, callback) => {
            try {
                checkLogin(socket);

                if (typeof dockerRunCommand !== "string") {
                    throw new ValidationError("dockerRunCommand must be a string");
                }

                // Option: 'latest' | 'v2x' | 'v3x'
                let composeTemplate = composerize(dockerRunCommand, "", "latest");

                // Remove the first line "name: <your project name>"
                composeTemplate = composeTemplate.split("\n").slice(1).join("\n");

                callback({
                    ok: true,
                    composeTemplate,
                });
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // API & MCP Settings
        socket.on("getApiMcpSettings", async (callback) => {
            try {
                checkLogin(socket);
                const settings = await getApiMcpSettings();
                const grants = listActiveGrants();
                callbackResult(
                    {
                        ok: true,
                        settings,
                        grants,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("setApiMcpSettings", async (data: unknown, callback) => {
            try {
                checkLogin(socket);
                if (!data || typeof data !== "object") {
                    throw new ValidationError("Settings payload must be an object");
                }
                const updated = await setApiMcpSettings(data as Partial<ApiMcpSettings>);
                callbackResult(
                    {
                        ok: true,
                        msg: "Saved",
                        msgi18n: true,
                        settings: updated,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("revokeOAuthGrant", async (grantId: unknown, callback) => {
            try {
                checkLogin(socket);
                if (typeof grantId !== "number" || !Number.isInteger(grantId)) {
                    throw new ValidationError("grantId must be an integer");
                }
                revokeGrant(grantId);
                callbackResult(
                    {
                        ok: true,
                        msg: "Grant revoked",
                        grants: listActiveGrants(),
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });
    }

    async login(username: string, password: string): Promise<User | null> {
        if (typeof username !== "string" || typeof password !== "string") {
            return null;
        }

        const userRow = getDb()
            .select()
            .from(userTable)
            .where(and(eq(userTable.username, username), eq(userTable.active, true)))
            .get();

        if (userRow && (await verifyPassword(password, userRow.password ?? ""))) {
            // Upgrade the hash to bcrypt
            if (needRehashPassword(userRow.password ?? "")) {
                const newHash = await generatePasswordHash(password);
                getDb()
                    .update(userTable)
                    .set({ password: newHash })
                    .where(eq(userTable.id, userRow.id))
                    .run();
            }
            return new User(userRow);
        }

        return null;
    }
}
