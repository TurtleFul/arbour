import { AgentSocketHandler } from "../agent-socket-handler";
import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";
import { callbackError, callbackResult, checkLogin, ValidationError } from "../util-server";
import type { AgentSocket } from "../../common/agent-socket";

export class StackNotificationSocketHandler extends AgentSocketHandler {
    create(socket: ArbourSocket, server: ArbourServer, agentSocket: AgentSocket) {
        agentSocket.on(
            "getStackNotificationSettings",
            async (stackName: unknown, callback: unknown) => {
                try {
                    checkLogin(socket);
                    if (typeof stackName !== "string" || !stackName.trim()) {
                        throw new ValidationError("Stack name must be a non-empty string");
                    }
                    const settings = server.notificationManager.getStackSettings(stackName);
                    callbackResult({ ok: true, settings }, callback);
                } catch (e) {
                    callbackError(e, callback);
                }
            },
        );

        agentSocket.on(
            "setStackNotificationSettings",
            async (stackName: unknown, settings: unknown, callback: unknown) => {
                try {
                    checkLogin(socket);
                    if (typeof stackName !== "string" || !stackName.trim()) {
                        throw new ValidationError("Stack name must be a non-empty string");
                    }
                    if (
                        !settings ||
                        typeof settings !== "object" ||
                        typeof (settings as Record<string, unknown>).muted !== "boolean"
                    ) {
                        throw new ValidationError("muted must be a boolean");
                    }
                    const saved = server.notificationManager.setStackMuted(
                        stackName,
                        (settings as { muted: boolean }).muted,
                    );
                    callbackResult(
                        {
                            ok: true,
                            msg: "Saved",
                            msgi18n: true,
                            settings: saved,
                        },
                        callback,
                    );
                } catch (e) {
                    callbackError(e, callback);
                }
            },
        );
    }
}
