import { z } from "zod/v4";
import {
  BudgetExceededError,
  ConflictError,
  GuardrailError,
  StorageError,
  SystemClock,
  ValidationError,
  generateUuidV7,
  isNarinError,
  type Clock,
  type DbSession,
  type Logger,
  type PrecedentGovernancePort,
  type PrecedentRecord
} from "../../shared/index.ts";

export const MAX_COUNCIL_ROUNDS = 2 as const;
export const DEFAULT_CONFLICT_TOKEN_BUDGET = 16_000;

const THINKING_TAG_RE = /<think>[\s\S]*?<\/think>/gi;

export const CouncilSpeakerRoleSchema = z
  .enum(["dispatcher", "auditor"])
  .describe("Authorized speaker role in a council conflict debate.")
  .meta({ id: "CouncilSpeakerRole", title: "Council Speaker Role" });

export type CouncilSpeakerRole = z.infer<typeof CouncilSpeakerRoleSchema>;

export const CouncilResolutionSchema = z
  .enum(["PENDING", "RESOLVED", "VETO_BLOCKING", "WARN_DEGRADED"])
  .describe("Round resolution state; PENDING is prohibited in round 2.")
  .meta({ id: "CouncilResolution", title: "Council Round Resolution" });

export type CouncilResolution = z.infer<typeof CouncilResolutionSchema>;
export type TerminalCouncilResolution = Exclude<CouncilResolution, "PENDING">;

export const CouncilClaimSchema = z
  .object({
    claim_id: z
      .string()
      .min(1)
      .max(64)
      .describe("Unique identifier for the structured claim within this debate round."),
    target_path: z
      .string()
      .min(1)
      .max(256)
      .describe("Repository, memory, or evidence path referenced by the claim."),
    action: z
      .enum(["keep", "modify", "reject"])
      .describe("Proposed disposition for target_path."),
    principle_ref: z
      .string()
      .min(1)
      .max(128)
      .describe("Governing principle or precedent reference justifying the claim."),
    risk_level: z
      .enum(["low", "medium", "high"])
      .describe("Assessed operational or security risk severity."),
    evidence_paths: z
      .array(z.string().min(1).max(256))
      .max(16)
      .describe("Bounded list of supporting evidence file paths.")
  })
  .strict()
  .describe("Structured JSON-diff claim emitted by a council speaker.")
  .meta({ id: "CouncilClaim", title: "Council JSON-Diff Claim" });

export type CouncilClaim = z.infer<typeof CouncilClaimSchema>;

export const CouncilRoundSchema = z
  .object({
    claims: z
      .array(CouncilClaimSchema)
      .min(1)
      .max(16)
      .describe("Non-empty bounded list of structured claims for the round."),
    resolution: CouncilResolutionSchema.describe(
      "Resolution emitted by the speaker; round 2 must emit a non-PENDING terminal resolution."
    )
  })
  .strict()
  .describe("Validated structured payload for a single council debate round.")
  .meta({ id: "CouncilRound", title: "Council Debate Round" });

export type CouncilRound = z.infer<typeof CouncilRoundSchema>;

export type CouncilRecordedRound = {
  readonly debateId: string;
  readonly taskId: string;
  readonly execId: string | null;
  readonly attempt: number;
  readonly round: 1 | 2;
  readonly speakerRole: CouncilSpeakerRole;
  readonly payload: CouncilRound;
  readonly createdAt: number;
};

export type CouncilPrecedentProposal = {
  readonly rule_text: string;
  readonly rationale: string;
};

export type CouncilSpeakerRoundEnvelope = {
  readonly payload: unknown;
  readonly tokensUsed?: number;
  readonly precedentProposal?: CouncilPrecedentProposal | null;
};

export type CouncilSpeakerRoundInput = {
  readonly taskId: string;
  readonly execId: string | null;
  readonly attempt: number;
  readonly round: 1 | 2;
  readonly speakerRole: CouncilSpeakerRole;
  readonly priorRounds: readonly CouncilRecordedRound[];
  readonly remainingConflictBudgetTokens: number;
  readonly conflictSummary?: string;
  readonly taintedContext?: boolean;
  readonly signal?: AbortSignal;
};

export type CouncilSpeakerRoundFn = (
  input: CouncilSpeakerRoundInput
) => Promise<CouncilSpeakerRoundEnvelope | unknown> | CouncilSpeakerRoundEnvelope | unknown;

export type CouncilArbiterOptions = {
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly precedentGovernance?: PrecedentGovernancePort;
  readonly runSpeakerRound?: CouncilSpeakerRoundFn;
  readonly conflictTokenBudget?: number;
};

export type CouncilArbitrationInput = {
  readonly taskId: string;
  readonly execId?: string | null;
  readonly attempt?: number;
  readonly conflictSummary?: string;
  readonly taintedContext?: boolean;
  readonly signal?: AbortSignal;
  readonly runSpeakerRound?: CouncilSpeakerRoundFn;
  readonly precedentProposal?: CouncilPrecedentProposal | null;
  readonly conflictTokenBudget?: number;
};

export type CouncilDebateResult = {
  readonly taskId: string;
  readonly execId: string | null;
  readonly attempt: number;
  readonly finalRound: 1 | 2;
  readonly resolution: TerminalCouncilResolution;
  readonly rounds: readonly CouncilRecordedRound[];
  readonly conflictTokensUsed: number;
  readonly stagedPrecedents: readonly PrecedentRecord[];
};

export interface CouncilArbiter {
  arbitrate(input: CouncilArbitrationInput): Promise<CouncilDebateResult>;
  recordRound(
    debateId: string,
    taskId: string,
    execId: string | null,
    attempt: number,
    round: 1 | 2,
    speakerRole: CouncilSpeakerRole,
    rawPayload: unknown,
    nowMs?: number
  ): CouncilResolution;
  listTaskDebates(taskId: string, attempt?: number): readonly CouncilRecordedRound[];
}

const NonEmptyStringSchema = z.string().min(1).max(256);
const PositiveIntSchema = z.number().int().min(1);
const EpochMsSchema = z.number().int().nonnegative();

const DebateRowSchema = z.object({
  debate_id: NonEmptyStringSchema,
  task_id: NonEmptyStringSchema,
  exec_id: NonEmptyStringSchema.nullable(),
  attempt: PositiveIntSchema,
  round: z.union([z.literal(1), z.literal(2)]),
  speaker_role: CouncilSpeakerRoleSchema,
  claims_json: z.string(),
  resolution: CouncilResolutionSchema,
  created_at: EpochMsSchema
});

function validateNonEmptyId(value: string, label: string): string {
  const parsed = NonEmptyStringSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(`Invalid ${label}: ${parsed.error.message}`);
  }
  return parsed.data;
}

function validateEpochMs(value: number, label: string): number {
  const parsed = EpochMsSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(`Invalid ${label}: ${parsed.error.message}`);
  }
  return parsed.data;
}

function stripThinkingTagsLocal(rawText: string): string {
  return rawText.replace(THINKING_TAG_RE, "").trim();
}

function parseCouncilRoundPayload(rawPayload: unknown): CouncilRound {
  let candidate: unknown = rawPayload;
  if (typeof rawPayload === "string") {
    const cleaned = stripThinkingTagsLocal(rawPayload);
    if (cleaned.length === 0) {
      throw new ValidationError("CouncilRound payload cannot be empty or free-form prose");
    }
    try {
      candidate = JSON.parse(cleaned) as unknown;
    } catch (err) {
      throw new ValidationError("CouncilRound string payload must be valid JSON without free-form prose", {
        cause: err
      });
    }
  }

  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new ValidationError("CouncilRound payload must be a structured JSON object");
  }

  const parsed = CouncilRoundSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new ValidationError(`Invalid CouncilRound JSON-diff payload: ${parsed.error.message}`, {
      details: { issues: parsed.error.issues }
    });
  }
  return parsed.data;
}

function mapSqliteInsertError(err: unknown, context: string): never {
  if (
    err instanceof ConflictError ||
    err instanceof ValidationError ||
    err instanceof GuardrailError ||
    err instanceof BudgetExceededError
  ) {
    throw err;
  }
  if (err !== null && typeof err === "object") {
    const record = err as { readonly message?: unknown; readonly cause?: unknown };
    const causeMsg =
      record.cause !== null && typeof record.cause === "object" && "message" in record.cause
        ? String((record.cause as { readonly message?: unknown }).message ?? "")
        : "";
    const msg = `${typeof record.message === "string" ? record.message : ""} ${causeMsg}`;
    if (msg.includes("UNIQUE constraint failed")) {
      throw new ConflictError(`${context}: duplicate council_debates entry`, { cause: err });
    }
    if (msg.includes("FOREIGN KEY constraint failed") || msg.includes("CHECK constraint failed")) {
      throw new ValidationError(`${context}: constraint violation (${msg.trim()})`, { cause: err });
    }
  }
  if (isNarinError(err)) {
    throw err;
  }
  throw new StorageError(`${context}: ${err instanceof Error ? err.message : String(err)}`, {
    cause: err
  });
}

function persistCouncilRoundInternal(
  session: DbSession,
  debateId: string,
  taskId: string,
  execId: string | null,
  attempt: number,
  round: 1 | 2,
  speakerRole: CouncilSpeakerRole,
  rawPayload: unknown,
  nowMs: number
): CouncilRound {
  const safeDebateId = validateNonEmptyId(debateId, "debateId");
  const safeTaskId = validateNonEmptyId(taskId, "taskId");
  const safeExecId = execId === null ? null : validateNonEmptyId(execId, "execId");
  const safeNowMs = validateEpochMs(nowMs, "nowMs");

  const attemptCheck = PositiveIntSchema.safeParse(attempt);
  if (!attemptCheck.success) {
    throw new ValidationError(`Invalid council attempt: ${attemptCheck.error.message}`);
  }

  if (round !== 1 && round !== 2) {
    throw new GuardrailError(`Council debate is strictly capped at 2 rounds; got round ${String(round)}`);
  }

  const roleCheck = CouncilSpeakerRoleSchema.safeParse(speakerRole);
  if (!roleCheck.success) {
    throw new ValidationError(`Invalid council speakerRole: ${roleCheck.error.message}`);
  }

  try {
    return session.withWriteTx((tx) => {
      const taskRow = tx
        .prepare("SELECT conflict_detected FROM tasks WHERE task_id = ?")
        .get(safeTaskId) as { readonly conflict_detected?: unknown } | undefined;

      if (!taskRow || taskRow.conflict_detected !== 1) {
        throw new GuardrailError(
          `Council debate requires tasks.conflict_detected === 1 for task "${safeTaskId}"`
        );
      }

      const parsedRound = parseCouncilRoundPayload(rawPayload);
      if (round === 2 && parsedRound.resolution === "PENDING") {
        throw new GuardrailError("Council round 2 must emit a terminal resolution (non-PENDING)");
      }

      tx.prepare(
        `INSERT INTO council_debates (
           debate_id, task_id, exec_id, attempt, round, speaker_role, claims_json, resolution, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        safeDebateId,
        safeTaskId,
        safeExecId,
        attemptCheck.data,
        round,
        roleCheck.data,
        JSON.stringify(parsedRound.claims),
        parsedRound.resolution,
        safeNowMs
      );

      return parsedRound;
    });
  } catch (err) {
    mapSqliteInsertError(err, "recordCouncilRound");
  }
}

/**
 * Validates and persists a single conflict-only council debate round inside session.withWriteTx.
 */
export function recordCouncilRound(
  session: DbSession,
  debateId: string,
  taskId: string,
  execId: string | null,
  attempt: number,
  round: 1 | 2,
  speakerRole: CouncilSpeakerRole,
  rawPayload: unknown,
  nowMs: number
): CouncilResolution {
  const parsedRound = persistCouncilRoundInternal(
    session,
    debateId,
    taskId,
    execId,
    attempt,
    round,
    speakerRole,
    rawPayload,
    nowMs
  );
  return parsedRound.resolution;
}

function estimatePayloadTokens(payload: unknown): number {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload) ?? "";
  return Math.max(1, Math.ceil(serialized.length / 4));
}

function unwrapSpeakerResult(rawResult: CouncilSpeakerRoundEnvelope | unknown): {
  readonly payload: unknown;
  readonly tokensUsed: number;
  readonly precedentProposal: CouncilPrecedentProposal | null;
} {
  if (
    rawResult !== null &&
    typeof rawResult === "object" &&
    !Array.isArray(rawResult) &&
    "payload" in rawResult &&
    !("claims" in rawResult)
  ) {
    const envelope = rawResult as {
      readonly payload: unknown;
      readonly tokensUsed?: unknown;
      readonly precedentProposal?: unknown;
    };
    let tokensUsed: number;
    if (envelope.tokensUsed !== undefined) {
      if (
        typeof envelope.tokensUsed !== "number" ||
        !Number.isInteger(envelope.tokensUsed) ||
        envelope.tokensUsed < 0
      ) {
        throw new ValidationError(`Invalid speaker tokensUsed: ${String(envelope.tokensUsed)}`);
      }
      tokensUsed = envelope.tokensUsed;
    } else {
      tokensUsed = estimatePayloadTokens(envelope.payload);
    }
    let precedentProposal: CouncilPrecedentProposal | null = null;
    if (envelope.precedentProposal !== undefined && envelope.precedentProposal !== null) {
      const propParsed = z
        .object({
          rule_text: z.string().min(1),
          rationale: z.string().min(1)
        })
        .safeParse(envelope.precedentProposal);
      if (!propParsed.success) {
        throw new ValidationError(`Invalid speaker precedentProposal: ${propParsed.error.message}`);
      }
      precedentProposal = propParsed.data;
    }
    return {
      payload: envelope.payload,
      tokensUsed,
      precedentProposal
    };
  }

  return {
    payload: rawResult,
    tokensUsed: estimatePayloadTokens(rawResult),
    precedentProposal: null
  };
}

function assertConflictActive(session: DbSession, taskId: string): void {
  const row = session.withReadTx((tx) =>
    tx.prepare("SELECT conflict_detected FROM tasks WHERE task_id = ?").get(taskId)
  ) as { readonly conflict_detected?: unknown } | undefined;

  if (!row || row.conflict_detected !== 1) {
    throw new GuardrailError(
      `CouncilArbiter activates solely when tasks.conflict_detected === 1 (task "${taskId}")`
    );
  }
}

/**
 * Creates a conflict-only 2-round JSON-diff CouncilArbiter backed by council_debates.
 */
export function createCouncilArbiter(options: CouncilArbiterOptions): CouncilArbiter {
  const clock = options.clock ?? new SystemClock();
  const defaultBudget = options.conflictTokenBudget ?? DEFAULT_CONFLICT_TOKEN_BUDGET;
  const budgetCheck = PositiveIntSchema.safeParse(defaultBudget);
  if (!budgetCheck.success) {
    throw new ValidationError(`Invalid conflictTokenBudget: ${budgetCheck.error.message}`);
  }

  const { session, logger, precedentGovernance } = options;

  const listTaskDebates = (taskId: string, attempt?: number): readonly CouncilRecordedRound[] => {
    const safeTaskId = validateNonEmptyId(taskId, "taskId");
    const safeAttempt =
      attempt === undefined
        ? undefined
        : (() => {
            const check = PositiveIntSchema.safeParse(attempt);
            if (!check.success) {
              throw new ValidationError(`Invalid attempt: ${check.error.message}`);
            }
            return check.data;
          })();

    return session.withReadTx((tx) => {
      const rows =
        safeAttempt === undefined
          ? tx
              .prepare(
                `SELECT debate_id, task_id, exec_id, attempt, round, speaker_role, claims_json, resolution, created_at
                 FROM council_debates
                 WHERE task_id = ?
                 ORDER BY attempt ASC, round ASC, created_at ASC`
              )
              .all(safeTaskId)
          : tx
              .prepare(
                `SELECT debate_id, task_id, exec_id, attempt, round, speaker_role, claims_json, resolution, created_at
                 FROM council_debates
                 WHERE task_id = ? AND attempt = ?
                 ORDER BY round ASC, created_at ASC`
              )
              .all(safeTaskId, safeAttempt);

      return rows.map((rawRow) => {
        const rowCheck = DebateRowSchema.safeParse(rawRow);
        if (!rowCheck.success) {
          throw new StorageError(`Corrupted council_debates row: ${rowCheck.error.message}`);
        }
        const row = rowCheck.data;
        let claimsRaw: unknown;
        try {
          claimsRaw = JSON.parse(row.claims_json) as unknown;
        } catch (err) {
          throw new StorageError(`Corrupted council_debates claims_json for "${row.debate_id}"`, {
            cause: err
          });
        }
        const claimsCheck = z.array(CouncilClaimSchema).min(1).max(16).safeParse(claimsRaw);
        if (!claimsCheck.success) {
          throw new StorageError(
            `Corrupted council_debates claims schema for "${row.debate_id}": ${claimsCheck.error.message}`
          );
        }
        return {
          debateId: row.debate_id,
          taskId: row.task_id,
          execId: row.exec_id,
          attempt: row.attempt,
          round: row.round,
          speakerRole: row.speaker_role,
          payload: {
            claims: claimsCheck.data,
            resolution: row.resolution
          },
          createdAt: row.created_at
        };
      });
    });
  };

  return {
    recordRound(
      debateId: string,
      taskId: string,
      execId: string | null,
      attempt: number,
      round: 1 | 2,
      speakerRole: CouncilSpeakerRole,
      rawPayload: unknown,
      nowMs = clock.nowMs()
    ): CouncilResolution {
      return recordCouncilRound(
        session,
        debateId,
        taskId,
        execId,
        attempt,
        round,
        speakerRole,
        rawPayload,
        nowMs
      );
    },

    listTaskDebates,

    async arbitrate(input: CouncilArbitrationInput): Promise<CouncilDebateResult> {
      const taskId = validateNonEmptyId(input.taskId, "taskId");
      const execId =
        input.execId === undefined || input.execId === null
          ? null
          : validateNonEmptyId(input.execId, "execId");
      const requestedAttemptCheck = PositiveIntSchema.safeParse(input.attempt ?? 1);
      if (!requestedAttemptCheck.success) {
        throw new ValidationError(`Invalid attempt: ${requestedAttemptCheck.error.message}`);
      }
      const attemptInfo = session.withReadTx((tx) => {
        const collision =
          input.attempt !== undefined
            ? tx
                .prepare("SELECT 1 FROM council_debates WHERE task_id = ? AND attempt = ? LIMIT 1")
                .get(taskId, requestedAttemptCheck.data)
            : { exists: 1 };
        const maxRow = tx
          .prepare("SELECT COALESCE(MAX(attempt), 0) AS max_attempt FROM council_debates WHERE task_id = ?")
          .get(taskId) as { max_attempt?: unknown } | undefined;
        return { hasCollision: collision !== undefined, maxAttempt: Number(maxRow?.max_attempt ?? 0) };
      });
      const effectiveAttempt =
        input.attempt === undefined || attemptInfo.hasCollision
          ? attemptInfo.maxAttempt + 1
          : requestedAttemptCheck.data;
      const attemptCheck = PositiveIntSchema.safeParse(effectiveAttempt);
      if (!attemptCheck.success) {
        throw new ValidationError(`Invalid attempt: ${attemptCheck.error.message}`);
      }

      const tokenBudget = input.conflictTokenBudget ?? budgetCheck.data;
      const tokenBudgetCheck = PositiveIntSchema.safeParse(tokenBudget);
      if (!tokenBudgetCheck.success) {
        throw new ValidationError(`Invalid conflictTokenBudget: ${tokenBudgetCheck.error.message}`);
      }

      const runSpeakerRound = input.runSpeakerRound ?? options.runSpeakerRound;
      if (!runSpeakerRound) {
        throw new ValidationError("CouncilArbiter.arbitrate requires a runSpeakerRound callback");
      }

      assertConflictActive(session, taskId);

      const rounds: CouncilRecordedRound[] = [];
      const pendingPrecedents: CouncilPrecedentProposal[] = [];
      if (input.precedentProposal) {
        pendingPrecedents.push(input.precedentProposal);
      }

      let conflictTokensUsed = 0;
      let finalRound: 1 | 2 = 1;
      let finalResolution: CouncilResolution = "PENDING";

      const speakerRoles: readonly CouncilSpeakerRole[] = ["dispatcher", "auditor"];

      for (const roundNum of [1, 2] as const) {
        if (roundNum === 2 && finalResolution !== "PENDING") {
          break;
        }

        finalRound = roundNum;
        for (const speakerRole of speakerRoles) {
          const remainingConflictBudgetTokens = tokenBudgetCheck.data - conflictTokensUsed;
          if (remainingConflictBudgetTokens <= 0) {
            throw new BudgetExceededError(
              `Council conflict token budget (${tokenBudgetCheck.data}) exhausted before round ${roundNum} (${speakerRole})`
            );
          }

          const rawEnvelope = await runSpeakerRound({
            taskId,
            execId,
            attempt: attemptCheck.data,
            round: roundNum,
            speakerRole,
            priorRounds: [...rounds],
            remainingConflictBudgetTokens,
            conflictSummary: input.conflictSummary,
            taintedContext: input.taintedContext ?? false,
            ...(input.signal !== undefined ? { signal: input.signal } : {})
          });

          const unwrapped = unwrapSpeakerResult(rawEnvelope);
          if (conflictTokensUsed + unwrapped.tokensUsed > tokenBudgetCheck.data) {
            throw new BudgetExceededError(
              `Council conflict token budget (${tokenBudgetCheck.data}) exceeded (${conflictTokensUsed + unwrapped.tokensUsed} tokens)`
            );
          }
          conflictTokensUsed += unwrapped.tokensUsed;

          if (unwrapped.precedentProposal) {
            pendingPrecedents.push(unwrapped.precedentProposal);
          }

          const nowMs = clock.nowMs();
          const debateId = `deb_${generateUuidV7(nowMs)}`;
          const parsedRound = persistCouncilRoundInternal(
            session,
            debateId,
            taskId,
            execId,
            attemptCheck.data,
            roundNum,
            speakerRole,
            unwrapped.payload,
            nowMs
          );

          rounds.push({
            debateId,
            taskId,
            execId,
            attempt: attemptCheck.data,
            round: roundNum,
            speakerRole,
            payload: parsedRound,
            createdAt: nowMs
          });

          if (speakerRole === "auditor") {
            finalResolution = parsedRound.resolution;
          }
        }
      }

      if (finalResolution === "PENDING") {
        throw new GuardrailError("Council round 2 must emit a terminal resolution (non-PENDING)");
      }

      const stagedPrecedents: PrecedentRecord[] = [];
      if (precedentGovernance && pendingPrecedents.length > 0) {
        const dbTaintedRow = session.withReadTx(
          (tx) =>
            tx.prepare("SELECT tainted_context FROM tasks WHERE task_id = ?").get(taskId) as
              | { readonly tainted_context?: unknown }
              | undefined
        );
        const taskTainted = Boolean(input.taintedContext) || dbTaintedRow?.tainted_context === 1;
        if (taskTainted) {
          logger?.warn("Skipped staging proposed_precedents for tainted task", {
            task_id: taskId,
            exec_id: execId,
            skipped_count: pendingPrecedents.length
          });
        } else {
          for (const proposal of pendingPrecedents) {
            const staged = precedentGovernance.submitPrecedent({
              rule_text: proposal.rule_text,
              rationale: proposal.rationale,
              source_task_id: taskId,
              source_exec_id: execId ?? undefined
            });
            stagedPrecedents.push(staged);
          }
        }
      }

      logger?.info("Council conflict arbitration completed", {
        task_id: taskId,
        exec_id: execId,
        attempt: attemptCheck.data,
        final_round: finalRound,
        resolution: finalResolution,
        conflict_tokens_used: conflictTokensUsed,
        staged_precedents: stagedPrecedents.length
      });

      return {
        taskId,
        execId,
        attempt: attemptCheck.data,
        finalRound,
        resolution: finalResolution,
        rounds,
        conflictTokensUsed,
        stagedPrecedents
      };
    }
  };
}
