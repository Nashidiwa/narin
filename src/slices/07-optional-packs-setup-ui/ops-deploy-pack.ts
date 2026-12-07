import path from "node:path";
import { z } from "zod/v4";
import {
  ApprovalError,
  IdempotencyError,
  NarinError,
  OutboxEffectKind,
  RateLimitError,
  SecurityError,
  StagingError,
  SystemClock,
  ValidationError,
  VerificationError,
  VetoError,
  generateUuidV7,
  type Clock,
  type DbSession,
  type ErasedToolPackDescriptor,
  type HostOpsPromoteResult,
  type HostOpsRollbackResult,
  type HostOpsShimPort,
  type HostOpsStageResult,
  type Logger,
  type ToolExecutionContext,
  type ToolPackDescriptor,
  type ToolPackPort,
  type WriteTx
} from "../../shared/index.ts";
import { type EvidenceStore } from "../01-runtime-and-storage/index.ts";
import {
  claimPendingOutbox,
  recordOutboxAck,
  stageExecutionAndOutbox,
  type DbWriteTarget
} from "../02-guardrails-and-recovery/index.ts";
import {
  latchTaintedContext,
  wrapUntrustedExternalContent,
  type TurnSecurityContext
} from "../04-llm-gateway-and-council/index.ts";
import { isStrictSemverPatchIncrement } from "../06-channels-scheduler-hardening/index.ts";

export const DEFAULT_EVIDENCE_DIR = "/var/lib/narin/evidence";
export const DEFAULT_PROBE_WINDOW_MS = 30_000;

const SERVICE_OR_APP_PATTERN = new RegExp("^[a-z0-9][a-z0-9_.-]{0,63}$");
const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");
const EVIDENCE_PATH_PATTERN = new RegExp("^/var/lib/narin/evidence/[a-zA-Z0-9._-]+\\.log$");
const EVIDENCE_BASENAME_PATTERN = new RegExp("^[a-zA-Z0-9._-]+\\.log$");

const SELF_UNIT_NAMES = new Set([
  "narin",
  "narin.service",
  "narin-ops",
  "narin-ops.service",
  "narin-ops.socket"
]);

/**
 * Checks whether a service or application identifier targets narin* or narin-ops* self units.
 */
export function isSelfProtectedDeployUnit(unitName: string): boolean {
  const normalized = unitName.trim().toLowerCase();
  if (SELF_UNIT_NAMES.has(normalized)) {
    return true;
  }
  const bare = normalized.replace(/\.(?:service|socket|timer|target)$/, "");
  return (
    bare === "narin" ||
    bare === "narin-ops" ||
    bare.startsWith("narin-") ||
    bare.startsWith("narin_") ||
    bare.startsWith("narin.")
  );
}

// --- Blueprint 02d Zod v4 Schemas (14 total for packs.ops_deploy) ---

export const OpsStatusInputSchema = z
  .object({
    service_name: z.string().regex(SERVICE_OR_APP_PATTERN).describe("Allowlisted systemd unit name")
  })
  .meta({ id: "OpsStatusInput", title: "ops_status Input" });
export type OpsStatusInput = z.infer<typeof OpsStatusInputSchema>;

export const OpsStatusOutputSchema = z
  .object({
    service_name: z.string(),
    active_state: z.string(),
    sub_state: z.string(),
    result: z.string(),
    main_pid: z.int().min(0),
    current_sha256: z.string().nullable()
  })
  .meta({ id: "OpsStatusOutput", title: "ops_status Output" });
export type OpsStatusOutput = z.infer<typeof OpsStatusOutputSchema>;

export const OpsLogsInputSchema = z
  .object({
    service_name: z.string().regex(SERVICE_OR_APP_PATTERN).describe("Allowlisted systemd unit name"),
    tail: z.int().min(1).max(200).default(100).describe("Bounded journalctl line count (1..200)")
  })
  .meta({ id: "OpsLogsInput", title: "ops_logs Input" });
export type OpsLogsInput = z.infer<typeof OpsLogsInputSchema>;

export const OpsLogsOutputSchema = z
  .object({
    service_name: z.string(),
    tainted: z.literal(true),
    lines: z.array(z.string())
  })
  .meta({ id: "OpsLogsOutput", title: "ops_logs Output" });
export type OpsLogsOutput = z.infer<typeof OpsLogsOutputSchema>;

export const OpsStageDeployInputSchema = z
  .object({
    app_id: z
      .string()
      .regex(SERVICE_OR_APP_PATTERN)
      .refine((v) => !isSelfProtectedDeployUnit(v), "narin/narin-ops units cannot be autonomously deployed")
      .describe("Allowlisted managed application ID"),
    artifact_sha256: z.string().regex(SHA256_HEX_PATTERN).describe("Immutable SHA-256 release digest"),
    evidence_path: z
      .string()
      .regex(EVIDENCE_PATH_PATTERN)
      .describe("Verified 512-byte offset-0 release test evidence path"),
    is_patch_release: z
      .boolean()
      .default(false)
      .describe("True only for bounded patch releases eligible for auto_promote_patch")
  })
  .meta({ id: "OpsStageDeployInput", title: "ops_stage_deploy Input" });
export type OpsStageDeployInput = z.infer<typeof OpsStageDeployInputSchema>;

export const OpsStageDeployOutputSchema = z
  .object({
    app_id: z.string(),
    artifact_sha256: z.string().regex(SHA256_HEX_PATTERN),
    staged_path: z.string(),
    smoke_passed: z.boolean(),
    outbox_id: z.string().nullable(),
    promotion_status: z.enum(["AWAITING_APPROVAL", "PENDING", "BLOCKED"])
  })
  .meta({ id: "OpsStageDeployOutput", title: "ops_stage_deploy Output" });
export type OpsStageDeployOutput = z.infer<typeof OpsStageDeployOutputSchema>;

export const OpsPromoteProdInputSchema = z
  .object({
    app_id: z
      .string()
      .regex(SERVICE_OR_APP_PATTERN)
      .refine((v) => !isSelfProtectedDeployUnit(v), "narin/narin-ops units cannot be autonomously promoted")
      .describe("Allowlisted managed application ID (cross-checked against outbox_effects.payload_json)"),
    artifact_sha256: z
      .string()
      .regex(SHA256_HEX_PATTERN)
      .describe("Staged SHA-256 release digest (cross-checked against outbox_effects.payload_json)"),
    outbox_id: z.string().min(1).describe("Approved outbox_effects identifier")
  })
  .meta({ id: "OpsPromoteProdInput", title: "ops_promote_prod Input" });
export type OpsPromoteProdInput = z.infer<typeof OpsPromoteProdInputSchema>;

export const OpsPromoteProdOutputSchema = z
  .object({
    app_id: z.string(),
    artifact_sha256: z.string().regex(SHA256_HEX_PATTERN),
    outcome: z.enum(["PROMOTED", "ROLLED_BACK", "FAILED"]),
    probe_seconds: z.int().min(1).max(120)
  })
  .meta({ id: "OpsPromoteProdOutput", title: "ops_promote_prod Output" });
export type OpsPromoteProdOutput = z.infer<typeof OpsPromoteProdOutputSchema>;

export const OpsRollbackProdInputSchema = z
  .object({
    app_id: z
      .string()
      .regex(SERVICE_OR_APP_PATTERN)
      .refine((v) => !isSelfProtectedDeployUnit(v), "narin/narin-ops units cannot be autonomously rolled back")
      .describe("Allowlisted managed application ID")
  })
  .meta({ id: "OpsRollbackProdInput", title: "ops_rollback_prod Input" });
export type OpsRollbackProdInput = z.infer<typeof OpsRollbackProdInputSchema>;

export const OpsRollbackProdOutputSchema = z
  .object({
    app_id: z.string(),
    active_sha256: z.string().nullable(),
    rolled_back: z.boolean()
  })
  .meta({ id: "OpsRollbackProdOutput", title: "ops_rollback_prod Output" });
export type OpsRollbackProdOutput = z.infer<typeof OpsRollbackProdOutputSchema>;

export const StagingSmokeInputSchema = z
  .object({
    app_id: z
      .string()
      .regex(SERVICE_OR_APP_PATTERN)
      .refine((v) => !isSelfProtectedDeployUnit(v), "narin/narin-ops units cannot run staging smoke")
      .describe("Allowlisted managed application ID"),
    artifact_sha256: z.string().regex(SHA256_HEX_PATTERN).describe("Staged SHA-256 release digest")
  })
  .meta({ id: "StagingSmokeInput", title: "staging_smoke Input" });
export type StagingSmokeInput = z.infer<typeof StagingSmokeInputSchema>;

export const StagingSmokeOutputSchema = z
  .object({
    app_id: z.string(),
    artifact_sha256: z.string().regex(SHA256_HEX_PATTERN),
    smoke_passed: z.boolean(),
    evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN)
  })
  .meta({ id: "StagingSmokeOutput", title: "staging_smoke Output" });
export type StagingSmokeOutput = z.infer<typeof StagingSmokeOutputSchema>;

export const VerifyReleaseInputSchema = z
  .object({
    app_id: z.string().regex(SERVICE_OR_APP_PATTERN).describe("Allowlisted managed application ID"),
    evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN).describe("512-byte offset-0 evidence log path")
  })
  .meta({ id: "VerifyReleaseInput", title: "verify_release Input" });
export type VerifyReleaseInput = z.infer<typeof VerifyReleaseInputSchema>;

export const VerifyReleaseOutputSchema = z
  .object({
    app_id: z.string(),
    evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN),
    exit_code: z.literal(0),
    verified: z.literal(true)
  })
  .meta({ id: "VerifyReleaseOutput", title: "verify_release Output" });
export type VerifyReleaseOutput = z.infer<typeof VerifyReleaseOutputSchema>;

// --- Blueprint 04d Exported Functions ---

const OutboxPayloadRecordSchema = z.looseObject({
  app_id: z.string().min(1).optional(),
  artifact_sha256: z.string().min(1).optional()
});

const PromotePayloadSchema = OutboxPayloadRecordSchema.extend({
  action: z.literal("promote-prod").optional(),
  app_id: z.string().min(1),
  artifact_sha256: z.string().min(1)
});

const OutboxApprovalRowSchema = z.object({
  exec_id: z.string().nullable(),
  payload_json: z.string(),
  status: z.string(),
  external_ack_at: z.number().int().nullable()
});

const OutboxRejectRowSchema = z.object({
  exec_id: z.string().nullable(),
  task_id: z.string().nullable()
});

const OutboxPromoteLookupRowSchema = z.object({
  outbox_id: z.string().min(1),
  exec_id: z.string().nullable(),
  task_id: z.string().nullable(),
  idempotency_key: z.string().min(1),
  effect_kind: z.string().min(1),
  payload_json: z.string(),
  status: z.string(),
  external_ack_at: z.number().int().nullable()
});

const RateLimitCountRowSchema = z.object({
  hourly_pr_count: z.number().int().nonnegative(),
  daily_pr_count: z.number().int().nonnegative()
});

export type StageCandidateInput = {
  readonly execId: string;
  readonly outboxId: string;
  readonly taskId: string;
  readonly agentId: string | null;
  readonly appId: string;
  readonly artifactSha256: string;
  readonly evidencePath: string;
  readonly isPatchRelease: boolean;
  readonly autoPromotePatchApps: readonly string[];
  readonly taintedContext: boolean;
  readonly nowMs: number;
};

export type StageCandidateResult = {
  readonly status: "AWAITING_APPROVAL" | "PENDING";
  readonly outboxId: string;
  readonly stagedPath: string;
};

export type PromoteOutboxRowInput = {
  readonly outbox_id: string;
  readonly idempotency_key: string;
  readonly payload_json: string;
  readonly status: string;
  readonly external_ack_at: number | null;
};

function isDbSession(target: DbWriteTarget): target is DbSession {
  return "withWriteTx" in target && typeof target.withWriteTx === "function";
}

function runWrite<T>(target: DbWriteTarget, fn: (tx: WriteTx) => T): T {
  return isDbSession(target) ? target.withWriteTx(fn) : fn(target);
}

function parseJsonObjectSafe(rawJson: string, context: string): unknown {
  try {
    return JSON.parse(rawJson);
  } catch (err) {
    throw new ValidationError(`${context}: invalid JSON`, { cause: err });
  }
}

/**
 * Stages a candidate release in staging, verifies 512-byte offset-0 evidence, and
 * records a narin_ops_action outbox row (AWAITING_APPROVAL unless auto-promote patch applies).
 */
export async function stageCandidateRelease(
  target: DbWriteTarget,
  hostOps: {
    stageDeploy: (
      appId: string,
      sha: string
    ) => Promise<
      Pick<
        HostOpsStageResult,
        "exitCode" | "smokePassed" | "stagedPath" | "activeVersion" | "candidateVersion" | "verifiedPatchRelease"
      >
    >;
  },
  verifyEvidenceFn: (evidencePath: string) => { readonly exitCode: number },
  input: StageCandidateInput
): Promise<StageCandidateResult> {
  if (isSelfProtectedDeployUnit(input.appId)) {
    throw new VetoError(`Autonomous deployment of narin/narin-ops unit "${input.appId}" is prohibited`);
  }
  if (input.taintedContext) {
    throw new SecurityError("SecurityError: TAINTED_CONTEXT_BLOCKED for ops_stage_deploy", {
      code: "TAINTED_CONTEXT_BLOCKED"
    });
  }

  const stageResult = await hostOps.stageDeploy(input.appId, input.artifactSha256);
  if (stageResult.exitCode !== 0 || !stageResult.smokePassed) {
    throw new StagingError(`StagingError: stage-deploy or staging_smoke failed for ${input.appId}`);
  }

  const verified = verifyEvidenceFn(input.evidencePath);
  if (verified.exitCode !== 0) {
    throw new VerificationError(`VerificationError: verify_release non-zero exit_code ${verified.exitCode}`);
  }

  const patchVerified =
    stageResult.verifiedPatchRelease === true ||
    (typeof stageResult.activeVersion === "string" &&
      typeof stageResult.candidateVersion === "string" &&
      isStrictSemverPatchIncrement(stageResult.activeVersion, stageResult.candidateVersion));
  const autoEligible =
    input.isPatchRelease &&
    patchVerified &&
    !input.taintedContext &&
    input.autoPromotePatchApps.includes(input.appId);
  const initialStatus = autoEligible ? "PENDING" : "AWAITING_APPROVAL";
  const payloadJson = JSON.stringify({
    action: "promote-prod",
    app_id: input.appId,
    artifact_sha256: input.artifactSha256,
    evidence_path: input.evidencePath
  });

  stageExecutionAndOutbox(target, {
    execId: input.execId,
    outboxId: input.outboxId,
    taskId: input.taskId,
    agentId: input.agentId,
    accountId: null,
    executionKind: "local_script",
    step: 1,
    effectKind: OutboxEffectKind.NARIN_OPS_ACTION,
    targetChannel: "narin-ops",
    evidencePath: input.evidencePath,
    payloadJson,
    status: initialStatus,
    nowMs: input.nowMs
  });

  return {
    status: initialStatus,
    outboxId: input.outboxId,
    stagedPath: stageResult.stagedPath
  };
}

/**
 * Transitions an AWAITING_APPROVAL outbox_effects row to PENDING inside BEGIN IMMEDIATE,
 * stamping approval metadata and enforcing optional rolling rate limits for external PRs.
 */
export function approveOutboxEffect(
  target: DbWriteTarget,
  outboxId: string,
  expectedKind: "narin_ops_action" | "github_external_pr",
  decidedBy: string,
  nowMs: number,
  rateLimits?: { readonly maxPerHour: number; readonly maxPerDay: number },
  prApprovalOptions?: { readonly shaPrefix?: string; readonly ackTainted?: boolean }
): { readonly approved: boolean; readonly outboxId: string } {
  return runWrite(target, (tx) => {
    const rawRow = tx
      .prepare(
        "SELECT exec_id, payload_json, status, external_ack_at FROM outbox_effects WHERE outbox_id = ? AND effect_kind = ?"
      )
      .get(outboxId, expectedKind);

    if (rawRow === undefined) {
      return { approved: false, outboxId };
    }
    const rowCheck = OutboxApprovalRowSchema.safeParse(rawRow);
    if (!rowCheck.success) {
      throw new ValidationError(`Invalid outbox_effects row: ${rowCheck.error.message}`);
    }
    const row = rowCheck.data;

    if (row.status !== "AWAITING_APPROVAL" || row.external_ack_at !== null) {
      return { approved: false, outboxId };
    }

    const parsedPayload = OutboxPayloadRecordSchema.safeParse(
      parseJsonObjectSafe(row.payload_json, "Invalid outbox payload")
    );
    if (!parsedPayload.success) {
      throw new ValidationError(`Invalid outbox payload: ${parsedPayload.error.message}`);
    }

    if (expectedKind === "github_external_pr") {
      if (parsedPayload.data["staged_while_tainted"] === true && prApprovalOptions?.ackTainted !== true) {
        throw new ApprovalError("External PR was staged while tainted_context=true; re-run with ackTainted=true");
      }
      const expectedSha = parsedPayload.data["diff_sha256"];
      if (typeof expectedSha !== "string" || !/^[a-f0-9]{64}$/i.test(expectedSha)) {
        throw new ApprovalError("External PR outbox payload is missing a valid diff_sha256", {
          code: "DIFF_SHA_MISSING"
        });
      }
      const prefix = prApprovalOptions?.shaPrefix?.trim().toLowerCase() ?? "";
      if (prefix.length < 6 || !/^[a-f0-9]+$/.test(prefix) || !expectedSha.toLowerCase().startsWith(prefix)) {
        throw new ApprovalError("External PR approval requires a matching >= 6-char diff_sha256 prefix", {
          code: "DIFF_SHA_MISMATCH"
        });
      }

      if (rateLimits) {
        const rawCounts = tx
          .prepare(
            "SELECT count(*) FILTER (WHERE updated_at >= ?) AS hourly_pr_count, count(*) AS daily_pr_count " +
              "FROM outbox_effects WHERE effect_kind = 'github_external_pr' AND status IN ('PENDING', 'DISPATCHING', 'ACKED', 'FAILED') AND updated_at >= ?"
          )
          .get(nowMs - 3_600_000, nowMs - 86_400_000);
        const countsCheck = RateLimitCountRowSchema.safeParse(rawCounts);
        if (!countsCheck.success) {
          throw new ValidationError(`Invalid rate-limit count query result: ${countsCheck.error.message}`);
        }
        const counts = countsCheck.data;
        if (counts.hourly_pr_count >= rateLimits.maxPerHour || counts.daily_pr_count >= rateLimits.maxPerDay) {
          throw new RateLimitError("RateLimitError: external PR approval would exceed rolling hourly or daily cap");
        }
      }
    }

    const updatedPayload = JSON.stringify({
      ...parsedPayload.data,
      approved_by: decidedBy,
      approved_at_ms: nowMs
    });

    const res = tx
      .prepare(
        "UPDATE outbox_effects SET status = 'PENDING', payload_json = ?, updated_at = ? " +
          "WHERE outbox_id = ? AND status = 'AWAITING_APPROVAL' AND external_ack_at IS NULL AND effect_kind = ?"
      )
      .run(updatedPayload, nowMs, outboxId, expectedKind);

    return {
      approved: Number(res.changes) === 1,
      outboxId
    };
  });
}

/**
 * Rejects an AWAITING_APPROVAL outbox_effects row and marks linked RUNNING execution/task FAILED.
 */
export function rejectOutboxEffect(
  target: DbWriteTarget,
  outboxId: string,
  expectedKind: "narin_ops_action" | "github_external_pr",
  nowMs: number
): boolean {
  return runWrite(target, (tx) => {
    const rawRow = tx
      .prepare(
        "SELECT exec_id, task_id FROM outbox_effects " +
          "WHERE outbox_id = ? AND status = 'AWAITING_APPROVAL' AND external_ack_at IS NULL AND effect_kind = ?"
      )
      .get(outboxId, expectedKind);

    if (rawRow === undefined) {
      return false;
    }
    const rowCheck = OutboxRejectRowSchema.safeParse(rawRow);
    if (!rowCheck.success) {
      throw new ValidationError(`Invalid outbox_effects row: ${rowCheck.error.message}`);
    }
    const row = rowCheck.data;

    const res = tx
      .prepare(
        "UPDATE outbox_effects SET status = 'REJECTED', updated_at = ? " +
          "WHERE outbox_id = ? AND status = 'AWAITING_APPROVAL' AND external_ack_at IS NULL AND effect_kind = ?"
      )
      .run(nowMs, outboxId, expectedKind);

    if (Number(res.changes) === 1) {
      if (row.exec_id !== null) {
        tx.prepare(
          "UPDATE executions SET status = 'FAILED', error_code = 'OUTBOX_REJECTED', finished_at = COALESCE(finished_at, ?) " +
            "WHERE exec_id = ? AND status = 'RUNNING'"
        ).run(nowMs, row.exec_id);
      }
      if (row.task_id !== null) {
        tx.prepare(
          "UPDATE tasks SET status = 'FAILED', status_reason = 'OUTBOX_REJECTED', updated_at = ? " +
            "WHERE task_id = ? AND status = 'RUNNING'"
        ).run(nowMs, row.task_id);
      }
    }

    return Number(res.changes) === 1;
  });
}

/**
 * Atomically claims a PENDING narin_ops_action outbox row (PENDING -> DISPATCHING),
 * executes promoteProd outside SQLite locks, triggers rollbackProd ONLY when swapped === true
 * and outcome !== "ROLLED_BACK", and finalizes outbox/execution/task status.
 */
export async function promoteProdWithAutoRollback(
  target: DbWriteTarget,
  hostOps: {
    promoteProd: (
      appId: string,
      sha: string,
      probeSeconds: number
    ) => Promise<Pick<HostOpsPromoteResult, "exitCode" | "swapped" | "outcome" | "activeSha256">>;
    rollbackProd: (appId: string) => Promise<Pick<HostOpsRollbackResult, "exitCode" | "activeSha256">>;
  },
  outboxRow: PromoteOutboxRowInput,
  nowFn: () => number,
  probeWindowMs = DEFAULT_PROBE_WINDOW_MS
): Promise<{ readonly outcome: "PROMOTED" | "ROLLED_BACK" | "FAILED"; readonly outboxId: string }> {
  const payloadParsed = PromotePayloadSchema.safeParse(
    parseJsonObjectSafe(outboxRow.payload_json, "Invalid deploy payload")
  );
  if (!payloadParsed.success) {
    throw new ValidationError(`Invalid deploy payload: ${payloadParsed.error.message}`);
  }
  const parsed = payloadParsed.data;
  if (isSelfProtectedDeployUnit(parsed.app_id)) {
    throw new VetoError(`narin/narin-ops unit "${parsed.app_id}" cannot be promoted autonomously`);
  }

  if (!claimPendingOutbox(target, outboxRow.outbox_id, OutboxEffectKind.NARIN_OPS_ACTION, nowFn())) {
    throw new IdempotencyError(`Outbox "${outboxRow.outbox_id}" is not claimable (must be PENDING)`);
  }

  const probeSeconds = Math.max(1, Math.min(120, Math.floor(probeWindowMs / 1000)));
  let promoteRes: Pick<HostOpsPromoteResult, "exitCode" | "swapped" | "outcome" | "activeSha256">;
  try {
    promoteRes = await hostOps.promoteProd(parsed.app_id, parsed.artifact_sha256, probeSeconds);
  } catch (err) {
    const failMs = nowFn();
    runWrite(target, (tx) => {
      const linked = tx
        .prepare("SELECT exec_id, task_id FROM outbox_effects WHERE outbox_id = ?")
        .get(outboxRow.outbox_id) as { exec_id: string | null; task_id: string | null } | undefined;
      tx.prepare(
        "UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE outbox_id = ? AND external_ack_at IS NULL"
      ).run(failMs, outboxRow.outbox_id);
      if (linked?.exec_id) {
        tx.prepare(
          "UPDATE executions SET status = 'FAILED', error_code = 'PROMOTE_IPC_ERROR', finished_at = ? WHERE exec_id = ?"
        ).run(failMs, linked.exec_id);
      }
      if (linked?.task_id) {
        tx.prepare(
          "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'PROMOTE_IPC_ERROR', updated_at = ? WHERE task_id = ?"
        ).run(failMs, linked.task_id);
      }
    });
    throw err;
  }

  const healthy = promoteRes.exitCode === 0 && promoteRes.outcome === "PROMOTED";
  if (!healthy) {
    let activeSha256: string | null = promoteRes.activeSha256;
    let rollbackFailed = false;
    if (promoteRes.swapped && promoteRes.outcome !== "ROLLED_BACK") {
      try {
        const rollbackRes = await hostOps.rollbackProd(parsed.app_id);
        activeSha256 = rollbackRes.activeSha256;
        if (rollbackRes.exitCode !== 0) {
          rollbackFailed = true;
        }
      } catch {
        rollbackFailed = true;
      }
    }
    const finalOutcome = promoteRes.swapped && !rollbackFailed ? "ROLLED_BACK" : "FAILED";
    const remoteRefPrefix = rollbackFailed ? "ROLLBACK_FAILED" : finalOutcome;
    const errCode = rollbackFailed
      ? "PROD_ROLLBACK_FAILED"
      : finalOutcome === "ROLLED_BACK"
        ? "PROD_ROLLBACK"
        : "PROD_PROMOTE_FAILED";
    const failedAtMs = nowFn();
    runWrite(target, (tx) => {
      const linked = tx
        .prepare("SELECT exec_id, task_id FROM outbox_effects WHERE outbox_id = ?")
        .get(outboxRow.outbox_id) as { exec_id: string | null; task_id: string | null } | undefined;
      tx.prepare(
        "UPDATE outbox_effects SET status = 'FAILED', remote_ref = ?, updated_at = ? WHERE outbox_id = ? AND external_ack_at IS NULL"
      ).run(`${remoteRefPrefix}:${activeSha256 ?? "none"}`, failedAtMs, outboxRow.outbox_id);
      if (linked?.exec_id) {
        tx.prepare(
          "UPDATE executions SET status = 'FAILED', error_code = ?, finished_at = ? WHERE exec_id = ?"
        ).run(errCode, failedAtMs, linked.exec_id);
      }
      if (linked?.task_id) {
        if (rollbackFailed) {
          tx.prepare(
            "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = ?, updated_at = ? WHERE task_id = ?"
          ).run(errCode, failedAtMs, linked.task_id);
        } else {
          tx.prepare(
            "UPDATE tasks SET status = 'FAILED', status_reason = ?, updated_at = ? WHERE task_id = ? AND status = 'RUNNING'"
          ).run(errCode, failedAtMs, linked.task_id);
        }
      }
    });
    return { outcome: finalOutcome, outboxId: outboxRow.outbox_id };
  }

  const promotedAtMs = nowFn();
  recordOutboxAck(target, outboxRow.idempotency_key, `PROMOTED:${parsed.artifact_sha256}`, promotedAtMs, {
    completeExecution: true,
    completeTask: true
  });
  return { outcome: "PROMOTED", outboxId: outboxRow.outbox_id };
}

// --- ToolPackPort Factory ---

export type CreateOpsDeployPackOptions = {
  readonly session: DbSession;
  readonly hostOps: HostOpsShimPort;
  readonly evidenceStore: EvidenceStore;
  readonly autoPromotePatchApps?: readonly string[];
  readonly healthProbeSeconds?: number;
  readonly defaultAgentId?: string | null;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

function eraseTool<TIn extends z.ZodType, TOut extends z.ZodType>(
  tool: ToolPackDescriptor<TIn, TOut>
): ErasedToolPackDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    mutating: tool.mutating,
    allowedWhenTainted: tool.allowedWhenTainted,
    execute: (ctx, input, signal) => tool.execute(ctx, input as z.infer<TIn>, signal)
  };
}

function buildRuntimeEvidencePathSchema(evidenceDir: string, description: string): z.ZodString {
  if (evidenceDir === DEFAULT_EVIDENCE_DIR) {
    return z.string().regex(EVIDENCE_PATH_PATTERN).describe(description);
  }
  const canonicalPrefix = evidenceDir.endsWith(path.sep) ? evidenceDir : `${evidenceDir}${path.sep}`;
  return z
    .string()
    .refine(
      (candidate) => {
        if (EVIDENCE_PATH_PATTERN.test(candidate)) {
          return true;
        }
        const resolved = path.resolve(candidate);
        return (
          resolved.startsWith(canonicalPrefix) &&
          path.dirname(resolved) === evidenceDir &&
          EVIDENCE_BASENAME_PATTERN.test(path.basename(resolved))
        );
      },
      `Evidence path must target a .log file under "${evidenceDir}"`
    )
    .describe(description);
}

function readDbTaskTaintedAndAgent(
  session: DbSession,
  taskId: string
): { readonly tainted: boolean; readonly agentId: string | null } {
  return session.withReadTx((tx) => {
    const row = tx
      .prepare("SELECT tainted_context, agent_id FROM tasks WHERE task_id = ?")
      .get(taskId) as { tainted_context?: unknown; agent_id?: unknown } | undefined;
    if (!row) {
      return { tainted: true, agentId: null };
    }
    return {
      tainted: row.tainted_context === 1,
      agentId: typeof row.agent_id === "string" && row.agent_id.length > 0 ? row.agent_id : null
    };
  });
}

function makeTurnStateForLatch(ctx: ToolExecutionContext): TurnSecurityContext {
  return {
    taskId: ctx.taskId,
    tier: "medium",
    sourceChannel: ctx.sourceChannel,
    isScheduledCron: ctx.isScheduledCron,
    tainted_context: ctx.taintedContext,
    userIntentProvenance: ctx.userIntentProvenance
  };
}

function sanitizeExecIdSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);
  return cleaned.length > 0 ? cleaned : "exec";
}

/**
 * Creates the lazy-loadable packs.ops_deploy ToolPackPort (FORK-6 Option A / ADR-0021).
 */
export function createOpsDeployPack(options: CreateOpsDeployPackOptions): ToolPackPort {
  const { session, hostOps, evidenceStore, logger } = options;
  const clock = options.clock ?? new SystemClock();
  const autoPromotePatchApps = [...(options.autoPromotePatchApps ?? [])];
  const probeSeconds = Math.max(1, Math.min(120, options.healthProbeSeconds ?? 30));
  const probeWindowMs = probeSeconds * 1000;

  const isCustomEvidenceDir = evidenceStore.evidenceDir !== DEFAULT_EVIDENCE_DIR;

  const runtimeStageDeployInputSchema = isCustomEvidenceDir
    ? OpsStageDeployInputSchema.extend({
        evidence_path: buildRuntimeEvidencePathSchema(
          evidenceStore.evidenceDir,
          "Verified 512-byte offset-0 release test evidence path"
        )
      })
    : OpsStageDeployInputSchema;

  const runtimeStagingSmokeOutputSchema = isCustomEvidenceDir
    ? StagingSmokeOutputSchema.extend({
        evidence_path: buildRuntimeEvidencePathSchema(
          evidenceStore.evidenceDir,
          "512-byte offset-0 staging smoke evidence log path"
        )
      })
    : StagingSmokeOutputSchema;

  const runtimeVerifyReleaseInputSchema = isCustomEvidenceDir
    ? VerifyReleaseInputSchema.extend({
        evidence_path: buildRuntimeEvidencePathSchema(
          evidenceStore.evidenceDir,
          "512-byte offset-0 evidence log path"
        )
      })
    : VerifyReleaseInputSchema;

  const runtimeVerifyReleaseOutputSchema = isCustomEvidenceDir
    ? VerifyReleaseOutputSchema.extend({
        evidence_path: buildRuntimeEvidencePathSchema(
          evidenceStore.evidenceDir,
          "512-byte offset-0 evidence log path"
        )
      })
    : VerifyReleaseOutputSchema;

  const assertUntaintedTurn = (ctx: ToolExecutionContext, toolName: string): { readonly agentId: string | null } => {
    const dbState = readDbTaskTaintedAndAgent(session, ctx.taskId);
    if (ctx.taintedContext !== false || dbState.tainted) {
      throw new SecurityError(`SecurityError: TAINTED_CONTEXT_BLOCKED for mutating tool "${toolName}"`, {
        code: "TAINTED_CONTEXT_BLOCKED",
        details: { toolName, taskId: ctx.taskId }
      });
    }
    return { agentId: dbState.agentId };
  };

  const opsStatusTool = eraseTool({
    name: "ops_status",
    description: "Inspect read-only systemd status and current release SHA-256 for an allowlisted service",
    inputSchema: OpsStatusInputSchema,
    outputSchema: OpsStatusOutputSchema,
    mutating: false,
    allowedWhenTainted: true,
    async execute(_ctx, input) {
      const res = await hostOps.status(input.service_name);
      return {
        service_name: res.serviceName,
        active_state: res.activeState,
        sub_state: res.subState,
        result: res.result,
        main_pid: res.mainPid,
        current_sha256: res.currentSha256
      };
    }
  });

  const opsLogsTool = eraseTool({
    name: "ops_logs",
    description: "Read bounded journalctl logs for an allowlisted service (latches tainted_context = true)",
    inputSchema: OpsLogsInputSchema,
    outputSchema: OpsLogsOutputSchema,
    mutating: false,
    allowedWhenTainted: true,
    async execute(ctx, input) {
      const res = await hostOps.readLogs(input.service_name, input.tail);
      if (res.exitCode !== 0) {
        throw new NarinError(`ops_logs exited with non-zero code ${res.exitCode}`, {
          code: "OPS_LOGS_FAILED",
          details: { serviceName: input.service_name, exitCode: res.exitCode }
        });
      }
      const sourceLabel = `ops_logs:${input.service_name}`;
      latchTaintedContext(session, makeTurnStateForLatch(ctx), sourceLabel, clock.nowMs());
      const wrappedLines = res.lines.map((line) => wrapUntrustedExternalContent(sourceLabel, line));
      return {
        service_name: input.service_name,
        tainted: true as const,
        lines: wrappedLines
      };
    }
  });

  const verifyReleaseTool = eraseTool({
    name: "verify_release",
    description: "Verify a 512-byte offset-0 release test evidence log (never clears tainted_context)",
    inputSchema: runtimeVerifyReleaseInputSchema,
    outputSchema: runtimeVerifyReleaseOutputSchema,
    mutating: false,
    allowedWhenTainted: true,
    async execute(_ctx, input) {
      const verified = evidenceStore.verifyEvidenceHeader(input.evidence_path);
      if (verified.exitCode !== 0) {
        throw new VerificationError(
          `VerificationError: verify_release non-zero exit_code ${verified.exitCode} for "${input.app_id}"`,
          { details: { appId: input.app_id, exitCode: verified.exitCode } }
        );
      }
      return {
        app_id: input.app_id,
        evidence_path: input.evidence_path,
        exit_code: 0 as const,
        verified: true as const
      };
    }
  });

  const stagingSmokeTool = eraseTool({
    name: "staging_smoke",
    description: "Deploy candidate release to staging, run smoke checks, and write 512-byte offset-0 evidence",
    inputSchema: StagingSmokeInputSchema,
    outputSchema: runtimeStagingSmokeOutputSchema,
    mutating: true,
    allowedWhenTainted: false,
    async execute(ctx, input) {
      if (isSelfProtectedDeployUnit(input.app_id)) {
        throw new VetoError(`Autonomous staging smoke for "${input.app_id}" is prohibited`);
      }
      assertUntaintedTurn(ctx, "staging_smoke");

      const stageRes = await hostOps.stageDeploy(input.app_id, input.artifact_sha256);
      const smokePassed = stageRes.exitCode === 0 && stageRes.smokePassed;

      const execToken = `smoke-${sanitizeExecIdSegment(ctx.execId)}-${clock.nowMs()}`;
      const writer = evidenceStore.openWriter(
        execToken,
        `staging_smoke ${input.app_id} ${input.artifact_sha256}`
      );
      try {
        const body =
          stageRes.output.trim().length > 0
            ? stageRes.output
            : `app_id=${input.app_id} sha=${input.artifact_sha256} smoke_passed=${String(smokePassed)}\n`;
        writer.write(body);
        writer.finalize(smokePassed ? 0 : stageRes.exitCode === 0 ? 1 : stageRes.exitCode);
      } catch (err) {
        try {
          writer.finalize(1);
        } catch {
          // Ignore secondary finalize failure
        }
        throw err;
      }

      return {
        app_id: input.app_id,
        artifact_sha256: input.artifact_sha256,
        smoke_passed: smokePassed,
        evidence_path: writer.filePath
      };
    }
  });

  const opsStageDeployTool = eraseTool({
    name: "ops_stage_deploy",
    description:
      "Stage candidate release in /opt/apps/<app>/releases/<sha>, verify evidence, and queue narin_ops_action in outbox_effects",
    inputSchema: runtimeStageDeployInputSchema,
    outputSchema: OpsStageDeployOutputSchema,
    mutating: true,
    allowedWhenTainted: false,
    async execute(ctx, input) {
      if (isSelfProtectedDeployUnit(input.app_id)) {
        throw new VetoError(`Autonomous deployment of "${input.app_id}" is prohibited`);
      }
      const { agentId: taskAgentId } = assertUntaintedTurn(ctx, "ops_stage_deploy");
      const nowMs = clock.nowMs();
      const execId = generateUuidV7(nowMs);
      const outboxId = generateUuidV7(nowMs);
      const effectiveAgentId = options.defaultAgentId !== undefined ? options.defaultAgentId : taskAgentId;

      const staged = await stageCandidateRelease(
        session,
        hostOps,
        (evidencePath) => evidenceStore.verifyEvidenceHeader(evidencePath),
        {
          execId,
          outboxId,
          taskId: ctx.taskId,
          agentId: effectiveAgentId,
          appId: input.app_id,
          artifactSha256: input.artifact_sha256,
          evidencePath: input.evidence_path,
          isPatchRelease: input.is_patch_release,
          autoPromotePatchApps,
          taintedContext: false,
          nowMs
        }
      );

      logger?.info("Staged candidate release for production gate", {
        appId: input.app_id,
        artifactSha256: input.artifact_sha256,
        outboxId: staged.outboxId,
        promotionStatus: staged.status
      });

      return {
        app_id: input.app_id,
        artifact_sha256: input.artifact_sha256,
        staged_path: staged.stagedPath,
        smoke_passed: true,
        outbox_id: staged.outboxId,
        promotion_status: staged.status
      };
    }
  });

  const opsPromoteProdTool = eraseTool({
    name: "ops_promote_prod",
    description:
      "Promote an approved outbox_effects deploy to production with 30s health probe and automatic rollback on post-swap failure",
    inputSchema: OpsPromoteProdInputSchema,
    outputSchema: OpsPromoteProdOutputSchema,
    mutating: true,
    allowedWhenTainted: false,
    async execute(ctx, input) {
      if (isSelfProtectedDeployUnit(input.app_id)) {
        throw new VetoError(`Autonomous promotion of "${input.app_id}" is prohibited`);
      }
      assertUntaintedTurn(ctx, "ops_promote_prod");

      const outboxRow = session.withReadTx((tx) =>
        tx
          .prepare(
            "SELECT outbox_id, exec_id, task_id, idempotency_key, effect_kind, payload_json, status, external_ack_at FROM outbox_effects WHERE outbox_id = ?"
          )
          .get(input.outbox_id)
      );
      if (outboxRow === undefined) {
        throw new ApprovalError(`Outbox deploy "${input.outbox_id}" was not found`, {
          code: "OUTBOX_NOT_FOUND",
          details: { outboxId: input.outbox_id }
        });
      }
      const parsedRow = OutboxPromoteLookupRowSchema.safeParse(outboxRow);
      if (!parsedRow.success) {
        throw new ValidationError(`Invalid outbox_effects row: ${parsedRow.error.message}`);
      }
      const row = parsedRow.data;
      if (row.effect_kind !== OutboxEffectKind.NARIN_OPS_ACTION) {
        throw new ValidationError(
          `Outbox "${input.outbox_id}" has effect_kind "${row.effect_kind}", expected "narin_ops_action"`
        );
      }

      const payloadCheck = PromotePayloadSchema.safeParse(
        parseJsonObjectSafe(row.payload_json, "Invalid outbox deploy payload")
      );
      if (!payloadCheck.success) {
        throw new ValidationError(`Invalid outbox deploy payload: ${payloadCheck.error.message}`);
      }
      if (
        payloadCheck.data.app_id !== input.app_id ||
        payloadCheck.data.artifact_sha256 !== input.artifact_sha256
      ) {
        throw new SecurityError(
          `SecurityError: ops_promote_prod arguments do not match outbox "${input.outbox_id}" payload_json`,
          {
            code: "OUTBOX_PAYLOAD_MISMATCH",
            details: {
              outboxId: input.outbox_id,
              expectedAppId: payloadCheck.data.app_id,
              providedAppId: input.app_id
            }
          }
        );
      }

      if (row.status === "AWAITING_APPROVAL") {
        throw new ApprovalError(
          `Outbox deploy "${input.outbox_id}" is AWAITING_APPROVAL; approve via /approve deploy ${input.outbox_id}`,
          {
            code: "OUTBOX_NOT_AWAITING_APPROVAL",
            details: { outboxId: input.outbox_id, status: row.status }
          }
        );
      }

      const result = await promoteProdWithAutoRollback(
        session,
        hostOps,
        row,
        () => clock.nowMs(),
        probeWindowMs
      );

      return {
        app_id: input.app_id,
        artifact_sha256: input.artifact_sha256,
        outcome: result.outcome,
        probe_seconds: probeSeconds
      };
    }
  });

  const opsRollbackProdTool = eraseTool({
    name: "ops_rollback_prod",
    description: "Roll back production symlink (current -> previous) for an allowlisted managed application",
    inputSchema: OpsRollbackProdInputSchema,
    outputSchema: OpsRollbackProdOutputSchema,
    mutating: true,
    allowedWhenTainted: false,
    async execute(ctx, input) {
      if (isSelfProtectedDeployUnit(input.app_id)) {
        throw new VetoError(`Autonomous rollback of "${input.app_id}" is prohibited`);
      }
      assertUntaintedTurn(ctx, "ops_rollback_prod");
      const nowMs = clock.nowMs();
      const outboxId = `ob_${generateUuidV7(nowMs)}`;
      const payloadJson = JSON.stringify({
        action: "rollback-prod",
        app_id: input.app_id
      });
      const idempotencyKey = `rollback:${ctx.taskId}:${ctx.execId}:${input.app_id}:${nowMs}`;

      session.withWriteTx((tx) => {
        const taskExists =
          tx.prepare("SELECT 1 FROM tasks WHERE task_id = ? LIMIT 1").get(ctx.taskId) !== undefined;
        const execExists =
          tx.prepare("SELECT 1 FROM executions WHERE exec_id = ? LIMIT 1").get(ctx.execId) !== undefined;
        tx.prepare(
          `INSERT INTO outbox_effects (
             outbox_id, exec_id, task_id, step, idempotency_key,
             effect_kind, target_channel, payload_json, status,
             created_at, updated_at
           ) VALUES (?, ?, ?, 1, ?, ?, 'host_ops', ?, 'DISPATCHING', ?, ?)`
        ).run(
          outboxId,
          execExists ? ctx.execId : null,
          taskExists ? ctx.taskId : null,
          idempotencyKey,
          OutboxEffectKind.NARIN_OPS_ACTION,
          payloadJson,
          nowMs,
          nowMs
        );
      });

      let res: HostOpsRollbackResult;
      try {
        res = await hostOps.rollbackProd(input.app_id);
      } catch (err) {
        const failMs = clock.nowMs();
        session.withWriteTx((tx) => {
          tx.prepare(
            `UPDATE outbox_effects
             SET status = 'FAILED',
                 remote_ref = ?,
                 updated_at = ?
             WHERE outbox_id = ?`
          ).run(err instanceof Error ? err.message : String(err), failMs, outboxId);
        });
        throw err;
      }

      const endMs = clock.nowMs();
      session.withWriteTx((tx) => {
        if (res.exitCode === 0) {
          tx.prepare(
            `UPDATE outbox_effects
             SET status = 'ACKED',
                 remote_ref = ?,
                 external_ack_at = ?,
                 updated_at = ?
             WHERE outbox_id = ?`
          ).run(res.activeSha256 ?? input.app_id, endMs, endMs, outboxId);
        } else {
          tx.prepare(
            `UPDATE outbox_effects
             SET status = 'FAILED',
                 remote_ref = ?,
                 updated_at = ?
             WHERE outbox_id = ?`
          ).run(res.output || `rollback-prod exited with code ${res.exitCode}`, endMs, outboxId);
        }
      });

      return {
        app_id: res.appId,
        active_sha256: res.activeSha256,
        rolled_back: res.exitCode === 0
      };
    }
  });

  const tools: readonly ErasedToolPackDescriptor[] = [
    opsStatusTool,
    opsLogsTool,
    verifyReleaseTool,
    stagingSmokeTool,
    opsStageDeployTool,
    opsPromoteProdTool,
    opsRollbackProdTool
  ];

  return {
    packId: "ops_deploy",
    tools() {
      return tools;
    }
  };
}
