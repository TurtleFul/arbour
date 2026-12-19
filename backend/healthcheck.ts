export async function runHealthcheck(): Promise<boolean> {
    const port = process.env.ARBOUR_PORT || "5001";
    const host = process.env.ARBOUR_HOSTNAME || "127.0.0.1";
    const scheme = process.env.ARBOUR_SSL_KEY && process.env.ARBOUR_SSL_CERT ? "https" : "http";
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const url = `${scheme}://${formattedHost}:${port}/`;

    try {
        const res = await fetch(url, {
            signal: AbortSignal.timeout(5000),
            redirect: "manual",
            tls: { rejectUnauthorized: false },
        });
        return res.ok || res.status === 302;
    } catch {
        return false;
    }
}
