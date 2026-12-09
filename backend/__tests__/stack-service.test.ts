import { describe, expect, test } from "bun:test";
import type { ArbourServer } from "../arbour-server";
import { StackService } from "../services/stack-service";

function createServiceWithMockHostPool(response: unknown): StackService {
    const server = {
        hostPool: {
            callHost: async () => response,
        },
    } as unknown as ArbourServer;
    return new StackService(server);
}

describe("StackService.inspectContainer (remote host)", () => {
    test("parses JSON string returned in inspectData (array unwrapped)", async () => {
        const inspectObj = { Id: "abc123",
            Name: "/web" };
        const service = createServiceWithMockHostPool({
            ok: true,
            inspectData: JSON.stringify([ inspectObj ]),
        });

        const result = await service.inspectContainer("10.0.0.2:5001", "web");
        expect(result).toEqual(inspectObj);
    });

    test("returns object returned in inspectData directly", async () => {
        const inspectObj = { Id: "def456",
            Name: "/api" };
        const service = createServiceWithMockHostPool({
            ok: true,
            inspectData: inspectObj,
        });

        const result = await service.inspectContainer("10.0.0.2:5001", "api");
        expect(result).toEqual(inspectObj);
    });

    test("falls back to legacy data field when inspectData is absent", async () => {
        const inspectObj = { Id: "ghi789",
            Name: "/db" };
        const service = createServiceWithMockHostPool({
            ok: true,
            data: JSON.stringify([ inspectObj ]),
        });

        const result = await service.inspectContainer("10.0.0.2:5001", "db");
        expect(result).toEqual(inspectObj);
    });

    test("returns null when neither inspectData nor data is present", async () => {
        const service = createServiceWithMockHostPool({ ok: true });

        const result = await service.inspectContainer("10.0.0.2:5001", "missing");
        expect(result).toBeNull();
    });
});
