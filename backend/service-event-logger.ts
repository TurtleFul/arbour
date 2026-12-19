import { getDb } from "./db/index";
import type { EventType, EventTrigger } from "./db/schema";
import { serviceEventLog } from "./db/schema";
import { desc, eq, and, or } from "drizzle-orm";
import { log } from "./log";

export function logServiceEvent(
    stackName: string,
    serviceName: string,
    eventType: EventType,
    trigger: EventTrigger,
    success?: boolean,
): void {
    try {
        const db = getDb();
        db.insert(serviceEventLog)
            .values({
                stackName,
                serviceName,
                eventType,
                trigger,
                timestamp: Date.now(),
                success: success ?? null,
            })
            .run();
    } catch (e) {
        log.error("eventLog", `Failed to log event: ${e}`);
    }
}

export type ServiceEventEntry = {
    id: number;
    stackName: string;
    serviceName: string;
    eventType: EventType;
    trigger: EventTrigger;
    timestamp: number;
    success: boolean | null;
};

export function getServiceEvents(
    stackName: string,
    serviceName: string,
    limit = 50,
): ServiceEventEntry[] {
    const db = getDb();
    const whereClause =
        serviceName === ""
            ? eq(serviceEventLog.stackName, stackName)
            : and(
                  eq(serviceEventLog.stackName, stackName),
                  or(
                      eq(serviceEventLog.serviceName, serviceName),
                      eq(serviceEventLog.serviceName, ""),
                  ),
              );
    return db
        .select()
        .from(serviceEventLog)
        .where(whereClause)
        .orderBy(desc(serviceEventLog.timestamp))
        .limit(limit)
        .all() as ServiceEventEntry[];
}

const DEFAULT_RETENTION_DAYS = 90;

/** Remove service event log rows older than `retentionDays`. */
export function pruneOldServiceEvents(retentionDays = DEFAULT_RETENTION_DAYS): number {
    try {
        const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
        const result = getDb().$client.run("DELETE FROM service_event_log WHERE timestamp < ?", [
            cutoff,
        ]);
        return result.changes;
    } catch (e) {
        log.error("eventLog", `Failed to prune old service events: ${e}`);
        return 0;
    }
}
