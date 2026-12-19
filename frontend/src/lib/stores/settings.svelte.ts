import { socketStore } from "./socket.svelte";
import type { SocketRes } from "#lib/types";

type Settings = {
    disableAuth?: boolean;
    checkUpdate?: boolean;
    checkBeta?: boolean;
    primaryHostname?: string;
    serverTimezone?: string;
    keepDataPeriodDays?: number;
    [key: string]: unknown;
};

class SettingsStore {
    settings = $state<Settings>({});
    loaded = $state(false);

    load() {
        socketStore.getSocket().emit("getSettings", (res: SocketRes & { data?: Settings }) => {
            if (!res.ok || !res.data) {
                socketStore.toastRes(res);
                this.loaded = true;
                return;
            }
            this.settings = res.data;
            if (this.settings.checkUpdate === undefined) {
                this.settings.checkUpdate = true;
            }
            this.loaded = true;
        });
    }

    save(
        callback?: (res: SocketRes) => void,
        currentPassword?: string,
        override?: Partial<Settings>,
    ) {
        if (!this.#validate()) {
            return;
        }
        const payload = override ? { ...this.settings, ...override } : this.settings;
        socketStore.getSocket().emit("setSettings", payload, currentPassword, (res: SocketRes) => {
            socketStore.toastRes(res);
            if (res.ok) {
                this.load();
            }
            callback?.(res);
        });
    }

    #validate(): boolean {
        if ((this.settings.keepDataPeriodDays ?? 0) < 0) {
            socketStore.toastError("dataRetentionTimeError");
            return false;
        }
        return true;
    }
}

export const settingsStore = new SettingsStore();
