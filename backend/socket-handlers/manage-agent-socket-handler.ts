import { SocketHandler } from "../socket-handler.js";
import type { ArbourServer } from "../arbour-server";
import { log } from "../log";
import type { ArbourSocket } from "../util-server";
import { callbackError, callbackResult, checkLogin } from "../util-server";
import type { LooseObject } from "../../common/util-common";

export class ManageAgentSocketHandler extends SocketHandler {
    create(socket: ArbourSocket, server: ArbourServer) {
        // addAgent
        socket.on("addAgent", async (requestData: unknown, callback: unknown) => {
            try {
                log.debug("manage-agent-socket-handler", "addAgent");
                checkLogin(socket);

                if (typeof requestData !== "object" || requestData === null) {
                    throw new Error("Data must be an object");
                }

                let data = requestData as LooseObject;
                let manager = socket.instanceManager;
                await manager.test(data.url, data.username, data.password);
                await manager.add(data.url, data.username, data.password, data.name);

                // connect to the agent
                manager.connect(data.url, data.username, data.password);
                server.notificationManager.syncMonitoringState().catch(() => {});

                // Refresh another sockets
                // It is a bit difficult to control another browser sessions to connect/disconnect agents, so force them to refresh the page will be easier.
                server.disconnectAllSocketClients(undefined, socket.id);
                manager.sendAgentList();

                callbackResult(
                    {
                        ok: true,
                        msg: "agentAddedSuccessfully",
                        msgi18n: true,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // removeAgent
        socket.on("removeAgent", async (url: unknown, callback: unknown) => {
            try {
                log.debug("manage-agent-socket-handler", "removeAgent");
                checkLogin(socket);

                if (typeof url !== "string") {
                    throw new Error("URL must be a string");
                }

                let manager = socket.instanceManager;
                await manager.remove(url);
                server.notificationManager.syncMonitoringState().catch(() => {});

                server.disconnectAllSocketClients(undefined, socket.id);
                manager.sendAgentList();

                callbackResult(
                    {
                        ok: true,
                        msg: "agentRemovedSuccessfully",
                        msgi18n: true,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        // updateAgent
        socket.on("updateAgent", async (url: string, updatedName: string, callback: unknown) => {
            try {
                log.debug(
                    "manage-agent-socket-handler",
                    "updateAgent url:" + url + "updatedName: " + updatedName,
                );
                checkLogin(socket);

                let manager = socket.instanceManager;
                await manager.update(url, updatedName);

                server.disconnectAllSocketClients(undefined, socket.id);
                manager.sendAgentList();

                callbackResult(
                    {
                        ok: true,
                        msg: "agentUpdatedSuccessfully",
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
