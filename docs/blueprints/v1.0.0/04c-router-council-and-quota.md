# Blueprint 04c — Hybrid Router, Conflict Council, Auditor & Quota Pool Rotation

> **Provenance:** Split from legacy `Blueprint 04` (§5, §7) into `v1.0.0` baseline ([`./README.md`](./README.md)), amended additively per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/04-llm-gateway-and-council.md`](../../roadmap/v1.0.0/04-llm-gateway-and-council.md), [`../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md`](../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md), [`../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), and [`./01-database-schema.md`](./01-database-schema.md).

---

## 1. Hybrid Router, `escalate_turn`, Conflict Council & Exception Auditor

- **Stage 0 Deterministic Router:** Handles `/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about` (lowercased, stripping `@bot` suffix) with `0` LLM tokens and enforces **Project Gatekeeper** against `projects`.
- **Stage 1 Single-Turn & `escalate_turn`:** `fast` Liaison turns compile strictly read-only tools plus `escalate_turn` (`search_memory`, `get_status`, `propose_dispatch` — emitting a read-only dispatch proposal without mutating `tasks` — and `escalate_turn`). `escalate_turn` enforces both `already_escalated` and persistent `tasks.escalation_count < 1` + `tasks.llm_turn_count < maxLlmTurnsPerTask` (`default 8`, tunable `4..32`; reaching the cap without terminal status transitions to `QUARANTINED_MANUAL`).
- **Stage 2 Conflict Council & Exception Auditor:** 2-round JSON-diff council runs solely when `conflict_detected === 1` (latched by `TurnRunner`/`AuditorService` on rule, precedent, or evidence mismatch, using a dedicated conflict budget rather than starving `llm_turn_count`). Exception-Only Auditor wakes on `probe_anomaly`, `audit_recovery`, `conflict_detected`, or `10%` silent-success sampling (`randomInt(10) === 0`, executed pre-`COMPLETED` with `WHERE status = 'RUNNING'` guard), enforcing scoped `VETO_BLOCKING` vs. `WARN_DEGRADED`.

```ts
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod/v4";

export const FAST_READ_ONLY_TOOLS = ["search_memory", "get_status", "propose_dispatch", "escalate_turn"] as const;
export const MAX_ESCALATIONS = 1;
export const DEFAULT_MAX_LLM_TURNS_PER_TASK = 8;

export const CouncilClaimSchema = z.object({
  claim_id: z.string().min(1).max(64),
  target_path: z.string().min(1).max(256),
  action: z.enum(["keep", "modify", "reject"]),
  principle_ref: z.string().min(1).max(128),
  risk_level: z.enum(["low", "medium", "high"]),
  evidence_paths: z.array(z.string().min(1).max(256)).max(16)
});

export const CouncilRoundSchema = z.object({
  claims: z.array(CouncilClaimSchema).min(1).max(16),
  resolution: z.enum(["PENDING", "RESOLVED", "VETO_BLOCKING", "WARN_DEGRADED"])
});

export function routeIngress(
  db: DatabaseSync,
  ingress: {
    readonly rawText: string;
    readonly projectId: string;
    readonly onboardingConfirmed: boolean;
    readonly agentId: string;
    readonly taskKind?: "standard" | "audit_recovery" | "probe_anomaly";
  }
): { readonly kind: "deterministic_cmd" | "gatekeeper_confirm" | "project_inactive" | "agent_blocked" | "enqueue_turn"; readonly command?: string } {
  const trimmed = ingress.rawText.trim();
  if (trimmed.startsWith("/")) {
    const cmd = trimmed.split(new RegExp("\\s+"))[0]!.slice(1).toLowerCase().split("@")[0]!;
    if (["status", "run", "approve", "resume", "cancel", "quota", "about"].includes(cmd)) {
      return { kind: "deterministic_cmd", command: cmd };
    }
  }

  const projectRow = db.prepare("SELECT project_id, status FROM projects WHERE project_id = ?").get(ingress.projectId) as
    | { project_id: string; status: string }
    | undefined;
  if (!projectRow && !ingress.onboardingConfirmed) {
    return { kind: "gatekeeper_confirm" };
  }
  if (projectRow && projectRow.status !== "ACTIVE") {
    return { kind: "project_inactive" };
  }
  // Note: when !projectRow && ingress.onboardingConfirmed === true, caller inserts projects(status='ACTIVE') before tasks.

  if (ingress.taskKind !== "audit_recovery") {
    const agentRow = db.prepare("SELECT status FROM agents_registry WHERE agent_id = ?").get(ingress.agentId) as
      | { status: "active" | "disabled" }
      | undefined;
    if (!agentRow || agentRow.status !== "active") {
      return { kind: "agent_blocked" };
    }
  }

  return { kind: "enqueue_turn" };
}

export function compileToolsForTier(
  tier: "fast" | "medium" | "heavy",
  configuredTools: readonly string[]
): readonly string[] {
  if (tier === "fast") {
    const allow = new Set<string>(FAST_READ_ONLY_TOOLS);
    return configuredTools.filter((name) => allow.has(name));
  }
  return configuredTools;
}

export type TurnEscalationState = {
  already_escalated: boolean;
};

export function handleEscalateTurn(
  db: DatabaseSync,
  taskId: string,
  turnState: TurnEscalationState,
  targetTier: "medium" | "heavy",
  reason: string,
  nowMs: number,
  maxLlmTurns = DEFAULT_MAX_LLM_TURNS_PER_TASK
): { readonly escalated: boolean; readonly newTier: string; readonly quarantined: boolean } {
  if (turnState.already_escalated) {
    throw new Error("GuardrailError: escalate_turn blocked by in-memory already_escalated lock");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const task = db.prepare(
      "SELECT escalation_count, llm_turn_count, requested_tier FROM tasks WHERE task_id = ?"
    ).get(taskId) as { escalation_count: number; llm_turn_count: number; requested_tier: string } | undefined;

    if (!task) {
      throw new Error(`StorageError: unknown task_id ${taskId}`);
    }
    if (task.llm_turn_count >= maxLlmTurns) {
      db.prepare(
        "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'MAX_LLM_TURNS_REACHED', updated_at = ? WHERE task_id = ?"
      ).run(nowMs, taskId);
      db.exec("COMMIT");
      return { escalated: false, newTier: task.requested_tier, quarantined: true };
    }
    if (task.escalation_count >= MAX_ESCALATIONS) {
      throw new Error("GuardrailError: persistent tasks.escalation_count limit (1) reached");
    }

    db.prepare(
      "UPDATE tasks SET escalation_count = escalation_count + 1, requested_tier = ?, status_reason = ?, updated_at = ? WHERE task_id = ?"
    ).run(targetTier, `escalate_turn:${reason.slice(0, 120)}`, nowMs, taskId);
    db.exec("COMMIT");

    turnState.already_escalated = true;
    return { escalated: true, newTier: targetTier, quarantined: false };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function recordCouncilRound(
  db: DatabaseSync,
  debateId: string,
  taskId: string,
  execId: string | null,
  attempt: number,
  round: 1 | 2,
  speakerRole: "dispatcher" | "auditor",
  rawPayload: unknown,
  nowMs: number
): "PENDING" | "RESOLVED" | "VETO_BLOCKING" | "WARN_DEGRADED" {
  const taskRow = db.prepare("SELECT conflict_detected FROM tasks WHERE task_id = ?").get(taskId) as
    | { conflict_detected: number }
    | undefined;
  if (!taskRow || taskRow.conflict_detected !== 1) {
    throw new Error("GuardrailError: council_debates requires tasks.conflict_detected = 1");
  }

  const parsed = CouncilRoundSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(`ValidationError: invalid CouncilRound JSON-diff payload: ${parsed.error.message}`);
  }
  if (round === 2 && parsed.data.resolution === "PENDING") {
    throw new Error("GuardrailError: Council round 2 must emit a terminal resolution (non-PENDING)");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT INTO council_debates (debate_id, task_id, exec_id, attempt, round, speaker_role, claims_json, resolution, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(debateId, taskId, execId, attempt, round, speakerRole, JSON.stringify(parsed.data.claims), parsed.data.resolution, nowMs);
    db.exec("COMMIT");
    return parsed.data.resolution;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function shouldWakeAuditor(
  trigger: {
    readonly taskKind: "standard" | "audit_recovery" | "probe_anomaly";
    readonly conflictDetected: number;
  },
  rngInt: (maxExclusive: number) => number
): boolean {
  if (trigger.taskKind === "probe_anomaly" || trigger.taskKind === "audit_recovery" || trigger.conflictDetected === 1) {
    return true;
  }
  return rngInt(10) === 0;
}

export function applyAuditorVerdict(
  db: DatabaseSync,
  taskId: string,
  execId: string,
  severity: "NONE" | "WARN_DEGRADED" | "VETO_BLOCKING",
  reason: string,
  nowMs: number
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (severity === "VETO_BLOCKING") {
      db.prepare(
        "UPDATE executions SET status = 'VETOED', verdict_severity = 'VETO_BLOCKING', error_summary = ?, finished_at = ? WHERE exec_id = ? AND status = 'RUNNING'"
      ).run(reason, nowMs, execId);
      db.prepare(
        "UPDATE tasks SET status = 'VETO_BLOCKING', status_reason = ?, updated_at = ? WHERE task_id = ? AND status = 'RUNNING'"
      ).run(reason, nowMs, taskId);
    } else {
      db.prepare("UPDATE executions SET verdict_severity = ? WHERE exec_id = ? AND status = 'RUNNING'").run(severity, execId);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```

---

## 2. Quota Pool Rotation & Single-Slot `LIMIT 1` `SLEEPING_QUOTA` Wakeup

Account selection runs inside `BEGIN IMMEDIATE`, scoped by `provider` (`"antigravity"` default in `v1.0.0`, [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md)), explicitly transitioning an expired `COOLDOWN` account back to `READY` while stamping `last_used_at`. When all matching accounts are exhausted, tasks transition to `SLEEPING_QUOTA`, at most one coalesced `INFO` notice is emitted per episode via `daemon_meta`, and cooldown timer expiry wakes strictly `1` task (`LIMIT 1`). Internal `QUOTA_ROTATE_NEXT_ACCOUNT` and `QUOTA_SINGLE_SLOT_WAKEUP` re-dispatches bypass `checkAndRecordLoopBreaker` across all three scopes (`04a` §3).

```ts
import type { DatabaseSync } from "node:sqlite";

const OPAQUE_BACKOFF_STEPS_MS = [300_000, 900_000, 3_600_000, 14_400_000] as const;

export type SelectedAccount = {
  readonly account_id: string;
  readonly label: string;
  readonly profile_ref: string;
};

export function selectReadyAccount(
  db: DatabaseSync,
  nowMs: number,
  provider = "antigravity",
  availableAccountIds?: readonly string[]
): SelectedAccount | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    const candidates = db.prepare(
      "SELECT account_id, label, profile_ref FROM accounts " +
      "WHERE provider = ? AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?)) " +
      "ORDER BY priority ASC, last_used_at ASC"
    ).all(provider, nowMs) as SelectedAccount[];
    const candidate = availableAccountIds
      ? candidates.find((c) => availableAccountIds.includes(c.account_id))
      : candidates[0];

    if (!candidate) {
      db.exec("COMMIT");
      return null;
    }

    db.prepare(
      "UPDATE accounts SET status = 'READY', cooldown_until = 0, last_used_at = ?, updated_at = ? WHERE account_id = ?"
    ).run(nowMs, nowMs, candidate.account_id);

    db.exec("COMMIT");
    return candidate;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function resetAccountOpaqueErrors(db: DatabaseSync, accountId: string, nowMs: number): void {
  db.prepare("UPDATE accounts SET consecutive_opaque_errors = 0, last_error_code = NULL, updated_at = ? WHERE account_id = ?").run(nowMs, accountId);
}

export function recordQuotaExhaustion(
  db: DatabaseSync,
  input: {
    readonly accountId: string;
    readonly provider?: string;
    readonly execId: string;
    readonly taskId: string;
    readonly retryAfterMs: number | null;
    readonly opaqueError: boolean;
    readonly errorCode: string;
    readonly vpsNowMs: number;
  }
): { readonly cooldownUntil: number; readonly taskEnteredSleep: boolean; readonly emitCoalescedInfo: boolean } {
  const provider = input.provider ?? "antigravity";
  db.exec("BEGIN IMMEDIATE");
  try {
    const acct = db.prepare(
      "SELECT consecutive_opaque_errors FROM accounts WHERE account_id = ?"
    ).get(input.accountId) as { consecutive_opaque_errors: number } | undefined;
    const prevOpaque = acct ? acct.consecutive_opaque_errors : 0;

    let effectiveRetryMs = input.retryAfterMs;
    let nextOpaqueCount = prevOpaque; // Preserve opaque error streak until clean completion.
    if (effectiveRetryMs === null || input.opaqueError) {
      const idx = Math.min(prevOpaque, OPAQUE_BACKOFF_STEPS_MS.length - 1);
      effectiveRetryMs = OPAQUE_BACKOFF_STEPS_MS[idx]!;
      nextOpaqueCount = prevOpaque + 1;
    }

    const cooldownUntil = input.vpsNowMs + effectiveRetryMs + 5000;
    db.prepare(
      "UPDATE accounts SET status = 'COOLDOWN', cooldown_until = ?, consecutive_opaque_errors = ?, last_error_code = ?, updated_at = ? " +
      "WHERE account_id = ?"
    ).run(cooldownUntil, nextOpaqueCount, input.errorCode, input.vpsNowMs, input.accountId);

    db.prepare(
      "UPDATE executions SET status = 'QUOTA_EXHAUSTED', error_code = ?, finished_at = ? WHERE exec_id = ?"
    ).run(input.errorCode, input.vpsNowMs, input.execId);
    db.prepare(
      "UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE exec_id = ? AND status IN ('PENDING', 'DISPATCHING')"
    ).run(input.vpsNowMs, input.execId);

    const readyCheck = db.prepare(
      "SELECT account_id FROM accounts WHERE provider = ? AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?)) LIMIT 1"
    ).get(provider, input.vpsNowMs) as { account_id: string } | undefined;

    let taskEnteredSleep = false;
    let emitCoalescedInfo = false;

    if (!readyCheck) {
      db.prepare(
        "UPDATE tasks SET status = 'SLEEPING_QUOTA', status_reason = 'ALL_ACCOUNTS_IN_COOLDOWN', updated_at = ? WHERE task_id = ?"
      ).run(input.vpsNowMs, input.taskId);
      taskEnteredSleep = true;

      const meta = db.prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = 'quota_sleep_alert_active'").get() as
        | { meta_value: string }
        | undefined;
      if (!meta || meta.meta_value !== "1") {
        db.prepare(
          "INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES ('quota_sleep_alert_active', '1', ?) " +
          "ON CONFLICT(meta_key) DO UPDATE SET meta_value = '1', updated_at = excluded.updated_at"
        ).run(input.vpsNowMs);
        emitCoalescedInfo = true;
      }
    } else {
      db.prepare(
        "UPDATE tasks SET status = 'QUEUED', status_reason = 'QUOTA_ROTATE_NEXT_ACCOUNT', updated_at = ? WHERE task_id = ?"
      ).run(input.vpsNowMs, input.taskId);
    }

    db.exec("COMMIT");
    return { cooldownUntil, taskEnteredSleep, emitCoalescedInfo };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function clearQuotaSleepAlertIfEmpty(db: DatabaseSync, vpsNowMs: number): void {
  const remaining = db.prepare("SELECT 1 FROM tasks WHERE status = 'SLEEPING_QUOTA' LIMIT 1").get();
  if (!remaining) {
    db.prepare(
      "INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES ('quota_sleep_alert_active', '0', ?) " +
      "ON CONFLICT(meta_key) DO UPDATE SET meta_value = '0', updated_at = excluded.updated_at"
    ).run(vpsNowMs);
  }
}

export function wakeSingleSleepingTask(
  db: DatabaseSync,
  vpsNowMs: number,
  provider = "antigravity",
  maxQuotaRetries = 5
): string | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    const inFlightWake = db.prepare(
      "SELECT 1 FROM tasks WHERE status IN ('QUEUED', 'RUNNING') AND status_reason = 'QUOTA_SINGLE_SLOT_WAKEUP' LIMIT 1"
    ).get();
    if (inFlightWake) {
      db.exec("COMMIT");
      return null;
    }

    const ready = db.prepare(
      "SELECT account_id FROM accounts WHERE provider = ? AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?)) LIMIT 1"
    ).get(provider, vpsNowMs) as { account_id: string } | undefined;
    if (!ready) {
      db.exec("COMMIT");
      return null;
    }

    const sleeping = db.prepare(
      "SELECT task_id, quota_retry_count FROM tasks WHERE status = 'SLEEPING_QUOTA' ORDER BY priority ASC, created_at ASC LIMIT 1"
    ).get() as { task_id: string; quota_retry_count: number } | undefined;
    if (!sleeping) {
      clearQuotaSleepAlertIfEmpty(db, vpsNowMs);
      db.exec("COMMIT");
      return null;
    }

    if (sleeping.quota_retry_count >= maxQuotaRetries) {
      db.prepare(
        "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'QUOTA_RETRY_CAP_EXCEEDED', updated_at = ? WHERE task_id = ?"
      ).run(vpsNowMs, sleeping.task_id);
      clearQuotaSleepAlertIfEmpty(db, vpsNowMs);
      db.exec("COMMIT");
      return null;
    }

    db.prepare(
      "UPDATE tasks SET status = 'QUEUED', quota_retry_count = quota_retry_count + 1, status_reason = 'QUOTA_SINGLE_SLOT_WAKEUP', updated_at = ? WHERE task_id = ?"
    ).run(vpsNowMs, sleeping.task_id);

    db.exec("COMMIT");
    return sleeping.task_id;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```
