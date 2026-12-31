import { MainRouter } from "./routers/main-router";
import { OAuthRouter } from "./routers/oauth-router";
import { ApiRouter } from "./routers/api-router";
import { McpRouter } from "./routers/mcp-router";
import { HostConnectionPool } from "./host-connection-pool";
import { StackService } from "./services/stack-service";
import * as fs from "node:fs";
import type { PackageJson } from "type-fest";
import { Database } from "./database";
import packageJSON from "../package.json";
import { log } from "./log";
import * as socketIO from "socket.io";
import type { Express } from "express";
import express from "express";
import { parse } from "ts-command-line-args";
import https from "https";
import http from "http";
import type { Router } from "./router";
import type { Socket } from "socket.io";
import { MainSocketHandler } from "./socket-handlers/main-socket-handler";
import type { SocketHandler } from "./socket-handler";
import { Settings } from "./settings";
import { checkVersion } from "./check-version";
import dayjs from "dayjs";
import type { LooseObject } from "../common/util-common";
import { genSecret, isDev } from "../common/util-common";
import { generatePasswordHash } from "./password-hash";
import type { Arguments, Config, ArbourSocket } from "./util-server";
import { assertSafeDockerArg } from "./util-server";
import { getDb } from "./db/index";
import { setting as settingTable, user as userTable } from "./db/schema";
import { eq } from "drizzle-orm";
import { DockerSocketHandler } from "./agent-socket-handlers/docker-socket-handler";
import expressStaticGzip from "express-static-gzip";
import path from "path";
import { TerminalSocketHandler } from "./agent-socket-handlers/terminal-socket-handler";
import { Terminal } from "./terminal";
import { Stack } from "./stack";
import gracefulShutdown from "http-graceful-shutdown";
import { User } from "./models/user";
import { exec } from "./spawn";
import { AgentManager } from "./agent-manager";
import { AgentProxySocketHandler } from "./socket-handlers/agent-proxy-socket-handler";
import type { AgentSocketHandler } from "./agent-socket-handler";
import { AgentSocket } from "../common/agent-socket";
import { ManageAgentSocketHandler } from "./socket-handlers/manage-agent-socket-handler";

import { AgentMaintenanceSocketHandler } from "./agent-socket-handlers/agent-maintenance-socket-handler";
import { StackAutoUpdateSocketHandler } from "./agent-socket-handlers/stack-auto-update-socket-handler";
import { SelfUpdateSocketHandler } from "./agent-socket-handlers/self-update-socket-handler";
import { SelfUpdateHubSocketHandler } from "./socket-handlers/self-update-hub-socket-handler";
import { NotificationSocketHandler } from "./socket-handlers/notification-socket-handler";
import { StackNotificationSocketHandler } from "./agent-socket-handlers/stack-notification-socket-handler";
import { StackAutoUpdateManager } from "./stack-auto-update-manager";
import { SelfUpdateManager } from "./self-update-manager";
import { NotificationManager } from "./notifications/notification-manager";

export class ArbourServer {
    app: Express;
    httpServer: http.Server;
    packageJSON: PackageJson;
    io: socketIO.Server;
    config: Config;
    indexHTML: string = "";

    /**
     * List of express routers
     */
    routerList: Router[] = [new MainRouter(), new OAuthRouter(), new ApiRouter(), new McpRouter()];

    /**
     * List of socket handlers (no agent support)
     */
    socketHandlerList: SocketHandler[] = [
        new MainSocketHandler(),
        new ManageAgentSocketHandler(),
        new SelfUpdateHubSocketHandler(),
        new NotificationSocketHandler(),
    ];

    agentProxySocketHandler = new AgentProxySocketHandler();

    /**
     * List of socket handlers (support agent)
     */
    agentSocketHandlerList: AgentSocketHandler[] = [
        new DockerSocketHandler(),
        new TerminalSocketHandler(),
        new AgentMaintenanceSocketHandler(),
        new StackAutoUpdateSocketHandler(),
        new SelfUpdateSocketHandler(),
        new StackNotificationSocketHandler(),
    ];

    autoUpdateManager: StackAutoUpdateManager = new StackAutoUpdateManager(this);
    selfUpdateManager: SelfUpdateManager = new SelfUpdateManager(this);
    notificationManager: NotificationManager = new NotificationManager(this);

    hostPool: HostConnectionPool = new HostConnectionPool();
    stackService: StackService = new StackService(this);

    /**
     * Show Setup Page
     */
    needSetup = false;

    jwtSecret: string = "";

    stacksDir: string = "";

    private _stackListHash = "";
    private _networkListCache: string[] | null = null;
    private _networkListCacheExpiry = 0;
    private stackListSyncTimer?: ReturnType<typeof setInterval>;
    private stackListSyncInFlight = false;
    private stackDataTimer?: ReturnType<typeof setTimeout>;
    private imageUpdateTimer?: ReturnType<typeof setTimeout>;
    private shuttingDown = false;

    /**
     *
     */
    constructor() {
        // Catch unexpected errors here
        let unexpectedErrorHandler = (error: unknown) => {
            console.trace(error);
            console.error(
                "If you keep encountering errors, please report to https://github.com/turtleful/arbour",
            );
        };
        process.addListener("unhandledRejection", unexpectedErrorHandler);
        process.addListener("uncaughtException", unexpectedErrorHandler);

        if (!process.env.NODE_ENV) {
            process.env.NODE_ENV = "production";
        }

        // Log NODE ENV
        log.info("server", "NODE_ENV: " + process.env.NODE_ENV);

        // Default stacks directory
        let defaultStacksDir;
        if (isDev || process.platform === "win32") {
            defaultStacksDir = "./stacks";
        } else {
            defaultStacksDir = "/opt/stacks";
        }

        // Define all possible arguments
        let args = parse<Arguments>({
            sslKey: {
                type: String,
                optional: true,
            },
            sslCert: {
                type: String,
                optional: true,
            },
            sslKeyPassphrase: {
                type: String,
                optional: true,
            },
            port: {
                type: Number,
                optional: true,
            },
            hostname: {
                type: String,
                optional: true,
            },
            dataDir: {
                type: String,
                optional: true,
            },
            stacksDir: {
                type: String,
                optional: true,
            },
            enableConsole: {
                type: Boolean,
                optional: true,
                defaultValue: false,
            },
        });

        this.config = args as Config;

        // Load from environment variables or default values if args are not set
        this.config.sslKey = args.sslKey || process.env.ARBOUR_SSL_KEY || undefined;
        this.config.sslCert = args.sslCert || process.env.ARBOUR_SSL_CERT || undefined;
        this.config.sslKeyPassphrase =
            args.sslKeyPassphrase || process.env.ARBOUR_SSL_KEY_PASSPHRASE || undefined;
        this.config.port = args.port || Number(process.env.ARBOUR_PORT) || 5001;
        this.config.hostname = args.hostname || process.env.ARBOUR_HOSTNAME || undefined;
        this.config.dataDir = args.dataDir || process.env.ARBOUR_DATA_DIR || "./data/";
        this.config.stacksDir = args.stacksDir || process.env.ARBOUR_STACKS_DIR || defaultStacksDir;
        this.config.enableConsole =
            args.enableConsole || process.env.ARBOUR_ENABLE_CONSOLE === "true" || false;
        this.stacksDir = this.config.stacksDir;

        log.debug("server", this.config);

        this.packageJSON = packageJSON as PackageJson;

        try {
            this.indexHTML = fs.readFileSync("./frontend-dist/index.html").toString();
        } catch (e) {
            // "dist/index.html" is not necessary for development
            if (process.env.NODE_ENV !== "development") {
                log.error(
                    "server",
                    "Error: Cannot find 'frontend-dist/index.html', did you install correctly?",
                );
                process.exit(1);
            }
        }

        // Create express
        this.app = express();

        // Create HTTP server
        if (this.config.sslKey && this.config.sslCert) {
            log.info("server", "Server Type: HTTPS");
            this.httpServer = https.createServer(
                {
                    key: fs.readFileSync(this.config.sslKey),
                    cert: fs.readFileSync(this.config.sslCert),
                    passphrase: this.config.sslKeyPassphrase,
                },
                this.app,
            );
        } else {
            log.info("server", "Server Type: HTTP");
            this.httpServer = http.createServer(this.app);
        }

        // Binding Routers
        for (const router of this.routerList) {
            this.app.use(router.create(this.app, this));
        }

        // Static files
        this.app.use(
            "/",
            expressStaticGzip("frontend-dist", {
                enableBrotli: true,
            }),
        );

        // Universal Route Handler, must be at the end of all express routes.
        this.app.get("*all", async (_request, response) => {
            response.send(this.indexHTML);
        });

        // Allow all CORS origins in development
        let cors = undefined;
        if (isDev) {
            cors = {
                origin: "*",
            };
        }

        // Create Socket.io
        this.io = new socketIO.Server(this.httpServer, {
            cors,
            allowRequest: (req, callback) => {
                let isOriginValid = true;
                const bypass = isDev || process.env.UPTIME_KUMA_WS_ORIGIN_CHECK === "bypass";

                if (!bypass) {
                    let host = req.headers.host;

                    // If this is set, it means the request is from the browser
                    let origin = req.headers.origin;

                    // If this is from the browser, check if the origin is allowed
                    if (origin) {
                        try {
                            let originURL = new URL(origin);

                            if (host !== originURL.host) {
                                isOriginValid = false;
                                log.error(
                                    "auth",
                                    `Origin (${origin}) does not match host (${host}), IP: ${req.socket.remoteAddress}`,
                                );
                            }
                        } catch (e) {
                            // Invalid origin url, probably not from browser
                            isOriginValid = false;
                            log.error(
                                "auth",
                                `Invalid origin url (${origin}), IP: ${req.socket.remoteAddress}`,
                            );
                        }
                    } else {
                        log.info("auth", `Origin is not set, IP: ${req.socket.remoteAddress}`);
                    }
                } else {
                    log.debug("auth", "Origin check is bypassed");
                }

                callback(null, isOriginValid);
            },
        });

        this.io.on("connection", async (socket: Socket) => {
            let arbourSocket = socket as ArbourSocket;
            arbourSocket.instanceManager = new AgentManager(arbourSocket);
            arbourSocket.emitAgent = (event: string, ...args: unknown[]) => {
                let obj = args[0];
                if (obj !== null && typeof obj === "object") {
                    let obj2 = obj as LooseObject;
                    obj2.endpoint = arbourSocket.endpoint;
                }
                arbourSocket.emit("agent", event, ...args);
            };

            if (typeof socket.request.headers.endpoint === "string") {
                arbourSocket.endpoint = socket.request.headers.endpoint;
            } else {
                arbourSocket.endpoint = "";
            }

            if (arbourSocket.endpoint) {
                log.info(
                    "server",
                    "Socket connected (agent), as endpoint " + arbourSocket.endpoint,
                );
            } else {
                log.info("server", "Socket connected (direct)");
            }

            this.sendInfo(arbourSocket, true);

            if (this.needSetup) {
                log.info("server", "Redirect to setup page");
                arbourSocket.emit("setup");
            }

            // Create socket handlers (original, no agent support)
            for (const socketHandler of this.socketHandlerList) {
                socketHandler.create(arbourSocket, this);
            }

            // Create Agent Socket
            let agentSocket = new AgentSocket();

            // Create agent socket handlers
            for (const socketHandler of this.agentSocketHandlerList) {
                socketHandler.create(arbourSocket, this, agentSocket);
            }

            // Create agent proxy socket handlers
            this.agentProxySocketHandler.create2(arbourSocket, this, agentSocket);

            // ***************************
            // Better do anything after added all socket handlers here
            // ***************************

            log.debug("auth", "check auto login");
            if (await Settings.get("disableAuth")) {
                log.info("auth", "Disabled Auth: auto login to admin");
                const firstUserRow = getDb().select().from(userTable).limit(1).get();
                if (firstUserRow) {
                    this.afterLogin(arbourSocket, new User(firstUserRow));
                }
                arbourSocket.emit("autoLogin");
            } else {
                log.debug("auth", "need auth");
            }

            // Socket disconnect
            arbourSocket.on("disconnect", () => {
                log.info("server", "Socket disconnected!");
                arbourSocket.instanceManager.disconnectAll();
            });
        });

        this.io.on("disconnect", () => {});

        /**
        if (isDev) {
            setInterval(() => {
                log.debug("terminal", "Terminal count: " + Terminal.getTerminalCount());
            }, 5000);
        }
        */
    }

    async afterLogin(socket: ArbourSocket, user: User) {
        socket.userID = user.id;
        socket.join(user.id.toString());

        this.sendInfo(socket);

        try {
            await this.sendStackList();
        } catch (e) {
            log.error("server", e);
        }

        socket.instanceManager.sendAgentList();

        // Also connect to other Arbour instances
        socket.instanceManager.connectAll();
    }

    /**
     *
     */
    async serve() {
        // Create all the necessary directories
        this.initDataDir();

        // Connect to database
        try {
            await Database.init(this.config.dataDir);
        } catch (e) {
            if (e instanceof Error) {
                log.error("server", "Failed to prepare your database: " + e.message);
            }
            process.exit(1);
        }

        // First time setup if needed
        const db = getDb();
        let jwtSecretRow = db
            .select()
            .from(settingTable)
            .where(eq(settingTable.key, "jwtSecret"))
            .get();

        if (!jwtSecretRow) {
            log.info("server", "JWT secret is not found, generate one.");
            await this.initJWTSecret();
            jwtSecretRow = db
                .select()
                .from(settingTable)
                .where(eq(settingTable.key, "jwtSecret"))
                .get()!;
            log.info("server", "Stored JWT secret into database");
        } else {
            if (jwtSecretRow.type !== "internal") {
                db.update(settingTable)
                    .set({ type: "internal" })
                    .where(eq(settingTable.key, "jwtSecret"))
                    .run();
            }
            log.debug("server", "Load JWT secret from database.");
        }

        this.jwtSecret = jwtSecretRow.value ?? "";

        const userCount = db.$client.query("SELECT COUNT(id) as count FROM user").get() as {
            count: number;
        };

        log.debug("server", "User count: " + userCount.count);

        // If there is no record in user table, it is a new Arbour instance, need to setup
        if (userCount.count === 0) {
            log.info("server", "No user, need setup");
            this.needSetup = true;
        }

        // Listen
        this.httpServer.listen(this.config.port, this.config.hostname, () => {
            if (this.config.hostname) {
                log.info("server", `Listening on ${this.config.hostname}:${this.config.port}`);
            } else {
                log.info("server", `Listening on ${this.config.port}`);
            }

            // Safety-net sync every 30 seconds — skipped automatically when nothing changed
            this.stackListSyncTimer = setInterval(async () => {
                if (this.stackListSyncInFlight) {
                    return;
                }
                this.stackListSyncInFlight = true;
                try {
                    await this.sendStackList(true);
                } catch (e) {
                    log.error("server", "Periodic stack list sync failed: " + e);
                } finally {
                    this.stackListSyncInFlight = false;
                }
            }, 30_000);
            this.stackListSyncTimer.unref?.();

            checkVersion.startInterval();

            this.autoUpdateManager.init().catch((e) => {
                log.error("autoUpdate", "Failed to initialize auto-update manager: " + e);
            });

            this.selfUpdateManager.init().catch((e) => {
                log.error("selfUpdate", "Failed to initialize self-update manager: " + e);
            });

            this.hostPool.setNotificationCallbacks({
                onHostStatusChange: (endpoint, hostName, status) => {
                    this.notificationManager.onHostStatusChange(endpoint, hostName, status);
                },
                onRemoteNotificationEvent: (hostName, endpoint, payload) => {
                    this.notificationManager
                        .handleRemoteEvent(hostName, endpoint, payload)
                        .catch((err) => {
                            log.error(
                                "notifications",
                                `Failed handling remote notification event from '${endpoint}': ${err}`,
                            );
                        });
                },
            });

            this.notificationManager.init().catch((e) => {
                log.error("notifications", "Failed to initialize notification manager: " + e);
            });

            // Update stack properties every 5 Minutes
            this.stackDataTimer = setTimeout(
                () => {
                    this.updateStackData(5 * 60 * 1000);
                },
                5 * 60 * 1000,
            );

            // Start first ImageUpdateCheck 1 min. after startup, and then every 6 hours
            this.imageUpdateTimer = setTimeout(() => {
                this.updateAvailableStackImageUpdates(6 * 60 * 60 * 1000);
            }, 60 * 1000);
        });

        gracefulShutdown(this.httpServer, {
            signals: "SIGINT SIGTERM",
            timeout: 30000, // timeout: 30 secs
            development: false, // not in dev mode
            forceExit: true, // triggers process.exit() at the end of shutdown process
            onShutdown: (signal) => this.shutdownFunction(signal), // shutdown function (async) - e.g. for cleanup DB, ...
            finally: () => this.finalFunction(), // finally function (sync) - e.g. for logging
        });
    }

    /**
     * Emits the version information to the client.
     * @param socket Socket.io socket instance
     * @param hideVersion Should we hide the version information in the response?
     * @returns
     */
    async sendInfo(socket: Socket, hideVersion = false) {
        let versionProperty;
        let latestVersionProperty;
        let isContainer;

        if (!hideVersion) {
            versionProperty = packageJSON.version;
            latestVersionProperty = checkVersion.latestVersion;
            isContainer = process.env.ARBOUR_IS_CONTAINER === "1";
        }

        socket.emit("info", {
            version: versionProperty,
            latestVersion: latestVersionProperty,
            isContainer,
            primaryHostname: await Settings.get("primaryHostname"),
            notificationsEnabled: await this.notificationManager.isEnabled(),
            //serverTimezone: await this.getTimezone(),
            //serverTimezoneOffset: this.getTimezoneOffset(),
        });
    }

    /**
     * Get the IP of the client connected to the socket
     * @param {Socket} socket Socket to query
     * @returns IP of client
     */
    async getClientIP(socket: Socket): Promise<string> {
        let clientIP = socket.client.conn.remoteAddress;

        if (clientIP === undefined) {
            clientIP = "";
        }

        if (await Settings.get("trustProxy")) {
            const forwardedFor = socket.client.conn.request.headers["x-forwarded-for"];

            if (typeof forwardedFor === "string") {
                return forwardedFor.split(",")[0].trim();
            } else if (typeof socket.client.conn.request.headers["x-real-ip"] === "string") {
                return socket.client.conn.request.headers["x-real-ip"];
            }
        }
        return clientIP.replace(/^::ffff:/, "");
    }

    /**
     * Attempt to get the current server timezone
     * If this fails, fall back to environment variables and then make a
     * guess.
     * @returns {Promise<string>} Current timezone
     */
    async getTimezone() {
        // From process.env.TZ
        try {
            if (process.env.TZ) {
                this.checkTimezone(process.env.TZ);
                return process.env.TZ;
            }
        } catch (e) {
            if (e instanceof Error) {
                log.warn("timezone", e.message + " in process.env.TZ");
            }
        }

        const timezone = await Settings.get("serverTimezone");

        // From Settings
        try {
            log.debug("timezone", "Using timezone from settings: " + timezone);
            if (timezone) {
                this.checkTimezone(timezone);
                return timezone;
            }
        } catch (e) {
            if (e instanceof Error) {
                log.warn("timezone", e.message + " in settings");
            }
        }

        // Guess
        try {
            const guess = dayjs.tz.guess();
            log.debug("timezone", "Guessing timezone: " + guess);
            if (guess) {
                this.checkTimezone(guess);
                return guess;
            } else {
                return "UTC";
            }
        } catch (e) {
            // Guess failed, fall back to UTC
            log.debug("timezone", "Guessed an invalid timezone. Use UTC as fallback");
            return "UTC";
        }
    }

    /**
     * Get the current offset
     * @returns {string} Time offset
     */
    getTimezoneOffset() {
        return dayjs().format("Z");
    }

    /**
     * Throw an error if the timezone is invalid
     * @param {string} timezone Timezone to test
     * @returns {void}
     * @throws The timezone is invalid
     */
    checkTimezone(timezone: string) {
        try {
            dayjs.utc("2013-11-18 11:55").tz(timezone).format();
        } catch (e) {
            throw new Error("Invalid timezone:" + timezone, { cause: e });
        }
    }

    /**
     * Initialize the data directory
     */
    initDataDir() {
        if (!fs.existsSync(this.config.dataDir)) {
            fs.mkdirSync(this.config.dataDir, { recursive: true });
        }

        // Check if a directory
        if (!fs.lstatSync(this.config.dataDir).isDirectory()) {
            throw new Error(`Fatal error: ${this.config.dataDir} is not a directory`);
        }

        // Create data/stacks directory
        if (!fs.existsSync(this.stacksDir)) {
            fs.mkdirSync(this.stacksDir, { recursive: true });
        }

        log.info("server", `Data Dir: ${this.config.dataDir}`);
    }

    /**
     * Init or reset JWT secret
     */
    async initJWTSecret(): Promise<void> {
        const db = getDb();
        const secret = await generatePasswordHash(genSecret());
        const existing = db
            .select({ id: settingTable.id })
            .from(settingTable)
            .where(eq(settingTable.key, "jwtSecret"))
            .get();

        if (existing) {
            db.update(settingTable)
                .set({ value: secret, type: "internal" })
                .where(eq(settingTable.key, "jwtSecret"))
                .run();
        } else {
            db.insert(settingTable)
                .values({ key: "jwtSecret", value: secret, type: "internal" })
                .run();
        }
    }

    private imageCheckPromise: Promise<void> | null = null;

    async checkForImageUpdates(): Promise<void> {
        if (this.imageCheckPromise) {
            return await this.imageCheckPromise;
        }

        this.imageCheckPromise = (async () => {
            const stackList = await Stack.getStackList(this, true);
            const managed = [...stackList.values()].filter((s) => s.isManagedByArbour);
            const CONCURRENCY = 4;
            let idx = 0;

            const worker = async () => {
                while (idx < managed.length) {
                    const stack = managed[idx++];
                    await stack.updateImageInfos();
                    for (const service of stack.getServicesWithAvailableImageUpdates()) {
                        await this.notificationManager
                            .notifyImageUpdateAvailable(
                                stack.name,
                                service.name,
                                service.image,
                                service.remoteImageDigest,
                            )
                            .catch((err) => {
                                log.error(
                                    "notifications",
                                    `Failed sending image update alert: ${err}`,
                                );
                            });
                    }
                    await this.autoUpdateManager.onImageUpdateDetected(stack);
                }
            };

            await Promise.all(
                Array.from({ length: Math.min(CONCURRENCY, managed.length) }, () => worker()),
            );
            this.sendStackList();
            await this.selfUpdateManager.checkAndAutoUpdate("immediate").catch((e) => {
                log.error("selfUpdate", "Immediate self-update check failed: " + e);
            });
            log.info("checkImageUpdates", "Check for image updates finished.");
        })().finally(() => {
            this.imageCheckPromise = null;
        });

        return await this.imageCheckPromise;
    }

    async updateAvailableStackImageUpdates(updatePeriod: number) {
        try {
            await this.checkForImageUpdates();
        } catch (e) {
            log.error("checkImageUpdates", "Periodic image update check failed: " + e);
        } finally {
            if (!this.shuttingDown) {
                this.imageUpdateTimer = setTimeout(() => {
                    this.updateAvailableStackImageUpdates(updatePeriod);
                }, updatePeriod);
            }
        }
    }

    async updateStackData(updatePeriod: number) {
        try {
            const stackList = await Stack.getStackList(this, true);
            for (const stack of stackList.values()) {
                if (stack.isManagedByArbour) {
                    await stack.updateData();
                }
            }
            log.debug("updateStackData", "Update all stacks finished.");
        } catch (e) {
            log.error("updateStackData", "Periodic stack data update failed: " + e);
        } finally {
            if (!this.shuttingDown) {
                this.stackDataTimer = setTimeout(() => {
                    this.updateStackData(updatePeriod);
                }, updatePeriod);
            }
        }
    }

    /**
     * Send stack list to all connected sockets
     * @param useCache
     */
    async sendStackList(useCache = false) {
        const socketList = [...this.io.sockets.sockets.values()];
        const hasLoggedInUser = socketList.some((s) => (s as ArbourSocket).userID);

        if (!hasLoggedInUser) {
            return;
        }

        const stackList = await Stack.getStackList(this, useCache);

        // Skip broadcast when called from cron and nothing changed
        if (useCache) {
            const hash = Array.from(stackList.entries())
                .map(([name, stack]) => `${name}:${stack.status}`)
                .sort()
                .join(",");
            if (hash === this._stackListHash) {
                return;
            }
            this._stackListHash = hash;
        }

        for (const socket of socketList) {
            const arbourSocket = socket as ArbourSocket;

            if (arbourSocket.userID) {
                const map = new Map<string, object>();
                for (const [stackName, stack] of stackList) {
                    map.set(stackName, stack.getSimpleData(arbourSocket.endpoint));
                }
                log.debug(
                    "server",
                    "Send stack list to user: " +
                        arbourSocket.id +
                        " (" +
                        arbourSocket.endpoint +
                        ")",
                );
                arbourSocket.emitAgent("stackList", {
                    ok: true,
                    stackList: Object.fromEntries(map),
                });
            }
        }
    }

    /**
     * Send a single stack's data to all connected sockets.
     * Used for hot-path operations (start/stop/restart/etc.) to avoid
     * broadcasting the full list on every action.
     */
    emitStack(stack: Stack) {
        // Invalidate hash so the next cron tick broadcasts the change
        this._stackListHash = "";

        for (const socket of this.io.sockets.sockets.values()) {
            const arbourSocket = socket as ArbourSocket;
            if (arbourSocket.userID) {
                arbourSocket.emitAgent("stackUpdate", {
                    ok: true,
                    stackName: stack.name,
                    stackData: stack.getSimpleData(arbourSocket.endpoint),
                });
            }
        }
    }

    async sendStack(stackName: string) {
        let stack: Stack;
        try {
            stack = await Stack.getStack(this, stackName, false);
        } catch {
            return this.sendStackList();
        }
        this.emitStack(stack);
    }

    async getDockerNetworkList(): Promise<string[]> {
        const now = Date.now();
        if (this._networkListCache && now < this._networkListCacheExpiry) {
            return this._networkListCache;
        }

        let res = await exec("docker", ["network", "ls", "--format", "{{.Name}}"]);

        if (!res.stdout) {
            return [];
        }

        let list = res.stdout
            .split("\n")
            .filter((item: string) => item !== "")
            .sort((a: string, b: string) => a.localeCompare(b));

        this._networkListCache = list;
        this._networkListCacheExpiry = now + 60_000;
        return list;
    }

    async getContainerInspectData(containerName: string): Promise<string> {
        assertSafeDockerArg(containerName, "containerName");
        try {
            let res = await exec("docker", ["inspect", "--format", "json", containerName]);

            if (res.stdout) {
                return res.stdout;
            }
        } catch (e) {
            log.error("getDockerStats", e);
        }

        return "";
    }

    get stackDirFullPath() {
        return path.resolve(this.stacksDir);
    }

    /**
     * Shutdown the application
     * Stops all monitors and closes the database connection.
     * @param signal The signal that triggered this function to be called.
     */
    async shutdownFunction(signal: string | undefined) {
        this.shuttingDown = true;
        log.info("server", "Shutdown requested");
        log.info("server", "Called signal: " + signal);

        if (this.stackListSyncTimer) {
            clearInterval(this.stackListSyncTimer);
        }
        if (this.stackDataTimer) {
            clearTimeout(this.stackDataTimer);
        }
        if (this.imageUpdateTimer) {
            clearTimeout(this.imageUpdateTimer);
        }
        checkVersion.stopInterval();
        this.autoUpdateManager.stopAll();
        this.selfUpdateManager.stop();
        this.notificationManager.stop();
        this.hostPool.disconnectAll();
        Terminal.closeAll();
        this.io?.disconnectSockets(true);

        await Database.close();
        Settings.stopCacheCleaner();
    }

    /**
     * Final function called before application exits
     */
    finalFunction() {
        log.info("server", "Graceful shutdown successful!");
    }

    /**
     * Force connected sockets of a user to refresh and disconnect.
     * Used for resetting password.
     * @param {string} userID
     * @param {string?} currentSocketID
     */
    disconnectAllSocketClients(userID: number | undefined, currentSocketID?: string) {
        for (const rawSocket of this.io.sockets.sockets.values()) {
            let socket = rawSocket as ArbourSocket;
            if ((!userID || socket.userID === userID) && socket.id !== currentSocketID) {
                try {
                    socket.emit("refresh");
                    socket.disconnect();
                } catch (e) {}
            }
        }
    }

    isSSL() {
        return this.config.sslKey && this.config.sslCert;
    }

    getLocalWebSocketURL() {
        const protocol = this.isSSL() ? "wss" : "ws";
        const host = this.config.hostname || "localhost";
        return `${protocol}://${host}:${this.config.port}`;
    }
}
