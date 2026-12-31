export const API_SCOPES = [
    "hosts:read",
    "stacks:read",
    "stacks:env:read",
    "stacks:operate",
    "stacks:write",
    "stacks:delete",
    "notifications:read",
    "notifications:write",
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export type ScopeRiskLevel = "low" | "medium" | "high" | "destructive";

export interface ScopeMetadata {
    scope: ApiScope;
    label: string;
    description: string;
    risk: ScopeRiskLevel;
    defaultAllowed: boolean;
}

export const API_SCOPE_METADATA: Record<ApiScope, ScopeMetadata> = {
    "hosts:read": {
        scope: "hosts:read",
        label: "Read Hosts",
        description:
            "List the local host and connected remote Arbour hosts with their online status.",
        risk: "low",
        defaultAllowed: true,
    },
    "stacks:read": {
        scope: "stacks:read",
        label: "Read Stacks & Logs",
        description:
            "List stacks, view compose.yaml, container statuses, stats, event history, container inspect, and logs.",
        risk: "low",
        defaultAllowed: true,
    },
    "stacks:env:read": {
        scope: "stacks:env:read",
        label: "Read Stack .env Files",
        description: "Read .env file contents for stacks. May expose secrets and API keys.",
        risk: "medium",
        defaultAllowed: false,
    },
    "stacks:operate": {
        scope: "stacks:operate",
        label: "Operate Stacks & Services",
        description:
            "Start, stop, restart, down, recreate, and update stacks and individual services.",
        risk: "medium",
        defaultAllowed: true,
    },
    "stacks:write": {
        scope: "stacks:write",
        label: "Create, Edit & Deploy Stacks",
        description:
            "Create, modify, and deploy compose.yaml and .env files, and configure auto-updates. Grants Docker bind-mount/container control.",
        risk: "high",
        defaultAllowed: false,
    },
    "stacks:delete": {
        scope: "stacks:delete",
        label: "Delete Stacks",
        description: "Tear down and permanently remove stack directories.",
        risk: "destructive",
        defaultAllowed: false,
    },
    "notifications:read": {
        scope: "notifications:read",
        label: "Read Notification Settings",
        description:
            "Read notification configuration (with secrets masked) and per-stack notification mute status.",
        risk: "low",
        defaultAllowed: true,
    },
    "notifications:write": {
        scope: "notifications:write",
        label: "Manage Notifications",
        description:
            "Update notification providers and event triggers, mute or unmute stacks, and send test notifications.",
        risk: "medium",
        defaultAllowed: false,
    },
};

export const DEFAULT_ALLOWED_SCOPES: ApiScope[] = API_SCOPES.filter(
    (s) => API_SCOPE_METADATA[s].defaultAllowed,
);

export function isValidScope(value: string): value is ApiScope {
    return (API_SCOPES as readonly string[]).includes(value);
}

export function parseScopeString(scopeStr: string | undefined | null): ApiScope[] {
    if (!scopeStr || typeof scopeStr !== "string") {
        return [];
    }
    const seen = new Set<ApiScope>();
    for (const token of scopeStr.split(/\s+/)) {
        const trimmed = token.trim();
        if (isValidScope(trimmed)) {
            seen.add(trimmed);
        }
    }
    return Array.from(seen);
}

export interface ApiMcpSettings {
    apiMcpEnabled: boolean;
    apiExternalUrl: string;
    apiAllowedScopes: ApiScope[];
}

export interface OAuthGrantSummary {
    id: number;
    clientId: string;
    clientName: string;
    scopes: ApiScope[];
    createdAt: number;
    lastUsedAt: number | null;
    revokedAt: number | null;
}
