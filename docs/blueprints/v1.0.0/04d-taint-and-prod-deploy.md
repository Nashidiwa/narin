# Blueprint 04d — `ToolPackPort` Taint Guard, Staging-to-Prod Gate & `30s` Auto-Rollback

> **Provenance:** Split from legacy `Blueprint 04` (§8, §9, §10) into `v1.0.0` baseline ([`./README.md`](./README.md)), amended additively per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), [`../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), [`./01-database-schema.md`](./01-database-schema.md), [`./02a-shared-ports.md`](./02a-shared-ports.md), and [`./02d-optional-pack-contracts.md`](./02d-optional-pack-contracts.md). References shared outbox helpers (`stageExecutionAndOutbox`, `recordOutboxAck`) from [`./04a-boot-recovery-outbox-breakers.md`](./04a-boot-recovery-outbox-breakers.md); exports `TurnSecurityContext` referenced by [`./04e-github-external-pr-gate.md`](./04e-github-external-pr-gate.md).

---

## 1. `ToolPackPort` Lazy Gating & `tainted_context` Runtime Guard (`AD-10`, `AD-13`)

Optional modules under `07-optional-packs-setup-ui` remain unloaded (`0 MB` idle RSS) unless `isModuleEnabled` evaluates `true` in `narin.yaml`. All `ToolPackPort` tools are stripped on `fast` Liaison turns (`FAST_LIAISON_ALLOWED_TOOLS`), external content is escaped inside `<untrusted_external_content>`, and `tainted_context === true` (persisted on `tasks.tainted_context`) blocks mutating tools with `!allowedWhenTainted` (`verify_release` never globally clears taint).

```ts
export const FAST_LIAISON_ALLOWED_TOOLS = [
  "search_memory",
  "get_status",
  "propose_dispatch",
  "escalate_turn"
] as const;

export type OptionalModuleKey = "packs.web" | "packs.github" | "packs.ops_deploy" | "ui.dashboard";

export type ModuleFlagConfig = {
  readonly packs: {
    readonly web: { readonly enabled: boolean };
    readonly github: { readonly enabled: boolean };
    readonly ops_deploy: { readonly enabled: boolean };
  };
  readonly ui: {
    readonly dashboard: { readonly enabled: boolean };
  };
};

export type RuntimeToolDescriptor = {
  readonly name: string;
  readonly mutating: boolean;
  readonly allowedWhenTainted: boolean;
};

export type TurnSecurityContext = {
  readonly taskId: string;
  readonly tier: "fast" | "medium" | "heavy";
  readonly sourceChannel: "cli" | "discord" | "http" | "cron" | "mcp" | "recovery";
  readonly isScheduledCron: boolean;
  tainted_context: boolean;
  readonly userIntentProvenance: {
    readonly channel: "cli" | "discord" | "http";
    readonly senderId: string;
    readonly receivedAtMs: number;
  } | null;
};

export function isModuleEnabled(config: ModuleFlagConfig, moduleKey: OptionalModuleKey): boolean {
  if (moduleKey === "packs.web") {
    return config.packs.web.enabled;
  }
  if (moduleKey === "packs.github") {
    return config.packs.github.enabled;
  }
  if (moduleKey === "packs.ops_deploy") {
    return config.packs.ops_deploy.enabled;
  }
  return config.ui.dashboard.enabled;
}

export async function registerEnabledToolPacks<TPack>(
  config: ModuleFlagConfig,
  loaders: ReadonlyArray<{ readonly key: "packs.web" | "packs.github" | "packs.ops_deploy"; readonly load: () => Promise<TPack> }>
): Promise<TPack[]> {
  const activePacks: TPack[] = [];
  for (const entry of loaders) {
    if (isModuleEnabled(config, entry.key)) {
      activePacks.push(await entry.load());
    }
  }
  return activePacks;
}

// Latches taint on web_fetch, github reads, ops_logs, and tainted/external search_memory/read_docs hits.
export function latchTaintedContext(db: DatabaseSync, turnState: TurnSecurityContext, source: string, nowMs: number): void {
  if (source.length > 0) {
    turnState.tainted_context = true;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE tasks SET tainted_context = 1, updated_at = ? WHERE task_id = ? AND tainted_context = 0").run(nowMs, turnState.taskId);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

export function wrapUntrustedExternalContent(source: string, rawContent: string): string {
  const safeSource = source.replaceAll("\"", "'").replaceAll("<", "").replaceAll(">", "");
  const openTagRegex = new RegExp("<untrusted_external_content", "gi");
  const closeTagRegex = new RegExp("</untrusted_external_content", "gi");
  const escapedBody = rawContent
    .replace(openTagRegex, "&lt;untrusted_external_content")
    .replace(closeTagRegex, "&lt;/untrusted_external_content");
  return `<untrusted_external_content source="${safeSource}" tainted="true">\n${escapedBody}\n</untrusted_external_content>`;
}

export function compileAuthorizedToolNames(
  tier: "fast" | "medium" | "heavy",
  registeredTools: readonly RuntimeToolDescriptor[],
  turnState: TurnSecurityContext
): string[] {
  if (tier === "fast") {
    const fastSet = new Set<string>(FAST_LIAISON_ALLOWED_TOOLS);
    return registeredTools.filter((tool) => fastSet.has(tool.name)).map((tool) => tool.name);
  }
  return registeredTools
    .filter((tool) => !turnState.tainted_context || !tool.mutating || tool.allowedWhenTainted)
    .map((tool) => tool.name);
}

export function assertToolExecutionAllowed(
  turnState: TurnSecurityContext,
  descriptor: RuntimeToolDescriptor
): void {
  if (turnState.tier === "fast") {
    const fastSet = new Set<string>(FAST_LIAISON_ALLOWED_TOOLS);
    if (!fastSet.has(descriptor.name)) {
      throw new Error(`SecurityError: tool "${descriptor.name}" is excluded from fast Liaison turns`);
    }
  }
  if (turnState.tainted_context && descriptor.mutating && !descriptor.allowedWhenTainted) {
    throw new Error(`SecurityError: TAINTED_CONTEXT_BLOCKED for mutating tool "${descriptor.name}"`);
  }
}

export function buildTurnLlmPrivacyFields(
  turnState: TurnSecurityContext,
  configuredPrivacyTier?: "zdr_strict" | "standard" | "public_ok"
): { readonly tainted_context: boolean; readonly privacy_tier: "zdr_strict" | "standard" | "public_ok" } {
  const privacy_tier =
    turnState.tainted_context || turnState.sourceChannel === "mcp"
      ? "zdr_strict"
      : (configuredPrivacyTier ?? "zdr_strict");
  return { tainted_context: turnState.tainted_context, privacy_tier };
}
```

---

## 2. Staging-to-Prod Promotion Gate (`FORK-6` `/approve deploy <id>`)

Under User-Approved `FORK-6` Option (A) ([`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md)), staging deploys and smoke checks run autonomously, while production promotion enters `outbox_effects` as `'AWAITING_APPROVAL'` for `/approve deploy <outbox_id>` unless the target app is explicitly listed in `autoPromotePatchApps` on an untainted turn.

```ts
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod/v4";

const SELF_UNIT_NAMES = new Set(["narin", "narin.service", "narin-ops", "narin-ops.service", "narin-ops.socket"]);
const OutboxPayloadRecordSchema = z.looseObject({
  app_id: z.string().min(1).optional(),
  artifact_sha256: z.string().min(1).optional()
});

export type StageCandidateInput = {
  readonly execId: string;
  readonly outboxId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly appId: string;
  readonly artifactSha256: string;
  readonly evidencePath: string;
  readonly isPatchRelease: boolean;
  readonly autoPromotePatchApps: readonly string[];
  readonly taintedContext: boolean;
  readonly nowMs: number;
};

export async function stageCandidateRelease(
  db: DatabaseSync,
  hostOps: {
    stageDeploy: (appId: string, sha: string) => Promise<{ readonly exitCode: number; readonly smokePassed: boolean; readonly stagedPath: string }>;
  },
  verifyEvidenceFn: (evidencePath: string) => { readonly exitCode: number },
  input: StageCandidateInput
): Promise<{ readonly status: "AWAITING_APPROVAL" | "PENDING"; readonly outboxId: string; readonly stagedPath: string }> {
  if (SELF_UNIT_NAMES.has(input.appId)) {
    throw new Error("VetoError: autonomous deployment of narin/narin-ops units is prohibited");
  }
  if (input.taintedContext) {
    throw new Error("SecurityError: TAINTED_CONTEXT_BLOCKED for ops_stage_deploy");
  }

  const stageResult = await hostOps.stageDeploy(input.appId, input.artifactSha256);
  if (stageResult.exitCode !== 0 || !stageResult.smokePassed) {
    throw new Error(`StagingError: stage-deploy or staging_smoke failed for ${input.appId}`);
  }

  const verified = verifyEvidenceFn(input.evidencePath);
  if (verified.exitCode !== 0) {
    throw new Error(`VerificationError: verify_release non-zero exit_code ${verified.exitCode}`);
  }

  const autoEligible =
    input.isPatchRelease &&
    !input.taintedContext &&
    input.autoPromotePatchApps.includes(input.appId);
  const initialStatus = autoEligible ? "PENDING" : "AWAITING_APPROVAL";
  const payloadJson = JSON.stringify({
    action: "promote-prod",
    app_id: input.appId,
    artifact_sha256: input.artifactSha256,
    evidence_path: input.evidencePath
  });

  stageExecutionAndOutbox(db, {
    execId: input.execId,
    outboxId: input.outboxId,
    taskId: input.taskId,
    agentId: input.agentId,
    accountId: null,
    executionKind: "local_script",
    step: 1,
    effectKind: "narin_ops_action",
    targetChannel: "narin-ops",
    payloadJson,
    status: initialStatus,
    nowMs: input.nowMs
  });

  return { status: initialStatus, outboxId: input.outboxId, stagedPath: stageResult.stagedPath };
}

export function approveOutboxEffect(
  db: DatabaseSync,
  outboxId: string,
  expectedKind: "narin_ops_action" | "github_external_pr",
  decidedBy: string,
  nowMs: number,
  rateLimits?: { readonly maxPerHour: number; readonly maxPerDay: number }
): { readonly approved: boolean; readonly outboxId: string } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(
      "SELECT exec_id, payload_json, status, external_ack_at FROM outbox_effects WHERE outbox_id = ? AND effect_kind = ?"
    ).get(outboxId, expectedKind) as
      | { exec_id: string; payload_json: string; status: string; external_ack_at: number | null }
      | undefined;

    if (!row || row.status !== "AWAITING_APPROVAL" || row.external_ack_at !== null) {
      db.exec("COMMIT");
      return { approved: false, outboxId };
    }

    if (expectedKind === "github_external_pr" && rateLimits) {
      const counts = db.prepare(
        "SELECT count(*) FILTER (WHERE updated_at >= ?) AS hourly_pr_count, count(*) AS daily_pr_count " +
        "FROM outbox_effects WHERE effect_kind = 'github_external_pr' AND status IN ('PENDING', 'DISPATCHING', 'ACKED') AND updated_at >= ?"
      ).get(nowMs - 3_600_000, nowMs - 86_400_000) as { hourly_pr_count: number; daily_pr_count: number };
      if (counts.hourly_pr_count >= rateLimits.maxPerHour || counts.daily_pr_count >= rateLimits.maxPerDay) {
        throw new Error("RateLimitError: external PR approval would exceed rolling hourly or daily cap");
      }
    }

    const parsedPayload = OutboxPayloadRecordSchema.safeParse(JSON.parse(row.payload_json));
    if (!parsedPayload.success) {
      throw new Error(`ValidationError: invalid outbox payload: ${parsedPayload.error.message}`);
    }
    const updatedPayload = JSON.stringify({
      ...parsedPayload.data,
      approved_by: decidedBy,
      approved_at_ms: nowMs
    });

    const result = db.prepare(
      "UPDATE outbox_effects SET status = 'PENDING', payload_json = ?, updated_at = ? " +
      "WHERE outbox_id = ? AND status = 'AWAITING_APPROVAL' AND external_ack_at IS NULL AND effect_kind = ?"
    ).run(updatedPayload, nowMs, outboxId, expectedKind);

    db.exec("COMMIT");
    return { approved: Number(result.changes) === 1, outboxId };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function rejectOutboxEffect(
  db: DatabaseSync,
  outboxId: string,
  expectedKind: "narin_ops_action" | "github_external_pr",
  nowMs: number
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(
      "SELECT exec_id, task_id FROM outbox_effects " +
      "WHERE outbox_id = ? AND status = 'AWAITING_APPROVAL' AND external_ack_at IS NULL AND effect_kind = ?"
    ).get(outboxId, expectedKind) as { exec_id: string; task_id: string } | undefined;

    if (!row) {
      db.exec("COMMIT");
      return false;
    }

    const res = db.prepare(
      "UPDATE outbox_effects SET status = 'REJECTED', updated_at = ? " +
      "WHERE outbox_id = ? AND status = 'AWAITING_APPROVAL' AND external_ack_at IS NULL AND effect_kind = ?"
    ).run(nowMs, outboxId, expectedKind);

    if (Number(res.changes) === 1) {
      db.prepare(
        "UPDATE executions SET status = 'FAILED', error_code = 'OUTBOX_REJECTED', finished_at = COALESCE(finished_at, ?) " +
        "WHERE exec_id = ? AND status = 'RUNNING'"
      ).run(nowMs, row.exec_id);
      db.prepare(
        "UPDATE tasks SET status = 'FAILED', status_reason = 'OUTBOX_REJECTED', updated_at = ? " +
        "WHERE task_id = ? AND status = 'RUNNING'"
      ).run(nowMs, row.task_id);
    }

    db.exec("COMMIT");
    return Number(res.changes) === 1;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```

---

## 3. `30s` Health-Probe Auto-Rollback & Symlink Swap Recovery

Production promotion executes outside SQLite locks, probes application health over `30_000 ms`, immediately calls `rollbackProd` (`current -> previous`) on probe failure unless `promoteProd` already returned `ROLLED_BACK`, finalizes the linked `executions` row (`COMPLETED` or `FAILED` with `finished_at`), and records either `ACKED` or `FAILED` in `outbox_effects`.

```ts
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod/v4";

const SELF_UNIT_NAMES = new Set(["narin", "narin.service", "narin-ops", "narin-ops.service", "narin-ops.socket"]);
const OutboxPayloadRecordSchema = z.looseObject({
  app_id: z.string().min(1).optional(),
  artifact_sha256: z.string().min(1).optional()
});

export async function promoteProdWithAutoRollback(
  db: DatabaseSync,
  hostOps: {
    promoteProd: (appId: string, sha: string, probeSeconds: number) => Promise<{
      readonly exitCode: number;
      readonly swapped: boolean;
      readonly outcome: string;
      readonly activeSha256: string | null;
    }>;
    rollbackProd: (appId: string) => Promise<{ readonly exitCode: number; readonly activeSha256: string | null }>;
  },
  outboxRow: {
    readonly outbox_id: string;
    readonly idempotency_key: string;
    readonly payload_json: string;
    readonly status: string;
    readonly external_ack_at: number | null;
  },
  nowFn: () => number,
  probeWindowMs = 30_000
): Promise<{ readonly outcome: "PROMOTED" | "ROLLED_BACK" | "FAILED"; readonly outboxId: string }> {
  const payloadParsed = OutboxPayloadRecordSchema.extend({
    app_id: z.string().min(1),
    artifact_sha256: z.string().min(1)
  }).safeParse(JSON.parse(outboxRow.payload_json));
  if (!payloadParsed.success) {
    throw new Error(`ValidationError: invalid deploy payload: ${payloadParsed.error.message}`);
  }
  const parsed = payloadParsed.data;
  if (SELF_UNIT_NAMES.has(parsed.app_id)) {
    throw new Error("VetoError: narin/narin-ops units cannot be promoted autonomously");
  }
  if (!claimPendingOutbox(db, outboxRow.outbox_id, "narin_ops_action", nowFn())) {
    throw new Error(`IdempotencyError: outbox ${outboxRow.outbox_id} is not claimable`);
  }

  let promoteRes: { readonly exitCode: number; readonly swapped: boolean; readonly outcome: string; readonly activeSha256: string | null };
  try {
    promoteRes = await hostOps.promoteProd(parsed.app_id, parsed.artifact_sha256, Math.floor(probeWindowMs / 1000));
  } catch (err) {
    const failMs = nowFn();
    db.exec("BEGIN IMMEDIATE");
    try {
      const linked = db.prepare("SELECT exec_id, task_id FROM outbox_effects WHERE outbox_id = ?").get(outboxRow.outbox_id) as { exec_id: string | null; task_id: string | null } | undefined;
      db.prepare("UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE outbox_id = ? AND external_ack_at IS NULL").run(failMs, outboxRow.outbox_id);
      if (linked?.exec_id) db.prepare("UPDATE executions SET status = 'FAILED', error_code = 'PROMOTE_IPC_ERROR', finished_at = ? WHERE exec_id = ?").run(failMs, linked.exec_id);
      if (linked?.task_id) db.prepare("UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'PROMOTE_IPC_ERROR', updated_at = ? WHERE task_id = ?").run(failMs, linked.task_id);
      db.exec("COMMIT");
    } catch (txErr) { db.exec("ROLLBACK"); throw txErr; }
    throw err;
  }

  const healthy = promoteRes.exitCode === 0 && promoteRes.outcome === "PROMOTED";
  if (!healthy) {
    let activeSha256: string | null = promoteRes.activeSha256;
    if (promoteRes.swapped && promoteRes.outcome !== "ROLLED_BACK") {
      const rollbackRes = await hostOps.rollbackProd(parsed.app_id);
      activeSha256 = rollbackRes.activeSha256;
    }
    const finalOutcome = promoteRes.swapped ? "ROLLED_BACK" : "FAILED";
    const failedAtMs = nowFn();
    db.exec("BEGIN IMMEDIATE");
    try {
      const linked = db.prepare("SELECT exec_id, task_id FROM outbox_effects WHERE outbox_id = ?").get(outboxRow.outbox_id) as { exec_id: string | null; task_id: string | null } | undefined;
      db.prepare("UPDATE outbox_effects SET status = 'FAILED', remote_ref = ?, updated_at = ? WHERE outbox_id = ? AND external_ack_at IS NULL").run(`${finalOutcome}:${activeSha256 ?? "none"}`, failedAtMs, outboxRow.outbox_id);
      if (linked?.exec_id) db.prepare("UPDATE executions SET status = 'FAILED', error_code = ?, finished_at = ? WHERE exec_id = ?").run(finalOutcome === "ROLLED_BACK" ? "PROD_ROLLBACK" : "PROD_PROMOTE_FAILED", failedAtMs, linked.exec_id);
      if (linked?.task_id) db.prepare("UPDATE tasks SET status = 'FAILED', status_reason = ?, updated_at = ? WHERE task_id = ? AND status = 'RUNNING'").run(finalOutcome === "ROLLED_BACK" ? "PROD_ROLLBACK" : "PROD_PROMOTE_FAILED", failedAtMs, linked.task_id);
      db.exec("COMMIT");
    } catch (err) { db.exec("ROLLBACK"); throw err; }
    return { outcome: finalOutcome, outboxId: outboxRow.outbox_id };
  }

  const promotedAtMs = nowFn();
  recordOutboxAck(db, outboxRow.idempotency_key, `PROMOTED:${parsed.artifact_sha256}`, promotedAtMs, {
    completeExecution: true,
    completeTask: true
  });
  return { outcome: "PROMOTED", outboxId: outboxRow.outbox_id };
}
```
