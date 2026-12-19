// This module is a dynamic model over arbitrary parsed YAML: a node's data may
// be a scalar, a map, or an array depending on the compose file. Typing it as
// `unknown` only pushes equivalent `as` casts onto every accessor and onto
// consumers (e.g. ArrayInput), adding noise without real safety — so `any` is an
// intentional, scoped choice here rather than across the codebase.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Document, isMap, isPair, isScalar, isSeq, Pair, parseDocument } from "yaml";
import dotenv from "dotenv";
import type { DotenvParseOutput } from "dotenv";
import type { LooseObject } from "./util-common";
// @ts-expect-error @inventage/envsubst has no type declarations
import { replaceVariablesSync } from "@inventage/envsubst";

function convertToBoolean(
    value: unknown,
    fallbackVal: boolean | undefined = undefined,
): boolean | undefined {
    if (value === true || value === "true") {
        return true;
    }

    if (value === false || value === "false") {
        return false;
    }

    return fallbackVal;
}

export type ComposeData = {
    data: any;
    envsubstData: any;
};

export const X_ARBOUR = "x-arbour";

export class ComposeDocument {
    public readonly composeData: ComposeData;
    protected doc: Document;

    constructor(composeYAML?: string, composeENV?: string) {
        if (composeYAML) {
            const mainDoc = this.parseYAML(composeYAML);
            let envsubstData: LooseObject;
            if (!composeYAML.includes("$")) {
                envsubstData = mainDoc.data;
            } else {
                const envVars = composeENV ? dotenv.parse(composeENV) : {};
                const envDoc = mainDoc.doc.clone();
                if (envDoc.contents) {
                    traverseYAMLNode(envDoc.contents, envVars);
                }
                envsubstData = envDoc.toJS() ?? {};
                if (!envsubstData.services) {
                    envsubstData.services = {};
                }
            }

            this.doc = mainDoc.doc;
            this.composeData = {
                data: mainDoc.data,
                envsubstData,
            };
        } else {
            this.composeData = {
                data: {},
                envsubstData: {},
            };
            this.doc = new Document();
        }
    }

    private parseYAML(yaml: string) {
        const doc = parseDocument(yaml);
        if (doc.errors.length > 0) {
            throw doc.errors[0];
        }

        const data = doc.toJS() ?? {};
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
            throw new Error("Compose YAML must be an object");
        }

        // "services" must be an object
        if (!data.services) {
            data.services = {};
        }
        if (Array.isArray(data.services) || typeof data.services !== "object") {
            throw new Error("Services must be an object");
        }

        return {
            data,
            doc,
        };
    }

    get networks(): ComposeNetworks {
        return new ComposeNetworks(this.composeData);
    }

    get services(): ComposeServices {
        return new ComposeServices(this.composeData);
    }

    get xArbour(): ComposeArbour {
        return new ComposeArbour(this.composeData);
    }

    toYAML(): string {
        const doc = new Document(this.composeData.data);

        // Stick back the yaml comments
        copyYAMLComments(doc, this.doc);

        return doc.toString();
    }
}

export abstract class ComposeNode {
    public readonly composeData: ComposeData;

    protected valid = true;

    constructor(
        public name: string,
        protected baseComposeData: ComposeData,
        protected parentNode?: ComposeNode,
    ) {
        this.composeData = {
            data: this.check(baseComposeData.data[name]),
            envsubstData: this.check(baseComposeData.envsubstData[name]),
        };
    }

    private check(data: any) {
        if (data) {
            if (this.checkType(data)) {
                return data;
            } else {
                this.valid = false;
                return this.createData();
            }
        } else {
            return this.createData();
        }
    }

    protected abstract checkType(data: any): boolean;

    protected abstract createData(): any;

    abstract isEmpty(): boolean;

    isValid(): boolean {
        return this.valid;
    }

    get exists() {
        return Object.hasOwn(this.baseComposeData.data, this.name);
    }

    replace(data: any) {
        if (this.checkType(data)) {
            this.prepareWrite();
            this.composeData.data = data;
            this.baseComposeData.data[this.name] = data;
            this.composeData.envsubstData = data;
            this.baseComposeData.envsubstData[this.name] = data;
        } else {
            throw new Error(
                "Invalid type '" + typeof data + "' for '" + this.constructor.name + "'",
            );
        }
    }

    prepareWrite() {
        if (this.parentNode) {
            this.parentNode.prepareWrite();
        }

        let nodeData = this.baseComposeData.data[this.name];
        if (!nodeData) {
            this.baseComposeData.data[this.name] = this.composeData.data;
        }
        if (!this.baseComposeData.envsubstData[this.name]) {
            this.baseComposeData.envsubstData[this.name] = this.composeData.envsubstData;
        }
    }

    removeIfEmpty() {
        if (this.isEmpty() && this.exists) {
            delete this.baseComposeData.data[this.name];
            if (this.baseComposeData.envsubstData !== this.baseComposeData.data) {
                delete this.baseComposeData.envsubstData[this.name];
            }
        }
    }
}

export class ComposeMap extends ComposeNode {
    constructor(
        public name: string,
        protected baseComposeData: ComposeData,
        protected parentNode?: ComposeNode,
    ) {
        super(name, baseComposeData, parentNode);
    }

    protected checkType(data: any): boolean {
        return data !== null && typeof data === "object" && !Array.isArray(data);
    }

    protected createData(): any {
        return {};
    }

    isEmpty(): boolean {
        return this.names.length === 0;
    }

    get names() {
        return Object.keys(this.composeData.data);
    }

    entries<T = any>(mapFct: (key: any) => T = (key) => this.get(key)): Record<string, T> {
        return this.names.reduce<Record<string, T>>(
            (acc, name) => {
                if (name !== "__proto__" && name !== "constructor" && name !== "prototype") {
                    acc[name] = mapFct(name);
                }
                return acc;
            },
            {} as Record<string, T>,
        );
    }

    has(name: string) {
        return Object.hasOwn(this.composeData.data, name);
    }

    get(name: string, defaultVal: any = undefined, envsubst: boolean = false): any {
        const val = envsubst ? this.composeData.envsubstData[name] : this.composeData.data[name];
        return val !== undefined ? val : defaultVal;
    }

    getComposeArray(name: string) {
        return new ComposeArray(name, this.composeData, this);
    }

    getComposeMap(name: string) {
        return new ComposeMap(name, this.composeData, this);
    }

    set(name: string, value: any) {
        this.prepareWrite();
        this.composeData.data[name] = value;
        if (this.composeData.envsubstData !== this.composeData.data) {
            this.composeData.envsubstData[name] = value;
        }
    }

    delete(name: string) {
        if (Object.hasOwn(this.composeData.data, name)) {
            delete this.composeData.data[name];
        }
        if (
            this.composeData.envsubstData !== this.composeData.data &&
            Object.hasOwn(this.composeData.envsubstData, name)
        ) {
            delete this.composeData.envsubstData[name];
        }
    }
}

export class ComposeArray extends ComposeNode {
    constructor(
        public name: string,
        protected baseComposeData: ComposeData,
        protected parentNode?: ComposeNode,
    ) {
        super(name, baseComposeData, parentNode);
    }

    protected checkType(data: any): boolean {
        return Array.isArray(data);
    }

    protected createData(): any {
        return [];
    }

    isEmpty(): boolean {
        return this.composeData.data.length === 0;
    }

    containsObjects(): boolean {
        for (const item of this.values) {
            if (item !== null && typeof item === "object") {
                return true;
            }
        }
        return false;
    }

    get values(): any[] {
        return this.composeData.envsubstData;
    }

    set values(values: any[]) {
        this.replace(values);
    }

    add(value: any) {
        this.prepareWrite();
        this.composeData.data.push(value);
        if (this.composeData.envsubstData !== this.composeData.data) {
            this.composeData.envsubstData.push(value);
        }
    }

    delete(index: number) {
        this.prepareWrite();
        this.composeData.data.splice(index, 1);
        if (this.composeData.envsubstData !== this.composeData.data) {
            this.composeData.envsubstData.splice(index, 1);
        }
    }
}

export class ComposeNetworks extends ComposeMap {
    constructor(protected baseComposeData: ComposeData) {
        super("networks", baseComposeData);
    }

    getNetwork(name: string): ComposeNetwork {
        return new ComposeNetwork(name, this);
    }

    getNetworks(): Record<string, ComposeNetwork> {
        return this.entries((name: string) => this.getNetwork(name));
    }
}

export class ComposeNetwork extends ComposeMap {
    constructor(
        public name: string,
        protected networks: ComposeNetworks,
    ) {
        super(name, networks.composeData, networks);
    }

    get external(): boolean {
        return convertToBoolean(this.composeData.data.external, false) as boolean;
    }

    set external(set: boolean) {
        this.prepareWrite();
        if (set) {
            this.composeData.data.external = true;
        } else {
            delete this.composeData.data.external;
        }
    }
}

export class ComposeServices extends ComposeMap {
    constructor(protected baseComposeData: ComposeData) {
        super("services", baseComposeData);
    }

    getService(name: string): ComposeService {
        return new ComposeService(name, this);
    }

    getServices(): Record<string, ComposeService> {
        return this.entries((name: string) => this.getService(name));
    }
}

export class ComposeService extends ComposeMap {
    constructor(
        public name: string,
        protected services: ComposeServices,
    ) {
        super(name, services.composeData, services);
    }

    get networks(): ComposeArray {
        return this.getComposeArray("networks");
    }

    get ports(): ComposeArray {
        return this.getComposeArray("ports");
    }

    get volumes(): ComposeArray {
        return this.getComposeArray("volumes");
    }

    get environment(): ComposeArray {
        return this.getComposeArray("environment");
    }

    get dependsOn(): ComposeArray {
        return this.getComposeArray("depends_on");
    }

    get image(): string {
        return this.composeData.envsubstData.image;
    }

    set image(image: string) {
        this.set("image", image);
    }

    /** Raw (unsubstituted) image string from YAML, preserving `${VAR}` references for edit inputs. */
    get rawImage(): string {
        return this.get("image", "");
    }

    set rawImage(image: string) {
        this.set("image", image);
    }

    get imageName(): string {
        if (!this.image) {
            return "";
        }
        const withoutDigest = this.image.split("@")[0];
        const lastColon = withoutDigest.lastIndexOf(":");
        const lastSlash = withoutDigest.lastIndexOf("/");
        return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
    }

    get imageTag(): string {
        if (!this.image) {
            return "";
        }
        const withoutDigest = this.image.split("@")[0];
        const lastColon = withoutDigest.lastIndexOf(":");
        const lastSlash = withoutDigest.lastIndexOf("/");
        if (lastColon > lastSlash) {
            return withoutDigest.slice(lastColon + 1) || "latest";
        }
        return "latest";
    }

    get containerName(): string {
        return this.get("container_name");
    }

    set containerName(name: string) {
        this.set("container_name", name);
    }

    get restart(): string {
        return this.get("restart", "");
    }

    set restart(value: string) {
        this.set("restart", value);
    }

    get labels(): ComposeLabels {
        return new ComposeLabels(this.composeData, this);
    }
}

export class ComposeArbour extends ComposeMap {
    constructor(protected baseComposeData: ComposeData) {
        super(X_ARBOUR, baseComposeData);
    }

    get urls(): ComposeArray {
        return this.getComposeArray("urls");
    }
}

export class ComposeLabels extends ComposeNode {
    constructor(
        protected baseComposeData: ComposeData,
        protected parentNode?: ComposeNode,
    ) {
        super("labels", baseComposeData, parentNode);
    }

    protected checkType(data: any): boolean {
        // Labels could be defined as array or map
        return data !== null && typeof data === "object";
    }

    protected createData() {
        // default is map style
        return {};
    }

    isEmpty(): boolean {
        if (this.isArray) {
            return this.composeData.data.length === 0;
        } else {
            return Object.keys(this.composeData.data).length === 0;
        }
    }

    get isArray() {
        return Array.isArray(this.composeData.data);
    }

    getLabels(envsubst = false): Record<string, any> {
        const data = envsubst ? this.composeData.envsubstData : this.composeData.data;
        if (this.isArray) {
            return (data as unknown[]).reduce<Record<string, string>>(
                (acc, label) => {
                    if (typeof label !== "string") {
                        return acc;
                    }
                    const indexOfValue = label.indexOf("=");
                    const key = indexOfValue > 0 ? label.substring(0, indexOfValue) : label;
                    if (key === "__proto__" || key === "constructor" || key === "prototype") {
                        return acc;
                    }
                    const value = indexOfValue > 0 ? label.substring(indexOfValue + 1) : "";

                    acc[key] = value;
                    return acc;
                },
                {} as Record<string, string>,
            );
        } else {
            return data;
        }
    }

    setLabels(labels: Record<string, any>) {
        this.prepareWrite();
        if (this.isArray) {
            this.replace(Object.entries(labels).map(([key, value]) => `${key}=${value ?? ""}`));
        } else {
            this.replace(labels);
        }
    }

    get(key: string, defaultVal: any = undefined, envsubst = false) {
        const labels = this.getLabels(envsubst);
        if (!Object.hasOwn(labels, key)) {
            return defaultVal;
        }
        const value = labels[key];
        return value !== undefined ? value : defaultVal;
    }

    set(key: string, value: string | boolean) {
        const labels = this.getLabels();
        labels[key] = value;
        this.setLabels(labels);
    }

    delete(key: string) {
        const labels = this.getLabels();
        if (Object.hasOwn(labels, key)) {
            delete labels[key];
            this.setLabels(labels);
        }
    }

    isFalse(key: string, envsubst = false) {
        return convertToBoolean(this.getLabels(envsubst)[key]) === false;
    }

    isTrue(key: string, envsubst = false) {
        return convertToBoolean(this.getLabels(envsubst)[key]) === true;
    }

    isSet(key: string, envsubst = false) {
        return Object.hasOwn(this.getLabels(envsubst), key);
    }
}

function envsubst(string: string, variables: LooseObject): string {
    return replaceVariablesSync(string, variables)[0];
}

/**
 * Recursively substitutes environment variables across maps, sequences, pairs, and scalars.
 */
function traverseYAMLNode(node: unknown, env: DotenvParseOutput): void {
    if (isPair(node)) {
        traverseYAMLNode(node.value, env);
    } else if (isMap(node) || isSeq(node)) {
        for (const item of node.items) {
            traverseYAMLNode(item, env);
        }
    } else if (isScalar(node) && typeof node.value === "string" && node.value.includes("$")) {
        node.value = envsubst(node.value, env);
    }
}

function copyYAMLComments(doc: Document, src: Document) {
    doc.comment = src.comment;
    doc.commentBefore = src.commentBefore;

    if (doc && doc.contents && src && src.contents) {
        // @ts-expect-error yaml AST node shape is not statically typed here
        copyYAMLCommentsItems(doc.contents.items, src.contents.items);
    }
}

/**
 * Copy yaml comments from srcItems to items
 * Attempts to preserve comments by matching content rather than just array indices
 */

function copyYAMLCommentsItems(items: any, srcItems: any) {
    if (!items || !srcItems) {
        return;
    }

    // Index source items once in O(N) instead of O(N^2) findIndex + JSON.stringify
    const pairIndexByKey = new Map<string, number>();
    const itemIndexByContent = new Map<string, number>();
    for (let j = 0; j < srcItems.length; j++) {
        const srcItem: any = srcItems[j];
        if (srcItem instanceof Pair) {
            const k = JSON.stringify(srcItem.key);
            if (!pairIndexByKey.has(k)) {
                pairIndexByKey.set(k, j);
            }
        } else {
            const k = `${JSON.stringify(srcItem.key)}\0${JSON.stringify(srcItem.value)}`;
            if (!itemIndexByContent.has(k)) {
                itemIndexByContent.set(k, j);
            }
        }
    }

    for (let i = 0; i < items.length; i++) {
        const item: any = items[i];
        const srcIndex =
            item instanceof Pair
                ? (pairIndexByKey.get(JSON.stringify(item.key)) ?? -1)
                : (itemIndexByContent.get(
                      `${JSON.stringify(item.key)}\0${JSON.stringify(item.value)}`,
                  ) ?? -1);

        if (srcIndex !== -1) {
            const srcItem: any = srcItems[srcIndex];

            const nextSrcItem: any = srcItems[srcIndex + 1];

            if (item.key && srcItem.key) {
                item.key.comment = srcItem.key.comment;
                item.key.commentBefore = srcItem.key.commentBefore;
            }

            if (srcItem.comment) {
                item.comment = srcItem.comment;
            }

            // Handle comments between array items
            if (nextSrcItem && nextSrcItem.commentBefore) {
                if (items[i + 1]) {
                    items[i + 1].commentBefore = nextSrcItem.commentBefore;
                }
            }

            // Handle trailing comments after array items
            if (srcItem.value && srcItem.value.comment) {
                if (item.value) {
                    item.value.comment = srcItem.value.comment;
                }
            }

            if (item.value && srcItem.value) {
                if (typeof item.value === "object" && typeof srcItem.value === "object") {
                    item.value.comment = srcItem.value.comment;
                    item.value.commentBefore = srcItem.value.commentBefore;

                    if (item.value.items && srcItem.value.items) {
                        copyYAMLCommentsItems(item.value.items, srcItem.value.items);
                    }
                }
            }
        }
    }
}
