const backend = Bun.spawn(["bun", "--watch", "./backend/index.ts"], {
    stdio: ["inherit", "inherit", "inherit"],
    env: {
        ...process.env,
        NODE_ENV: "development",
    },
});

const frontend = Bun.spawn(
    ["bunx", "vite", "--host", "--strictPort", "--config", "./frontend/vite.config.ts"],
    {
        stdio: ["inherit", "inherit", "inherit"],
        env: {
            ...process.env,
            NODE_ENV: "development",
        },
    },
);

let cleaningUp = false;

async function cleanup(exitCode = 0) {
    if (cleaningUp) {
        backend.kill("SIGKILL");
        frontend.kill("SIGKILL");
        process.exit(exitCode || 130);
    }
    cleaningUp = true;
    backend.kill();
    frontend.kill();
    const forceTimer = setTimeout(() => {
        backend.kill("SIGKILL");
        frontend.kill("SIGKILL");
    }, 3000);
    await Promise.all([backend.exited, frontend.exited]);
    clearTimeout(forceTimer);
    process.exit(exitCode);
}

process.on("SIGINT", () => void cleanup());
process.on("SIGTERM", () => void cleanup());

const exitCode = await Promise.race([backend.exited, frontend.exited]);
await cleanup(exitCode);
