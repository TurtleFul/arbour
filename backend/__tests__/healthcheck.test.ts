import { describe, expect, test, afterEach } from "bun:test";
import { runHealthcheck } from "../healthcheck";

describe("runHealthcheck", () => {
    const origEnv = { ...process.env };
    let server: ReturnType<typeof Bun.serve> | undefined;

    afterEach(() => {
        server?.stop(true);
        server = undefined;
        for (const key of ["ARBOUR_PORT", "ARBOUR_HOSTNAME", "ARBOUR_SSL_KEY", "ARBOUR_SSL_CERT"]) {
            if (origEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = origEnv[key];
            }
        }
    });

    test("returns true on 200 OK", async () => {
        server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch() {
                return new Response("ok", { status: 200 });
            },
        });
        process.env.ARBOUR_PORT = String(server.port);
        process.env.ARBOUR_HOSTNAME = "127.0.0.1";
        expect(await runHealthcheck()).toBe(true);
    });

    test("returns true on 302 redirect without following", async () => {
        server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch() {
                return new Response(null, {
                    status: 302,
                    headers: { Location: "/setup" },
                });
            },
        });
        process.env.ARBOUR_PORT = String(server.port);
        process.env.ARBOUR_HOSTNAME = "127.0.0.1";
        expect(await runHealthcheck()).toBe(true);
    });

    test("returns false on 500 error", async () => {
        server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch() {
                return new Response("err", { status: 500 });
            },
        });
        process.env.ARBOUR_PORT = String(server.port);
        process.env.ARBOUR_HOSTNAME = "127.0.0.1";
        expect(await runHealthcheck()).toBe(false);
    });

    test("returns false when port is unreachable", async () => {
        process.env.ARBOUR_PORT = "1";
        process.env.ARBOUR_HOSTNAME = "127.0.0.1";
        expect(await runHealthcheck()).toBe(false);
    });
});
