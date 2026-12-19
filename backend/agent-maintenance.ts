import type { ArbourServer } from "./arbour-server";
import type { DockerArtefactData, NetworkInspectData } from "../common/types";
import { DockerArtefactAction, DockerArtefactInfos } from "../common/types";
import { getAgentMaintenanceTerminalName } from "../common/util-common";
import type { ArbourSocket } from "./util-server";
import { Terminal } from "./terminal";
import { log } from "./log";
import { exec } from "./spawn";

export class AgentMaintenance {
    constructor(protected server: ArbourServer) {}

    async getContainerData(): Promise<DockerArtefactData> {
        const containerData: DockerArtefactData = {
            info: DockerArtefactInfos.Container,
            data: [],
        };

        try {
            const res = await exec("docker", ["ps", "--all", "--format", "json"]);

            if (!res.stdout) {
                return containerData;
            }

            const lines = res.stdout.split("\n");

            for (let line of lines) {
                if (line != "") {
                    const containerInfo = JSON.parse(line);

                    containerData.data.push({
                        id: containerInfo.ID,
                        actionIds: {},
                        values: {
                            Names: containerInfo.Names,
                            Image: containerInfo.Image,
                            Created: containerInfo.CreatedAt,
                            Status: containerInfo.Status,
                        },
                        dangling: containerInfo.Status.startsWith("Exited"),
                        danglingLabel: "stopped",
                        excludedActions: [],
                    });
                }
            }
        } catch (e) {
            log.error("getContainerData", e);
        }

        return containerData;
    }

    async getImageData(): Promise<DockerArtefactData> {
        const imageData: DockerArtefactData = {
            info: DockerArtefactInfos.Image,
            data: [],
        };

        try {
            const res = await exec("docker", ["image", "ls", "--format", "json"]);

            if (!res.stdout) {
                return imageData;
            }

            const lines = res.stdout.split("\n");

            for (let line of lines) {
                if (line != "") {
                    const imageInfo = JSON.parse(line);

                    const noneTag = imageInfo.Tag === "<none>";
                    const nameWithTag = imageInfo.Repository + (noneTag ? "" : `:${imageInfo.Tag}`);

                    imageData.data.push({
                        id: imageInfo.ID,
                        actionIds: { pull: nameWithTag },
                        values: {
                            Name: nameWithTag,
                            Created: [imageInfo.CreatedSince, imageInfo.CreatedAt],
                            Size: [imageInfo.Size, this.getByteSize(imageInfo.Size)],
                        },
                        dangling: imageInfo.Containers === "0",
                        danglingLabel: noneTag ? "dangling" : "unused",
                        excludedActions: noneTag ? [DockerArtefactAction.Pull] : [],
                    });
                }
            }
        } catch (e) {
            log.error("getImageData", e);
        }

        return imageData;
    }

    async getNetworkData(): Promise<DockerArtefactData> {
        const networkData: DockerArtefactData = {
            info: DockerArtefactInfos.Network,
            data: [],
        };

        const defaultNetworks = new Set(["bridge", "host", "none"]);

        try {
            const res = await exec("docker", ["network", "ls", "--format", "json"]);

            if (!res.stdout) {
                return networkData;
            }

            const networkInfos: {
                ID: string;
                Name: string;
                CreatedAt: string;
                Driver: string;
                Scope: string;
            }[] = [];
            for (const line of res.stdout.split("\n")) {
                if (line !== "") {
                    networkInfos.push(JSON.parse(line));
                }
            }

            // Batch-inspect all non-default networks in chunks of 50 instead of N sequential CLI forks
            const inspectById = new Map<string, { Containers?: Record<string, unknown> }>();
            const idsToInspect = networkInfos
                .filter((n) => !defaultNetworks.has(n.Name))
                .map((n) => n.ID);

            const BATCH_SIZE = 50;
            for (let i = 0; i < idsToInspect.length; i += BATCH_SIZE) {
                const batch = idsToInspect.slice(i, i + BATCH_SIZE);
                const inspectRes = await exec("docker", [
                    "network",
                    "inspect",
                    "--format",
                    "json",
                    ...batch,
                ]);
                if (inspectRes.exitCode === 0 && inspectRes.stdout) {
                    const parsed = JSON.parse(inspectRes.stdout);
                    if (Array.isArray(parsed)) {
                        for (const item of parsed) {
                            if (item && typeof item.Id === "string") {
                                inspectById.set(item.Id, item);
                                // docker network ls may report a short 12-char ID
                                inspectById.set(item.Id.slice(0, 12), item);
                            }
                        }
                    }
                }
            }

            for (const networkInfo of networkInfos) {
                const inspectData = defaultNetworks.has(networkInfo.Name)
                    ? { Containers: { nodata: true } }
                    : (inspectById.get(networkInfo.ID) ?? { Containers: { nodata: true } });

                networkData.data.push({
                    id: networkInfo.ID,
                    actionIds: {},
                    values: {
                        Name: networkInfo.Name,
                        Created: networkInfo.CreatedAt,
                        Driver: networkInfo.Driver,
                        Scope: networkInfo.Scope,
                    },
                    dangling: Object.keys(inspectData?.Containers ?? {}).length === 0,
                    danglingLabel: "dangling",
                    excludedActions: [],
                });
            }
        } catch (e) {
            log.error("getNetworkData", e);
        }

        return networkData;
    }

    async getVolumeData(): Promise<DockerArtefactData> {
        const volumeData: DockerArtefactData = {
            info: DockerArtefactInfos.Volume,
            data: [],
        };

        try {
            const [danglingRes, res] = await Promise.all([
                exec("docker", ["volume", "ls", "--format", "json", "-f", "dangling=true"]),
                exec("docker", ["volume", "ls", "--format", "json"]),
            ]);

            const danglingVolumes = new Set<string>();
            if (danglingRes.stdout) {
                for (const line of danglingRes.stdout.split("\n")) {
                    if (line !== "") {
                        const danglingVolume = JSON.parse(line);
                        danglingVolumes.add(danglingVolume.Name);
                    }
                }
            }

            if (!res.stdout) {
                return volumeData;
            }

            const volumeInfos: { Name: string; Driver: string; Scope: string; Size: string }[] = [];
            for (const line of res.stdout.split("\n")) {
                if (line !== "") {
                    volumeInfos.push(JSON.parse(line));
                }
            }

            // Batch-inspect all volumes in chunks of 50 instead of N sequential CLI forks
            const inspectByName = new Map<string, { CreatedAt?: string }>();
            const namesToInspect = volumeInfos.map((v) => v.Name);
            const BATCH_SIZE = 50;
            for (let i = 0; i < namesToInspect.length; i += BATCH_SIZE) {
                const batch = namesToInspect.slice(i, i + BATCH_SIZE);
                const inspectRes = await exec("docker", [
                    "volume",
                    "inspect",
                    "--format",
                    "json",
                    ...batch,
                ]);
                if (inspectRes.exitCode === 0 && inspectRes.stdout) {
                    const parsed = JSON.parse(inspectRes.stdout);
                    if (Array.isArray(parsed)) {
                        for (const item of parsed) {
                            if (item && typeof item.Name === "string") {
                                inspectByName.set(item.Name, item);
                            }
                        }
                    }
                }
            }

            for (const volumeInfo of volumeInfos) {
                const inspectData = inspectByName.get(volumeInfo.Name) ?? { CreatedAt: "" };

                volumeData.data.push({
                    id: volumeInfo.Name,
                    actionIds: {},
                    values: {
                        Name: volumeInfo.Name,
                        Created: inspectData.CreatedAt ?? "",
                        Driver: volumeInfo.Driver,
                        Scope: volumeInfo.Scope,
                        Size: [volumeInfo.Size, this.getByteSize(volumeInfo.Size)],
                    },
                    dangling: danglingVolumes.has(volumeInfo.Name),
                    danglingLabel: "dangling",
                    excludedActions: [],
                });
            }
        } catch (e) {
            log.error("getVolumeData", e);
        }

        return volumeData;
    }

    async getNetworkInspect(networkId: string): Promise<NetworkInspectData> {
        const res = await exec("docker", ["network", "inspect", "--format", "json", networkId]);

        if (!res.stdout) {
            throw new Error(`No inspect data for network ${networkId}`);
        }

        const parsed = JSON.parse(res.stdout);
        const raw = (Array.isArray(parsed) ? parsed[0] : undefined) as
            | {
                  Id?: string;
                  Name?: string;
                  Driver?: string;
                  Scope?: string;
                  Internal?: boolean;
                  EnableIPv6?: boolean;
                  IPAM?: { Config?: { Subnet?: string; Gateway?: string }[] };
                  Containers?: Record<
                      string,
                      { Name: string; IPv4Address: string; IPv6Address: string; MacAddress: string }
                  > | null;
              }
            | undefined;

        if (!raw) {
            throw new Error(`No inspect data for network ${networkId}`);
        }

        const subnets = (raw.IPAM?.Config ?? []).map((c) => ({
            subnet: c.Subnet ?? "",
            gateway: c.Gateway ?? "",
        }));

        const containers = Object.values(raw.Containers ?? {}).map((container) => ({
            name: container.Name,
            ipv4: container.IPv4Address,
            ipv6: container.IPv6Address,
            mac: container.MacAddress,
        }));

        return {
            id: raw.Id ?? "",
            name: raw.Name ?? "",
            driver: raw.Driver ?? "",
            scope: raw.Scope ?? "",
            internal: raw.Internal ?? false,
            ipv6: raw.EnableIPv6 ?? false,
            subnets,
            containers,
        };
    }

    async prune(socket: ArbourSocket, artefact: string, all: boolean) {
        const terminalName = getAgentMaintenanceTerminalName(socket.endpoint);

        const dockerParams = [artefact, "prune", "-f"];
        if (all) {
            dockerParams.push("-a");
        }

        let exitCode = await Terminal.exec(
            this.server,
            socket,
            terminalName,
            "docker",
            dockerParams,
            "",
        );

        if (exitCode !== 0) {
            throw new Error(
                "Failed to prune, please check the terminal output for more information.",
            );
        }

        return exitCode;
    }

    async remove(socket: ArbourSocket, artefact: string, ids: string[]) {
        const terminalName = getAgentMaintenanceTerminalName(socket.endpoint);

        const dockerParams = [artefact, "rm"];
        for (const id of ids) {
            dockerParams.push(id);
        }

        let exitCode = await Terminal.exec(
            this.server,
            socket,
            terminalName,
            "docker",
            dockerParams,
            "",
        );

        if (exitCode !== 0) {
            throw new Error(
                "Failed to delete, please check the terminal output for more information.",
            );
        }

        return exitCode;
    }

    async pullImages(socket: ArbourSocket, ids: string[]) {
        const terminalName = getAgentMaintenanceTerminalName(socket.endpoint);

        let overallExitCode = 0;
        for (const id of ids) {
            let exitCode = await Terminal.exec(
                this.server,
                socket,
                terminalName,
                "docker",
                ["image", "pull", id],
                "",
            );

            if (exitCode !== 0) {
                overallExitCode = exitCode;
            }
        }

        if (overallExitCode !== 0) {
            throw new Error(
                "Failed to update image(s), please check the terminal output for more information.",
            );
        }

        return overallExitCode;
    }

    async systemPrune(socket: ArbourSocket, all: boolean, volumes: boolean) {
        const terminalName = getAgentMaintenanceTerminalName(socket.endpoint);

        const dockerParams = ["system", "prune", "-f"];
        if (all) {
            dockerParams.push("-a");
        }
        if (volumes) {
            dockerParams.push("--volumes");
        }

        let exitCode = await Terminal.exec(
            this.server,
            socket,
            terminalName,
            "docker",
            dockerParams,
            "",
        );

        if (exitCode !== 0) {
            throw new Error(
                "Failed to prune, please check the terminal output for more information.",
            );
        }

        return exitCode;
    }

    private getByteSize(sizeStr: string): number {
        let byteSize = parseFloat(sizeStr);

        if (byteSize) {
            const upper = sizeStr.trim().toUpperCase();
            if (upper.endsWith("KB")) {
                byteSize = byteSize * 1024;
            } else if (upper.endsWith("MB")) {
                byteSize = byteSize * 1024 * 1024;
            } else if (upper.endsWith("GB")) {
                byteSize = byteSize * 1024 * 1024 * 1024;
            } else if (upper.endsWith("TB")) {
                byteSize = byteSize * 1024 * 1024 * 1024 * 1024;
            }
        } else {
            byteSize = 0;
        }

        return byteSize;
    }
}
