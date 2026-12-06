import { describe, expect, test } from "bun:test";
import { AgentSocket } from "../agent-socket";

describe("AgentSocket", () => {
    test("supports multiple listeners for the same event", () => {
        const sock = new AgentSocket();
        const calls: string[] = [];
        sock.on("ping", (v) => calls.push("a:" + v));
        sock.on("ping", (v) => calls.push("b:" + v));

        sock.call("ping", "1");
        expect(calls).toEqual([ "a:1", "b:1" ]);
    });

    test("off removes a specific listener or all listeners for an event", () => {
        const sock = new AgentSocket();
        const calls: string[] = [];
        const fnA = () => calls.push("a");
        const fnB = () => calls.push("b");
        sock.on("ev", fnA);
        sock.on("ev", fnB);

        sock.off("ev", fnA);
        sock.call("ev");
        expect(calls).toEqual([ "b" ]);

        sock.off("ev");
        sock.call("ev");
        expect(calls).toEqual([ "b" ]);
    });
});
