import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Cron } from "croner";
import { z } from "zod/v4";
import {
  ExecutionKind,
  SourceChannel,
  SystemClock,
  TaskKind,
  TaskStatus,
  ValidationError,
  generateUuidV7,
  type Clock,
  type DbSession,
  type HostOpsShimPort,
  type Logger,
  type WriteTx
} from "../../shared/index.ts";
import {
  EVIDENCE_DISK_CAP_BYTES,
  EVIDENCE_TTL_MS,
  MIN_FREE_DISK_PERCENT,
  fsyncDirSafe,
  type EvidenceStore,
  type HealthTelemetry,
  type StatfsResult,
  type WalWatchdog
} from "../01-runtime-and-storage/index.ts";
import { enforceReconcileDeadlines, type OutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import type { AuditorEvaluatorFn, AuditorService } from "../04-llm-gateway-and-council/index.ts";
import type { QuotaPoolService } from "../05-mcp-hub-and-quota-pool/index.ts";

export const SCHEDULE_JOB_KINDS = [
  "health_probe",
  "wal_checkpoint",
  "evidence_reaper",
  "quota_wakeup_tick",
  "reconcile_deadline_sweep",
  "liveness_heartbeat"
] as const;

export const ScheduleJobKindSchema = z.enum(SCHEDULE_JOB_KINDS);
export type ScheduleJobKind = z.infer<typeof ScheduleJobKindSchema>;

export const ScheduleLastStatusSchema = z.enum(["OK", "ANOMALY", "ERROR"]);
export type ScheduleLastStatus = z.infer<typeof ScheduleLastStatusSchema>;

const SqlBoolSchema = z.union([z.literal(0), z.literal(1)]).transform((v) => v === 1);

export const ScheduleRowSchema = z.object({
  schedule_id: z.string().min(1),
  name: z.string().min(1),
  cron_expr: z.string().min(1),
  job_kind: ScheduleJobKindSchema,
  project_id: z.string().min(1).nullable(),
  target_config_json: z.string(),
  enabled: SqlBoolSchema,
  next_run_at: z.number().int().nonnegative(),
  last_run_at: z.number().int().nonnegative().nullable(),
  last_status: ScheduleLastStatusSchema.nullable(),
  updated_at: z.number().int().nonnegative()
});
export type ScheduleRecord = z.infer<typeof ScheduleRowSchema>;

export type HttpHealthCheckResult = {
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly url?: string;
  readonly error?: string;
};

export type DiskProbeResult = {
  readonly ok: boolean;
  readonly freePercent: number;
  readonly minFreeDiskPercent: number;
  readonly path: string;
  readonly error?: string;
};

export type HostOpsProbeResult = {
  readonly ok: boolean;
  readonly serviceName: string;
  readonly activeState: string | null;
  readonly subState: string | null;
  readonly result: string | null;
  readonly errorLinesFound: readonly string[];
  readonly error?: string;
};

export type CgroupProbeResult = {
  readonly ok: boolean;
  readonly oomDetected: boolean;
  readonly currentOom: number;
  readonly currentOomKill: number;
  readonly oomDelta: number;
  readonly oomKillDelta: number;
  readonly systemdResult: string;
};

export type DeterministicProbeReport = {
  readonly checkedAtMs: number;
  readonly healthy: boolean;
  readonly anomalies: readonly string[];
  readonly http: HttpHealthCheckResult | null;
  readonly disk: DiskProbeResult;
  readonly hostOps: HostOpsProbeResult | null;
  readonly cgroup: CgroupProbeResult | null;
  readonly auditorWoken: boolean;
  readonly auditorTaskId: string | null;
  readonly auditorExecId: string | null;
};

export type CronSchedulerOptions = {
  readonly session: DbSession;
  readonly stateDir: string;
  readonly walWatchdog?: WalWatchdog;
  readonly evidenceStore?: EvidenceStore;
  readonly cgroupTelemetry?: HealthTelemetry;
  readonly quotaPool?: QuotaPoolService;
  readonly onQuotaTaskWoken?: (taskId: string) => Promise<void> | void;
  readonly outbox?: Partial<Pick<OutboxDispatcher, "stageNoticeOutbox">>;
  readonly hostOps?: Pick<HostOpsShimPort, "status" | "readLogs">;
  readonly auditorService?: AuditorService;
  readonly auditorEvaluate?: AuditorEvaluatorFn;
  readonly onProbeAnomaly?: (report: DeterministicProbeReport) => Promise<void> | void;
  readonly httpHealthProbe?: () => Promise<HttpHealthCheckResult>;
  readonly healthUrl?: string;
  readonly probeServiceName?: string;
  readonly probeLogTailLines?: number;
  readonly probeProjectId?: string;
  readonly logAnomalyPattern?: RegExp;
  readonly statfsFn?: (targetPath: string) => StatfsResult;
  readonly minFreeDiskPercent?: number;
  readonly evidenceTtlMs?: number;
  readonly evidenceDiskCapBytes?: number;
  readonly quotaWakeupIntervalMs?: number;
  readonly cronExpressions?: Partial<Record<ScheduleJobKind, string>>;
  readonly isIdle?: () => boolean;
  readonly unrefTimers?: boolean;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

export interface CronScheduler {
  start(): void;
  stop(): void;
  drain(timeoutMs?: number): Promise<void>;
  isRunning(): boolean;
  listSchedules(): ScheduleRecord[];
  runJobNow(jobKind: ScheduleJobKind): Promise<ScheduleLastStatus>;
  triggerProbe(): Promise<DeterministicProbeReport>;
}

const DEFAULT_PROBE_SERVICE = "narin.service";
const DEFAULT_PROBE_LOG_TAIL_LINES = 50;
const DEFAULT_PROBE_PROJECT_ID = "system";
const DEFAULT_HTTP_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_LOG_ANOMALY_PATTERN = /\b(?:FATAL|PANIC|OOM_KILL|oom-kill|UnhandledPromiseRejection|UncaughtException|Segmentation fault)\b/i;

function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const summary = res.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(`${label}: ${summary}`, {
      details: { issues: res.error.issues }
    });
  }
  return res.data;
}

function buildQuotaCronExpr(intervalMs: number): string {
  const seconds = Math.max(1, Math.round(intervalMs / 1000));
  if (seconds < 60) {
    return `*/${seconds} * * * * *`;
  }
  const minutes = Math.max(1, Math.min(59, Math.round(seconds / 60)));
  return `*/${minutes} * * * *`;
}

function computeNextRunMs(cronExpr: string, fromMs: number): number {
  const probe = new Cron(cronExpr, { timezone: "UTC", paused: true });
  try {
    const next = probe.nextRun(new Date(fromMs));
    return next ? next.getTime() : fromMs + 60_000;
  } finally {
    probe.stop();
  }
}

function writeAtomicHeartbeat(stateDir: string, nowMs: number): string {
  fs.mkdirSync(stateDir, { recursive: true });
  const targetPath = path.join(stateDir, "heartbeat_liveness");
  const tempPath = path.join(stateDir, `.heartbeat_liveness.tmp.${process.pid}.${nowMs}`);
  const payload = Buffer.from(`${nowMs}\n`, "utf8");
  const fd = fs.openSync(tempPath, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC, 0o640);
  try {
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written, written);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, targetPath);
  fsyncDirSafe(stateDir);
  return targetPath;
}

function defaultHttpHealthProbe(healthUrl: string): Promise<HttpHealthCheckResult> {
  return new Promise((resolve) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(healthUrl);
    } catch (err) {
      resolve({
        ok: false,
        statusCode: null,
        url: healthUrl,
        error: err instanceof Error ? err.message : String(err)
      });
      return;
    }

    const transport = parsedUrl.protocol === "https:" ? https : http;
    const req = transport.request(
      parsedUrl,
      {
        method: "GET",
        timeout: DEFAULT_HTTP_PROBE_TIMEOUT_MS
      },
      (res) => {
        res.resume();
        const code = res.statusCode ?? null;
        resolve({
          ok: code !== null && code >= 200 && code < 300,
          statusCode: code,
          url: healthUrl
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`HTTP health probe timed out after ${DEFAULT_HTTP_PROBE_TIMEOUT_MS}ms`));
    });

    req.on("error", (err) => {
      resolve({
        ok: false,
        statusCode: null,
        url: healthUrl,
        error: err.message
      });
    });

    req.end();
  });
}

function ensureProbeTaskAndExec(
  tx: WriteTx,
  projectId: string,
  nowMs: number,
  anomalies: readonly string[]
): { readonly taskId: string; readonly execId: string } {
  const existingProj = tx.prepare("SELECT 1 FROM projects WHERE project_id = ?").get(projectId);
  if (existingProj === undefined) {
    tx.prepare(
      `INSERT INTO projects (
         project_id, name, repo_path, default_branch, onboarding_confirmed, status, metadata_json, created_at, updated_at
       ) VALUES (?, ?, NULL, 'main', 1, 'ACTIVE', '{}', ?, ?)`
    ).run(projectId, projectId, nowMs, nowMs);
  }

  const taskId = generateUuidV7(nowMs);
  const execId = generateUuidV7(nowMs);
  const idempotencyKey = `${execId}:1`;

  tx.prepare(
    `INSERT INTO tasks (
       task_id, project_id, agent_id, source_channel, dedup_fingerprint, task_kind,
       status, priority, requested_tier, payload_json, status_reason, created_at, updated_at
     ) VALUES (?, ?, NULL, ?, ?, ?, ?, 10, 'fast', ?, 'PROBE_ANOMALY', ?, ?)`
  ).run(
    taskId,
    projectId,
    SourceChannel.CRON,
    `cron:probe_anomaly:${nowMs}:${taskId}`,
    TaskKind.PROBE_ANOMALY,
    TaskStatus.RUNNING,
    JSON.stringify({ anomalies }),
    nowMs,
    nowMs
  );

  tx.prepare(
    `INSERT INTO executions (
       exec_id, task_id, agent_id, account_id, execution_kind, step, idempotency_key,
       status, started_at
     ) VALUES (?, ?, NULL, NULL, ?, 1, ?, 'RUNNING', ?)`
  ).run(execId, taskId, ExecutionKind.AUDIT_RECOVERY, idempotencyKey, nowMs);

  return { taskId, execId };
}

/**
 * Creates the UTC croner-backed scheduler owning SQLite `schedules`, 0-token health probes,
 * WAL checkpoints, evidence FIFO reaping, heartbeat_liveness writes, quota wakeups, and
 * RECONCILING deadline enforcement.
 */
export function createCronScheduler(options: CronSchedulerOptions): CronScheduler {
  const {
    session,
    stateDir,
    walWatchdog,
    evidenceStore,
    cgroupTelemetry,
    quotaPool,
    outbox,
    hostOps,
    auditorService,
    auditorEvaluate,
    onProbeAnomaly,
    logger
  } = options;

  const clock = options.clock ?? new SystemClock();
  const statfsFn = options.statfsFn ?? ((targetPath: string) => fs.statfsSync(targetPath));
  const minFreeDiskPercent = options.minFreeDiskPercent ?? MIN_FREE_DISK_PERCENT;
  const evidenceTtlMs = options.evidenceTtlMs ?? EVIDENCE_TTL_MS;
  const evidenceDiskCapBytes = options.evidenceDiskCapBytes ?? EVIDENCE_DISK_CAP_BYTES;
  const quotaWakeupIntervalMs = options.quotaWakeupIntervalMs ?? 30_000;
  const probeServiceName = options.probeServiceName ?? DEFAULT_PROBE_SERVICE;
  const probeLogTailLines = options.probeLogTailLines ?? DEFAULT_PROBE_LOG_TAIL_LINES;
  const probeProjectId = options.probeProjectId ?? DEFAULT_PROBE_PROJECT_ID;
  const logAnomalyPattern = options.logAnomalyPattern ?? DEFAULT_LOG_ANOMALY_PATTERN;
  const unrefTimers = options.unrefTimers ?? true;

  if (!Number.isFinite(minFreeDiskPercent) || minFreeDiskPercent <= 0 || minFreeDiskPercent > 90) {
    throw new ValidationError(`Invalid minFreeDiskPercent: ${String(minFreeDiskPercent)}`);
  }
  if (!Number.isFinite(quotaWakeupIntervalMs) || quotaWakeupIntervalMs < 1000) {
    throw new ValidationError(`Invalid quotaWakeupIntervalMs: ${String(quotaWakeupIntervalMs)}`);
  }

  const defaultCronExpressions: Record<ScheduleJobKind, string> = {
    liveness_heartbeat: options.cronExpressions?.liveness_heartbeat ?? "*/10 * * * * *",
    quota_wakeup_tick: options.cronExpressions?.quota_wakeup_tick ?? buildQuotaCronExpr(quotaWakeupIntervalMs),
    reconcile_deadline_sweep: options.cronExpressions?.reconcile_deadline_sweep ?? "*/30 * * * * *",
    wal_checkpoint: options.cronExpressions?.wal_checkpoint ?? "*/5 * * * *",
    evidence_reaper: options.cronExpressions?.evidence_reaper ?? "0 * * * *",
    health_probe: options.cronExpressions?.health_probe ?? "*/5 * * * *"
  };

  // Validate all configured cron expressions eagerly in UTC.
  for (const [kind, expr] of Object.entries(defaultCronExpressions)) {
    try {
      const check = new Cron(expr, { timezone: "UTC", paused: true });
      check.stop();
    } catch (err) {
      throw new ValidationError(
        `Invalid cron expression "${expr}" for job_kind "${kind}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const activeJobs = new Map<string, Cron>();
  const inFlightJobs = new Set<Promise<unknown>>();
  let running = false;

  const ensureDefaultSchedules = (): void => {
    const nowMs = clock.nowMs();
    session.withWriteTx((tx) => {
      for (const jobKind of SCHEDULE_JOB_KINDS) {
        const existing = tx.prepare("SELECT 1 FROM schedules WHERE job_kind = ? LIMIT 1").get(jobKind);
        if (existing !== undefined) {
          continue;
        }
        const cronExpr = defaultCronExpressions[jobKind];
        const nextRunAt = computeNextRunMs(cronExpr, nowMs);
        tx.prepare(
          `INSERT INTO schedules (
             schedule_id, name, cron_expr, job_kind, project_id, target_config_json,
             enabled, next_run_at, last_run_at, last_status, updated_at
           ) VALUES (?, ?, ?, ?, NULL, '{}', 1, ?, NULL, NULL, ?)`
        ).run(generateUuidV7(nowMs), `default:${jobKind}`, cronExpr, jobKind, nextRunAt, nowMs);
      }
    });
  };

  const listSchedules = (): ScheduleRecord[] => {
    return session.withReadTx((tx) =>
      tx
        .prepare("SELECT * FROM schedules ORDER BY next_run_at ASC, schedule_id ASC")
        .all()
        .map((row) => parseOrThrow(ScheduleRowSchema, row, "Invalid schedules row"))
    );
  };

  const updateScheduleResult = (
    jobKind: ScheduleJobKind,
    status: ScheduleLastStatus,
    ranAtMs: number,
    scheduleRow?: ScheduleRecord
  ): void => {
    session.withWriteTx((tx) => {
      if (scheduleRow) {
        const nextRunAt = computeNextRunMs(scheduleRow.cron_expr, ranAtMs);
        tx.prepare(
          `UPDATE schedules
           SET last_run_at = ?, last_status = ?, next_run_at = ?, updated_at = ?
           WHERE schedule_id = ?`
        ).run(ranAtMs, status, nextRunAt, ranAtMs, scheduleRow.schedule_id);
        return;
      }

      const rows = tx
        .prepare("SELECT * FROM schedules WHERE job_kind = ?")
        .all(jobKind)
        .map((row) => parseOrThrow(ScheduleRowSchema, row, "Invalid schedules row"));
      if (rows.length === 0) {
        const cronExpr = defaultCronExpressions[jobKind];
        const nextRunAt = computeNextRunMs(cronExpr, ranAtMs);
        tx.prepare(
          `INSERT INTO schedules (
             schedule_id, name, cron_expr, job_kind, project_id, target_config_json,
             enabled, next_run_at, last_run_at, last_status, updated_at
           ) VALUES (?, ?, ?, ?, NULL, '{}', 1, ?, ?, ?, ?)`
        ).run(generateUuidV7(ranAtMs), `default:${jobKind}`, cronExpr, jobKind, nextRunAt, ranAtMs, status, ranAtMs);
        return;
      }
      for (const row of rows) {
        const nextRunAt = computeNextRunMs(row.cron_expr, ranAtMs);
        tx.prepare(
          `UPDATE schedules
           SET last_run_at = ?, last_status = ?, next_run_at = ?, updated_at = ?
           WHERE schedule_id = ?`
        ).run(ranAtMs, status, nextRunAt, ranAtMs, row.schedule_id);
      }
    });
  };

  const runHealthProbeInternal = async (): Promise<DeterministicProbeReport> => {
    const checkedAtMs = clock.nowMs();
    const anomalies: string[] = [];

    // 1. HTTP /health probe (0 LLM tokens)
    let httpResult: HttpHealthCheckResult | null = null;
    if (options.httpHealthProbe) {
      try {
        httpResult = await options.httpHealthProbe();
      } catch (err) {
        httpResult = {
          ok: false,
          statusCode: null,
          error: err instanceof Error ? err.message : String(err)
        };
      }
      if (!httpResult.ok) {
        anomalies.push(
          `http_health_failed: status=${String(httpResult.statusCode)}${httpResult.error ? ` (${httpResult.error})` : ""}`
        );
      }
    } else if (options.healthUrl) {
      httpResult = await defaultHttpHealthProbe(options.healthUrl);
      if (!httpResult.ok) {
        anomalies.push(
          `http_health_failed: url=${options.healthUrl} status=${String(httpResult.statusCode)}${httpResult.error ? ` (${httpResult.error})` : ""}`
        );
      }
    }

    // 2. statfs disk % probe
    let diskResult: DiskProbeResult;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const stats = statfsFn(stateDir);
      const blocks = Math.max(1, Number(stats.blocks));
      const freePercent = Number(((Number(stats.bavail) / blocks) * 100).toFixed(2));
      const ok = freePercent >= minFreeDiskPercent;
      diskResult = {
        ok,
        freePercent,
        minFreeDiskPercent,
        path: stateDir
      };
      if (!ok) {
        anomalies.push(`disk_space_low: ${freePercent}% < ${minFreeDiskPercent}% at ${stateDir}`);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      diskResult = {
        ok: false,
        freePercent: 0,
        minFreeDiskPercent,
        path: stateDir,
        error: errMsg
      };
      anomalies.push(`disk_statfs_failed: ${errMsg}`);
    }

    // 3. HostOpsShimPort status & logs probe
    let hostOpsResult: HostOpsProbeResult | null = null;
    if (hostOps) {
      try {
        const statusRes = await hostOps.status(probeServiceName);
        const logsRes = await hostOps.readLogs(probeServiceName, probeLogTailLines);
        const matchedLines = logsRes.lines.filter((line) => logAnomalyPattern.test(line));
        const statusHealthy =
          statusRes.exitCode === 0 &&
          statusRes.activeState === "active" &&
          statusRes.result !== "oom-kill";
        const logsHealthy = logsRes.exitCode === 0 && matchedLines.length === 0;
        const ok = statusHealthy && logsHealthy;

        hostOpsResult = {
          ok,
          serviceName: probeServiceName,
          activeState: statusRes.activeState,
          subState: statusRes.subState,
          result: statusRes.result,
          errorLinesFound: matchedLines
        };

        if (!statusHealthy) {
          anomalies.push(
            `host_ops_service_unhealthy: ${probeServiceName} exit=${statusRes.exitCode} active=${statusRes.activeState} result=${statusRes.result}`
          );
        }
        if (logsRes.exitCode !== 0) {
          anomalies.push(`host_ops_logs_failed: ${probeServiceName} exit=${logsRes.exitCode}`);
        } else if (matchedLines.length > 0) {
          anomalies.push(`host_ops_log_anomaly: ${matchedLines.length} matching line(s) in ${probeServiceName}`);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        hostOpsResult = {
          ok: false,
          serviceName: probeServiceName,
          activeState: null,
          subState: null,
          result: null,
          errorLinesFound: [],
          error: errMsg
        };
        anomalies.push(`host_ops_probe_error: ${errMsg}`);
      }
    }

    // 4. cgroup v2 memory.events probe
    let cgroupResult: CgroupProbeResult | null = null;
    if (cgroupTelemetry) {
      const tel = cgroupTelemetry.inspect({ nowMs: checkedAtMs, persist: true });
      cgroupResult = {
        ok: !tel.oomDetected,
        oomDetected: tel.oomDetected,
        currentOom: tel.currentOom,
        currentOomKill: tel.currentOomKill,
        oomDelta: tel.oomDelta,
        oomKillDelta: tel.oomKillDelta,
        systemdResult: tel.systemdResult
      };
      if (tel.oomDetected) {
        anomalies.push(
          `cgroup_oom_detected: oomDelta=${tel.oomDelta} oomKillDelta=${tel.oomKillDelta} result=${tel.systemdResult}`
        );
      }
    }

    const healthy = anomalies.length === 0;
    let auditorWoken = false;
    let auditorTaskId: string | null = null;
    let auditorExecId: string | null = null;

    // Wake 04/AuditorService ONLY on probe failure or anomaly (0 LLM calls when healthy).
    if (!healthy) {
      logger?.warn("Deterministic health probe detected anomaly", {
        checkedAtMs,
        anomalies
      });

      if (auditorService) {
        const created = session.withWriteTx((tx) =>
          ensureProbeTaskAndExec(tx, probeProjectId, checkedAtMs, anomalies)
        );
        auditorTaskId = created.taskId;
        auditorExecId = created.execId;

        try {
          const auditRes = await auditorService.auditExecution({
            taskId: created.taskId,
            execId: created.execId,
            taskKind: TaskKind.PROBE_ANOMALY,
            conflictDetected: false,
            summary: anomalies.join("; "),
            nowMs: checkedAtMs,
            ...(auditorEvaluate ? { evaluate: auditorEvaluate } : {})
          });
          auditorWoken = auditRes.woken;

          if (auditRes.verdict?.severity !== "VETO_BLOCKING") {
            const finishedAt = clock.nowMs();
            session.withWriteTx((tx) => {
              tx.prepare(
                `UPDATE executions
                 SET status = 'COMPLETED', finished_at = COALESCE(finished_at, ?)
                 WHERE exec_id = ? AND status = 'RUNNING'`
              ).run(finishedAt, created.execId);
              tx.prepare(
                `UPDATE tasks
                 SET status = 'COMPLETED',
                     status_reason = ?,
                     completed_at = COALESCE(completed_at, ?),
                     updated_at = ?
                 WHERE task_id = ? AND status = 'RUNNING'`
              ).run(auditRes.verdict?.reason ?? "PROBE_AUDITED", finishedAt, finishedAt, created.taskId);
            });
          }
        } catch (err) {
          const failedAt = clock.nowMs();
          const errMsg = err instanceof Error ? err.message : String(err);
          logger?.warn("AuditorService evaluation failed for health probe anomaly", {
            taskId: created.taskId,
            execId: created.execId,
            error: errMsg
          });
          session.withWriteTx((tx) => {
            tx.prepare(
              `UPDATE executions
               SET status = 'FAILED', error_code = 'AUDITOR_ERROR', error_summary = ?, finished_at = COALESCE(finished_at, ?)
               WHERE exec_id = ? AND status = 'RUNNING'`
            ).run(errMsg.slice(0, 240), failedAt, created.execId);
            tx.prepare(
              `UPDATE tasks
               SET status = 'FAILED',
                   status_reason = 'AUDITOR_ERROR',
                   completed_at = COALESCE(completed_at, ?),
                   updated_at = ?
               WHERE task_id = ? AND status = 'RUNNING'`
            ).run(failedAt, failedAt, created.taskId);
          });
        }
      }
    }

    const report: DeterministicProbeReport = {
      checkedAtMs,
      healthy,
      anomalies,
      http: httpResult,
      disk: diskResult,
      hostOps: hostOpsResult,
      cgroup: cgroupResult,
      auditorWoken,
      auditorTaskId,
      auditorExecId
    };

    if (!healthy && onProbeAnomaly) {
      await onProbeAnomaly(report);
    }

    return report;
  };

  const executeJobInternal = async (
    jobKind: ScheduleJobKind,
    scheduleRow?: ScheduleRecord
  ): Promise<ScheduleLastStatus> => {
    const validKind = parseOrThrow(ScheduleJobKindSchema, jobKind, "Invalid ScheduleJobKind");
    const nowMs = clock.nowMs();

    try {
      let status: ScheduleLastStatus = "OK";

      switch (validKind) {
        case "liveness_heartbeat": {
          writeAtomicHeartbeat(stateDir, nowMs);
          break;
        }
        case "wal_checkpoint": {
          if (walWatchdog) {
            const idle = options.isIdle
              ? options.isIdle()
              : session.withReadTx(
                  (tx) => tx.prepare("SELECT 1 FROM tasks WHERE status = 'RUNNING' LIMIT 1").get() === undefined
                );
            const res = walWatchdog.runMaintenanceTick(idle);
            if (res.criticalAlert) {
              status = "ANOMALY";
            }
          }
          break;
        }
        case "evidence_reaper": {
          if (evidenceStore) {
            const removed = evidenceStore.reapExpired({
              nowMs,
              ttlMs: evidenceTtlMs,
              diskCapBytes: evidenceDiskCapBytes,
              minFreePct: minFreeDiskPercent
            });
            if (removed > 0) {
              logger?.debug("Evidence reaper removed expired/over-cap files", { removed });
            }
          }
          break;
        }
        case "quota_wakeup_tick": {
          if (quotaPool) {
            const wokenTaskId = quotaPool.wakeSingleSleepingTask({ vpsNowMs: nowMs });
            if (wokenTaskId && options.onQuotaTaskWoken) {
              await options.onQuotaTaskWoken(wokenTaskId);
            }
          }
          break;
        }
        case "reconcile_deadline_sweep": {
          const expiredCount = enforceReconcileDeadlines({
            session,
            clock,
            outbox,
            logger
          });
          if (expiredCount > 0) {
            status = "ANOMALY";
          }
          break;
        }
        case "health_probe": {
          const report = await runHealthProbeInternal();
          status = report.healthy ? "OK" : "ANOMALY";
          break;
        }
      }

      updateScheduleResult(validKind, status, clock.nowMs(), scheduleRow);
      return status;
    } catch (err) {
      updateScheduleResult(validKind, "ERROR", clock.nowMs(), scheduleRow);
      logger?.error("Scheduled job failed", {
        jobKind: validKind,
        scheduleId: scheduleRow?.schedule_id,
        error: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
  };

  return {
    start(): void {
      if (running) {
        return;
      }
      ensureDefaultSchedules();
      const rows = listSchedules().filter((row) => row.enabled);

      for (const row of rows) {
        const job = new Cron(
          row.cron_expr,
          {
            timezone: "UTC",
            protect: true,
            unref: unrefTimers
          },
          async () => {
            const p = (async () => {
              try {
                await executeJobInternal(row.job_kind, row);
              } catch {
                // Error already logged and persisted to schedules.last_status = 'ERROR'.
              }
            })();
            inFlightJobs.add(p);
            try {
              await p;
            } finally {
              inFlightJobs.delete(p);
            }
          }
        );
        activeJobs.set(row.schedule_id, job);
      }

      running = true;
      logger?.info("CronScheduler started", {
        timezone: "UTC",
        scheduledCount: activeJobs.size
      });
    },

    stop(): void {
      for (const job of activeJobs.values()) {
        job.stop();
      }
      activeJobs.clear();
      running = false;
      logger?.info("CronScheduler stopped");
    },

    async drain(timeoutMs = 5_000): Promise<void> {
      this.stop();
      if (inFlightJobs.size === 0) {
        return;
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        await Promise.allSettled([...inFlightJobs]);
        return;
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.allSettled([...inFlightJobs]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          })
        ]);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
      }
    },

    isRunning(): boolean {
      return running;
    },

    listSchedules,

    async runJobNow(jobKind: ScheduleJobKind): Promise<ScheduleLastStatus> {
      const p = executeJobInternal(jobKind);
      inFlightJobs.add(p);
      try {
        return await p;
      } finally {
        inFlightJobs.delete(p);
      }
    },

    async triggerProbe(): Promise<DeterministicProbeReport> {
      const report = await runHealthProbeInternal();
      updateScheduleResult("health_probe", report.healthy ? "OK" : "ANOMALY", clock.nowMs());
      return report;
    }
  };
}
