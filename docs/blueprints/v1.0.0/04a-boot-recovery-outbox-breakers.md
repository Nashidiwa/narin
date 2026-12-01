# Blueprint 04a — Boot Crash Recovery Gate, Transactional Outbox & Circuit Breakers

> **Provenance:** Split from legacy `Blueprint 04` (§1, §2, §6) into `v1.0.0` baseline ([`./README.md`](./README.md)), amended additively per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/02-guardrails-and-recovery.md`](../../roadmap/v1.0.0/02-guardrails-and-recovery.md), [`../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), and [`./01-database-schema.md`](./01-database-schema.md). Exports shared helpers `stageExecutionAndOutbox` and `recordOutboxAck` referenced by [`./04d-taint-and-prod-deploy.md`](./04d-taint-and-prod-deploy.md) and [`./04e-github-external-pr-gate.md`](./04e-github-external-pr-gate.md).

---

## 1. Canonical Task Lifecycle & Synchronous Boot Crash Recovery Gate

Every row in `tasks` occupies one of the **9 canonical states**: `QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED`. `WARN_DEGRADED` is strictly an Auditor verdict severity in `executions.verdict_severity` / `council_debates.resolution` / `memory_files.verdict_severity`, never a task state.

Boot recovery executes **synchronously** before enabling `croner`, `/mcp`, HTTP task routes, `/bridge/ws`, or Discord. OOM inspection reads cgroup v2 `memory.events` (`oom`, `oom_kill`), `systemd` `Result=oom-kill`, `/var/lib/narin/CLEAN_SHUTDOWN`, and `/var/lib/narin/heartbeat_liveness`; invoking `dmesg` is banned (`EPERM` under `ProtectKernelLogs=yes`).

```ts
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const TaskStatus = {
  QUEUED: "QUEUED",
  RUNNING: "RUNNING",
  SLEEPING_QUOTA: "SLEEPING_QUOTA",
  RECONCILING: "RECONCILING",
  CRASHED_UNKNOWN: "CRASHED_UNKNOWN",
  QUARANTINED_MANUAL: "QUARANTINED_MANUAL",
  VETO_BLOCKING: "VETO_BLOCKING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED"
} as const;

export type TaskStatusValue = (typeof TaskStatus)[keyof typeof TaskStatus];

export type OomTelemetrySummary = {
  readonly cleanShutdownPresent: boolean;
  readonly lastHeartbeatMs: number | null;
  readonly oomDelta: number;
  readonly oomKillDelta: number;
  readonly systemdResult: string;
};

export type RunningExecRow = {
  readonly exec_id: string;
  readonly task_id: string;
  readonly execution_kind: "local_turn" | "local_script" | "remote_antigravity" | "audit_recovery";
  readonly idempotency_key: string;
  readonly account_id: string | null;
  readonly recovery_attempts: number;
};

export function readUnprivilegedOomTelemetry(
  db: DatabaseSync,
  stateDir: string,
  cgroupEventsPath: string,
  systemdResult: string,
  nowMs: number
): OomTelemetrySummary {
  const cleanShutdownPresent = fs.existsSync(path.join(stateDir, "CLEAN_SHUTDOWN"));
  const heartbeatFile = path.join(stateDir, "heartbeat_liveness");
  const lastHeartbeatMs = fs.existsSync(heartbeatFile) ? Number(fs.readFileSync(heartbeatFile, "utf8").trim()) || null : null;

  let currentOom = 0;
  let currentOomKill = 0;
  if (fs.existsSync(cgroupEventsPath)) {
    for (const line of fs.readFileSync(cgroupEventsPath, "utf8").split("\n")) {
      if (line.startsWith("oom ")) currentOom = Number(line.slice(4).trim()) || 0;
      if (line.startsWith("oom_kill ")) currentOomKill = Number(line.slice(9).trim()) || 0;
    }
  }
  const getMeta = (k: string) => Number((db.prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = ?").get(k) as { meta_value: string } | undefined)?.meta_value ?? 0) || 0;
  const setMeta = db.prepare("INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at = excluded.updated_at");
  const prevOom = getMeta("cgroup_oom_total");
  const prevKill = getMeta("cgroup_oom_kill_total");
  setMeta.run("cgroup_oom_total", String(currentOom), nowMs);
  setMeta.run("cgroup_oom_kill_total", String(currentOomKill), nowMs);
  return {
    cleanShutdownPresent,
    lastHeartbeatMs,
    oomDelta: currentOom >= prevOom ? currentOom - prevOom : currentOom,
    oomKillDelta: currentOomKill >= prevKill ? currentOomKill - prevKill : currentOomKill,
    systemdResult
  };
}

export function runBootRecoveryGate(
  db: DatabaseSync,
  stateDir: string,
  cgroupEventsPath: string,
  systemdResult: string,
  nowMs: number,
  reconcileWindowMs: number
): { readonly recoveredCount: number; readonly oomDetected: boolean } {
  let recoveredCount = 0;
  let oomDetected = false;

  db.exec("BEGIN IMMEDIATE");
  try {
    // Telemetry commits atomically inside the same recovery tx so rollbacks never lose OOM deltas.
    const telemetry = readUnprivilegedOomTelemetry(db, stateDir, cgroupEventsPath, systemdResult, nowMs);
    oomDetected = telemetry.oomKillDelta > 0 || telemetry.oomDelta > 0 || telemetry.systemdResult === "oom-kill";

    // 1. Reconcile mid-dispatch outbox rows BEFORE scanning inFlight executions.
    const midDispatch = db.prepare(
      "SELECT outbox_id, exec_id, task_id, effect_kind FROM outbox_effects WHERE status = 'DISPATCHING' AND external_ack_at IS NULL"
    ).all() as Array<{ outbox_id: string; exec_id: string | null; task_id: string | null; effect_kind: string }>;

    for (const row of midDispatch) {
      recoveredCount++;
      if (row.effect_kind === "antigravity_dispatch" && row.exec_id && row.task_id) {
        db.prepare("UPDATE executions SET status = 'RECONCILING', error_code = 'BOOT_RECONCILE' WHERE exec_id = ? AND status = 'RUNNING'").run(row.exec_id);
        db.prepare("UPDATE tasks SET status = 'RECONCILING', reconcile_deadline_ms = ?, status_reason = 'BOOT_REMOTE_RECONCILE', updated_at = ? WHERE task_id = ?").run(nowMs + reconcileWindowMs, nowMs, row.task_id);
      } else {
        db.prepare("UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE outbox_id = ?").run(nowMs, row.outbox_id);
        if (row.exec_id) db.prepare("UPDATE executions SET status = 'CRASHED_UNKNOWN', error_code = 'BOOT_MID_DISPATCH_AMBIGUOUS', finished_at = ? WHERE exec_id = ? AND status = 'RUNNING'").run(nowMs, row.exec_id);
        if (row.task_id) db.prepare("UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'BOOT_MID_DISPATCH_AMBIGUOUS', updated_at = ? WHERE task_id = ?").run(nowMs, row.task_id);
      }
    }

    // 2. Scan remaining in-flight executions (excluding AWAITING_APPROVAL, REJECTED, PENDING, DISPATCHING outbox rows).
    const inFlight = db.prepare(
      "SELECT e.exec_id, e.task_id, e.execution_kind, e.idempotency_key, e.account_id, t.recovery_attempts " +
      "FROM executions e JOIN tasks t ON t.task_id = e.task_id WHERE e.status = 'RUNNING' " +
      "AND NOT EXISTS (SELECT 1 FROM outbox_effects oe WHERE oe.exec_id = e.exec_id AND oe.status IN ('AWAITING_APPROVAL', 'REJECTED', 'PENDING', 'DISPATCHING')) " +
      "ORDER BY e.started_at ASC"
    ).all() as RunningExecRow[];

    for (const row of inFlight) {
      recoveredCount++;
      if (row.execution_kind === "remote_antigravity") {
        db.prepare("UPDATE executions SET status = 'RECONCILING', error_code = 'BOOT_RECONCILE' WHERE exec_id = ?").run(row.exec_id);
        db.prepare("UPDATE tasks SET status = 'RECONCILING', reconcile_deadline_ms = ?, status_reason = 'BOOT_REMOTE_RECONCILE', updated_at = ? WHERE task_id = ?").run(nowMs + reconcileWindowMs, nowMs, row.task_id);
      } else {
        const nextAttempts = row.recovery_attempts + 1;
        db.prepare("UPDATE executions SET status = 'CRASHED_UNKNOWN', error_code = ?, finished_at = ? WHERE exec_id = ?").run(oomDetected ? "BOOT_OOM_KILL" : "BOOT_UNCLEAN_EXIT", nowMs, row.exec_id);
        if (row.execution_kind === "audit_recovery" || nextAttempts > 1) {
          const reason = row.execution_kind === "audit_recovery" ? "AUDIT_RECOVERY_CRASH_QUARANTINE" : "REPEAT_CRASH_QUARANTINE";
          db.prepare("UPDATE tasks SET status = 'QUARANTINED_MANUAL', recovery_attempts = ?, status_reason = ?, updated_at = ? WHERE task_id = ?").run(nextAttempts, reason, nowMs, row.task_id);
        } else {
          db.prepare("UPDATE tasks SET status = 'CRASHED_UNKNOWN', recovery_attempts = ?, status_reason = 'BOOT_LOCAL_CRASH', updated_at = ? WHERE task_id = ?").run(nextAttempts, nowMs, row.task_id);
          db.prepare(
            "INSERT INTO tasks (task_id, project_id, parent_task_id, source_channel, dedup_fingerprint, task_kind, status, priority, requested_tier, tainted_context, payload_json, created_at, updated_at) " +
            "SELECT ?, project_id, task_id, 'recovery', 'audit_recovery:' || task_id, 'audit_recovery', 'QUEUED', 10, 'medium', tainted_context, json_object('crashed_exec_id', ?, 'crashed_task_id', task_id), ?, ? FROM tasks WHERE task_id = ?"
          ).run(`audit_${row.exec_id}`, row.exec_id, nowMs, nowMs, row.task_id);
        }
      }
    }

    // 3. Catch orphaned RUNNING tasks lacking active executions.
    db.prepare(
      "UPDATE tasks SET status = CASE WHEN recovery_attempts >= 1 THEN 'QUARANTINED_MANUAL' ELSE 'CRASHED_UNKNOWN' END, " +
      "recovery_attempts = recovery_attempts + 1, status_reason = 'BOOT_ORPHAN_RUNNING_TASK', updated_at = ? " +
      "WHERE status = 'RUNNING' AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.task_id = tasks.task_id AND e.status IN ('RUNNING', 'RECONCILING'))"
    ).run(nowMs);

    db.prepare("UPDATE budget_buckets SET reserved_tokens = 0, updated_at = ? WHERE reserved_tokens > 0").run(nowMs);
    db.prepare(
      "UPDATE outbox_effects SET status = 'RECOVERED_SUPPRESSED', updated_at = ? WHERE status = 'PENDING' AND external_ack_at IS NULL AND effect_kind IN ('discord_notice', 'http_callback')"
    ).run(nowMs);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const cleanMarker = path.join(stateDir, "CLEAN_SHUTDOWN");
  if (fs.existsSync(cleanMarker)) fs.unlinkSync(cleanMarker);
  fs.writeFileSync(path.join(stateDir, "heartbeat_liveness"), String(nowMs), "utf8");
  return { recoveredCount, oomDetected };
}

export function enforceReconcileDeadlines(db: DatabaseSync, nowMs: number): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const expired = db.prepare(
      "SELECT task_id FROM tasks WHERE status = 'RECONCILING' AND reconcile_deadline_ms IS NOT NULL AND reconcile_deadline_ms <= ?"
    ).all(nowMs) as Array<{ task_id: string }>;

    for (const row of expired) {
      db.prepare("UPDATE executions SET status = 'FAILED', error_code = 'RECONCILE_DEADLINE_EXPIRED', finished_at = ? WHERE task_id = ? AND status = 'RECONCILING'").run(nowMs, row.task_id);
      db.prepare("UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE task_id = ? AND effect_kind = 'antigravity_dispatch' AND status IN ('PENDING', 'DISPATCHING')").run(nowMs, row.task_id);
      db.prepare("UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'RECONCILE_DEADLINE_EXPIRED', updated_at = ? WHERE task_id = ?").run(nowMs, row.task_id);
    }
    db.exec("COMMIT");
    return expired.length;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```

---

## 2. Write-Ahead Execution Journal & Transactional Outbox

Every external side effect (`discord_notice`, `http_callback`, `antigravity_dispatch`, `narin_ops_action`, `github_external_pr`) persists `outbox_effects` inside `BEGIN IMMEDIATE` before network/IPC I/O. Daemon-level notices use `stageNoticeOutbox` (nullable `execId`/`taskId`, never overwriting `tasks.status`). Production code composes via `DbSession.withWriteTx()` (`SAVEPOINT` re-entrancy) rather than raw nested `BEGIN IMMEDIATE`, and `completeTask: true` requires prior Evidence Gate verification (`04b`).

```ts
import type { DatabaseSync } from "node:sqlite";

export type OutboxEffectKind = "discord_notice" | "http_callback" | "antigravity_dispatch" | "narin_ops_action" | "github_external_pr";

export function stageNoticeOutbox(
  db: DatabaseSync,
  input: { readonly outboxId: string; readonly taskId: string | null; readonly execId: string | null; readonly idempotencyKey: string; readonly effectKind: "discord_notice" | "http_callback"; readonly targetChannel: string; readonly payloadJson: string; readonly nowMs: number }
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT INTO outbox_effects (outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, external_ack_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, 1, ?, ?, ?, ?, 'PENDING', NULL, ?, ?)"
    ).run(input.outboxId, input.execId, input.taskId, input.idempotencyKey, input.effectKind, input.targetChannel, input.payloadJson, input.nowMs, input.nowMs);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function stageExecutionAndOutbox(
  db: DatabaseSync,
  input: {
    readonly execId: string;
    readonly outboxId: string;
    readonly taskId: string;
    readonly agentId: string | null;
    readonly accountId: string | null;
    readonly executionKind: "local_turn" | "local_script" | "remote_antigravity" | "audit_recovery";
    readonly step: number;
    readonly effectKind: OutboxEffectKind;
    readonly targetChannel: string;
    readonly payloadJson: string;
    readonly status?: "AWAITING_APPROVAL" | "PENDING";
    readonly nowMs: number;
  }
): { readonly idempotencyKey: string } {
  const idempotencyKey = `${input.execId}:${input.step}`;
  const initialStatus = input.status ?? "PENDING";
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT INTO executions (exec_id, task_id, agent_id, account_id, execution_kind, step, idempotency_key, status, started_at, finished_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, NULL)"
    ).run(
      input.execId,
      input.taskId,
      input.agentId,
      input.accountId,
      input.executionKind,
      input.step,
      idempotencyKey,
      input.nowMs
    );

    db.prepare(
      "INSERT INTO outbox_effects (outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, external_ack_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)"
    ).run(input.outboxId, input.execId, input.taskId, input.step, idempotencyKey, input.effectKind, input.targetChannel, input.payloadJson, initialStatus, input.nowMs, input.nowMs);

    db.prepare("UPDATE tasks SET status = 'RUNNING', updated_at = ? WHERE task_id = ?").run(input.nowMs, input.taskId);
    db.exec("COMMIT");
    return { idempotencyKey };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function claimPendingOutbox(
  db: DatabaseSync,
  outboxId: string,
  expectedKind: OutboxEffectKind,
  nowMs: number
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    const res = db.prepare(
      "UPDATE outbox_effects SET status = 'DISPATCHING', updated_at = ? " +
      "WHERE outbox_id = ? AND status = 'PENDING' AND external_ack_at IS NULL AND effect_kind = ?"
    ).run(nowMs, outboxId, expectedKind);
    db.exec("COMMIT");
    return Number(res.changes) === 1;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function recordOutboxAck(
  db: DatabaseSync,
  idempotencyKey: string,
  remoteRef: string,
  nowMs: number,
  opts: { readonly completeExecution?: boolean; readonly completeTask?: boolean } = {}
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const outbox = db.prepare(
      "SELECT exec_id, task_id FROM outbox_effects WHERE idempotency_key = ? AND external_ack_at IS NULL AND status IN ('PENDING', 'DISPATCHING')"
    ).get(idempotencyKey) as { exec_id: string; task_id: string } | undefined;

    db.prepare(
      "UPDATE outbox_effects SET status = 'ACKED', external_ack_at = ?, remote_ref = ?, updated_at = ? " +
      "WHERE idempotency_key = ? AND external_ack_at IS NULL AND status IN ('PENDING', 'DISPATCHING')"
    ).run(nowMs, remoteRef, nowMs, idempotencyKey);

    if (outbox && opts.completeExecution) {
      db.prepare(
        "UPDATE executions SET status = 'COMPLETED', finished_at = COALESCE(finished_at, ?) " +
        "WHERE exec_id = ? AND status = 'RUNNING'"
      ).run(nowMs, outbox.exec_id);
    }
    if (outbox?.task_id && opts.completeTask) {
      db.prepare(
        "UPDATE tasks SET status = 'COMPLETED', completed_at = COALESCE(completed_at, ?), updated_at = ? " +
        "WHERE task_id = ? AND status = 'RUNNING'"
      ).run(nowMs, nowMs, outbox.task_id);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function listUnackedRemoteOutbox(db: DatabaseSync): Array<{
  readonly outbox_id: string;
  readonly task_id: string;
  readonly idempotency_key: string;
  readonly payload_json: string;
}> {
  return db.prepare(
    "SELECT oe.outbox_id, oe.task_id, oe.idempotency_key, oe.payload_json FROM outbox_effects oe " +
    "JOIN tasks t ON t.task_id = oe.task_id " +
    "WHERE oe.status = 'PENDING' AND oe.external_ack_at IS NULL AND oe.effect_kind = 'antigravity_dispatch' " +
    "AND t.status IN ('RUNNING', 'RECONCILING') ORDER BY oe.created_at ASC"
  ).all() as Array<{
    readonly outbox_id: string;
    readonly task_id: string;
    readonly idempotency_key: string;
    readonly payload_json: string;
  }>;
}
```

---

## 3. Hierarchical Loop Breaker & Pre-Call Budget Breaker (`02-guardrails-and-recovery`)

> **Internal Quota Exemption (`ADR-0028`):** `checkAndRecordLoopBreaker` gates external ingress and boot recovery wakes only; internal `QUOTA_ROTATE_NEXT_ACCOUNT` and `QUOTA_SINGLE_SLOT_WAKEUP` re-dispatches (`04c`) bypass all three scopes (`task`, `fingerprint`, `global`).

```ts
import type { DatabaseSync } from "node:sqlite";

export function checkAndRecordLoopBreaker(
  db: DatabaseSync,
  input: {
    readonly taskId: string | null;
    readonly projectId: string;
    readonly sourceChannel: "cli" | "discord" | "http" | "cron" | "mcp" | "recovery";
    readonly dedupFingerprint: string;
    readonly priority?: number;
    readonly limits?: { readonly taskMax: number; readonly taskMs: number; readonly fpMax: number; readonly fpMs: number; readonly globalMax: number };
    readonly nowMs: number;
  }
): { readonly allowed: boolean; readonly trippedScope: "task" | "fingerprint" | "global" | null } {
  const lim = input.limits ?? { taskMax: 5, taskMs: 600_000, fpMax: 5, fpMs: 900_000, globalMax: 20 };
  const windows = [
    ...(input.taskId ? [{ key: `task:${input.taskId}`, scope: "task" as const, durationMs: lim.taskMs, limit: lim.taskMax }] : []),
    { key: `fp:${input.sourceChannel}:${input.dedupFingerprint}:${input.projectId}`, scope: "fingerprint" as const, durationMs: lim.fpMs, limit: lim.fpMax },
    { key: "global:daemon", scope: "global" as const, durationMs: 60_000, limit: lim.globalMax }
  ];

  db.exec("BEGIN IMMEDIATE");
  try {
    const updates = windows.map((w) => {
      const existing = db.prepare("SELECT window_start_ms, wake_count FROM loop_breaker_windows WHERE window_key = ?").get(w.key) as { window_start_ms: number; wake_count: number } | undefined;
      const expired = !existing || input.nowMs - existing.window_start_ms >= w.durationMs;
      const nextCount = expired ? 1 : existing.wake_count + 1;
      const windowStart = expired ? input.nowMs : existing.window_start_ms;
      const exemptP0 = w.scope === "global" && input.priority === 0;
      return { w, windowStart, nextCount, tripped: !exemptP0 && nextCount > w.limit };
    });

    const trippedItem = updates.find((u) => u.tripped);
    // Do not increment global:daemon when task or fingerprint already rejected the wake (anti-self-DoS).
    const toPersist = trippedItem ? updates.filter((u) => u.w.scope !== "global" || trippedItem.w.scope === "global") : updates;
    const upsertStmt = db.prepare(
      "INSERT INTO loop_breaker_windows (window_key, scope_type, source_channel, dedup_fingerprint, project_id, task_id, window_start_ms, window_duration_ms, wake_count, tripped_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(window_key) DO UPDATE SET " +
      "window_start_ms = excluded.window_start_ms, wake_count = excluded.wake_count, tripped_at = excluded.tripped_at, updated_at = excluded.updated_at"
    );

    for (const u of toPersist) {
      upsertStmt.run(
        u.w.key, u.w.scope,
        u.w.scope === "fingerprint" ? input.sourceChannel : null,
        u.w.scope === "fingerprint" ? input.dedupFingerprint : null,
        u.w.scope === "global" ? null : input.projectId,
        u.w.scope === "task" ? input.taskId : null,
        u.windowStart, u.w.durationMs, u.nextCount, u.tripped ? input.nowMs : null, input.nowMs
      );
    }

    if (trippedItem && input.taskId && (trippedItem.w.scope === "task" || trippedItem.w.scope === "fingerprint")) {
      db.prepare("UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = ?, updated_at = ? WHERE task_id = ?").run(`LOOP_BREAKER_${trippedItem.w.scope.toUpperCase()}`, input.nowMs, input.taskId);
    }
    db.exec("COMMIT");
    return trippedItem ? { allowed: false, trippedScope: trippedItem.w.scope } : { allowed: true, trippedScope: null };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function reserveBudgetTokens(
  db: DatabaseSync,
  tier: "fast" | "medium" | "heavy",
  reqReserved: number,
  limits: { readonly tierLimit: number; readonly globalLimit: number },
  nowMs: number
): { readonly hourEpoch: number; readonly reservedTokens: number } {
  if (!Number.isFinite(reqReserved) || reqReserved < 0) throw new Error("ValidationError: reqReserved must be >= 0");
  const hourEpoch = Math.floor(nowMs / 3_600_000);
  const targets = [
    { bucketId: `${tier}:${hourEpoch}`, tierName: tier, limit: limits.tierLimit },
    { bucketId: `global:${hourEpoch}`, tierName: "global", limit: limits.globalLimit }
  ] as const;

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const target of targets) {
      db.prepare(
        "INSERT INTO budget_buckets (bucket_id, tier, hour_epoch, reserved_tokens, actual_tokens, token_limit, request_count, updated_at) " +
        "VALUES (?, ?, ?, 0, 0, ?, 0, ?) ON CONFLICT(bucket_id) DO UPDATE SET token_limit = excluded.token_limit"
      ).run(target.bucketId, target.tierName, hourEpoch, target.limit, nowMs);

      const row = db.prepare("SELECT reserved_tokens, actual_tokens, token_limit FROM budget_buckets WHERE bucket_id = ?").get(target.bucketId) as { reserved_tokens: number; actual_tokens: number; token_limit: number };
      if (row.reserved_tokens + row.actual_tokens + reqReserved > row.token_limit) {
        throw new Error(`BudgetExceededError: ${target.bucketId} cap ${row.token_limit} exceeded`);
      }
    }
    for (const target of targets) {
      db.prepare("UPDATE budget_buckets SET reserved_tokens = reserved_tokens + ?, request_count = request_count + 1, updated_at = ? WHERE bucket_id = ?").run(reqReserved, nowMs, target.bucketId);
    }
    db.exec("COMMIT");
    return { hourEpoch, reservedTokens: reqReserved };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function reconcileBudgetTokens(
  db: DatabaseSync,
  tier: "fast" | "medium" | "heavy",
  hourEpoch: number,
  reservedTokens: number,
  actualTokens: number | null,
  nowMs: number,
  outcome: "completed" | "aborted_pre_response" = "completed"
): void {
  const finalCharge =
    actualTokens !== null
      ? Math.max(0, actualTokens)
      : outcome === "aborted_pre_response"
        ? 0
        : reservedTokens;
  const bucketIds = [`${tier}:${hourEpoch}`, `global:${hourEpoch}`];

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const bucketId of bucketIds) {
      db.prepare(
        "UPDATE budget_buckets " +
        "SET reserved_tokens = MAX(0, reserved_tokens - ?), actual_tokens = actual_tokens + ?, updated_at = ? " +
        "WHERE bucket_id = ?"
      ).run(reservedTokens, finalCharge, nowMs, bucketId);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```
