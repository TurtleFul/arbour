import { SocketHandler } from "../socket-handler";
import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";
import { callbackError, callbackResult, checkLogin, ValidationError } from "../util-server";
import type { SelfUpdateSettings } from "../../common/types";

export class SelfUpdateHubSocketHandler extends SocketHandler {
    create(socket: ArbourSocket, server: ArbourServer) {
        socket.on("getSelfUpdateSettings", async (callback: unknown) => {
            try {
                checkLogin(socket);
                const settings = await server.selfUpdateManager.getSettings();
                const hosts = await server.selfUpdateManager.getFleetStatus();
                callbackResult({ ok: true, settings, hosts }, callback);
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("setSelfUpdateSettings", async (settings: unknown, callback: unknown) => {
            try {
                checkLogin(socket);

                if (typeof settings !== "object" || settings === null) {
                    throw new ValidationError("Invalid self-update settings");
                }
                const raw = settings as Record<string, unknown>;
                const parsed: SelfUpdateSettings = {
                    enabled: Boolean(raw.enabled),
                    mode: raw.mode === "immediate" ? "immediate" : "scheduled",
                    schedule: typeof raw.schedule === "string" ? raw.schedule : null,
                };
                if (raw.mode !== "immediate" && raw.mode !== "scheduled") {
                    throw new ValidationError(`Invalid self-update mode: ${String(raw.mode)}`);
                }

                const saved = await server.selfUpdateManager.setSettings(parsed);
                callbackResult(
                    { ok: true, settings: saved, msg: "Saved", msgi18n: true },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("triggerFleetSelfUpdate", async (callback: unknown) => {
            try {
                checkLogin(socket);
                const outcome = await server.selfUpdateManager.triggerFleetSelfUpdate("manual", {
                    force: true,
                });
                callbackResult({ ok: true, outcome }, callback);
            } catch (e) {
                callbackError(e, callback);
            }
        });
    }
}
