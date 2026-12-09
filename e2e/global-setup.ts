import fs from "node:fs";
import {
    AUTH_STATE_PATH,
    SHARED_STATE_PATH,
    startArbourServer,
    writeSharedServerState,
} from "./helpers/server";

export default async function globalSetup() {
    if (process.env.ARBOUR_UI_URL) {
        writeSharedServerState({
            baseUrl: process.env.ARBOUR_UI_URL.replace(/\/+$/, ""),
            dataDir: "",
            stacksDir: "",
            tmpDir: "",
            external: true,
        });
        return async () => {
            fs.rmSync(SHARED_STATE_PATH, { force: true });
        };
    }

    const server = await startArbourServer({
        prefix: "arbour-e2e-shared-",
        seedSampleStack: true,
    });

    writeSharedServerState({
        baseUrl: server.baseUrl,
        dataDir: server.dataDir,
        stacksDir: server.stacksDir,
        tmpDir: server.tmpDir,
        external: false,
    });

    return async () => {
        await server.stop();
        fs.rmSync(SHARED_STATE_PATH, { force: true });
        fs.rmSync(AUTH_STATE_PATH, { force: true });
    };
}
