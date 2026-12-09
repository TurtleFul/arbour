type ToastType = "success" | "error" | "info";

export type Toast = {
    id: string;
    type: ToastType;
    message: string;
    persistent: boolean;
};

const MAX_TOASTS = 5;
const AUTO_DISMISS_MS = 4000;

let nextToastId = 0;

class ToastStore {
    items = $state<Toast[]>([]);
    #timers: Record<string, ReturnType<typeof setTimeout>> = {};

    success(msg: string) {
        this.#show("success", msg, false);
    }

    error(msg: string) {
        this.#show("error", msg, true);
    }

    info(msg: string) {
        this.#show("info", msg, false);
    }

    #scheduleDismiss(id: string) {
        this.#clearTimer(id);
        this.#timers[id] = setTimeout(() => this.dismiss(id), AUTO_DISMISS_MS);
    }

    #clearTimer(id: string) {
        if (this.#timers[id] !== undefined) {
            clearTimeout(this.#timers[id]);
            delete this.#timers[id];
        }
    }

    #show(type: ToastType, message: string, persistent: boolean) {
        const existing = this.items.find((t) => t.type === type && t.message === message);
        if (existing) {
            if (!existing.persistent) {
                this.#scheduleDismiss(existing.id);
            }
            return;
        }

        while (this.items.length >= MAX_TOASTS) {
            const oldest = this.items.shift();
            if (oldest) {
                this.#clearTimer(oldest.id);
            }
        }

        const id = String(++nextToastId);
        this.items.push({ id,
            type,
            message,
            persistent });
        if (!persistent) {
            this.#scheduleDismiss(id);
        }
    }

    dismiss(id: string) {
        this.#clearTimer(id);
        const idx = this.items.findIndex((t) => t.id === id);
        if (idx !== -1) {
            this.items.splice(idx, 1);
        }
    }
}

export const toastStore = new ToastStore();
