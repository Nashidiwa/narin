import { z } from "zod/v4";
import {
  AgentTierSchema,
  GuardrailError,
  StorageError,
  TaskStatus,
  ValidationError,
  type AgentTier,
  type DbSession
} from "../../shared/index.ts";

export const MAX_ESCALATIONS = 1;
export const DEFAULT_MAX_LLM_TURNS_PER_TASK = 8;

const EscalationTargetTierSchema = z.enum(["medium", "heavy"]);

export const EscalateTurnInputSchema = z
  .object({
    reason: z
      .string()
      .min(1)
      .max(500)
      .describe("Concise technical rationale explaining why escalation to a higher tier is needed"),
    target_tier: EscalationTargetTierSchema.default("heavy").describe(
      "Target LLM tier for subsequent turns (medium or heavy)"
    )
  })
  .describe("Input payload for the escalate_turn tool")
  .meta({ id: "EscalateTurnInput", title: "escalate_turn Input" });

export type EscalateTurnInput = z.infer<typeof EscalateTurnInputSchema>;

export type TurnEscalationState = {
  already_escalated: boolean;
};

export type EscalateTurnResult = {
  readonly escalated: boolean;
  readonly newTier: AgentTier;
  readonly quarantined: boolean;
};

const TaskEscalationRowSchema = z.object({
  status: z.string(),
  escalation_count: z.number().int().nonnegative(),
  llm_turn_count: z.number().int().nonnegative(),
  requested_tier: AgentTierSchema
});

const NonEmptyTaskIdSchema = z.string().min(1).max(256);
const ReasonSchema = z.string().min(1);
const EpochMsSchema = z.number().int().nonnegative();
const PositiveIntSchema = z.number().int().positive();

function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const summary = result.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(`${label}: ${summary}`, {
      details: { issues: result.error.issues }
    });
  }
  return result.data;
}

/**
 * Escalates a task's requested LLM tier while enforcing dual independent locks:
 * an in-memory per-turn lock (`turnState.already_escalated`) and persistent SQLite
 * caps (`tasks.escalation_count < MAX_ESCALATIONS`, `tasks.llm_turn_count < maxLlmTurns`).
 */
export function handleEscalateTurn(
  session: DbSession,
  taskId: string,
  turnState: TurnEscalationState,
  targetTier: "medium" | "heavy",
  reason: string,
  nowMs: number,
  maxLlmTurns: number = DEFAULT_MAX_LLM_TURNS_PER_TASK
): EscalateTurnResult {
  const validTaskId = parseOrThrow(NonEmptyTaskIdSchema, taskId, "Invalid taskId");
  const validTargetTier = parseOrThrow(EscalationTargetTierSchema, targetTier, "Invalid targetTier");
  const validReason = parseOrThrow(ReasonSchema, reason, "Invalid escalation reason");
  const validNowMs = parseOrThrow(EpochMsSchema, nowMs, "Invalid nowMs");
  const validMaxLlmTurns = parseOrThrow(PositiveIntSchema, maxLlmTurns, "Invalid maxLlmTurns");

  if (turnState.already_escalated) {
    throw new GuardrailError("escalate_turn blocked by in-memory already_escalated lock", {
      code: "TURN_ALREADY_ESCALATED",
      details: { taskId: validTaskId }
    });
  }

  const outcome = session.withWriteTx((tx): EscalateTurnResult => {
    const rawRow = tx
      .prepare("SELECT status, escalation_count, llm_turn_count, requested_tier FROM tasks WHERE task_id = ?")
      .get(validTaskId);

    if (rawRow === undefined) {
      throw new StorageError(`Unknown task_id: ${validTaskId}`, {
        code: "TASK_NOT_FOUND",
        details: { taskId: validTaskId }
      });
    }

    const task = parseOrThrow(TaskEscalationRowSchema, rawRow, "Invalid task row");

    if (
      task.status === TaskStatus.COMPLETED ||
      task.status === TaskStatus.FAILED ||
      task.status === TaskStatus.VETO_BLOCKING
    ) {
      throw new GuardrailError(`Cannot escalate task ${validTaskId} in terminal/vetoed state ${task.status}`, {
        code: "TASK_NOT_ESCALATABLE",
        details: { taskId: validTaskId, status: task.status }
      });
    }

    if (task.llm_turn_count >= validMaxLlmTurns) {
      tx.prepare(
        "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'MAX_LLM_TURNS_REACHED', updated_at = ? WHERE task_id = ?"
      ).run(validNowMs, validTaskId);

      return {
        escalated: false,
        newTier: task.requested_tier,
        quarantined: true
      };
    }

    if (task.escalation_count >= MAX_ESCALATIONS) {
      throw new GuardrailError(
        `Persistent tasks.escalation_count limit (${MAX_ESCALATIONS}) reached for task ${validTaskId}`,
        {
          code: "MAX_ESCALATIONS_REACHED",
          details: { taskId: validTaskId, escalationCount: task.escalation_count }
        }
      );
    }

    tx.prepare(
      `UPDATE tasks
       SET escalation_count = escalation_count + 1,
           requested_tier = ?,
           status_reason = CASE
             WHEN status_reason IN ('QUOTA_SINGLE_SLOT_WAKEUP', 'QUOTA_ROTATE_NEXT_ACCOUNT') THEN status_reason
             ELSE ?
           END,
           updated_at = ?
       WHERE task_id = ?`
    ).run(validTargetTier, `escalate_turn:${validReason.slice(0, 120)}`, validNowMs, validTaskId);

    return {
      escalated: true,
      newTier: validTargetTier,
      quarantined: false
    };
  });

  if (outcome.escalated) {
    turnState.already_escalated = true;
  }

  return outcome;
}
