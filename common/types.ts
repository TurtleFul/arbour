export type AutoUpdateMode = "disabled" | "immediate" | "scheduled";

export type EventType = "deploy" | "start" | "stop" | "restart" | "update" | "recreate" | "down";
export type EventTrigger = "manual" | "scheduled" | "immediate";

export type ServiceEventEntry = {
    id: number;
    stackName: string;
    serviceName: string;
    eventType: EventType;
    trigger: EventTrigger;
    timestamp: number;
    success: boolean | null;
};

export type StackAutoUpdateSettings = {
    mode: AutoUpdateMode;
    schedule: string | null;
};

export type SelfUpdateMode = "immediate" | "scheduled";

export type SelfUpdateSettings = {
    enabled: boolean;
    mode: SelfUpdateMode;
    schedule: string | null;
};

export type SelfUpdateOutcome = "succeeded" | "rolled_back" | "failed";

export type SelfUpdateResultRecord = {
    status: SelfUpdateOutcome;
    fromImageId: string;
    toImageId: string;
    toImageDigest?: string;
    trigger: EventTrigger;
    reason?: string;
    timestamp: number;
};

export type HostSelfUpdateStatus = {
    hostId: string;
    hostName: string;
    isLocal: boolean;
    online: boolean;
    supported: boolean;
    unsupportedReason?: string;
    version?: string;
    currentImage?: string;
    currentImageId?: string;
    updateAvailable: boolean;
    remoteImageDigest?: string;
    failedDigest?: string | null;
    inProgress: boolean;
    lastResult?: SelfUpdateResultRecord | null;
};

export type StatsData = {
    cpuPerc: string;
    memUsage: string;
    memPerc: string;
    netIO: string;
    blockIO: string;
};

export type ServiceData = {
    name: string;
    containerName: string;
    image: string;
    imageId: string;
    imageVersion: string;
    state: string;
    status: string;
    health: string;
    recreateNecessary: boolean;
    imageUpdateAvailable: boolean;
    remoteImageDigest: string;
    lastImageCheck: number | null;
};

export type SimpleStackData = {
    name: string;
    status: number;
    started: boolean;
    recreateNecessary: boolean;
    imageUpdatesAvailable: boolean;
    tags: string[];
    isManagedByArbour: boolean;
    composeFileName: string;
    endpoint: string;
};

export type StackData = SimpleStackData & {
    composeYAML: string;
    composeENV: string;
    primaryHostname: string;
    services: Record<string, ServiceData>;
};

export type AgentData = {
    url: string;
    username: string;
    password: string;
    endpoint: string;
    name: string;
};

export enum DockerArtefactAction {
    Prune = "prune",
    PruneAll = "pruneAll",
    Remove = "remove",
    Pull = "pull",
}

export type DockerArtefactInfo = {
    name: string;
    actions: DockerArtefactAction[];
};

export const DockerArtefactInfos: Record<string, DockerArtefactInfo> = {
    Container: {
        name: "container",
        actions: [DockerArtefactAction.Prune, DockerArtefactAction.Remove],
    },
    Image: {
        name: "image",
        actions: [
            DockerArtefactAction.Prune,
            DockerArtefactAction.PruneAll,
            DockerArtefactAction.Pull,
            DockerArtefactAction.Remove,
        ],
    },
    Network: {
        name: "network",
        actions: [DockerArtefactAction.Prune, DockerArtefactAction.Remove],
    },
    Volume: {
        name: "volume",
        actions: [
            DockerArtefactAction.Prune,
            DockerArtefactAction.PruneAll,
            DockerArtefactAction.Remove,
        ],
    },
};

export type NetworkInspectContainer = {
    name: string;
    ipv4: string;
    ipv6: string;
    mac: string;
};

export type NetworkInspectData = {
    id: string;
    name: string;
    driver: string;
    scope: string;
    internal: boolean;
    ipv6: boolean;
    subnets: { subnet: string; gateway: string }[];
    containers: NetworkInspectContainer[];
};

export type DockerArtefactItem = {
    id: string;
    actionIds: Record<string, string>; // Possibly different Ids for some actions
    values: Record<string, string | [string, string] | [string, number]>; // Array if a second value for sortorder is provided
    dangling: boolean;
    danglingLabel: string;
    excludedActions: DockerArtefactAction[];
};

export type DockerArtefactData = {
    info: DockerArtefactInfo;
    data: DockerArtefactItem[];
};
