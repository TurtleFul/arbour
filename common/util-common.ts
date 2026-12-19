/*
 * Common utilities for backend and frontend
 */

// Init dayjs
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import relativeTime from "dayjs/plugin/relativeTime";

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(relativeTime);

export interface LooseObject {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [key: string]: any;
}

export interface BaseRes {
    ok: boolean;
    msg?: string;
}

function randomBytes(numBytes: number): Uint8Array {
    const bytes = new Uint8Array(numBytes);
    for (let i = 0; i < numBytes; i += 65536) {
        globalThis.crypto.getRandomValues(bytes.subarray(i, i + Math.min(numBytes - i, 65536)));
    }
    return bytes;
}

export const ALL_ENDPOINTS = "##ALL_ARBOUR_ENDPOINTS##";

export const UNKNOWN = 0;
export const CREATED_FILE = 1;
export const CREATED_STACK = 2;
export const RUNNING = 3;
export const EXITED = 4;
export const RUNNING_AND_EXITED = 5;
export const UNHEALTHY = 6;

// Stack Status
export class StackStatusInfo {
    private static INFOS_BY_ID = new Map<number, StackStatusInfo>();
    private static DEFAULT = new StackStatusInfo("?", [], "secondary", "secondary");
    static ALL: StackStatusInfo[] = [];

    static {
        this.addInfo(new StackStatusInfo("unhealthy", [UNHEALTHY], "danger", "danger"));
        this.addInfo(new StackStatusInfo("active", [RUNNING], "primary", "primary"));
        this.addInfo(new StackStatusInfo("partially", [RUNNING_AND_EXITED], "info", "info"));
        this.addInfo(new StackStatusInfo("exited", [EXITED], "warning", "warning"));
        this.addInfo(
            new StackStatusInfo("inactive", [CREATED_FILE, CREATED_STACK], "dark", "secondary"),
        );
    }

    private static addInfo(info: StackStatusInfo) {
        for (const id of info.statusIds) {
            this.INFOS_BY_ID.set(id, info);
        }
        this.ALL.push(info);
    }

    static get(statusId: number) {
        return this.INFOS_BY_ID.get(statusId) ?? this.DEFAULT;
    }

    constructor(
        readonly label: string,
        readonly statusIds: number[],
        readonly badgeColor: string,
        readonly textColor: string,
    ) {}
}

export interface StackStatusCounts {
    running: number;
    exited: number;
    ignoredRunning: number;
    ignoredExited: number;
    created: number;
    unhealthy: boolean;
}

/**
 * Reduce per-service container counts to a single stack status.
 *
 * Precedence: a mix of running and exited services is "partially running";
 * otherwise running wins over exited. Services whose state is ignored (via the
 * arbour.status.ignore label) only count as a fallback when no non-ignored
 * service determines the status. An unhealthy service overrides everything.
 */
export function computeStackStatus(counts: StackStatusCounts): number {
    let status: number;
    if (counts.running > 0 && counts.exited > 0) {
        status = RUNNING_AND_EXITED;
    } else if (counts.running > 0) {
        status = RUNNING;
    } else if (counts.exited > 0) {
        status = EXITED;
    } else if (counts.ignoredRunning > 0) {
        status = RUNNING;
    } else if (counts.ignoredExited > 0) {
        status = EXITED;
    } else if (counts.created > 0) {
        status = CREATED_STACK;
    } else {
        status = UNKNOWN;
    }

    if (counts.unhealthy) {
        status = UNHEALTHY;
    }

    return status;
}

export class StackFilter {
    agents = new StackFilterCategory<string>("agent");
    status = new StackFilterCategory<string>("status");
    attributes = new StackFilterCategory<string>("attribute");

    categories = [this.agents, this.status, this.attributes];

    isFilterSelected() {
        for (const category of this.categories) {
            if (category.isFilterSelected()) {
                return true;
            }
        }
        return false;
    }

    clear() {
        for (const category of this.categories) {
            category.selected.clear();
        }
    }
}

export class StackFilterCategory<T> {
    options: Record<string, T> = {};
    selected: Set<T> = new Set();

    constructor(readonly label: string) {}

    hasOptions() {
        return Object.keys(this.options).length > 0;
    }

    isFilterSelected() {
        if (this.selected.size === 0) {
            return false;
        }

        for (const ov of Object.values(this.options)) {
            if (this.selected.has(ov)) {
                return true;
            }
        }

        return false;
    }

    toggleSelected(value: T) {
        if (this.selected.has(value)) {
            this.selected.delete(value);
        } else {
            this.selected.add(value);
        }
    }
}

export const isDev = process.env.NODE_ENV === "development";
export const TERMINAL_COLS = 105;
export const TERMINAL_ROWS = 10;
export const PROGRESS_TERMINAL_ROWS = 8;

export const COMBINED_TERMINAL_COLS = 58;
export const COMBINED_TERMINAL_ROWS = 20;

export const ERROR_TYPE_VALIDATION = 1;

export const acceptedComposeFileNames = [
    "compose.yaml",
    "docker-compose.yaml",
    "docker-compose.yml",
    "compose.yml",
];

/**
 * Generate a decimal integer number from a string
 * @param str Input
 * @param length Default is 10 which means 0 - 9
 */
export function intHash(str: string, length = 10): number {
    // A simple hashing function (you can use more complex hash functions if needed)
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash += str.charCodeAt(i);
    }
    // Normalize the hash to the range [0, 10]
    return ((hash % length) + length) % length; // Ensure the result is non-negative
}

/**
 * Delays for specified number of seconds
 * @param ms Number of milliseconds to sleep for
 */
export function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRecord(obj: unknown): obj is Record<string, unknown> {
    return typeof obj === "object" && obj !== null;
}

export function getNested<T>(obj: unknown, keys: string[]): T | undefined {
    let current = obj;
    for (const key of keys) {
        if (!isRecord(current) || !Object.hasOwn(current, key)) {
            return undefined;
        }
        current = current[key];
    }
    return current as T;
}

/**
 * Generate a random alphanumeric string of fixed length
 * @param length Length of string to generate
 * @returns string
 */
export function genSecret(length = 64) {
    let secret = "";
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const charsLength = chars.length;
    for (let i = 0; i < length; i++) {
        secret += chars.charAt(getCryptoRandomInt(0, charsLength - 1));
    }
    return secret;
}

/**
 * Get a random integer suitable for use in cryptography between upper
 * and lower bounds.
 * @param min Minimum value of integer
 * @param max Maximum value of integer
 * @returns Cryptographically suitable random integer
 */
export function getCryptoRandomInt(min: number, max: number): number {
    // synchronous version of: https://github.com/joepie91/node-random-number-csprng
    if (min > max) {
        throw new RangeError("min must be less than or equal to max");
    }
    if (min === max) {
        return min;
    }

    const range = max - min;
    if (range >= 0x100000000) {
        throw new RangeError("Range must be less than 2^32");
    }

    let tmpRange = range;
    let bitsNeeded = 0;
    let bytesNeeded = 0;
    let mask = 0;

    while (tmpRange > 0) {
        if (bitsNeeded % 8 === 0) {
            bytesNeeded += 1;
        }
        bitsNeeded += 1;
        mask = ((mask << 1) | 1) >>> 0;
        tmpRange = tmpRange >>> 1;
    }

    while (true) {
        const bytes = randomBytes(bytesNeeded);
        let randomValue = 0;

        for (let i = 0; i < bytesNeeded; i++) {
            randomValue = (randomValue | (bytes[i] << (8 * i))) >>> 0;
        }

        randomValue = (randomValue & mask) >>> 0;

        if (randomValue <= range) {
            return min + randomValue;
        }
    }
}

export function getComposeTerminalName(endpoint: string, stack: string) {
    return "compose-" + endpoint + "-" + stack;
}

export function getCombinedTerminalName(endpoint: string, stack: string) {
    return "combined-" + endpoint + "-" + stack;
}

export function getContainerTerminalName(
    endpoint: string,
    stackName: string,
    container: string,
    shell: string,
    index: number,
) {
    return (
        "container-terminal-" +
        endpoint +
        "-" +
        stackName +
        "-" +
        container +
        "-" +
        shell +
        "-" +
        index
    );
}

export function getContainerLogName(
    endpoint: string,
    stackName: string,
    container: string,
    index: number,
) {
    return "container-log-" + endpoint + "-" + stackName + "-" + container + "-" + index;
}

export function getAgentMaintenanceTerminalName(endpoint: string) {
    return "agent-maintenance-" + endpoint;
}

/**
 * Possible Inputs:
 * ports:
 *   - "3000"
 *   - "3000-3005"
 *   - "8000:8000"
 *   - "9090-9091:8080-8081"
 *   - "49100:22"
 *   - "8000-9000:80"
 *   - "127.0.0.1:8001:8001"
 *   - "127.0.0.1:5000-5010:5000-5010"
 *   - "6060:6060/udp"
 * @param input
 * @param hostname
 */
export function parseDockerPort(input: string, hostname: string) {
    let port;
    let display;

    const parts = input.split("/");
    const part1 = parts[0];
    let protocol = parts[1] || "tcp";

    // Split the last ":"
    const lastColon = part1.lastIndexOf(":");

    if (lastColon === -1) {
        // No colon, so it's just a port or port range
        // Check if it's a port range
        const dash = part1.indexOf("-");
        if (dash === -1) {
            // No dash, so it's just a port
            port = part1;
        } else {
            // Has dash, so it's a port range, use the first port
            port = part1.substring(0, dash);
        }

        display = part1;
    } else {
        // Has colon, so it's a port mapping
        let hostPart = part1.substring(0, lastColon);
        display = hostPart;

        // Check if hostPart has a port range (only search within hostPart, not container port)
        const dash = hostPart.indexOf("-");

        if (dash !== -1) {
            // Has dash, so it's a port range, use the first port
            hostPart = hostPart.substring(0, dash);
        }

        // Check if it has an IP (ip:port or [ipv6]:port) using lastIndexOf(":")
        const colon = hostPart.lastIndexOf(":");

        if (colon !== -1) {
            hostname = hostPart.substring(0, colon);
            port = hostPart.substring(colon + 1);
        } else {
            port = hostPart;
        }
    }

    let portInt = parseInt(port, 10);

    if (protocol === "tcp") {
        if (portInt === 443) {
            protocol = "https";
        } else {
            protocol = "http";
        }
    }

    return {
        url: Number.isNaN(portInt) ? "" : protocol + "://" + hostname + ":" + portInt,
        display: display,
    };
}

export function compareVersions(a: string, b: string): number {
    const parse = (v: string) => {
        const clean = v.replace(/^v/, "").split("+")[0];
        const dashIdx = clean.indexOf("-");
        const coreStr = dashIdx === -1 ? clean : clean.slice(0, dashIdx);
        const pre = dashIdx === -1 ? "" : clean.slice(dashIdx + 1);
        const core = coreStr.split(".").map((n) => Number(n) || 0);
        return { core, pre };
    };

    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
        const na = pa.core[i] ?? 0;
        const nb = pb.core[i] ?? 0;
        if (na !== nb) {
            return na > nb ? 1 : -1;
        }
    }

    if (pa.pre === pb.pre) {
        return 0;
    }
    if (!pa.pre) {
        return 1;
    }
    if (!pb.pre) {
        return -1;
    }
    return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}
