import { randomInt } from "node:crypto";
import { z } from "zod/v4";
import {
  AuditorVerdictSeveritySchema,
  StorageError,
  SystemClock,
  TaskKindSchema,
  ValidationError,
  isNarinError,
  type AuditorVerdictSeverity,
  type Clock,
  type DbSession,
  type Logger,
  type TaskKind
} from "../../shared/index.ts";
import { stripOuterJsonFence, stripThinkingTags } from "./llm-client.ts";

export const AUDITOR_SILENT_SUCCESS_MODULO = 10;

export const AuditorVerdictSchema = z
  .object({
    severity: AuditorVerdictSeveritySchema.describe(
      "Scoped auditor verdict severity: NONE, WARN_DEGRADED, or VETO_BLOCKING."
    ),
    reason: z
      .string()
      .min(1)
      .max(500)
      .describe("Concise factual justification for the auditor verdict."),
    conflict_detected: z
      .boolean()
      .default(false)
      .describe("Whether a rule, precedent, or evidence conflict was detected."),
    evidence_paths: z
      .array(z.string().min(1).max(256))
      .max(16)
      .default([])
      .describe("Optional evidence paths inspected during the audit.")
  })
  .strict()
  .describe("Structured verdict returned by the Exception-Only Auditor.")
  .meta({ id: "AuditorVerdict", title: "Exception Auditor Verdict" });

export type AuditorVerdict = z.infer<typeof AuditorVerdictSchema>;

export type AuditorTriggerInput = {
  readonly taskKind: TaskKind;
  readonly conflictDetected: boolean | 0 | 1;
  readonly isPreCompleted?: boolean;
};

export type ApplyAuditorVerdictResult = {
  readonly executionUpdated: boolean;
  readonly taskVetoed: boolean;
  readonly severity: AuditorVerdictSeverity;
};

export type AuditorEvaluatorContext = {
  readonly taskId: string;
  readonly execId: string;
  readonly taskKind: TaskKind;
  readonly conflictDetected: boolean;
  readonly evidencePath: string | null;
  readonly summary?: string;
  readonly taintedContext?: boolean;
  readonly signal?: AbortSignal;
};

export type AuditorEvaluatorFn = (context: AuditorEvaluatorContext) => Promise<unknown> | unknown;

export type AuditorAuditInput = {
  readonly taskId: string;
  readonly execId: string;
  readonly taskKind: TaskKind;
  readonly conflictDetected: boolean | 0 | 1;
  readonly isPreCompleted?: boolean;
  readonly evidencePath?: string | null;
  readonly summary?: string;
  readonly taintedContext?: boolean;
  readonly signal?: AbortSignal;
  readonly nowMs?: number;
  readonly evaluate?: AuditorEvaluatorFn;
};

export type AuditorAuditResult = {
  readonly woken: boolean;
  readonly applied: boolean;
  readonly verdict: AuditorVerdict | null;
  readonly executionUpdated: boolean;
  readonly taskVetoed: boolean;
};

export type AuditorServiceOptions = {
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly rngInt?: (maxExclusive: number) => number;
  readonly evaluate?: AuditorEvaluatorFn;
};

export interface AuditorService {
  shouldWake(trigger: AuditorTriggerInput): boolean;
  applyVerdict(
    taskId: string,
    execId: string,
    severity: AuditorVerdictSeverity,
    reason: string,
    nowMs?: number
  ): ApplyAuditorVerdictResult;
  auditExecution(input: AuditorAuditInput): Promise<AuditorAuditResult>;
}

const NonEmptyIdSchema = z.string().min(1).max(256);
const EpochMsSchema = z.number().int().nonnegative();

function defaultRngInt(maxExclusive: number): number {
  return randomInt(maxExclusive);
}

function parseAuditorVerdictPayload(rawPayload: unknown): AuditorVerdict {
  let candidate: unknown = rawPayload;
  if (typeof rawPayload === "string") {
    const cleaned = stripOuterJsonFence(stripThinkingTags(rawPayload));
    if (cleaned.length === 0) {
      throw new ValidationError("AuditorVerdict payload cannot be empty or free-form prose");
    }
    try {
      candidate = JSON.parse(cleaned) as unknown;
    } catch (err) {
      throw new ValidationError("AuditorVerdict string payload must be valid JSON", {
        cause: err
      });
    }
  }

  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new ValidationError("AuditorVerdict payload must be a structured JSON object");
  }

  const parsed = AuditorVerdictSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new ValidationError(`Invalid AuditorVerdict payload: ${parsed.error.message}`, {
      details: { issues: parsed.error.issues }
    });
  }
  return parsed.data;
}

/**
 * Determines whether the Exception-Only Auditor must wake:
 * 1) taskKind === "probe_anomaly"
 * 2) taskKind === "audit_recovery"
 * 3) conflictDetected === true || conflictDetected === 1
 * 4) 10% silent-success sampling pre-COMPLETED (rngInt(10) === 0)
 */
export function shouldWakeAuditor(
  trigger: AuditorTriggerInput,
  rngInt: (maxExclusive: number) => number = defaultRngInt
): boolean {
  const kindCheck = TaskKindSchema.safeParse(trigger.taskKind);
  if (!kindCheck.success) {
    throw new ValidationError(`Invalid taskKind for shouldWakeAuditor: ${kindCheck.error.message}`);
  }

  if (
    kindCheck.data === "probe_anomaly" ||
    kindCheck.data === "audit_recovery" ||
    trigger.conflictDetected === true ||
    trigger.conflictDetected === 1
  ) {
    return true;
  }

  if (trigger.isPreCompleted === false) {
    return false;
  }

  return rngInt(AUDITOR_SILENT_SUCCESS_MODULO) === 0;
}

/**
 * Applies a scoped auditor verdict inside session.withWriteTx guarded by WHERE status = 'RUNNING'.
 * VETO_BLOCKING freezes strictly the affected task_id and marks the execution VETOED.
 * WARN_DEGRADED and NONE record verdict_severity on executions without halting task queues.
 */
export function applyAuditorVerdict(
  session: DbSession,
  taskId: string,
  execId: string,
  severity: AuditorVerdictSeverity,
  reason: string,
  nowMs: number
): ApplyAuditorVerdictResult {
  const safeTaskId = NonEmptyIdSchema.safeParse(taskId);
  if (!safeTaskId.success) {
    throw new ValidationError(`Invalid taskId: ${safeTaskId.error.message}`);
  }
  const safeExecId = NonEmptyIdSchema.safeParse(execId);
  if (!safeExecId.success) {
    throw new ValidationError(`Invalid execId: ${safeExecId.error.message}`);
  }
  const safeSeverity = AuditorVerdictSeveritySchema.safeParse(severity);
  if (!safeSeverity.success) {
    throw new ValidationError(`Invalid verdict severity: ${safeSeverity.error.message}`);
  }
  if (typeof reason !== "string") {
    throw new ValidationError("Auditor verdict reason must be a string");
  }
  const safeNowMs = EpochMsSchema.safeParse(nowMs);
  if (!safeNowMs.success) {
    throw new ValidationError(`Invalid nowMs: ${safeNowMs.error.message}`);
  }

  try {
    return session.withWriteTx((tx) => {
      if (safeSeverity.data === "VETO_BLOCKING") {
        const execResult = tx
          .prepare(
            `UPDATE executions
             SET status = 'VETOED',
                 verdict_severity = 'VETO_BLOCKING',
                 error_summary = ?,
                 finished_at = ?
             WHERE exec_id = ? AND status = 'RUNNING'`
          )
          .run(reason, safeNowMs.data, safeExecId.data);

        const taskResult = tx
          .prepare(
            `UPDATE tasks
             SET status = 'VETO_BLOCKING',
                 status_reason = ?,
                 updated_at = ?
             WHERE task_id = ? AND status = 'RUNNING'`
          )
          .run(reason, safeNowMs.data, safeTaskId.data);

        return {
          executionUpdated: Number(execResult.changes) > 0,
          taskVetoed: Number(taskResult.changes) > 0,
          severity: "VETO_BLOCKING"
        };
      }

      const execResult = tx
        .prepare(
          `UPDATE executions
           SET verdict_severity = CASE
             WHEN verdict_severity = 'WARN_DEGRADED' AND ? = 'NONE' THEN 'WARN_DEGRADED'
             ELSE ?
           END
           WHERE exec_id = ? AND status = 'RUNNING'`
        )
        .run(safeSeverity.data, safeSeverity.data, safeExecId.data);

      return {
        executionUpdated: Number(execResult.changes) > 0,
        taskVetoed: false,
        severity: safeSeverity.data
      };
    });
  } catch (err) {
    if (isNarinError(err)) {
      throw err;
    }
    throw new StorageError(
      `applyAuditorVerdict failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
}

/**
 * Creates the Exception-Only AuditorService with deterministic wake gating and scoped verdict persistence.
 */
export function createAuditorService(options: AuditorServiceOptions): AuditorService {
  const clock = options.clock ?? new SystemClock();
  const rngInt = options.rngInt ?? defaultRngInt;
  const { session, logger } = options;

  return {
    shouldWake(trigger: AuditorTriggerInput): boolean {
      return shouldWakeAuditor(trigger, rngInt);
    },

    applyVerdict(
      taskId: string,
      execId: string,
      severity: AuditorVerdictSeverity,
      reason: string,
      nowMs = clock.nowMs()
    ): ApplyAuditorVerdictResult {
      return applyAuditorVerdict(session, taskId, execId, severity, reason, nowMs);
    },

    async auditExecution(input: AuditorAuditInput): Promise<AuditorAuditResult> {
      const taskIdCheck = NonEmptyIdSchema.safeParse(input.taskId);
      if (!taskIdCheck.success) {
        throw new ValidationError(`Invalid taskId: ${taskIdCheck.error.message}`);
      }
      const execIdCheck = NonEmptyIdSchema.safeParse(input.execId);
      if (!execIdCheck.success) {
        throw new ValidationError(`Invalid execId: ${execIdCheck.error.message}`);
      }

      const woken = shouldWakeAuditor(
        {
          taskKind: input.taskKind,
          conflictDetected: input.conflictDetected,
          isPreCompleted: input.isPreCompleted
        },
        rngInt
      );

      if (!woken) {
        return {
          woken: false,
          applied: false,
          verdict: null,
          executionUpdated: false,
          taskVetoed: false
        };
      }

      const evaluator = input.evaluate ?? options.evaluate;
      if (!evaluator) {
        throw new ValidationError("AuditorService.auditExecution requires an evaluate callback when woken");
      }

      const conflictBool = input.conflictDetected === true || input.conflictDetected === 1;
      const rawVerdict = await evaluator({
        taskId: taskIdCheck.data,
        execId: execIdCheck.data,
        taskKind: input.taskKind,
        conflictDetected: conflictBool,
        evidencePath: input.evidencePath ?? null,
        summary: input.summary,
        taintedContext: input.taintedContext ?? false,
        ...(input.signal !== undefined ? { signal: input.signal } : {})
      });

      const verdict = parseAuditorVerdictPayload(rawVerdict);
      const nowMs = input.nowMs ?? clock.nowMs();
      const appliedResult = applyAuditorVerdict(
        session,
        taskIdCheck.data,
        execIdCheck.data,
        verdict.severity,
        verdict.reason,
        nowMs
      );

      if (verdict.conflict_detected && verdict.severity !== "VETO_BLOCKING") {
        session.withWriteTx((tx) => {
          tx.prepare(
            `UPDATE tasks
             SET conflict_detected = 1,
                 updated_at = ?
             WHERE task_id = ? AND status = 'RUNNING'`
          ).run(nowMs, taskIdCheck.data);
        });
      }

      logger?.info("Exception auditor verdict applied", {
        task_id: taskIdCheck.data,
        exec_id: execIdCheck.data,
        severity: verdict.severity,
        conflict_detected: verdict.conflict_detected,
        execution_updated: appliedResult.executionUpdated,
        task_vetoed: appliedResult.taskVetoed
      });

      return {
        woken: true,
        applied: appliedResult.executionUpdated,
        verdict,
        executionUpdated: appliedResult.executionUpdated,
        taskVetoed: appliedResult.taskVetoed
      };
    }
  };
}
