import { AgentSocketHandler } from "../agent-socket-handler";
import type { AgentSocket } from "../../common/agent-socket";
import type { ArbourServer } from "../arbour-server";
import { log } from "../log";
import type { ArbourSocket } from "../util-server";
import {
    assertSafeDockerArg,
    callbackResult,
    callbackError,
    checkLogin,
    ValidationError,
} from "../util-server";
import { AgentMaintenance } from "../agent-maintenance";
import type { DockerArtefactData } from "../../common/types";
import { DockerArtefactAction, DockerArtefactInfos } from "../../common/types";

const ALLOWED_ARTEFACTS = new Set(["container", "image", "network", "volume"]);

export class AgentMaintenanceSocketHandler extends AgentSocketHandler {
    create(socket: ArbourSocket, server: ArbourServer, agentSocket: AgentSocket) {
        const agentMaintenance = new AgentMaintenance(server);

        agentSocket.on("getDockerArtefactData", async (artefact: unknown, callback) => {
            try {
                checkLogin(socket);

                if (typeof artefact !== "string") {
                    throw new ValidationError("artefact must be a string");
                }

                let artefactData: DockerArtefactData = {
                    info: DockerArtefactInfos[artefact],
                    data: [],
                };

                if (artefact === "container") {
                    artefactData = await agentMaintenance.getContainerData();
                } else if (artefact === "image") {
                    artefactData = await agentMaintenance.getImageData();
                } else if (artefact === "network") {
                    artefactData = await agentMaintenance.getNetworkData();
                } else if (artefact === "volume") {
                    artefactData = await agentMaintenance.getVolumeData();
                } else {
                    log.error("getDockerArtefactData", `Unknown artefact '${artefact}'`);
                    throw new ValidationError(`Unknown artefact '${artefact}'`);
                }

                callbackResult(
                    {
                        ok: true,
                        data: artefactData,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        agentSocket.on(
            "executeDockerArtefactAction",
            async (artefact: unknown, action: unknown, ids: unknown, callback) => {
                try {
                    checkLogin(socket);

                    if (typeof artefact !== "string" || !ALLOWED_ARTEFACTS.has(artefact)) {
                        throw new ValidationError("Invalid artefact");
                    }
                    if (typeof action !== "string") {
                        throw new ValidationError("action must be a string");
                    }
                    if (!Array.isArray(ids) || ids.some((item) => typeof item !== "string")) {
                        throw new ValidationError("ids must be a string[]");
                    }
                    for (const id of ids) {
                        assertSafeDockerArg(id, "id");
                    }

                    if (
                        action === DockerArtefactAction.Prune ||
                        action === DockerArtefactAction.PruneAll
                    ) {
                        await agentMaintenance.prune(
                            socket,
                            artefact,
                            action === DockerArtefactAction.PruneAll,
                        );
                    } else if (action === DockerArtefactAction.Remove) {
                        await agentMaintenance.remove(socket, artefact, ids);
                    } else if (artefact === "image" && action === DockerArtefactAction.Pull) {
                        await agentMaintenance.pullImages(socket, ids);
                    } else {
                        log.error(
                            "executeDockerArtefactAction",
                            `Unsupported combination: artefact '${artefact}' & action '${action}'`,
                        );
                        throw new ValidationError(
                            `Unsupported action '${action}' for '${artefact}'`,
                        );
                    }

                    callbackResult(
                        {
                            ok: true,
                            msg: "Action executed successfully",
                            msgi18n: true,
                        },
                        callback,
                    );
                } catch (e) {
                    callbackError(e, callback);
                }
            },
        );

        agentSocket.on("getNetworkInspect", async (networkId: unknown, callback) => {
            try {
                checkLogin(socket);

                if (typeof networkId !== "string") {
                    throw new ValidationError("networkId must be a string");
                }
                assertSafeDockerArg(networkId, "networkId");

                const data = await agentMaintenance.getNetworkInspect(networkId);

                callbackResult({ ok: true, data }, callback);
            } catch (e) {
                callbackError(e, callback);
            }
        });

        agentSocket.on("dockerSystemPrune", async (all: unknown, volumes: unknown, callback) => {
            try {
                checkLogin(socket);

                if (typeof all !== "boolean") {
                    throw new ValidationError("all must be a boolean");
                }
                if (typeof volumes !== "boolean") {
                    throw new ValidationError("volumes must be a boolean");
                }

                await agentMaintenance.systemPrune(socket, all, volumes);

                callbackResult(
                    {
                        ok: true,
                        msg: "Successfully pruned",
                        msgi18n: true,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });
    }
}
