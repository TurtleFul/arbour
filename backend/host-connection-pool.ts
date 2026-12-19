import { io } from "socket.io-client";
import type { Socket as SocketClient } from "socket.io-client";
import { getDb } from "./db/index";
import { agent as agentTable } from "./db/schema";
import { Agent } from "./models/agent";
import { log } from "./log";
import type { LooseObject } from "../common/util-common";

export interface HostInfo {
    id: string;
    endpoint: string;
    name: string;
    url: string;
    isLocal: boolean;
    status: "online" | "offline" | "connecting";
}

interface PoolEntry {
    agent: Agent;
    client: SocketClient;
    loggedIn: boolean;
    status: "online" | "offline" | "connecting";
    readyPromise: Promise<void> | null;
}

/**
 * Server-level connection pool for remote Arbour instances (hosts).
 * Used by the REST API / MCP layer so headless requests can route to remote
 * hosts without requiring an active browser Socket.IO session.
 */
export class HostConnectionPool {
    private entries: Map<string, PoolEntry> = new Map();

    /**
     * Return all configured hosts (local + remote) with live connection status.
     */
    listHosts(): HostInfo[] {
        const rows = getDb().select().from(agentTable).all();
        let localName = "";
        const remoteAgents: Agent[] = [];

        for (const row of rows) {
            if (row.url === "") {
                localName = row.name ?? "";
            } else if (row.active) {
                remoteAgents.push(new Agent(row));
            }
        }

        const hosts: HostInfo[] = [
            {
                id: "local",
                endpoint: "",
                name: localName || "Local",
                url: "",
                isLocal: true,
                status: "online",
            },
        ];

        for (const remote of remoteAgents) {
            const endpoint = remote.endpoint;
            if (!endpoint) {
                continue;
            }
            const existing = this.entries.get(endpoint);
            if (!existing) {
                // Lazily initiate connection so status converges to online
                const created = this.connectEntry(remote);
                created.readyPromise?.catch(() => {});
            }
            const entry = this.entries.get(endpoint);
            hosts.push({
                id: endpoint,
                endpoint,
                name: remote.name || endpoint,
                url: remote.url,
                isLocal: false,
                status: entry?.status ?? "connecting",
            });
        }

        // Clean up any stale entries removed from DB
        const activeEndpoints = new Set(remoteAgents.map((a) => a.endpoint));
        for (const endpoint of this.entries.keys()) {
            if (!activeEndpoints.has(endpoint)) {
                this.disconnectEndpoint(endpoint);
            }
        }

        return hosts;
    }

    /**
     * Find a remote Agent record by endpoint.
     */
    private findRemoteAgent(endpoint: string): Agent | null {
        const rows = getDb().select().from(agentTable).all();
        for (const row of rows) {
            if (row.url === "" || !row.active) {
                continue;
            }
            const agent = new Agent(row);
            if (agent.endpoint === endpoint) {
                return agent;
            }
        }
        return null;
    }

    /**
     * Initiate a persistent Socket.IO connection to a remote host.
     */
    private connectEntry(agent: Agent): PoolEntry {
        const endpoint = agent.endpoint;
        const existing = this.entries.get(endpoint);
        if (existing) {
            return existing;
        }

        const client = io(agent.url, {
            extraHeaders: {
                endpoint,
            },
        });

        const entry: PoolEntry = {
            agent,
            client,
            loggedIn: false,
            status: "connecting",
            readyPromise: null,
        };

        let loginInFlight = false;
        let readyResolve: (() => void) | null = null;
        let readyReject: ((err: Error) => void) | null = null;
        let readyTimeout: ReturnType<typeof setTimeout> | null = null;

        const settleReady = (err?: Error) => {
            if (readyTimeout) {
                clearTimeout(readyTimeout);
                readyTimeout = null;
            }
            const res = readyResolve;
            const rej = readyReject;
            readyResolve = null;
            readyReject = null;
            if (err) {
                rej?.(err);
            } else {
                res?.();
            }
        };

        const ensureReadyPromise = () => {
            if (!entry.readyPromise) {
                entry.readyPromise = new Promise<void>((resolve, reject) => {
                    readyResolve = resolve;
                    readyReject = reject;
                    readyTimeout = setTimeout(() => {
                        settleReady(new Error(`Timed out connecting to host '${endpoint}'`));
                    }, 10_000);
                    readyTimeout.unref?.();
                }).catch((err: Error) => {
                    entry.readyPromise = null;
                    log.warn("host-pool", err.message);
                    throw err;
                });
            }
            return entry.readyPromise;
        };

        const attemptLogin = () => {
            if (entry.loggedIn || loginInFlight) {
                return;
            }
            loginInFlight = true;
            client.emit(
                "login",
                {
                    username: agent.username,
                    password: agent.password,
                },
                (res: LooseObject) => {
                    loginInFlight = false;
                    if (res?.ok) {
                        entry.loggedIn = true;
                        entry.status = "online";
                        log.info("host-pool", `Connected and authenticated to host '${endpoint}'`);
                        settleReady();
                    } else {
                        entry.loggedIn = false;
                        entry.status = "offline";
                        log.error(
                            "host-pool",
                            `Failed to authenticate to host '${endpoint}': ${res?.msg}`,
                        );
                        settleReady(
                            new Error(
                                `Authentication failed for host '${endpoint}': ${res?.msg ?? "unknown error"}`,
                            ),
                        );
                    }
                },
            );
        };

        client.on("connect", () => {
            attemptLogin();
        });

        client.on("disconnect", () => {
            loginInFlight = false;
            entry.loggedIn = false;
            entry.status = "offline";
            entry.readyPromise = null;
            settleReady(new Error(`Disconnected from host '${endpoint}'`));
        });

        client.on("connect_error", (err) => {
            loginInFlight = false;
            entry.loggedIn = false;
            entry.status = "offline";
            settleReady(new Error(`Unable to connect to host '${endpoint}': ${err.message}`));
        });

        ensureReadyPromise();
        if (client.connected) {
            attemptLogin();
        }

        this.entries.set(endpoint, entry);
        return entry;
    }

    /**
     * Ensure a remote host is connected and authenticated before sending a command.
     */
    async ensureConnected(endpoint: string): Promise<PoolEntry> {
        let entry = this.entries.get(endpoint);
        if (!entry) {
            const remote = this.findRemoteAgent(endpoint);
            if (!remote) {
                throw new Error(`Unknown host: ${endpoint}`);
            }
            entry = this.connectEntry(remote);
        }

        if (entry.loggedIn && entry.client.connected) {
            return entry;
        }

        if (entry.readyPromise) {
            try {
                await entry.readyPromise;
                if (entry.loggedIn && entry.client.connected) {
                    return entry;
                }
            } catch {
                // Retry once with a fresh connection
                this.disconnectEndpoint(endpoint);
                const remote = this.findRemoteAgent(endpoint);
                if (!remote) {
                    throw new Error(`Unknown host: ${endpoint}`);
                }
                entry = this.connectEntry(remote);
                await entry.readyPromise;
                if (entry.loggedIn && entry.client.connected) {
                    return entry;
                }
            }
        }

        throw new Error(`Host '${endpoint}' is offline`);
    }

    /**
     * Call an agent socket event on a remote Arbour host and await its callback response.
     */
    async callHost<T extends LooseObject = LooseObject>(
        endpoint: string,
        eventName: string,
        args: unknown[] = [],
        timeoutMs = 120_000,
    ): Promise<T> {
        const entry = await this.ensureConnected(endpoint);

        return await new Promise<T>((resolve, reject) => {
            let settled = false;

            const cleanup = () => {
                clearTimeout(timer);
                entry.client.off("disconnect", onDisconnect);
            };

            const onDisconnect = () => {
                if (!settled) {
                    settled = true;
                    cleanup();
                    reject(new Error(`Host '${endpoint}' disconnected during '${eventName}'`));
                }
            };

            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    cleanup();
                    reject(new Error(`Host '${endpoint}' timed out on '${eventName}'`));
                }
            }, timeoutMs);
            timer.unref?.();

            entry.client.once("disconnect", onDisconnect);

            entry.client.emit("agent", endpoint, eventName, ...args, (res: T) => {
                if (settled) {
                    return;
                }
                settled = true;
                cleanup();
                if (!res || res.ok === false) {
                    reject(new Error(String(res?.msg ?? `Remote host error on '${eventName}'`)));
                    return;
                }
                resolve(res);
            });
        });
    }

    disconnectEndpoint(endpoint: string): void {
        const entry = this.entries.get(endpoint);
        if (entry) {
            entry.client.disconnect();
            this.entries.delete(endpoint);
        }
    }

    disconnectAll(): void {
        for (const [endpoint, entry] of this.entries) {
            entry.client.disconnect();
            this.entries.delete(endpoint);
        }
    }
}
