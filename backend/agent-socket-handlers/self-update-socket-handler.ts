import { AgentSocketHandler } from "../agent-socket-handler";
import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";
import { callbackError, callbackResult, checkLogin, ValidationError } from "../util-server";
import type { AgentSocket } from "../../common/agent-socket";
import type { EventTrigger } from "../../common/types";

const VALID_TRIGGERS: EventTrigger[] = ["manual", "scheduled", "immediate"];

export class SelfUpdateSocketHandler extends AgentSocketHandler {
    create(socket: ArbourSocket, server: ArbourServer, agentSocket: AgentSocket) {
        agentSocket.on("getSelfUpdateStatus", async (callback: unknown) => {
            try {
                checkLogin(socket);
                await server.selfUpdateManager.checkSelfImageUpdate();
                const status = await server.selfUpdateManager.getLocalStatus();
                callbackResult({ ok: true, status }, callback);
            } catch (e) {
                callbackError(e, callback);
            }
        });

        agentSocket.on(
            "triggerSelfUpdate",
            async (trigger: unknown, force: unknown, callback: unknown) => {
                try {
                    checkLogin(socket);

                    const resolvedTrigger: EventTrigger =
                        typeof trigger === "string" &&
                        VALID_TRIGGERS.includes(trigger as EventTrigger)
                            ? (trigger as EventTrigger)
                            : "manual";

                    if (force !== undefined && typeof force !== "boolean") {
                        throw new ValidationError("force must be a boolean");
                    }

                    const result = await server.selfUpdateManager.triggerLocalSelfUpdate(
                        resolvedTrigger,
                        { force: Boolean(force) },
                    );
                    callbackResult({ ok: true, result }, callback);
                } catch (e) {
                    callbackError(e, callback);
                }
            },
        );
    }
}
