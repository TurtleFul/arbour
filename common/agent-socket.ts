type AgentCallback = (...args: unknown[]) => unknown;

export class AgentSocket {
    eventList: Map<string, Set<AgentCallback>> = new Map();

    on(event: string, callback: AgentCallback) {
        let listeners = this.eventList.get(event);
        if (!listeners) {
            listeners = new Set();
            this.eventList.set(event, listeners);
        }
        listeners.add(callback);
    }

    off(event: string, callback?: AgentCallback) {
        if (!callback) {
            this.eventList.delete(event);
            return;
        }
        const listeners = this.eventList.get(event);
        if (listeners) {
            listeners.delete(callback);
            if (listeners.size === 0) {
                this.eventList.delete(event);
            }
        }
    }

    call(eventName: string, ...args: unknown[]) {
        const listeners = this.eventList.get(eventName);
        if (!listeners) {
            return;
        }
        for (const callback of [...listeners]) {
            try {
                const res = callback(...args);
                if (res instanceof Promise) {
                    res.catch((err) => {
                        console.error(
                            `Unhandled error in AgentSocket listener for "${eventName}":`,
                            err,
                        );
                    });
                }
            } catch (err) {
                console.error(`Error in AgentSocket listener for "${eventName}":`, err);
            }
        }
    }
}
