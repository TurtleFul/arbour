import { log } from "./log";
import { initDb, closeDb, getDb } from "./db/index";
import crypto from "node:crypto";
import fs from "fs";
import path from "path";
import { sleep } from "../common/util-common";

// Dynamically import migration SQL at startup
import migration0000 from "./db/migrations/0000_baseline.sql" with { type: "text" };
import migration0001 from "./db/migrations/0001_stack_auto_update.sql" with { type: "text" };
import migration0002 from "./db/migrations/0002_service_event_log.sql" with { type: "text" };
import migration0003 from "./db/migrations/0003_api_oauth.sql" with { type: "text" };
import migration0004 from "./db/migrations/0004_indexes.sql" with { type: "text" };
import migration0005 from "./db/migrations/0005_stack_notifications.sql" with { type: "text" };
import { pruneOldServiceEvents } from "./service-event-logger";

const MIGRATIONS: { version: number; name: string; sql: string }[] = [
    { version: 0, name: "0000_baseline", sql: migration0000 },
    { version: 1, name: "0001_stack_auto_update", sql: migration0001 },
    { version: 2, name: "0002_service_event_log", sql: migration0002 },
    { version: 3, name: "0003_api_oauth", sql: migration0003 },
    { version: 4, name: "0004_indexes", sql: migration0004 },
    { version: 5, name: "0005_stack_notifications", sql: migration0005 },
];

interface DBConfig {
    type?: "sqlite";
}

export class Database {
    /**
     * SQLite file path (Default: ./data/arbour.db)
     */
    static sqlitePath: string;

    static dbConfig: DBConfig = {};

    static async init(dataDir: string) {
        log.debug("server", "Connecting to the database");

        const dbConfig = Database.readOrCreateConfig(dataDir);
        Database.dbConfig = dbConfig;

        log.info("db", `Database Type: ${dbConfig.type}`);

        if (dbConfig.type === "sqlite") {
            Database.sqlitePath = path.join(dataDir, "arbour.db");
        } else {
            throw new Error("Unknown Database type: " + dbConfig.type);
        }

        initDb(Database.sqlitePath);
        log.info("server", "Connected to the database");

        await Database.pragmas();
        await Database.migrate();
        pruneOldServiceEvents();
    }

    private static readOrCreateConfig(dataDir: string): DBConfig {
        const configPath = path.join(dataDir, "db-config.json");
        let raw: string;
        try {
            raw = fs.readFileSync(configPath, "utf-8");
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
                throw err;
            }
            const config: DBConfig = { type: "sqlite" };
            fs.mkdirSync(dataDir, { recursive: true });
            const tmpPath = path.join(
                dataDir,
                `.db-config.json.${crypto.randomBytes(6).toString("hex")}.tmp`,
            );
            try {
                fs.writeFileSync(tmpPath, JSON.stringify(config, null, 4), "utf-8");
                fs.renameSync(tmpPath, configPath);
            } catch (writeErr) {
                try {
                    fs.rmSync(tmpPath, { force: true });
                } catch {
                    // ignore cleanup failure
                }
                throw writeErr;
            }
            return config;
        }

        const parsed = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || typeof parsed.type !== "string") {
            throw new Error("Invalid db-config.json");
        }
        return parsed as DBConfig;
    }

    /**
     * Apply any unapplied SQL migrations in version order, each inside its own
     * transaction, tracked via `_migrations`.
     */
    static async migrate() {
        const db = getDb();
        try {
            db.$client.run(`
                CREATE TABLE IF NOT EXISTS _migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at INTEGER NOT NULL
                )
            `);
            const appliedRows = db.$client.query("SELECT version FROM _migrations").all() as {
                version: number;
            }[];
            const applied = new Set(appliedRows.map((r) => r.version));

            for (const migration of MIGRATIONS) {
                if (applied.has(migration.version)) {
                    continue;
                }
                db.$client.exec("BEGIN");
                try {
                    db.$client.exec(migration.sql);
                    db.$client.run(
                        "INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)",
                        [migration.version, migration.name, Date.now()],
                    );
                    db.$client.exec("COMMIT");
                } catch (err) {
                    db.$client.exec("ROLLBACK");
                    throw err;
                }
            }
            log.debug("db", "Migrations applied");
        } catch (e) {
            log.error("db", "Migration failed");
            throw e;
        }
    }

    /** Apply recommended SQLite PRAGMAs for performance and durability. */
    static async pragmas() {
        const db = getDb();
        db.$client.run("PRAGMA busy_timeout = 5000");
        db.$client.run("PRAGMA foreign_keys = ON");
        db.$client.run("PRAGMA journal_mode = WAL");
        db.$client.run("PRAGMA cache_size = -12000");
        db.$client.run("PRAGMA auto_vacuum = INCREMENTAL");
        db.$client.run("PRAGMA synchronous = NORMAL");

        log.debug(
            "db",
            "SQLite journal_mode: " +
                (db.$client.query("PRAGMA journal_mode").get() as Record<string, string>)[
                    "journal_mode"
                ],
        );
        log.debug(
            "db",
            "SQLite cache_size:   " +
                (db.$client.query("PRAGMA cache_size").get() as Record<string, number>)[
                    "cache_size"
                ],
        );
        log.debug(
            "db",
            "SQLite Version: " +
                (db.$client.query("SELECT sqlite_version()").get() as Record<string, string>)[
                    "sqlite_version()"
                ],
        );
    }

    static async close() {
        log.info("db", "Closing the database");

        const db = getDb();
        try {
            db.$client.run("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (_) {
            // best-effort flush
        }

        await sleep(100);
        closeDb();
        log.info("db", "Database closed");
    }

    static getSize(): number {
        if (Database.dbConfig.type === "sqlite") {
            log.debug("db", "Database.getSize()");
            const stats = fs.statSync(Database.sqlitePath);
            return stats.size;
        }
        return 0;
    }

    static async shrink() {
        if (Database.dbConfig.type === "sqlite") {
            getDb().$client.run("VACUUM");
        }
    }
}
