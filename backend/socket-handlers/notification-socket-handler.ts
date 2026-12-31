import { SocketHandler } from "../socket-handler";
import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";
import { callbackError, callbackResult, checkLogin, ValidationError } from "../util-server";
import type {
    NotificationProviderType,
    NotificationSettingsUpdate,
} from "../../common/notifications";

const VALID_PROVIDERS = new Set<NotificationProviderType>(["ntfy", "webhook"]);

export class NotificationSocketHandler extends SocketHandler {
    create(socket: ArbourSocket, server: ArbourServer) {
        socket.on("getNotificationSettings", async (callback: unknown) => {
            try {
                checkLogin(socket);
                const settings = await server.notificationManager.getPublicSettings();
                callbackResult({ ok: true, settings }, callback);
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("setNotificationSettings", async (data: unknown, callback: unknown) => {
            try {
                checkLogin(socket);
                if (!data || typeof data !== "object") {
                    throw new ValidationError("Notification settings must be an object");
                }
                const settings = await server.notificationManager.setSettings(
                    data as NotificationSettingsUpdate,
                );
                callbackResult(
                    {
                        ok: true,
                        msg: "Saved",
                        msgi18n: true,
                        settings,
                    },
                    callback,
                );
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on(
            "testNotification",
            async (provider: unknown, draftSettings: unknown, callback: unknown) => {
                // Allow optional 2-arg form (provider, callback) as well as 3-arg form
                let actualCallback = callback;
                let draft: NotificationSettingsUpdate | undefined;
                if (typeof draftSettings === "function" && callback === undefined) {
                    actualCallback = draftSettings;
                } else if (draftSettings && typeof draftSettings === "object") {
                    draft = draftSettings as NotificationSettingsUpdate;
                }

                try {
                    checkLogin(socket);
                    if (
                        typeof provider !== "string" ||
                        !VALID_PROVIDERS.has(provider as NotificationProviderType)
                    ) {
                        throw new ValidationError("Provider must be 'ntfy' or 'webhook'");
                    }
                    const result = await server.notificationManager.testProvider(
                        provider as NotificationProviderType,
                        draft,
                    );
                    callbackResult(
                        {
                            ok: result.ok,
                            msg: result.message,
                            result,
                        },
                        actualCallback,
                    );
                } catch (e) {
                    callbackError(e, actualCallback);
                }
            },
        );

        // Internal hub -> agent subscription so remote agents forward notification events to the hub
        socket.on("subscribeNotificationEvents", (callback?: unknown) => {
            try {
                checkLogin(socket);
                server.notificationManager.registerHubSubscriber(socket);
                callbackResult({ ok: true }, callback);
            } catch (e) {
                callbackError(e, callback);
            }
        });

        socket.on("unsubscribeNotificationEvents", (callback?: unknown) => {
            try {
                checkLogin(socket);
                server.notificationManager.unregisterHubSubscriber(socket);
                callbackResult({ ok: true }, callback);
            } catch (e) {
                callbackError(e, callback);
            }
        });
    }
}
