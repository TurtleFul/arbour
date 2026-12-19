import type { Socket } from "socket.io";
import type { Terminal } from "./terminal";

import { log } from "./log";
import { ERROR_TYPE_VALIDATION } from "../common/util-common";
import { getDb } from "./db/index";
import { user as userTable } from "./db/schema";
import { eq, and } from "drizzle-orm";
import { verifyPassword } from "./password-hash";
import { User } from "./models/user";
import fs from "fs";
import type { AgentManager } from "./agent-manager";

export interface JWTDecoded {
    username: string;
    h?: string;
}

export interface ArbourSocket extends Socket {
    userID: number;
    consoleTerminal?: Terminal;
    instanceManager: AgentManager;
    endpoint: string;
    emitAgent: (eventName: string, ...args: unknown[]) => void;
}

// For command line arguments, so they are nullable
export interface Arguments {
    sslKey?: string;
    sslCert?: string;
    sslKeyPassphrase?: string;
    port?: number;
    hostname?: string;
    dataDir?: string;
    stacksDir?: string;
    enableConsole?: boolean;
}

// Some config values are required
export interface Config extends Arguments {
    dataDir: string;
    stacksDir: string;
}

export function checkLogin(socket: ArbourSocket) {
    if (!socket.userID) {
        throw new Error("You are not logged in.");
    }
}

export class ValidationError extends Error {
    constructor(message: string) {
        super(message);
    }
}

/**
 * Reject empty values, leading dashes (CLI option injection), or whitespace/control chars
 * before passing user-supplied identifiers to `docker` / `docker compose`.
 */
export function assertSafeDockerArg(value: string, label = "argument"): void {
    if (
        !value ||
        typeof value !== "string" ||
        value.startsWith("-") ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/.test(value)
    ) {
        throw new ValidationError(`Invalid ${label}`);
    }
}

export function callbackError(error: unknown, callback: unknown) {
    if (typeof callback !== "function") {
        log.error("console", "Callback is not a function");
        return;
    }

    if (error instanceof ValidationError) {
        callback({
            ok: false,
            type: ERROR_TYPE_VALIDATION,
            msg: error.message,
            msgi18n: true,
        });
    } else if (error instanceof Error) {
        callback({
            ok: false,
            msg: error.message,
            msgi18n: true,
        });
    } else {
        log.debug("console", "Unknown error: " + error);
        callback({
            ok: false,
            msg: String(error),
            msgi18n: true,
        });
    }
}

export function callbackResult(result: unknown, callback: unknown) {
    if (typeof callback !== "function") {
        log.error("console", "Callback is not a function");
        return;
    }
    callback(result);
}

export async function doubleCheckPassword(
    socket: ArbourSocket,
    currentPassword: unknown,
): Promise<User> {
    if (typeof currentPassword !== "string") {
        throw new Error("Wrong data type?");
    }

    const row = getDb()
        .select()
        .from(userTable)
        .where(and(eq(userTable.id, socket.userID), eq(userTable.active, true)))
        .get();

    if (!row || !(await verifyPassword(currentPassword, row.password ?? ""))) {
        throw new Error("Incorrect current password");
    }

    return new User(row);
}

export async function fileExists(file: string) {
    try {
        await fs.promises.access(file, fs.constants.F_OK);
        return true;
    } catch {
        return false;
    }
}
