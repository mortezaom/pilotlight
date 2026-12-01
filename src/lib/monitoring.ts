import { connect } from "cloudflare:sockets";
import { and, eq, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { getRecentChecks } from "@/data/services-storage";
import { getDb } from "@/db";
import {
  incidents,
  monitoringResults,
  type Service,
  type ServiceStatus,
  serviceAlerts,
  services,
} from "@/db/schema";
import { isDue, leadingFailures } from "./alert-rules";
import { sendAlerts } from "./notifications";
import { getSetting } from "./settings";

const CHECK_TIMEOUT_MS = 30_000;
const RETENTION_DAYS = 90;
// enough history to count consecutive failures for any alert threshold
const FAILURE_LOOKBACK = 20;
const USER_AGENT = "Pilotlight-Monitor/1.0";

export const CLEANUP_CRON = "0 3 * * *";

type CheckResult = {
  status: ServiceStatus;
  responseTime?: number;
  statusCode?: number;
  errorMessage?: string;
};

// workerd reports DNS/connection failures with opaque runtime messages
const describeError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("internal error")) {
    return "Connection failed (DNS lookup or network error)";
  }
  return message.startsWith("proxy request failed")
    ? "Connection failed (host unreachable, port closed or blocked)"
    : message;
};

const failure = (error: unknown): CheckResult =>
  error instanceof DOMException && error.name === "TimeoutError"
    ? {
        errorMessage: `No response within ${CHECK_TIMEOUT_MS / 1000}s`,
        status: "timeout",
      }
    : { errorMessage: describeError(error), status: "error" };

async function checkHttp(service: Service): Promise<CheckResult> {
  const start = Date.now();
  try {
    // URL drops the port when it is the scheme's default
    const url = new URL(`${service.type}://${service.address}`);
    url.port = String(service.port);
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    await response.body?.cancel();
    const up = response.status < 400;
    return {
      errorMessage: up ? undefined : `HTTP ${response.status}`,
      responseTime: Date.now() - start,
      status: up ? "up" : "down",
      statusCode: response.status,
    };
  } catch (error) {
    return failure(error);
  }
}

/** Up when a TCP connection opens. Workers block port 25 and Cloudflare's own IPs. */
async function checkTcp(service: Service): Promise<CheckResult> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let socket: ReturnType<typeof connect> | undefined;
  try {
    socket = connect({ hostname: service.address, port: service.port });
    await Promise.race([
      socket.opened,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new DOMException("timeout", "TimeoutError")),
          CHECK_TIMEOUT_MS
        );
      }),
    ]);
    return { responseTime: Date.now() - start, status: "up" };
  } catch (error) {
    return failure(error);
  } finally {
    clearTimeout(timer);
    socket?.close().catch(() => undefined);
  }
}

export const checkService = (service: Service) =>
  service.type === "tcp" ? checkTcp(service) : checkHttp(service);

/**
 * Checks every service whose interval has elapsed, then records results,
 * incidents and alerts. Free plan: 50 subrequests (fetch, KV and D1 calls)
 * per run, so reads happen once up front and all writes go in one batch:
 * about 6 calls + one fetch per due service (+ alert deliveries).
 */
export async function runMonitoring(now = Date.now()) {
  const db = getDb();
  const [allServices, settings, ongoing, rules] = await Promise.all([
    db.select().from(services),
    getSetting("settings", db),
    db
      .select({ id: incidents.id, serviceId: incidents.serviceId })
      .from(incidents)
      .where(eq(incidents.status, "ongoing")),
    db.select().from(serviceAlerts),
  ]);
  const recent = await getRecentChecks(
    db,
    allServices.map((s) => s.id),
    FAILURE_LOOKBACK
  );

  const defaultMonitoringInterval = settings?.defaultMonitoringInterval ?? 5;
  const due = allServices.filter((service) =>
    isDue(
      recent.get(service.id)?.[0]?.timestamp,
      defaultMonitoringInterval,
      now
    )
  );
  if (due.length === 0) {
    return 0;
  }

  const checks = await Promise.all(
    due.map(async (service) => {
      // the start time, so a slow/timed-out check doesn't push the next one back
      const timestamp = new Date().toISOString();
      return {
        result: await checkService(service),
        service,
        timestamp,
      };
    })
  );

  const writes = checks.flatMap(({ service, result, timestamp }) => {
    const statements: BatchItem<"sqlite">[] = [
      db.insert(monitoringResults).values({
        errorMessage: result.errorMessage ?? null,
        responseTime: result.responseTime ?? null,
        serviceId: service.id,
        status: result.status,
        statusCode: result.statusCode ?? null,
        timestamp,
      }),
    ];
    const incident = ongoing.find((i) => i.serviceId === service.id);
    if (result.status === "up" && incident) {
      statements.push(
        db
          .update(incidents)
          .set({ endTime: timestamp, status: "resolved" })
          .where(eq(incidents.id, incident.id))
      );
    } else if (result.status !== "up" && !incident) {
      statements.push(
        db.insert(incidents).values({
          description: result.errorMessage ?? null,
          serviceId: service.id,
          startTime: timestamp,
          status: "ongoing",
          title: `${service.name} is ${result.status}`,
        })
      );
    }
    return statements;
  });
  const [first, ...rest] = writes;
  await db.batch([first, ...rest]);

  await sendAlerts(
    checks.map(({ service, result }) => ({
      check: {
        message: result.errorMessage ?? `${service.name} is ${result.status}`,
        responseTime: result.responseTime,
        status: result.status,
        statusCode: result.statusCode,
      },
      previousFailures: leadingFailures(
        (recent.get(service.id) ?? []).map((c) => c.status)
      ),
      service,
    })),
    rules,
    db
  );
  return due.length;
}

/** Drops results and resolved incidents older than the retention period */
export async function cleanupOldData() {
  const db = getDb();
  const cutoff = new Date(
    Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  await db.batch([
    db.delete(monitoringResults).where(lt(monitoringResults.timestamp, cutoff)),
    db
      .delete(incidents)
      .where(
        and(eq(incidents.status, "resolved"), lt(incidents.endTime, cutoff))
      ),
  ]);
}
