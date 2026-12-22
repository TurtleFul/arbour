import { runHealthcheck } from "./healthcheck";

if (process.argv.includes("--healthcheck")) {
    process.exit((await runHealthcheck()) ? 0 : 1);
}

if (process.argv.includes("--self-update-helper")) {
    const { runSelfUpdateHelperFromEnv } = await import("./self-update");
    process.exit((await runSelfUpdateHelperFromEnv()) ? 0 : 1);
}

const { ArbourServer } = await import("./arbour-server");
const { log } = await import("./log");

log.info("server", "Welcome to Arbour!");
const server = new ArbourServer();
await server.serve();
