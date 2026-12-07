import fs from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import {
  ExecutionKind,
  ExecutionKindSchema,
  OutboxEffectKind,
  SystemClock,
  TaskKind,
  TaskStatus,
  ValidationError,
  generateUuidV7,
  type Clock,
  type DbSession,
  type Logger,
  type WriteTx
} from "../../shared/index.ts";
import type { HealthTelemetry, OomTelemetrySummary } from "../01-runtime-and-storage/index.ts";
import { stageNoticeOutbox, type OutboxDispatcher } from "./outbox.ts";

export const DEFAULT_RECONCILE_WINDOW_MS = 900_000;

const MidDispatchOutboxRowSchema = z.object({
  outbox_id: z.string().min(1),
  exec_id: z.string().min(1).nullable(),
  task_id: z.string().min(1).nullable(),
  effect_kind: z.string().min(1)
});

const RunningExecRowSchema = z.object({
  exec_id: z.string().min(1),
  task_id: z.string().min(1),
  execution_kind: ExecutionKindSchema,
  task_kind: z.string().min(1),
  idempotency_key: z.string().min(1),
  account_id: z.string().min(1).nullable(),
  recovery_attempts: z.number().int().nonnegative()
});

const OrphanTaskRowSchema = z.object({
  task_id: z.string().min(1),
  task_kind: z.string().min(1),
  recovery_attempts: z.number().int().nonnegative()
});

const ExpiredReconcileTaskRowSchema = z.object({
  task_id: z.string().min(1),
  reconcile_deadline_ms: z.number().int().nonnegative()
});

function parseSafe<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new ValidationError(`${label}: ${res.error.message}`);
  }
  return res.data;
}

export type BootRecoveryOptions = {
  readonly session: DbSession;
  readonly cgroupTelemetry: HealthTelemetry;
  readonly outbox: Pick<OutboxDispatcher, "suppressUnackedNotifications"> &
    Partial<Pick<OutboxDispatcher, "stageNoticeOutbox">>;
  readonly stateDir: string;
  readonly clock?: Clock;
  readonly reconcileWindowMs?: number;
  readonly logger?: Logger;
};

export type BootRecoveryResult = {
  readonly recoveredCount: number;
  readonly midDispatchCount: number;
  readonly inFlightCount: number;
  readonly orphanTaskCount: number;
  readonly quarantinedCount: number;
  readonly queuedAuditCount: number;
  readonly reconcilingCount: number;
  readonly clearedBudgetBucketsCount: number;
  readonly suppressedNotificationsCount: number;
  readonly oomDetected: boolean;
  readonly cleanShutdownPresent: boolean;
  readonly lastHeartbeatMs: number | null;
  readonly telemetry: OomTelemetrySummary;
};

export type EnforceReconcileDeadlinesOptions = {
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly outbox?: Partial<Pick<OutboxDispatcher, "stageNoticeOutbox">>;
  readonly logger?: Logger;
};

export interface BootRecoveryGate {
  run(): BootRecoveryResult;
  enforceReconcileDeadlines(): number;
}

/**
 * Synchronous boot crash recovery gate.
 * Must execute before enabling croner, /mcp, HTTP task routes, /bridge/ws, or Discord.
 * Relies strictly on unprivileged cgroup v2 telemetry (never dmesg).
 */
export function runBootRecoveryGate(options: BootRecoveryOptions): BootRecoveryResult {
  const { session, cgroupTelemetry, outbox, stateDir, logger } = options;
  const clock = options.clock ?? new SystemClock();
  const reconcileWindowMs = options.reconcileWindowMs ?? DEFAULT_RECONCILE_WINDOW_MS;
  if (!Number.isFinite(reconcileWindowMs) || reconcileWindowMs <= 0) {
    throw new ValidationError(`reconcileWindowMs must be > 0, got: ${String(reconcileWindowMs)}`);
  }

  const nowMs = clock.nowMs();
  let midDispatchCount = 0;
  let inFlightCount = 0;
  let orphanTaskCount = 0;
  let quarantinedCount = 0;
  let queuedAuditCount = 0;
  let reconcilingCount = 0;
  let clearedBudgetBucketsCount = 0;
  let suppressedNotificationsCount = 0;
  let telemetry!: OomTelemetrySummary;

  session.withWriteTx((tx: WriteTx) => {
    // 0. Inspect and persist cgroup v2 OOM counters inside the recovery transaction.
    telemetry = cgroupTelemetry.inspect({ nowMs, tx, persist: true });
    const oomDetected = telemetry.oomDetected;

    // 1. Reconcile mid-dispatch (and pre-claim PENDING antigravity_dispatch) outbox rows BEFORE scanning in-flight executions.
    const midDispatchRows = tx
      .prepare(
        `SELECT outbox_id, exec_id, task_id, effect_kind
         FROM outbox_effects
         WHERE external_ack_at IS NULL
           AND (
             status = 'DISPATCHING'
             OR (status = 'PENDING' AND effect_kind = 'antigravity_dispatch')
           )
         ORDER BY created_at ASC`
      )
      .all()
      .map((row) => parseSafe(MidDispatchOutboxRowSchema, row, "Invalid mid-dispatch outbox row"));

    for (const row of midDispatchRows) {
      midDispatchCount++;
      if (
        row.effect_kind === OutboxEffectKind.ANTIGRAVITY_DISPATCH &&
        row.exec_id !== null &&
        row.task_id !== null
      ) {
        tx.prepare(
          `UPDATE executions
           SET status = 'RECONCILING', error_code = 'BOOT_RECONCILE'
           WHERE exec_id = ? AND status = 'RUNNING'`
        ).run(row.exec_id);
        tx.prepare(
          `UPDATE tasks
           SET status = 'RECONCILING',
               reconcile_deadline_ms = CASE WHEN status = 'RECONCILING' AND reconcile_deadline_ms IS NOT NULL THEN reconcile_deadline_ms ELSE ? END,
               status_reason = 'BOOT_REMOTE_RECONCILE',
               updated_at = ?
           WHERE task_id = ? AND status IN ('RUNNING', 'RECONCILING')`
        ).run(nowMs + reconcileWindowMs, nowMs, row.task_id);
        reconcilingCount++;
      } else {
        tx.prepare("UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE outbox_id = ?").run(
          nowMs,
          row.outbox_id
        );
        if (row.exec_id !== null) {
          tx.prepare(
            `UPDATE executions
             SET status = 'CRASHED_UNKNOWN', error_code = 'BOOT_MID_DISPATCH_AMBIGUOUS', finished_at = ?
             WHERE exec_id = ? AND status = 'RUNNING'`
          ).run(nowMs, row.exec_id);
        }
        if (
          row.task_id !== null &&
          (row.exec_id !== null ||
            row.effect_kind === OutboxEffectKind.NARIN_OPS_ACTION ||
            row.effect_kind === OutboxEffectKind.GITHUB_EXTERNAL_PR)
        ) {
          const taskUpdate = tx
            .prepare(
              `UPDATE tasks
               SET status = 'QUARANTINED_MANUAL',
                   status_reason = 'BOOT_MID_DISPATCH_AMBIGUOUS',
                   updated_at = ?
               WHERE task_id = ? AND status IN ('RUNNING', 'RECONCILING')`
            )
            .run(nowMs, row.task_id);
          quarantinedCount += Number(taskUpdate.changes);
        }
      }
    }

    // 1b. Suppress unacknowledged PENDING notification rows BEFORE scanning in-flight executions
    // so RUNNING executions paired with unacked notices are not skipped as zombies.
    suppressedNotificationsCount = outbox.suppressUnackedNotifications(tx);

    // 2. Scan remaining in-flight RUNNING executions (excluding AWAITING_APPROVAL, PENDING, DISPATCHING).
    const inFlightRows = tx
      .prepare(
        `SELECT e.exec_id, e.task_id, e.execution_kind, t.task_kind, e.idempotency_key, e.account_id, t.recovery_attempts
         FROM executions e
         JOIN tasks t ON t.task_id = e.task_id
         WHERE e.status = 'RUNNING'
           AND NOT EXISTS (
             SELECT 1 FROM outbox_effects oe
             WHERE oe.exec_id = e.exec_id
               AND oe.status IN ('AWAITING_APPROVAL', 'PENDING', 'DISPATCHING')
           )
         ORDER BY e.started_at ASC`
      )
      .all()
      .map((row) => parseSafe(RunningExecRowSchema, row, "Invalid in-flight execution row"));

    for (const row of inFlightRows) {
      inFlightCount++;
      if (row.execution_kind === ExecutionKind.REMOTE_ANTIGRAVITY) {
        tx.prepare(
          `UPDATE executions
           SET status = 'RECONCILING', error_code = 'BOOT_RECONCILE'
           WHERE exec_id = ?`
        ).run(row.exec_id);
        tx.prepare(
          `UPDATE tasks
           SET status = 'RECONCILING',
               reconcile_deadline_ms = CASE WHEN status = 'RECONCILING' AND reconcile_deadline_ms IS NOT NULL THEN reconcile_deadline_ms ELSE ? END,
               status_reason = 'BOOT_REMOTE_RECONCILE',
               updated_at = ?
           WHERE task_id = ? AND status IN ('RUNNING', 'RECONCILING')`
        ).run(nowMs + reconcileWindowMs, nowMs, row.task_id);
        reconcilingCount++;
      } else {
        const latestTask = tx
          .prepare("SELECT recovery_attempts FROM tasks WHERE task_id = ?")
          .get(row.task_id) as { readonly recovery_attempts?: unknown } | undefined;
        const currentAttempts =
          typeof latestTask?.recovery_attempts === "number"
            ? latestTask.recovery_attempts
            : row.recovery_attempts;
        const nextAttempts = currentAttempts + 1;
        const execErrorCode = oomDetected ? "BOOT_OOM_KILL" : "BOOT_UNCLEAN_EXIT";
        tx.prepare(
          `UPDATE executions
           SET status = 'CRASHED_UNKNOWN', error_code = ?, finished_at = ?
           WHERE exec_id = ?`
        ).run(execErrorCode, nowMs, row.exec_id);

        const isAuditRecovery =
          row.execution_kind === ExecutionKind.AUDIT_RECOVERY || row.task_kind === TaskKind.AUDIT_RECOVERY;
        if (isAuditRecovery || nextAttempts > 1) {
          const reason = isAuditRecovery ? "AUDIT_RECOVERY_CRASH_QUARANTINE" : "REPEAT_CRASH_QUARANTINE";
          tx.prepare(
            `UPDATE tasks
             SET status = 'QUARANTINED_MANUAL',
                 recovery_attempts = ?,
                 status_reason = ?,
                 updated_at = ?
             WHERE task_id = ?`
          ).run(nextAttempts, reason, nowMs, row.task_id);
          quarantinedCount++;
        } else {
          tx.prepare(
            `UPDATE tasks
             SET status = 'CRASHED_UNKNOWN',
                 recovery_attempts = ?,
                 status_reason = 'BOOT_LOCAL_CRASH',
                 updated_at = ?
             WHERE task_id = ?`
          ).run(nextAttempts, nowMs, row.task_id);

          tx.prepare(
            `INSERT INTO tasks (
               task_id, project_id, parent_task_id, source_channel, dedup_fingerprint,
               task_kind, status, priority, requested_tier, tainted_context, payload_json,
               created_at, updated_at
             )
             SELECT
               ?, project_id, task_id, 'recovery', 'audit_recovery:' || task_id,
               'audit_recovery', 'QUEUED', 10, 'medium', tainted_context,
               json_object('crashed_exec_id', ?, 'crashed_task_id', task_id), ?, ?
             FROM tasks
             WHERE task_id = ?`
          ).run(`audit_${row.exec_id}`, row.exec_id, nowMs, nowMs, row.task_id);
          queuedAuditCount++;
        }
      }
    }

    // 3. Catch orphaned RUNNING tasks lacking active RUNNING or RECONCILING executions.
    const orphanTasks = tx
      .prepare(
        `SELECT task_id, task_kind, recovery_attempts
         FROM tasks
         WHERE status = 'RUNNING'
           AND NOT EXISTS (
             SELECT 1 FROM executions e
             WHERE e.task_id = tasks.task_id AND e.status IN ('RUNNING', 'RECONCILING')
           )`
      )
      .all()
      .map((row) => parseSafe(OrphanTaskRowSchema, row, "Invalid orphan RUNNING task row"));

    for (const orphan of orphanTasks) {
      orphanTaskCount++;
      const isAuditOrphan = orphan.task_kind === TaskKind.AUDIT_RECOVERY;
      const nextStatus =
        isAuditOrphan || orphan.recovery_attempts >= 1 ? TaskStatus.QUARANTINED_MANUAL : TaskStatus.CRASHED_UNKNOWN;
      if (nextStatus === TaskStatus.QUARANTINED_MANUAL) {
        quarantinedCount++;
      }
      const statusReason = isAuditOrphan ? "AUDIT_RECOVERY_CRASH_QUARANTINE" : "BOOT_ORPHAN_RUNNING_TASK";
      tx.prepare(
        `UPDATE tasks
         SET status = ?,
             recovery_attempts = recovery_attempts + 1,
             status_reason = ?,
             updated_at = ?
         WHERE task_id = ?`
      ).run(nextStatus, statusReason, nowMs, orphan.task_id);

      if (nextStatus === TaskStatus.CRASHED_UNKNOWN) {
        const auditTaskId = `audit_orphan_${orphan.task_id}_${nowMs}`;
        tx.prepare(
          `INSERT INTO tasks (
             task_id, project_id, parent_task_id, source_channel, dedup_fingerprint,
             task_kind, status, priority, requested_tier, tainted_context, payload_json,
             created_at, updated_at
           )
           SELECT
             ?, project_id, task_id, 'recovery', 'audit_recovery:' || task_id,
             'audit_recovery', 'QUEUED', 10, 'medium', tainted_context,
             json_object('orphan_task_id', task_id, 'crashed_task_id', task_id), ?, ?
           FROM tasks
           WHERE task_id = ?`
        ).run(auditTaskId, nowMs, nowMs, orphan.task_id);
        queuedAuditCount++;
      }
    }

    // 4. Clear leaked pre-call token reservations and prune stale budget_reconciled keys.
    const budgetRes = tx
      .prepare("UPDATE budget_buckets SET reserved_tokens = 0, updated_at = ? WHERE reserved_tokens > 0")
      .run(nowMs);
    clearedBudgetBucketsCount = Number(budgetRes.changes);
    tx.prepare("DELETE FROM daemon_meta WHERE meta_key LIKE 'budget_reconciled:%' AND updated_at < ?").run(
      nowMs - 2 * 3_600_000
    );
  });

  // 5. After commit: unlink CLEAN_SHUTDOWN if present, refresh heartbeat_liveness, and log summary.
  fs.mkdirSync(stateDir, { recursive: true });
  const cleanMarker = path.join(stateDir, "CLEAN_SHUTDOWN");
  if (fs.existsSync(cleanMarker)) {
    fs.unlinkSync(cleanMarker);
  }
  fs.writeFileSync(path.join(stateDir, "heartbeat_liveness"), String(nowMs), "utf8");

  const recoveredCount = midDispatchCount + inFlightCount + orphanTaskCount;
  const result: BootRecoveryResult = {
    recoveredCount,
    midDispatchCount,
    inFlightCount,
    orphanTaskCount,
    quarantinedCount,
    queuedAuditCount,
    reconcilingCount,
    clearedBudgetBucketsCount,
    suppressedNotificationsCount,
    oomDetected: telemetry.oomDetected,
    cleanShutdownPresent: telemetry.cleanShutdownPresent,
    lastHeartbeatMs: telemetry.lastHeartbeatMs,
    telemetry
  };

  const logMeta: Record<string, unknown> = {
    recoveredCount,
    midDispatchCount,
    inFlightCount,
    orphanTaskCount,
    quarantinedCount,
    queuedAuditCount,
    reconcilingCount,
    clearedBudgetBucketsCount,
    suppressedNotificationsCount,
    oomDetected: telemetry.oomDetected,
    cleanShutdownPresent: telemetry.cleanShutdownPresent,
    lastHeartbeatMs: telemetry.lastHeartbeatMs,
    systemdResult: telemetry.systemdResult
  };

  if (telemetry.oomDetected) {
    logger?.warn("Boot recovery completed with prior OOM detection", logMeta);
  } else if (
    recoveredCount > 0 ||
    clearedBudgetBucketsCount > 0 ||
    suppressedNotificationsCount > 0 ||
    !telemetry.cleanShutdownPresent
  ) {
    logger?.warn("Boot recovery completed after unclean shutdown or interrupted state", logMeta);
  } else {
    logger?.info("Boot recovery completed cleanly after CLEAN_SHUTDOWN", logMeta);
  }

  return result;
}

/**
 * Transitions RECONCILING tasks past reconcile_deadline_ms unconditionally to QUARANTINED_MANUAL,
 * marks linked RECONCILING executions and PENDING/DISPATCHING antigravity_dispatch outbox rows FAILED,
 * and stages a CRITICAL notice. Never auto-retries on another account.
 */
export function enforceReconcileDeadlines(options: EnforceReconcileDeadlinesOptions): number {
  const { session, outbox, logger } = options;
  const clock = options.clock ?? new SystemClock();
  const nowMs = clock.nowMs();

  const expiredTaskIds = session.withWriteTx((tx: WriteTx): string[] => {
    const expired = tx
      .prepare(
        `SELECT task_id, reconcile_deadline_ms
         FROM tasks
         WHERE status = 'RECONCILING'
           AND reconcile_deadline_ms IS NOT NULL
           AND reconcile_deadline_ms <= ?
         ORDER BY reconcile_deadline_ms ASC`
      )
      .all(nowMs)
      .map((row) => parseSafe(ExpiredReconcileTaskRowSchema, row, "Invalid expired reconcile task row"));

    for (const row of expired) {
      tx.prepare(
        `UPDATE executions
         SET status = 'FAILED', error_code = 'RECONCILE_DEADLINE_EXPIRED', finished_at = ?
         WHERE task_id = ? AND status = 'RECONCILING'`
      ).run(nowMs, row.task_id);

      tx.prepare(
        `UPDATE outbox_effects
         SET status = 'FAILED', updated_at = ?
         WHERE task_id = ?
           AND effect_kind = 'antigravity_dispatch'
           AND status IN ('PENDING', 'DISPATCHING')`
      ).run(nowMs, row.task_id);

      tx.prepare(
        `UPDATE tasks
         SET status = 'QUARANTINED_MANUAL',
             status_reason = 'RECONCILE_DEADLINE_EXPIRED',
             updated_at = ?
         WHERE task_id = ? AND status = 'RECONCILING'`
      ).run(nowMs, row.task_id);

      const noticeInput = {
        outboxId: generateUuidV7(nowMs),
        taskId: row.task_id,
        execId: null,
        idempotencyKey: `reconcile_expired:${row.task_id}:${nowMs}`,
        effectKind: OutboxEffectKind.DISCORD_NOTICE,
        targetChannel: "discord:ops",
        payload: {
          severity: "CRITICAL" as const,
          title: "Remote reconcile deadline expired",
          body: `Task ${row.task_id} exceeded reconcile_deadline_ms (${row.reconcile_deadline_ms}) and was quarantined to QUARANTINED_MANUAL without cross-account retry.`,
          task_id: row.task_id,
          reconcile_deadline_ms: row.reconcile_deadline_ms
        },
        nowMs
      };

      if (outbox?.stageNoticeOutbox) {
        outbox.stageNoticeOutbox(noticeInput, tx);
      } else {
        stageNoticeOutbox(tx, noticeInput);
      }
    }

    return expired.map((row) => row.task_id);
  });

  if (expiredTaskIds.length > 0) {
    logger?.critical("Expired RECONCILING tasks quarantined to QUARANTINED_MANUAL", {
      count: expiredTaskIds.length,
      taskIds: expiredTaskIds
    });
  }

  return expiredTaskIds.length;
}

/**
 * Creates a reusable BootRecoveryGate facade bound to its runtime dependencies.
 */
export function createBootRecoveryGate(options: BootRecoveryOptions): BootRecoveryGate {
  return {
    run(): BootRecoveryResult {
      return runBootRecoveryGate(options);
    },
    enforceReconcileDeadlines(): number {
      return enforceReconcileDeadlines({
        session: options.session,
        clock: options.clock,
        outbox: options.outbox,
        logger: options.logger
      });
    }
  };
}
