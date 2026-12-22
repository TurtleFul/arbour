import type { ArbourServer } from "./arbour-server";
import crypto from "node:crypto";
import fs, { promises as fsAsync } from "fs";
import { log } from "./log";
import yaml from "yaml";
import type { ArbourSocket } from "./util-server";
import { assertSafeDockerArg, fileExists, ValidationError } from "./util-server";
import path from "path";
import {
    acceptedComposeFileNames,
    COMBINED_TERMINAL_COLS,
    COMBINED_TERMINAL_ROWS,
    CREATED_FILE,
    getCombinedTerminalName,
    getComposeTerminalName,
    getContainerTerminalName,
    getContainerLogName,
    RUNNING,
    RUNNING_AND_EXITED,
    UNHEALTHY,
    TERMINAL_ROWS,
    UNKNOWN,
    sleep,
    computeStackStatus,
} from "../common/util-common";
import { InteractiveTerminal, Terminal } from "./terminal";
import { exec } from "./spawn";
import { Settings } from "./settings";
import {
    ImageRepository,
    isRecreateNecessary,
    shouldCheckImageUpdates,
    isServiceImageUpdateAvailable,
} from "./image-repository";
import type { SimpleStackData, StackData, ServiceData, StatsData } from "../common/types";
import { ComposeDocument } from "../common/compose-document";
import {
    LABEL_STATUS_IGNORE,
    LABEL_IMAGEUPDATES_CHECK,
    LABEL_IMAGEUPDATES_IGNORE,
} from "../common/compose-labels";

export const COMPOSE_PULL_TIMEOUT_MS = 300_000;
export const COMPOSE_UP_TIMEOUT_MS = 180_000;
export const COMPOSE_ACTION_TIMEOUT_MS = 120_000;
export const DOCKER_PRUNE_TIMEOUT_MS = 120_000;

export interface HeadlessExecResult {
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
}

export interface ComposeCommandRunner {
    runCompose(args: string[], actionLabel: string, timeoutMs: number): Promise<HeadlessExecResult>;
    runDocker(args: string[], actionLabel: string, timeoutMs: number): Promise<HeadlessExecResult>;
    betweenSteps?: () => Promise<void>;
}

export interface StackLogsResult {
    logs: string;
    truncated: boolean;
}

export class Stack {
    name: string;
    protected _status: number = UNKNOWN;
    protected _composeYAML?: string;
    protected _composeENV?: string;
    protected _configFilePath?: string;
    protected _composeFileName: string = "compose.yaml";
    protected _composeDocument: ComposeDocument | undefined = undefined;
    protected _unhealthy: boolean = false;
    protected _imageUpdatesAvailable: boolean = false;
    protected _recreateNecessary: boolean = false;
    protected _services: Map<string, ServiceData> = new Map();
    protected _lastImageCheck: number | null = null;
    protected server: ArbourServer;

    protected combinedTerminal?: Terminal;

    protected static managedStackList: Map<string, Stack> = new Map();

    protected static stackLocks: Map<string, Promise<unknown>> = new Map();

    protected static imageRepository: ImageRepository = new ImageRepository();

    /** Compose project name of the running Arbour container itself (hidden from stack list). */
    protected static selfProjectName: string | null = null;

    static setSelfProjectName(projectName: string | null): void {
        this.selfProjectName = projectName && projectName.trim() ? projectName.trim() : null;
        if (this.selfProjectName) {
            this.managedStackList.delete(this.selfProjectName);
        }
    }

    static getSelfProjectName(): string | null {
        return this.selfProjectName;
    }

    static isSelfStack(stackName: string): boolean {
        return Boolean(this.selfProjectName && stackName === this.selfProjectName);
    }

    /**
     * Serialize mutating operations targeting the same stack name so concurrent
     * saves, deploys, deletes, and auto-updates cannot interleave.
     */
    static async withStackLock<T>(stackName: string, fn: () => Promise<T>): Promise<T> {
        const prev = this.stackLocks.get(stackName) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tail = prev.then(() => next);
        this.stackLocks.set(stackName, tail);

        await prev;
        try {
            return await fn();
        } finally {
            release();
            if (this.stackLocks.get(stackName) === tail) {
                this.stackLocks.delete(stackName);
            }
        }
    }

    constructor(server: ArbourServer, name: string, composeYAML?: string, composeENV?: string) {
        this.name = name;
        this.server = server;
        this._composeYAML = composeYAML;
        this._composeENV = composeENV;

        // Only probe the filesystem if the name resolves safely inside stacksDir
        if (Stack.isSafeStackName(name, server.stacksDir)) {
            // Check if compose file name is different from compose.yaml
            for (const filename of acceptedComposeFileNames) {
                if (fs.existsSync(path.join(this.path, filename))) {
                    this._composeFileName = filename;
                    break;
                }
            }
        }
    }

    static isSafeStackName(stackName: string, stacksDir?: string): boolean {
        if (!stackName || !/^[a-z0-9_-]+$/.test(stackName)) {
            return false;
        }
        if (stacksDir) {
            const resolvedBase = path.resolve(stacksDir);
            const resolvedDir = path.resolve(resolvedBase, stackName);
            if (!resolvedDir.startsWith(resolvedBase + path.sep)) {
                return false;
            }
        }
        return true;
    }

    static assertValidStackName(stackName: string, stacksDir?: string): void {
        if (!Stack.isSafeStackName(stackName, stacksDir)) {
            throw new ValidationError("Stack name can only contain [a-z][0-9] _ - only");
        }
    }

    async getData(endpoint: string): Promise<StackData> {
        // Since we have multiple agents now, embed primary hostname in the stack object too.
        let primaryHostname = await Settings.get("primaryHostname");
        if (!primaryHostname) {
            if (!endpoint) {
                primaryHostname = "localhost";
            } else {
                // Use the endpoint as the primary hostname
                try {
                    primaryHostname = new URL("https://" + endpoint).hostname;
                } catch (e) {
                    // Just in case if the endpoint is in a incorrect format
                    primaryHostname = "localhost";
                }
            }
        }

        const simpleData = this.getSimpleData(endpoint);
        return {
            ...simpleData,
            composeYAML: this.composeYAML,
            composeENV: this.composeENV,
            primaryHostname,
            services: Object.fromEntries(this._services),
        };
    }

    getSimpleData(endpoint: string): SimpleStackData {
        return {
            name: this.name,
            status: this._status,
            started: this.isStarted,
            recreateNecessary: this._recreateNecessary,
            imageUpdatesAvailable: this._imageUpdatesAvailable,
            tags: [],
            isManagedByArbour: this.isManagedByArbour,
            composeFileName: this._composeFileName,
            endpoint,
        };
    }

    get isManagedByArbour(): boolean {
        return fs.existsSync(this.path) && fs.statSync(this.path).isDirectory();
    }

    get configFilePath(): string | undefined {
        return this._configFilePath;
    }

    get status(): number {
        return this._status;
    }

    get isStarted(): boolean {
        return (
            this._status == RUNNING ||
            this._status == RUNNING_AND_EXITED ||
            this._status == UNHEALTHY
        );
    }

    setStatus(status: number) {
        this._status = status;
    }

    async validate() {
        // Check name, allows [a-z][0-9] _ - only
        if (!this.name.match(/^[a-z0-9_-]+$/)) {
            throw new ValidationError("Stack name can only contain [a-z][0-9] _ - only");
        }

        // Check YAML format
        yaml.parse(this.composeYAML);

        let lines = this.composeENV.split("\n");

        // Check if the .env is able to pass docker-compose
        // Prevent "setenv: The parameter is incorrect"
        // It only happens when there is one line and it doesn't contain "="
        if (lines.length === 1 && !lines[0].includes("=") && lines[0].length > 0) {
            throw new ValidationError("Invalid .env format");
        }

        // save yaml and env as unique temporary files so concurrent validations never collide
        const suffix = crypto.randomBytes(6).toString("hex");
        const tempYamlName = `.${this._composeFileName}.${suffix}.tmp`;
        const tempEnvName = `.env.${suffix}.tmp`;

        const tempYamlPath = path.join(this.path, tempYamlName);
        const tempEnvPath = path.join(this.path, tempEnvName);

        const hasEnvFile = this.composeENV.trim() !== "";

        try {
            await this.saveFiles(tempYamlPath, tempEnvPath);

            try {
                // check the files with docker compose
                const args = ["compose", "-f", tempYamlName];
                if (hasEnvFile) {
                    args.push("--env-file", tempEnvName);
                }
                args.push("config", "--dry-run");

                const res = await exec("docker", args, { cwd: this.path });
                if (res.exitCode !== 0) {
                    let valMsg =
                        res.stderr.trim() ||
                        res.stdout.trim() ||
                        `docker compose config exited with code ${res.exitCode}`;
                    valMsg = valMsg.replace(/^validating .*?: /, "");
                    throw new ValidationError(valMsg);
                }
            } catch (e) {
                if (e instanceof ValidationError) {
                    throw e;
                }
                log.warn("validate", e);

                let valMsg = (e as { stderr?: string }).stderr?.trim();
                if (valMsg) {
                    // remove prefix
                    valMsg = valMsg.replace(/^validating .*?: /, "");
                }

                throw new ValidationError(
                    valMsg || (e instanceof Error ? e.message : "Validation failed"),
                );
            }
        } finally {
            // always clean up both temporary files
            await fsAsync.rm(tempYamlPath, { force: true }).catch(() => {});
            await fsAsync.rm(tempEnvPath, { force: true }).catch(() => {});
        }
    }

    get composeYAML(): string {
        if (this._composeYAML === undefined) {
            try {
                this._composeYAML = fs.readFileSync(
                    path.join(this.path, this._composeFileName),
                    "utf-8",
                );
            } catch (e) {
                this._composeYAML = "";
            }
        }
        return this._composeYAML;
    }

    get composeENV(): string {
        if (this._composeENV === undefined) {
            try {
                this._composeENV = fs.readFileSync(path.join(this.path, ".env"), "utf-8");
            } catch (e) {
                this._composeENV = "";
            }
        }
        return this._composeENV;
    }

    get composeDocument(): ComposeDocument {
        if (!this._composeDocument) {
            this._composeDocument = new ComposeDocument(this.composeYAML, this.composeENV);
        }

        return this._composeDocument!;
    }

    get path(): string {
        return path.join(this.server.stacksDir, this.name);
    }

    get fullPath(): string {
        let dir = this.path;

        // Compose up via terminal
        let fullPathDir;

        // if dir is relative, make it absolute
        if (!path.isAbsolute(dir)) {
            fullPathDir = path.join(process.cwd(), dir);
        } else {
            fullPathDir = dir;
        }
        return fullPathDir;
    }

    /**
     * Save the stack to the disk
     * @param isAdd
     */
    async save(isAdd: boolean) {
        Stack.assertValidStackName(this.name, this.server.stacksDir);
        await Stack.withStackLock(this.name, async () => {
            let dir = this.path;

            // Check if the name is used if isAdd
            if (isAdd) {
                if (await fileExists(dir)) {
                    throw new ValidationError("Stack name already exists");
                }

                // Create the stack folder
                await fsAsync.mkdir(dir);
            } else {
                if (!(await fileExists(dir))) {
                    throw new ValidationError("Stack not found");
                }
                await this.assertNotSymlinkEscape();
            }

            try {
                await this.validate();

                // Everything is good, writing the main files
                await this.saveFiles(path.join(dir, this._composeFileName), path.join(dir, ".env"));
                this._composeDocument = undefined;
                Stack.managedStackList.set(this.name, this);
            } catch (e) {
                // For a newly-created stack, don't leave the folder we just made behind
                // when validation (or the file write) fails — keep creation atomic.
                if (isAdd) {
                    await fsAsync.rm(dir, { recursive: true, force: true }).catch(() => {});
                }
                throw e;
            }
        });
    }

    private async saveFiles(yamlPath: string, envPath: string) {
        // Atomically write compose.yaml
        await Stack.atomicWriteFile(yamlPath, this.composeYAML);

        // Atomically write .env with 0600 permissions so secrets are not world-readable.
        // If .env does not exist and composeENV is empty, we don't need to create it.
        if ((await fileExists(envPath)) || this.composeENV.trim() !== "") {
            await Stack.atomicWriteFile(envPath, this.composeENV, 0o600);
        }
    }

    private static async atomicWriteFile(
        filePath: string,
        content: string,
        mode?: number,
    ): Promise<void> {
        const dir = path.dirname(filePath);
        const base = path.basename(filePath);
        const tmpPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString("hex")}.tmp`);
        const fh = await fsAsync.open(tmpPath, "w", mode);
        try {
            try {
                await fh.writeFile(content, "utf-8");
                await fh.sync();
            } finally {
                await fh.close();
            }
            if (mode !== undefined) {
                await fsAsync.chmod(tmpPath, mode);
            }
            await fsAsync.rename(tmpPath, filePath);
        } catch (err) {
            await fsAsync.rm(tmpPath, { force: true }).catch(() => {});
            throw err;
        }
    }

    async deploy(socket: ArbourSocket): Promise<number> {
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            let exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "up", "-d", "--remove-orphans"],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to deploy, please check the terminal output for more information.",
                );
            }

            return exitCode;
        });
    }

    private async assertNotSymlinkEscape(): Promise<void> {
        const stat = await fsAsync.lstat(this.path);
        if (stat.isSymbolicLink()) {
            throw new ValidationError("Stack directory cannot be a symbolic link");
        }
        const realBase = await fsAsync.realpath(this.server.stacksDir);
        const realDir = await fsAsync.realpath(this.path);
        if (!realDir.startsWith(realBase + path.sep)) {
            throw new ValidationError("Stack path resolves outside stacks directory");
        }
    }

    async delete(socket: ArbourSocket): Promise<number> {
        Stack.assertValidStackName(this.name, this.server.stacksDir);
        if (!this.isManagedByArbour) {
            throw new ValidationError("Cannot delete a stack not managed by Arbour");
        }
        await this.assertNotSymlinkEscape();
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            let exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "down", "--remove-orphans"],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to delete, please check the terminal output for more information.",
                );
            }

            // Remove the stack folder and evict from cache
            await fsAsync.rm(this.path, {
                recursive: true,
                force: true,
            });
            Stack.managedStackList.delete(this.name);

            return exitCode;
        });
    }

    private resolveComposeCwd(): string | undefined {
        if (Stack.isSafeStackName(this.name, this.server.stacksDir) && fs.existsSync(this.path)) {
            return this.path;
        }
        if (this._configFilePath) {
            const firstFile = this._configFilePath.split(",")[0]?.trim();
            if (firstFile) {
                const dir = path.dirname(firstFile);
                if (fs.existsSync(dir)) {
                    return dir;
                }
            }
        }
        return undefined;
    }

    async getServiceStats(): Promise<Map<string, StatsData>> {
        const serviceStats = new Map<string, StatsData>();
        try {
            const cwd = this.resolveComposeCwd();
            const args = cwd
                ? ["compose", "stats", "--no-stream", "--format", "json"]
                : ["compose", "-p", this.name, "stats", "--no-stream", "--format", "json"];
            const statsRes = await exec("docker", args, cwd ? { cwd } : undefined);

            if (statsRes.stdout) {
                const statsLines = statsRes.stdout.split("\n");

                for (let statsLine of statsLines) {
                    if (statsLine != "") {
                        const stats = JSON.parse(statsLine);
                        serviceStats.set(stats.Name, {
                            cpuPerc: stats.CPUPerc,
                            memUsage: stats.MemUsage,
                            memPerc: stats.MemPerc,
                            netIO: stats.NetIO,
                            blockIO: stats.BlockIO,
                        });
                    }
                }
            }
        } catch (e) {
            log.error("getServiceStats", e);
        }

        return serviceStats;
    }

    async updateData() {
        const services = new Map<string, ServiceData>();

        try {
            let composeDocument: ComposeDocument;
            try {
                composeDocument = this.composeDocument;
            } catch (e) {
                log.warn("updateData", `Stack '${this.name}': failed to parse compose YAML: ${e}`);
                composeDocument = new ComposeDocument("", "");
            }

            const cwd = this.resolveComposeCwd();
            const args = cwd
                ? ["compose", "ps", "--all", "--format", "json"]
                : ["compose", "-p", this.name, "ps", "--all", "--format", "json"];
            const res = await exec("docker", args, cwd ? { cwd } : undefined);

            if (!res.stdout.trim()) {
                if (res.exitCode === 0) {
                    this._services = new Map();
                    this._unhealthy = false;
                    this._recreateNecessary = false;
                    this._imageUpdatesAvailable = false;
                    this._status = this.isManagedByArbour ? CREATED_FILE : UNKNOWN;
                } else if (res.stderr.trim()) {
                    log.warn(
                        "updateData",
                        `Stack '${this.name}': docker compose ps failed: ${res.stderr.trim()}`,
                    );
                }
                return;
            }

            const lines = res.stdout.split("\n");

            let runningCount = 0;
            let ignoredRunningCount = 0;
            let exitedCount = 0;
            let ignoredExitedCount = 0;
            let createdCount = 0;
            this._unhealthy = false;
            this._recreateNecessary = false;
            this._imageUpdatesAvailable = false;

            for (let line of lines) {
                if (line != "") {
                    const serviceInfo = JSON.parse(line);

                    const composeService = composeDocument.services.getService(serviceInfo.Service);
                    const composeServiceLabels = composeService.labels;

                    const recreateNecessary = isRecreateNecessary(
                        serviceInfo.Image,
                        composeService.image,
                    );
                    if (recreateNecessary) {
                        this._recreateNecessary = true;
                    }

                    let imageInfo = Stack.imageRepository.getImageInfo(
                        this.name,
                        serviceInfo.Service,
                        serviceInfo.Image,
                    );

                    let serviceImageUpdateAvailable = false;
                    if (
                        shouldCheckImageUpdates(
                            recreateNecessary,
                            composeServiceLabels.isFalse(LABEL_IMAGEUPDATES_CHECK),
                        )
                    ) {
                        const localImageId =
                            serviceInfo.Labels?.match(/com\.docker\.compose\.image=([^,]+)/)?.[1] ??
                            "";

                        if (localImageId !== imageInfo.localId) {
                            try {
                                imageInfo = await Stack.imageRepository.updateLocal(
                                    this.name,
                                    serviceInfo.Service,
                                    serviceInfo.Image,
                                    localImageId,
                                );
                            } catch (e) {
                                log.error(
                                    "updateStackData",
                                    "Stack: '" +
                                        this.name +
                                        "' service: '" +
                                        serviceInfo.Service +
                                        "': " +
                                        e,
                                );
                            }
                        }

                        if (
                            isServiceImageUpdateAvailable(
                                imageInfo,
                                composeServiceLabels.get(LABEL_IMAGEUPDATES_IGNORE),
                            )
                        ) {
                            serviceImageUpdateAvailable = true;
                            this._imageUpdatesAvailable = true;
                        }
                    }

                    services.set(serviceInfo.Service, {
                        name: serviceInfo.Service,
                        containerName: serviceInfo.Name,
                        image: serviceInfo.Image,
                        imageId: imageInfo.localId,
                        imageVersion: imageInfo.runningVersion,
                        state: serviceInfo.State,
                        status: serviceInfo.Status,
                        health: serviceInfo.Health,
                        recreateNecessary: recreateNecessary,
                        imageUpdateAvailable: serviceImageUpdateAvailable,
                        remoteImageDigest: imageInfo.remoteDigest,
                        lastImageCheck: this._lastImageCheck,
                    });

                    const ignoreState = composeServiceLabels.isTrue(LABEL_STATUS_IGNORE);
                    if (serviceInfo.State === "running") {
                        if (!ignoreState) {
                            runningCount++;
                        } else {
                            ignoredRunningCount++;
                        }
                    } else if (serviceInfo.State == "exited") {
                        if (!ignoreState) {
                            exitedCount++;
                        } else {
                            ignoredExitedCount++;
                        }
                    } else if (serviceInfo.State === "created") {
                        createdCount++;
                    } else {
                        log.warn(
                            "updateStackData",
                            "Unexpected service state '" + serviceInfo.State + "'",
                        );
                    }

                    if (serviceInfo.Health === "unhealthy") {
                        this._unhealthy = true;
                    }
                }
            }

            this._status = computeStackStatus({
                running: runningCount,
                exited: exitedCount,
                ignoredRunning: ignoredRunningCount,
                ignoredExited: ignoredExitedCount,
                created: createdCount,
                unhealthy: this._unhealthy,
            });

            this._services = services;
        } catch (e) {
            log.error("updateStackData", e);
        }
    }

    async updateImageInfos() {
        Stack.imageRepository.resetStack(this.name);

        // Rebuild local metadata from the immutable image IDs used by the
        // running containers, not from mutable tags such as :latest.
        await this.updateData();
        for (const serviceData of this._services.values()) {
            try {
                await Stack.imageRepository.update(
                    this.name,
                    serviceData.name,
                    serviceData.image,
                    serviceData.imageId,
                );
            } catch (e) {
                log.error(
                    "updateImageInfos",
                    "Stack '" + this.name + "' - Image '" + serviceData.image + "': " + e,
                );
            }
        }
        this._lastImageCheck = Date.now();

        // Apply the new remote digests to the stack/service flags before the
        // result is sent to clients so the update arrows change immediately.
        await this.updateData();
    }

    getServicesWithAvailableImageUpdates(): ServiceData[] {
        return [...this._services.values()].filter(
            (serviceData) => serviceData.imageUpdateAvailable,
        );
    }

    async autoUpdateService(serviceName: string): Promise<boolean> {
        try {
            const { updated } = await this.executeServiceUpdate(
                this.createHeadlessRunner(),
                serviceName,
                {
                    onlyIfRunning: true,
                    upFlags: ["--no-deps"],
                    refreshImageInfos: false,
                },
            );
            if (updated) {
                log.info(
                    "autoUpdateService",
                    `Stack '${this.name}' service '${serviceName}': updated`,
                );
            }
            return updated;
        } catch (e) {
            log.error("autoUpdateService", `Stack '${this.name}' service '${serviceName}': ${e}`);
            return false;
        }
    }

    /**
     * Checks if a compose file exists in the specified directory.
     * @async
     * @static
     * @param {string} stacksDir - The directory of the stack.
     * @param {string} filename - The name of the directory to check for the compose file.
     * @returns {Promise<boolean>} A promise that resolves to a boolean indicating whether any compose file exists.
     */
    static async composeFileExists(stacksDir: string, filename: string): Promise<boolean> {
        let filenamePath = path.join(stacksDir, filename);
        // Check if any compose file exists
        for (const filename of acceptedComposeFileNames) {
            let composeFile = path.join(filenamePath, filename);
            if (await fileExists(composeFile)) {
                return true;
            }
        }
        return false;
    }

    static async getStackList(
        server: ArbourServer,
        useCacheForManaged = false,
    ): Promise<Map<string, Stack>> {
        let stacksDir = server.stacksDir;
        let stackList: Map<string, Stack>;

        // Use cached stack list?
        if (useCacheForManaged && this.managedStackList.size > 0) {
            stackList = new Map(this.managedStackList);
        } else {
            stackList = new Map<string, Stack>();

            // Scan the stacks directory, and get the stack list
            let filenameList = await fsAsync.readdir(stacksDir);

            for (let filename of filenameList) {
                try {
                    if (Stack.isSelfStack(filename)) {
                        continue;
                    }
                    // Check if it is a directory
                    let stat = await fsAsync.stat(path.join(stacksDir, filename));
                    if (!stat.isDirectory()) {
                        continue;
                    }
                    // If no compose file exists, skip it
                    if (!(await Stack.composeFileExists(stacksDir, filename))) {
                        continue;
                    }
                    let stack = await this.getStack(server, filename, false);
                    stack._status = CREATED_FILE;
                    stackList.set(filename, stack);
                } catch (e) {
                    if (e instanceof Error) {
                        log.warn(
                            "getStackList",
                            `Failed to get stack ${filename}, error: ${e.message}`,
                        );
                    }
                }
            }

            // Cache by copying
            this.managedStackList = new Map(stackList);
        }

        // Get status from docker compose ls
        let res = await exec("docker", ["compose", "ls", "--all", "--format", "json"]);

        if (res.exitCode !== 0 || !res.stdout) {
            return stackList;
        }

        let composeList = JSON.parse(res.stdout);
        const seenNames = new Set<string>();

        for (let composeStack of composeList) {
            if (Stack.isSelfStack(composeStack.Name)) {
                stackList.delete(composeStack.Name);
                continue;
            }
            seenNames.add(composeStack.Name);
            let stack = stackList.get(composeStack.Name);

            // This stack probably is not managed by Arbour, but we still want to show it
            if (!stack) {
                // Skip the arbour stack if it is not managed by Arbour
                if (composeStack.Name === "arbour") {
                    continue;
                }
                stack = new Stack(server, composeStack.Name);
                stackList.set(composeStack.Name, stack);
            }

            stack._configFilePath = composeStack.ConfigFiles;

            if (composeStack.Status.startsWith("running")) {
                // Only running containers, nothing more to check
                stack._status = stack._unhealthy ? UNHEALTHY : RUNNING;
            } else {
                // We have to check the stack data, to get the correct status
                await stack.updateData();
            }
        }

        // Any managed stack not reported by docker compose ls has no containers yet
        for (const [name, stack] of stackList) {
            if (!seenNames.has(name)) {
                stack._status = CREATED_FILE;
            }
        }

        return stackList;
    }

    static async getStack(
        server: ArbourServer,
        stackName: string,
        useCache = true,
    ): Promise<Stack> {
        Stack.assertValidStackName(stackName, server.stacksDir);
        if (Stack.isSelfStack(stackName)) {
            throw new ValidationError(
                "Arbour's own stack is hidden from stack management; use Settings → About to manage Arbour updates.",
            );
        }
        let dir = path.join(server.stacksDir, stackName);

        if (useCache) {
            const cachedStack = this.managedStackList.get(stackName);
            if (cachedStack) {
                return cachedStack;
            }
        }

        if (!(await fileExists(dir)) || !(await fsAsync.stat(dir)).isDirectory()) {
            // Maybe it is a stack managed by docker compose directly
            let stackList = await this.getStackList(server, true);
            let stack = stackList.get(stackName);

            if (stack) {
                return stack;
            } else {
                // Really not found
                throw new ValidationError("Stack not found");
            }
        }

        let stack: Stack;

        stack = new Stack(server, stackName);
        stack._configFilePath = path.resolve(dir);

        await stack.updateData();

        return stack;
    }

    async start(socket: ArbourSocket) {
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "up", "-d", "--remove-orphans"],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to start, please check the terminal output for more information.",
                );
            }

            return exitCode;
        });
    }

    async stop(socket: ArbourSocket): Promise<number> {
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "stop"],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to stop, please check the terminal output for more information.",
                );
            }
            return exitCode;
        });
    }

    async restart(socket: ArbourSocket): Promise<number> {
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "restart"],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to restart, please check the terminal output for more information.",
                );
            }

            return exitCode;
        });
    }

    async stopService(socket: ArbourSocket, service: string): Promise<number> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "stop", service],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to stop service, please check the terminal output for more information.",
                );
            }
            return exitCode;
        });
    }

    async startService(socket: ArbourSocket, service: string): Promise<number> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "start", service],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to start service, please check the terminal output for more information.",
                );
            }

            // Update image infos
            await this.updateImageInfos();

            return exitCode;
        });
    }

    async restartService(socket: ArbourSocket, service: string): Promise<number> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "restart", service],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to restart service, please check the terminal output for more information.",
                );
            }

            return exitCode;
        });
    }

    async recreateService(socket: ArbourSocket, service: string): Promise<number> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "up", "-d", "--force-recreate", service],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to recreate service, please check the terminal output for more information.",
                );
            }

            return exitCode;
        });
    }

    async down(socket: ArbourSocket): Promise<number> {
        return await Stack.withStackLock(this.name, async () => {
            const terminalName = getComposeTerminalName(socket.endpoint, this.name);
            const exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["compose", "down"],
                this.path,
            );
            if (exitCode !== 0) {
                throw new Error(
                    "Failed to down, please check the terminal output for more information.",
                );
            }
            return exitCode;
        });
    }

    async update(socket: ArbourSocket, pruneAfterUpdate: boolean, pruneAllAfterUpdate: boolean) {
        const res = await this.executeStackUpdate(this.createTerminalRunner(socket), {
            pruneAfterUpdate,
            pruneAllAfterUpdate,
        });
        return res.exitCode;
    }

    async updateService(
        socket: ArbourSocket,
        service: string,
        pruneAfterUpdate: boolean,
        pruneAllAfterUpdate: boolean,
    ) {
        const { result } = await this.executeServiceUpdate(
            this.createTerminalRunner(socket),
            service,
            {
                upFlags: ["--remove-orphans"],
                refreshImageInfos: true,
                pruneAfterUpdate,
                pruneAllAfterUpdate,
            },
        );
        return result.exitCode;
    }

    async joinCombinedTerminal(socket: ArbourSocket) {
        const terminalName = getCombinedTerminalName(socket.endpoint, this.name);
        // The "<service> |" prefix distinguishes services in a multi-service
        // stack, but is pure noise (and wastes width) when there's only one.
        let singleService: boolean;
        try {
            singleService = Object.keys(this.composeDocument.services.getServices()).length <= 1;
        } catch {
            singleService = false;
        }
        const logArgs = ["compose", "logs", "-f", "--tail", "100"];
        if (singleService) {
            logArgs.push("--no-log-prefix");
        }
        const terminal = Terminal.getOrCreateTerminal(
            this.server,
            terminalName,
            "docker",
            logArgs,
            this.path,
        );
        terminal.enableKeepAlive = true;
        terminal.rows = COMBINED_TERMINAL_ROWS;
        terminal.cols = COMBINED_TERMINAL_COLS;
        terminal.join(socket);
        terminal.start();
    }

    private static readonly ALLOWED_SHELLS = new Set([
        "sh",
        "bash",
        "ash",
        "zsh",
        "dash",
        "fish",
        "/bin/sh",
        "/bin/bash",
        "/bin/ash",
        "/bin/zsh",
        "/bin/dash",
        "/usr/bin/bash",
        "/usr/bin/zsh",
        "/usr/bin/fish",
    ]);

    async joinContainerTerminal(
        socket: ArbourSocket,
        serviceName: string,
        shell: string = "sh",
        index: number = 0,
    ) {
        assertSafeDockerArg(serviceName, "serviceName");
        if (!Stack.ALLOWED_SHELLS.has(shell)) {
            throw new ValidationError(`Unsupported shell: ${shell}`);
        }
        const terminalName = getContainerTerminalName(
            socket.endpoint,
            this.name,
            serviceName,
            shell,
            index,
        );
        let terminal = Terminal.getTerminal(terminalName);

        if (!terminal) {
            terminal = new InteractiveTerminal(
                this.server,
                terminalName,
                "docker",
                ["compose", "exec", serviceName, shell],
                this.path,
            );
            terminal.enableKeepAlive = true;
            terminal.rows = TERMINAL_ROWS;
            log.debug("joinContainerTerminal", "Terminal created");
        }

        terminal.join(socket);
        terminal.start();
    }

    async joinContainerLog(socket: ArbourSocket, serviceName: string, index: number = 0) {
        assertSafeDockerArg(serviceName, "serviceName");
        const terminalName = getContainerLogName(socket.endpoint, this.name, serviceName, index);
        let terminal = Terminal.getTerminal(terminalName);

        if (!terminal) {
            // --no-log-prefix: single-service view, so the repeated "<service> |"
            // prefix is pure noise and wastes width, causing premature wrapping.
            terminal = new Terminal(
                this.server,
                terminalName,
                "docker",
                ["compose", "logs", "-f", "--tail", "100", "--no-log-prefix", serviceName],
                this.path,
            );
            terminal.enableKeepAlive = true;
            terminal.rows = TERMINAL_ROWS;
            log.debug("joinContainerLog", "Terminal created");
        }

        terminal.join(socket);
        terminal.start();
    }

    /**
     * Run a docker compose command headlessly (without a PTY/socket) and capture output.
     */
    private async runComposeHeadless(
        args: string[],
        actionLabel: string,
        timeoutMs = 120_000,
    ): Promise<HeadlessExecResult> {
        const cwd = this.resolveComposeCwd();
        if (!cwd) {
            throw new Error(`Cannot resolve compose directory for stack '${this.name}'`);
        }
        const startedAt = Date.now();
        const res = await exec("docker", ["compose", ...args], { cwd, timeoutMs });
        const durationMs = Date.now() - startedAt;
        if (res.exitCode !== 0) {
            const detail = (res.stderr || res.stdout).trim();
            throw new Error(`Failed to ${actionLabel}${detail ? `: ${detail}` : ""}`);
        }
        return {
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
            durationMs,
        };
    }

    protected createHeadlessRunner(): ComposeCommandRunner {
        return {
            runCompose: (args, actionLabel, timeoutMs) =>
                this.runComposeHeadless(args, actionLabel, timeoutMs),
            runDocker: async (args, actionLabel, timeoutMs) => {
                const startedAt = Date.now();
                const res = await exec("docker", args, { timeoutMs });
                const durationMs = Date.now() - startedAt;
                if (res.exitCode !== 0) {
                    const detail = (res.stderr || res.stdout).trim();
                    throw new Error(`Failed to ${actionLabel}${detail ? `: ${detail}` : ""}`);
                }
                return {
                    exitCode: res.exitCode,
                    stdout: res.stdout,
                    stderr: res.stderr,
                    durationMs,
                };
            },
        };
    }

    protected createTerminalRunner(socket: ArbourSocket): ComposeCommandRunner {
        const terminalName = getComposeTerminalName(socket.endpoint, this.name);
        return {
            runCompose: async (args, actionLabel) => {
                const startedAt = Date.now();
                const exitCode = await Terminal.exec(
                    this.server,
                    socket,
                    terminalName,
                    "docker",
                    ["compose", ...args],
                    this.path,
                );
                if (exitCode !== 0) {
                    throw new Error(
                        `Failed to ${actionLabel}, please check the terminal output for more information.`,
                    );
                }
                return {
                    exitCode,
                    stdout: "",
                    stderr: "",
                    durationMs: Date.now() - startedAt,
                };
            },
            runDocker: async (args, actionLabel) => {
                const startedAt = Date.now();
                const exitCode = await Terminal.exec(
                    this.server,
                    socket,
                    terminalName,
                    "docker",
                    args,
                    "",
                );
                if (exitCode !== 0) {
                    throw new Error(
                        `Failed to ${actionLabel}, please check the terminal output for more information.`,
                    );
                }
                return {
                    exitCode,
                    stdout: "",
                    stderr: "",
                    durationMs: Date.now() - startedAt,
                };
            },
            betweenSteps: async () => {
                await sleep(500);
            },
        };
    }

    private async executeStackUpdate(
        runner: ComposeCommandRunner,
        options: {
            pruneAfterUpdate: boolean;
            pruneAllAfterUpdate: boolean;
        },
    ): Promise<HeadlessExecResult> {
        return await Stack.withStackLock(this.name, async () => {
            const startedAt = Date.now();
            const pullRes = await runner.runCompose(["pull"], "pull", COMPOSE_PULL_TIMEOUT_MS);
            let stdout = pullRes.stdout;
            let stderr = pullRes.stderr;

            // If the stack is running, restart it
            await this.updateData();
            if (this.isStarted) {
                await runner.betweenSteps?.();

                const upRes = await runner.runCompose(
                    ["up", "-d", "--remove-orphans"],
                    "restart",
                    COMPOSE_UP_TIMEOUT_MS,
                );
                stdout += upRes.stdout;
                stderr += upRes.stderr;

                // Recompute state from the redeployed containers so the
                // imageUpdatesAvailable flag (and its arrow) clears immediately
                // instead of lingering until the next periodic refresh.
                await this.updateImageInfos();
            }

            if (options.pruneAfterUpdate) {
                await runner.betweenSteps?.();

                const dockerParams = ["image", "prune", "-f"];
                if (options.pruneAllAfterUpdate) {
                    dockerParams.push("-a");
                }
                const pruneRes = await runner.runDocker(
                    dockerParams,
                    "prune images",
                    DOCKER_PRUNE_TIMEOUT_MS,
                );
                stdout += pruneRes.stdout;
                stderr += pruneRes.stderr;
            }

            return {
                exitCode: 0,
                stdout,
                stderr,
                durationMs: Date.now() - startedAt,
            };
        });
    }

    private async executeServiceUpdate(
        runner: ComposeCommandRunner,
        service: string,
        options: {
            onlyIfRunning?: boolean;
            upFlags: string[];
            refreshImageInfos: boolean;
            pruneAfterUpdate?: boolean;
            pruneAllAfterUpdate?: boolean;
        },
    ): Promise<{ updated: boolean; result: HeadlessExecResult }> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            const startedAt = Date.now();
            if (options.onlyIfRunning) {
                const svc = this._services.get(service);
                if (svc && svc.state && svc.state !== "running") {
                    log.info(
                        "autoUpdateService",
                        `Stack '${this.name}' service '${service}': skipping stopped service (state=${svc.state})`,
                    );
                    return {
                        updated: false,
                        result: {
                            exitCode: 0,
                            stdout: "",
                            stderr: "",
                            durationMs: Date.now() - startedAt,
                        },
                    };
                }
            }

            const pullRes = await runner.runCompose(
                ["pull", service],
                "pull",
                COMPOSE_PULL_TIMEOUT_MS,
            );
            await runner.betweenSteps?.();

            const upRes = await runner.runCompose(
                ["up", "-d", ...options.upFlags, service],
                "restart",
                COMPOSE_UP_TIMEOUT_MS,
            );
            let stdout = pullRes.stdout + upRes.stdout;
            let stderr = pullRes.stderr + upRes.stderr;

            if (options.refreshImageInfos) {
                await this.updateImageInfos();
            }

            if (options.pruneAfterUpdate) {
                await runner.betweenSteps?.();

                const dockerParams = ["image", "prune", "-f"];
                if (options.pruneAllAfterUpdate) {
                    dockerParams.push("-a");
                }
                const pruneRes = await runner.runDocker(
                    dockerParams,
                    "prune images",
                    DOCKER_PRUNE_TIMEOUT_MS,
                );
                stdout += pruneRes.stdout;
                stderr += pruneRes.stderr;
            }

            return {
                updated: true,
                result: {
                    exitCode: 0,
                    stdout,
                    stderr,
                    durationMs: Date.now() - startedAt,
                },
            };
        });
    }

    async deployHeadless(): Promise<HeadlessExecResult> {
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(
                ["up", "-d", "--remove-orphans"],
                "deploy",
                COMPOSE_UP_TIMEOUT_MS,
            );
        });
    }

    async deleteHeadless(options?: { forceCleanup?: boolean }): Promise<HeadlessExecResult> {
        Stack.assertValidStackName(this.name, this.server.stacksDir);
        if (!options?.forceCleanup && !this.isManagedByArbour) {
            throw new ValidationError("Cannot delete a stack not managed by Arbour");
        }
        if (await fileExists(this.path)) {
            await this.assertNotSymlinkEscape();
        }
        return await Stack.withStackLock(this.name, async () => {
            let res: HeadlessExecResult = {
                exitCode: 0,
                stdout: "",
                stderr: "",
                durationMs: 0,
            };
            try {
                res = await this.runComposeHeadless(
                    ["down", "--remove-orphans"],
                    "delete",
                    COMPOSE_ACTION_TIMEOUT_MS,
                );
            } catch (err) {
                if (!options?.forceCleanup) {
                    throw err;
                }
                log.warn(
                    "stack",
                    `Best-effort compose down failed during cleanup of '${this.name}': ${err}`,
                );
            }
            await fsAsync.rm(this.path, {
                recursive: true,
                force: true,
            });
            Stack.managedStackList.delete(this.name);
            return res;
        });
    }

    async startHeadless(): Promise<HeadlessExecResult> {
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(
                ["up", "-d", "--remove-orphans"],
                "start",
                COMPOSE_ACTION_TIMEOUT_MS,
            );
        });
    }

    async stopHeadless(): Promise<HeadlessExecResult> {
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(["stop"], "stop", COMPOSE_ACTION_TIMEOUT_MS);
        });
    }

    async restartHeadless(): Promise<HeadlessExecResult> {
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(["restart"], "restart", COMPOSE_ACTION_TIMEOUT_MS);
        });
    }

    async downHeadless(): Promise<HeadlessExecResult> {
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(["down"], "down", COMPOSE_ACTION_TIMEOUT_MS);
        });
    }

    async updateHeadless(
        pruneAfterUpdate = false,
        pruneAllAfterUpdate = false,
    ): Promise<HeadlessExecResult> {
        return await this.executeStackUpdate(this.createHeadlessRunner(), {
            pruneAfterUpdate,
            pruneAllAfterUpdate,
        });
    }

    async startServiceHeadless(service: string): Promise<HeadlessExecResult> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            const res = await this.runComposeHeadless(
                ["start", service],
                `start service '${service}'`,
                COMPOSE_ACTION_TIMEOUT_MS,
            );
            await this.updateImageInfos();
            return res;
        });
    }

    async stopServiceHeadless(service: string): Promise<HeadlessExecResult> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(
                ["stop", service],
                `stop service '${service}'`,
                COMPOSE_ACTION_TIMEOUT_MS,
            );
        });
    }

    async restartServiceHeadless(service: string): Promise<HeadlessExecResult> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(
                ["restart", service],
                `restart service '${service}'`,
                COMPOSE_ACTION_TIMEOUT_MS,
            );
        });
    }

    async recreateServiceHeadless(service: string): Promise<HeadlessExecResult> {
        assertSafeDockerArg(service, "service");
        return await Stack.withStackLock(this.name, async () => {
            return await this.runComposeHeadless(
                ["up", "-d", "--force-recreate", service],
                `recreate service '${service}'`,
                COMPOSE_UP_TIMEOUT_MS,
            );
        });
    }

    async updateServiceHeadless(
        service: string,
        pruneAfterUpdate = false,
        pruneAllAfterUpdate = false,
    ): Promise<HeadlessExecResult> {
        const { result } = await this.executeServiceUpdate(this.createHeadlessRunner(), service, {
            upFlags: ["--remove-orphans"],
            refreshImageInfos: true,
            pruneAfterUpdate,
            pruneAllAfterUpdate,
        });
        return result;
    }

    /**
     * Fetch a bounded snapshot of compose logs (non-streaming) for API/MCP callers.
     */
    async getLogs(options?: {
        service?: string;
        tail?: number;
        since?: string;
    }): Promise<StackLogsResult> {
        const cwd = this.resolveComposeCwd();
        if (!cwd) {
            throw new Error(`Cannot resolve compose directory for stack '${this.name}'`);
        }

        const tail = Math.min(Math.max(1, Math.floor(options?.tail ?? 100)), 1000);
        const args = ["compose", "logs", "--no-color", "--tail", String(tail)];

        if (options?.since) {
            assertSafeDockerArg(options.since, "since");
            args.push("--since", options.since);
        }

        if (options?.service) {
            assertSafeDockerArg(options.service, "service");
            args.push(options.service);
        }

        const MAX_BYTES = 256 * 1024;
        const res = await exec("docker", args, {
            cwd,
            timeoutMs: 30_000,
            maxBufferBytes: MAX_BYTES,
            keepTail: true,
        });
        if (res.exitCode !== 0) {
            throw new Error(`Failed to fetch logs: ${(res.stderr || res.stdout).trim()}`);
        }

        const combined = [res.stdout, res.stderr].filter(Boolean).join("\n");
        const buf = Buffer.from(combined, "utf8");
        if (buf.length > MAX_BYTES) {
            let start = buf.length - MAX_BYTES;
            while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
                start++;
            }
            return {
                logs: buf.subarray(start).toString("utf8"),
                truncated: true,
            };
        }

        return {
            logs: combined,
            truncated: Boolean(res.stdoutTruncated || res.stderrTruncated),
        };
    }
}
