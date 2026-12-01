import fs from "node:fs";
import path from "node:path";
import {
  SystemClock,
  type Clock,
  type DbSession,
  type Logger,
  type ReadTx,
  type WriteTx
} from "../../shared/index.ts";

export type OomTelemetrySummary = {
  readonly cleanShutdownPresent: boolean;
  readonly lastHeartbeatMs: number | null;
  readonly currentOom: number;
  readonly currentOomKill: number;
  readonly oomDelta: number;
  readonly oomKillDelta: number;
  readonly systemdResult: string;
  readonly oomDetected: boolean;
};

export type CgroupTelemetryOptions = {
  readonly cgroupEventsPath: string;
  readonly stateDir: string;
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly systemdResultProvider?: () => string;
};

export type InspectCgroupTelemetryOptions = {
  readonly nowMs?: number;
  readonly tx?: WriteTx;
  readonly persist?: boolean;
};

export interface HealthTelemetry {
  inspect(opts?: InspectCgroupTelemetryOptions): OomTelemetrySummary;
}

const META_KEY_OOM_TOTAL = "cgroup_oom_total";
const META_KEY_OOM_KILL_TOTAL = "cgroup_oom_kill_total";

function readCgroupMemoryEvents(cgroupEventsPath: string): { readonly oom: number; readonly oomKill: number } {
  let content: string;
  try {
    content = fs.readFileSync(cgroupEventsPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return { oom: 0, oomKill: 0 };
    }
    throw err;
  }

  let oom = 0;
  let oomKill = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("oom ")) {
      const val = Number(line.slice(4).trim());
      if (Number.isFinite(val) && val >= 0) {
        oom = val;
      }
    } else if (line.startsWith("oom_kill ")) {
      const val = Number(line.slice(9).trim());
      if (Number.isFinite(val) && val >= 0) {
        oomKill = val;
      }
    }
  }
  return { oom, oomKill };
}

function readHeartbeatMs(stateDir: string): number | null {
  const heartbeatFile = path.join(stateDir, "heartbeat_liveness");
  let raw: string;
  try {
    raw = fs.readFileSync(heartbeatFile, "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
  if (raw.length === 0) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function readMetaCounter(tx: ReadTx, key: string): number {
  const row = tx.prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = ?").get(key);
  const parsed = Number(row?.["meta_value"] ?? 0);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function writeMetaCounter(tx: WriteTx, key: string, value: number, nowMs: number): void {
  tx.prepare(
    `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at = excluded.updated_at`
  ).run(key, String(value), nowMs);
}

/**
 * Unprivileged cgroup v2 memory.events, CLEAN_SHUTDOWN, heartbeat_liveness, and systemd Result inspector.
 * Never invokes dmesg (prohibited under ProtectKernelLogs=yes).
 */
export function createCgroupTelemetry(options: CgroupTelemetryOptions): HealthTelemetry {
  const { cgroupEventsPath, stateDir, session, logger, systemdResultProvider } = options;
  const clock = options.clock ?? new SystemClock();

  const readSystemdResult = (): string => {
    if (!systemdResultProvider) {
      return "unknown";
    }
    try {
      const value = systemdResultProvider().trim();
      return value.length > 0 ? value : "unknown";
    } catch {
      return "unknown";
    }
  };

  return {
    inspect(opts: InspectCgroupTelemetryOptions = {}): OomTelemetrySummary {
      const nowMs = opts.nowMs ?? clock.nowMs();
      const persist = opts.persist ?? true;
      const cleanShutdownPresent = fs.existsSync(path.join(stateDir, "CLEAN_SHUTDOWN"));
      const lastHeartbeatMs = readHeartbeatMs(stateDir);
      const { oom: currentOom, oomKill: currentOomKill } = readCgroupMemoryEvents(cgroupEventsPath);
      const systemdResult = readSystemdResult();

      const evaluateWithTx = (tx: ReadTx, writeTx: WriteTx | null): OomTelemetrySummary => {
        const prevOom = readMetaCounter(tx, META_KEY_OOM_TOTAL);
        const prevKill = readMetaCounter(tx, META_KEY_OOM_KILL_TOTAL);

        if (writeTx !== null) {
          writeMetaCounter(writeTx, META_KEY_OOM_TOTAL, currentOom, nowMs);
          writeMetaCounter(writeTx, META_KEY_OOM_KILL_TOTAL, currentOomKill, nowMs);
        }

        const oomDelta = currentOom >= prevOom ? currentOom - prevOom : currentOom;
        const oomKillDelta = currentOomKill >= prevKill ? currentOomKill - prevKill : currentOomKill;
        const oomDetected = oomKillDelta > 0 || oomDelta > 0 || systemdResult === "oom-kill";

        if (oomDetected) {
          logger?.warn("Unprivileged OOM telemetry detected prior OOM event", {
            cleanShutdownPresent,
            lastHeartbeatMs,
            currentOom,
            currentOomKill,
            oomDelta,
            oomKillDelta,
            systemdResult
          });
        }

        return {
          cleanShutdownPresent,
          lastHeartbeatMs,
          currentOom,
          currentOomKill,
          oomDelta,
          oomKillDelta,
          systemdResult,
          oomDetected
        };
      };

      if (opts.tx) {
        return evaluateWithTx(opts.tx, persist ? opts.tx : null);
      }
      if (persist) {
        return session.withWriteTx((wtx) => evaluateWithTx(wtx, wtx));
      }
      return session.withReadTx((rtx) => evaluateWithTx(rtx, null));
    }
  };
}
