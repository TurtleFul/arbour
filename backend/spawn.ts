export async function exec(cmd: string, args: string[], options?: { cwd?: string; timeoutMs?: number }): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
}> {
    const proc = Bun.spawn([ cmd, ...args ], {
        cwd: options?.cwd,
        stdout: "pipe",
        stderr: "pipe",
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
            timedOut = true;
            try {
                proc.kill();
            } catch {
                // ignore if already exited
            }
        }, options.timeoutMs);
    }

    try {
        const [ stdout, stderr, exitCode ] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
        ]);

        if (timedOut) {
            throw new Error(`Command timed out after ${options?.timeoutMs}ms`);
        }

        return {
            stdout,
            stderr,
            exitCode: exitCode ?? 1
        };
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}
