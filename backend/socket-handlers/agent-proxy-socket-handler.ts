import { SocketHandler } from "../socket-handler.js";
import type { ArbourServer } from "../arbour-server";
import { log } from "../log";
import type { ArbourSocket } from "../util-server";
import { callbackError, checkLogin } from "../util-server";
import type { AgentSocket } from "../../common/agent-socket";
import { ALL_ENDPOINTS } from "../../common/util-common";

export class AgentProxySocketHandler extends SocketHandler {
    create2(socket: ArbourSocket, server: ArbourServer, agentSocket: AgentSocket) {
        // Agent - proxying requests if needed
        socket.on("agent", async (endpoint: unknown, eventName: unknown, ...args: unknown[]) => {
            try {
                checkLogin(socket);

                // Check Type
                if (typeof endpoint !== "string") {
                    throw new Error("Endpoint must be a string: " + endpoint);
                }
                if (typeof eventName !== "string") {
                    throw new Error("Event name must be a string");
                }

                if (endpoint === ALL_ENDPOINTS) {
                    // Send to all endpoints
                    log.debug("agent", "Sending to all endpoints: " + eventName);
                    socket.instanceManager.emitToAllEndpoints(eventName, ...args);
                } else if (!endpoint || endpoint === socket.endpoint) {
                    // Direct connection or matching endpoint
                    log.debug("agent", "Matched endpoint: " + eventName);
                    agentSocket.call(eventName, ...args);
                } else {
                    log.debug("agent", "Proxying request to " + endpoint + " for " + eventName);
                    await socket.instanceManager.emitToEndpoint(endpoint, eventName, ...args);
                }
            } catch (e) {
                if (e instanceof Error) {
                    log.warn("agent", e.message);
                }
                const maybeCallback = args[args.length - 1];
                if (typeof maybeCallback === "function") {
                    callbackError(e, maybeCallback);
                }
            }
        });
    }

    create(socket: ArbourSocket, server: ArbourServer) {
        throw new Error("Method not implemented. Please use create2 instead.");
    }
}
