const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024; // 10 MiB
const SIGKILL_GRACE_MS = 5_000;

export interface ExecOptions {
    cwd?: string;
    /** Timeout in milliseconds (default: 60s; pass 0 to disable). */
    timeoutMs?: number;
    /** Maximum bytes retained per stream (default: 10 MiB). */
    maxBufferBytes?: number;
    /** When true and output exceeds maxBufferBytes, retain the trailing bytes instead of the leading bytes. */
    keepTail?: boolean;
}

export interface ExecResult {
    stdout: string;
    stderr: string;
    exitCode: number;
    stdoutTruncated?: boolean;
    stderrTruncated?: boolean;
}

/**
 * Decode a UTF-8 buffer slice taken from the tail of a stream, advancing past
 * any leading UTF-8 continuation bytes (`10xxxxxx`) so we never emit U+FFFD.
 */
function decodeTailUtf8(buf: Buffer): string {
    let start = 0;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
        start++;
    }
    return buf.subarray(start).toString("utf-8");
}

async function readStreamBounded(
    stream: ReadableStream<Uint8Array>,
    maxBytes: number,
    keepTail: boolean
): Promise<{ text: string; truncated: boolean }> {
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            if (!value || value.byteLength === 0) {
                continue;
            }
            const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);

            if (keepTail) {
                chunks.push(chunk);
                totalBytes += chunk.length;
                if (totalBytes > maxBytes) {
                    truncated = true;
                    // Trim oldest chunks while keeping at least maxBytes in buffer
                    while (chunks.length > 1 && totalBytes - chunks[0].length >= maxBytes) {
                        totalBytes -= chunks.shift()!.length;
                    }
                    if (totalBytes > maxBytes && chunks.length === 1) {
                        chunks[0] = chunks[0].subarray(chunks[0].length - maxBytes);
                        totalBytes = chunks[0].length;
                    }
                }
            } else {
                const remaining = maxBytes - totalBytes;
                if (remaining > 0) {
                    if (chunk.length <= remaining) {
                        chunks.push(chunk);
                        totalBytes += chunk.length;
                    } else {
                        chunks.push(chunk.subarray(0, remaining));
                        totalBytes += remaining;
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
        }
    } finally {
        reader.releaseLock();
    }

    if (chunks.length === 0) {
        return { text: "",
            truncated };
    }

    const combined = Buffer.concat(chunks, totalBytes);
    if (keepTail && truncated) {
        const sliced = combined.length > maxBytes ? combined.subarray(combined.length - maxBytes) : combined;
        return { text: decodeTailUtf8(sliced),
            truncated: true };
    }

    return { text: combined.toString("utf-8"),
        truncated };
}

export async function exec(cmd: string, args: string[], options?: ExecOptions): Promise<ExecResult> {
    const proc = Bun.spawn([ cmd, ...args ], {
        cwd: options?.cwd,
        stdout: "pipe",
        stderr: "pipe",
    });

    const timeoutMs = options?.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
    const maxBufferBytes = options?.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    const keepTail = options?.keepTail ?? false;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    if (timeoutMs > 0) {
        timer = setTimeout(() => {
            timedOut = true;
            try {
                proc.kill("SIGTERM");
            } catch {
                // ignore if already exited
            }
            sigkillTimer = setTimeout(() => {
                try {
                    proc.kill("SIGKILL");
                } catch {
                    // ignore if already exited
                }
            }, SIGKILL_GRACE_MS);
            sigkillTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();
    }

    try {
        const [ stdoutRes, stderrRes, exitCode ] = await Promise.all([
            readStreamBounded(proc.stdout, maxBufferBytes, keepTail),
            readStreamBounded(proc.stderr, maxBufferBytes, keepTail),
            proc.exited,
        ]);

        if (timedOut) {
            throw new Error(`Command timed out after ${timeoutMs}ms`);
        }

        return {
            stdout: stdoutRes.text,
            stderr: stderrRes.text,
            exitCode: exitCode ?? 1,
            stdoutTruncated: stdoutRes.truncated,
            stderrTruncated: stderrRes.truncated,
        };
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
        if (sigkillTimer) {
            clearTimeout(sigkillTimer);
        }
    }
}
