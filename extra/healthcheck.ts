import { runHealthcheck } from "../backend/healthcheck";

process.exit((await runHealthcheck()) ? 0 : 1);
