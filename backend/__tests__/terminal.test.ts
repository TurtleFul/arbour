import { describe, expect, test, afterEach } from "bun:test";
import { InteractiveTerminal, Terminal } from "../terminal";
import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";

const mockServer = {} as ArbourServer;

function createMockSocket() {
    const writes: string[] = [];
    const exits: number[] = [];
    const socket = {
        id: "sock-1",
        connected: true,
        emitAgent(event: string, _name: string, payload: string | number) {
            if (event === "terminalWrite") {
                writes.push(String(payload));
            } else if (event === "terminalExit") {
                exits.push(Number(payload));
            }
        },
    } as unknown as ArbourSocket;
    return { socket, writes, exits };
}

describe("Terminal (native Bun PTY)", () => {
    afterEach(() => {
        Terminal.closeAll();
    });

    test("Terminal.exec runs a command, streams output, and resolves with exit code", async () => {
        const { socket, writes, exits } = createMockSocket();
        const code = await Terminal.exec(
            mockServer,
            socket,
            "test-exec-ok",
            "sh",
            ["-c", "echo hello-arbour-pty"],
            process.cwd(),
        );
        expect(code).toBe(0);
        expect(writes.join("")).toContain("hello-arbour-pty");
        expect(exits).toEqual([0]);
        expect(Terminal.getTerminal("test-exec-ok")).toBeUndefined();
    });

    test("Terminal.exec propagates non-zero exit code", async () => {
        const code = await Terminal.exec(
            mockServer,
            undefined,
            "test-exec-fail",
            "sh",
            ["-c", "exit 7"],
            process.cwd(),
        );
        expect(code).toBe(7);
    });

    test("InteractiveTerminal supports write() and resize()", async () => {
        const { socket, writes, exits } = createMockSocket();
        const term = new InteractiveTerminal(
            mockServer,
            "test-interactive",
            "sh",
            ["-c", "read line; echo GOT:$line"],
            process.cwd(),
        );
        term.join(socket);

        const done = new Promise<number>((resolve) => term.onExit(resolve));
        term.start();
        term.resize(120, 40);
        expect(term.cols).toBe(120);
        expect(term.rows).toBe(40);
        term.write("bun-native\n");

        const code = await done;
        expect(code).toBe(0);
        expect(writes.join("")).toContain("GOT:bun-native");
        expect(exits).toEqual([0]);
    });

    test("close() terminates a long-running PTY cleanly", async () => {
        const term = new Terminal(
            mockServer,
            "test-close",
            "sh",
            ["-c", "sleep 30"],
            process.cwd(),
        );
        const done = new Promise<number>((resolve) => term.onExit(resolve));
        term.start();
        term.close();

        const code = await done;
        expect(typeof code).toBe("number");
        expect(Terminal.getTerminal("test-close")).toBeUndefined();
    });

    test("handles nonexistent executable gracefully", async () => {
        const code = await Terminal.exec(
            mockServer,
            undefined,
            "test-missing-bin",
            "definitely-not-a-real-binary-arbour-test",
            [],
            process.cwd(),
        );
        expect(code).not.toBe(0);
    });
});
