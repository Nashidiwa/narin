# Blueprint 04e — Outbound External-PR `/approve github_external_pr <id>` State Machine

> **Provenance:** Split from legacy `Blueprint 04` (§11) into frozen `v1.0.0` baseline ([`./README.md`](./README.md)). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0022-github-identity-and-bot-account.md`](../../adr/ADR-0022-github-identity-and-bot-account.md), [`./01-database-schema.md`](./01-database-schema.md), [`./02a-shared-ports.md`](./02a-shared-ports.md), and [`./02d-optional-pack-contracts.md`](./02d-optional-pack-contracts.md). References shared outbox helpers (`stageExecutionAndOutbox`, `recordOutboxAck`) from [`./04a-boot-recovery-outbox-breakers.md`](./04a-boot-recovery-outbox-breakers.md) and `TurnSecurityContext` from [`./04d-taint-and-prod-deploy.md`](./04d-taint-and-prod-deploy.md).

---

## 1. Outbound External-PR `/approve github_external_pr <id>` State Machine (`FORK-7` `bot_account` & `R2-9`)

Opt-in Dedicated Bot User Account mode (`packs.github.bot_account.enabled: false` by default; [`../../adr/ADR-0022-github-identity-and-bot-account.md`](../../adr/ADR-0022-github-identity-and-bot-account.md)) enforces explicit human-prompt provenance, hard rejection of `cron` and `tainted_context` execution turns, hourly/daily `outbox_effects` rate limits, deterministic secret/workflow diff scanning, and mandatory `/approve github_external_pr <id>` gating prior to external fork push or PR opening.

```ts
import type { DatabaseSync } from "node:sqlite";

const SECRET_DIFF_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: "classic_github_pat", regex: new RegExp("ghp_[A-Za-z0-9]{20,}") },
  { label: "fine_grained_github_pat", regex: new RegExp("github_pat_[A-Za-z0-9_]{20,}") },
  { label: "aws_access_key", regex: new RegExp("AKIA[0-9A-Z]{16}") },
  { label: "private_key_header", regex: new RegExp("-----BEGIN [A-Z ]*PRIVATE KEY-----") }
];

const FORBIDDEN_DIFF_PATH_RE = new RegExp("^(?:\\+\\+\\+|diff --git)\\s+.*(?:\\.env|\\.github/workflows/)", "m");

export function scanExternalPrDiff(
  diffText: string,
  maxDiffBytes: number
): { readonly passed: true; readonly diffBytes: number } {
  const diffBytes = Buffer.byteLength(diffText, "utf8");
  if (diffBytes === 0 || diffBytes > maxDiffBytes) {
    throw new Error(`ValidationError: external PR diff size ${diffBytes} exceeds limit ${maxDiffBytes}`);
  }
  if (FORBIDDEN_DIFF_PATH_RE.test(diffText)) {
    throw new Error("SecurityError: external PR diff touches forbidden .env or .github/workflows path");
  }
  for (const rule of SECRET_DIFF_PATTERNS) {
    if (rule.regex.test(diffText)) {
      throw new Error(`SecurityError: secret signature (${rule.label}) detected in external PR diff`);
    }
  }
  return { passed: true, diffBytes };
}

export function proposeExternalForkPr(
  db: DatabaseSync,
  turnState: TurnSecurityContext,
  config: {
    readonly packs: {
      readonly github: {
        readonly enabled: boolean;
        readonly bot_account: {
          readonly enabled: boolean;
          readonly max_external_prs_per_hour: number;
          readonly max_external_prs_per_day: number;
          readonly max_diff_bytes: number;
        };
      };
    };
  },
  input: {
    readonly execId: string;
    readonly outboxId: string;
    readonly taskId: string;
    readonly agentId: string;
    readonly upstreamOwner: string;
    readonly upstreamRepo: string;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly title: string;
    readonly body: string;
    readonly unifiedDiff: string;
  },
  nowMs: number
): { readonly outboxId: string; readonly status: "AWAITING_APPROVAL"; readonly diffBytes: number } {
  const gh = config.packs.github;
  if (!gh.enabled || !gh.bot_account.enabled) {
    throw new Error("ConfigError: packs.github.bot_account is disabled");
  }
  if (turnState.isScheduledCron || turnState.sourceChannel === "cron" || turnState.sourceChannel === "recovery" || turnState.sourceChannel === "mcp") {
    throw new Error("SecurityError: external fork/PR creation is banned on cron, recovery, and mcp channels");
  }
  if (turnState.tainted_context) {
    throw new Error("SecurityError: TAINTED_CONTEXT_BLOCKED cannot stage outbound external PR directly");
  }
  if (!turnState.userIntentProvenance) {
    throw new Error("SecurityError: explicit user-intent provenance is required for external fork/PR staging");
  }

  const utcHourStartMs = nowMs - (nowMs % 3_600_000);
  const utcDayStartMs = nowMs - (nowMs % 86_400_000);
  const counts = db.prepare(
    "SELECT " +
    "count(*) FILTER (WHERE updated_at >= ?) AS hourly_pr_count, " +
    "count(*) AS daily_pr_count " +
    "FROM outbox_effects " +
    "WHERE effect_kind = 'github_external_pr' AND status IN ('PENDING', 'ACKED') AND updated_at >= ?"
  ).get(utcHourStartMs, utcDayStartMs) as { hourly_pr_count: number; daily_pr_count: number };

  if (counts.hourly_pr_count >= gh.bot_account.max_external_prs_per_hour) {
    throw new Error("RateLimitError: max_external_prs_per_hour exceeded");
  }
  if (counts.daily_pr_count >= gh.bot_account.max_external_prs_per_day) {
    throw new Error("RateLimitError: max_external_prs_per_day exceeded");
  }

  const scan = scanExternalPrDiff(input.unifiedDiff, gh.bot_account.max_diff_bytes);
  const payloadJson = JSON.stringify({
    upstream_owner: input.upstreamOwner,
    upstream_repo: input.upstreamRepo,
    base_branch: input.baseBranch,
    head_branch: input.headBranch,
    title: input.title,
    body: input.body,
    unified_diff: input.unifiedDiff,
    diff_bytes: scan.diffBytes,
    user_intent_provenance: turnState.userIntentProvenance
  });

  stageExecutionAndOutbox(db, {
    execId: input.execId,
    outboxId: input.outboxId,
    taskId: input.taskId,
    agentId: input.agentId,
    accountId: null,
    executionKind: "local_turn",
    step: 1,
    effectKind: "github_external_pr",
    targetChannel: "github",
    payloadJson,
    status: "AWAITING_APPROVAL",
    nowMs
  });

  return { outboxId: input.outboxId, status: "AWAITING_APPROVAL", diffBytes: scan.diffBytes };
}

export async function dispatchApprovedExternalForkPr(
  db: DatabaseSync,
  githubPort: {
    executeApprovedExternalForkPr: (outboxId: string, idempotencyKey: string) => Promise<{ readonly htmlUrl: string }>;
  },
  outboxId: string,
  nowMs: number
): Promise<{ readonly htmlUrl: string; readonly outboxId: string }> {
  const row = db.prepare(
    "SELECT outbox_id, exec_id, task_id, idempotency_key, status, external_ack_at, effect_kind FROM outbox_effects WHERE outbox_id = ?"
  ).get(outboxId) as
    | {
        outbox_id: string;
        exec_id: string;
        task_id: string;
        idempotency_key: string;
        status: string;
        external_ack_at: number | null;
        effect_kind: string;
      }
    | undefined;

  if (!row || row.effect_kind !== "github_external_pr" || row.status !== "PENDING" || row.external_ack_at !== null) {
    throw new Error(`ApprovalError: outbox ${outboxId} is not an approved pending github_external_pr`);
  }

  let result: { readonly htmlUrl: string };
  try {
    result = await githubPort.executeApprovedExternalForkPr(row.outbox_id, row.idempotency_key);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE outbox_id = ? AND external_ack_at IS NULL"
      ).run(nowMs, row.outbox_id);
      db.prepare(
        "UPDATE executions SET status = 'FAILED', error_code = 'GITHUB_EXTERNAL_PR_FAILED', error_summary = ?, finished_at = ? WHERE exec_id = ?"
      ).run(errMsg.slice(0, 240), nowMs, row.exec_id);
      db.prepare(
        "UPDATE tasks SET status = 'FAILED', status_reason = 'GITHUB_EXTERNAL_PR_FAILED', updated_at = ? WHERE task_id = ? AND status = 'RUNNING'"
      ).run(nowMs, row.task_id);
      db.exec("COMMIT");
    } catch (txErr) {
      db.exec("ROLLBACK");
      throw txErr;
    }
    throw err;
  }

  recordOutboxAck(db, row.idempotency_key, result.htmlUrl, nowMs);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "UPDATE executions SET status = 'COMPLETED', finished_at = ? WHERE exec_id = ?"
    ).run(nowMs, row.exec_id);
    db.prepare(
      "UPDATE tasks SET status = 'COMPLETED', completed_at = ?, updated_at = ? WHERE task_id = ? AND status = 'RUNNING'"
    ).run(nowMs, nowMs, row.task_id);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { htmlUrl: result.htmlUrl, outboxId: row.outbox_id };
}
```
