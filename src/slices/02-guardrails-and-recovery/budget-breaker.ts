import { z } from "zod/v4";
import {
  AgentTierSchema,
  BudgetExceededError,
  StorageError,
  SystemClock,
  ValidationError,
  generateUuidV7,
  type AgentTier,
  type Clock,
  type DbSession,
  type Logger,
  type WriteTx
} from "../../shared/index.ts";

const HOUR_MS = 3_600_000;

export const TierHourlyLimitsSchema = z.object({
  fast: z.number().int().positive(),
  medium: z.number().int().positive(),
  heavy: z.number().int().positive()
});

export type TierHourlyLimits = z.infer<typeof TierHourlyLimitsSchema>;

export const ReserveTokensInputSchema = z.object({
  tier: AgentTierSchema,
  estimatedPromptTokens: z.number().int().nonnegative(),
  maxTokens: z.number().int().nonnegative(),
  nowMs: z.number().int().nonnegative().optional()
});

export type ReserveTokensInput = {
  readonly tier: AgentTier;
  readonly estimatedPromptTokens: number;
  readonly maxTokens: number;
  readonly nowMs?: number;
};

export type TokenReservation = {
  readonly reservationId: string;
  readonly tier: AgentTier;
  readonly hourEpoch: number;
  readonly reservedTokens: number;
};

export const ReconcileTokensOutcomeSchema = z.enum(["completed", "aborted_pre_response"]);

export type ReconcileTokensOutcome = z.infer<typeof ReconcileTokensOutcomeSchema>;

export const ReconcileTokensInputSchema = z.object({
  reservationId: z.string().min(1),
  tier: AgentTierSchema,
  hourEpoch: z.number().int().nonnegative(),
  reservedTokens: z.number().int().nonnegative(),
  actualInputTokens: z.number().int().nonnegative().nullable(),
  actualOutputTokens: z.number().int().nonnegative().nullable(),
  outcome: ReconcileTokensOutcomeSchema.default("completed"),
  nowMs: z.number().int().nonnegative().optional()
});

export type ReconcileTokensInput = {
  readonly reservationId: string;
  readonly tier: AgentTier;
  readonly hourEpoch: number;
  readonly reservedTokens: number;
  readonly actualInputTokens: number | null;
  readonly actualOutputTokens: number | null;
  readonly outcome?: ReconcileTokensOutcome;
  readonly nowMs?: number;
};

export type ReconcileTokensResult = {
  readonly reconciled: boolean;
  readonly chargedTokens: number;
};

export type CreateBudgetBreakerOptions = {
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly tierHourlyLimits: TierHourlyLimits;
  readonly globalHourlyLimit: number;
  readonly logger?: Logger;
};

export type ReserveBudgetTokensOptions = {
  readonly clock?: Clock;
  readonly tierHourlyLimits: TierHourlyLimits;
  readonly globalHourlyLimit: number;
  readonly logger?: Logger;
  readonly tx?: WriteTx;
};

export type ReconcileBudgetTokensOptions = {
  readonly clock?: Clock;
  readonly tx?: WriteTx;
};

export interface BudgetBreaker {
  reserveTokens(input: ReserveTokensInput, tx?: WriteTx): TokenReservation;
  reconcileTokens(input: ReconcileTokensInput, tx?: WriteTx): ReconcileTokensResult;
}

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

function isWriteTx(target: DbSession | WriteTx): target is WriteTx {
  return "prepare" in target && typeof target.prepare === "function";
}

function withWrite<T>(target: DbSession | WriteTx, explicitTx: WriteTx | undefined, fn: (wtx: WriteTx) => T): T {
  if (explicitTx) {
    return fn(explicitTx);
  }
  if (isWriteTx(target)) {
    return fn(target);
  }
  return target.withWriteTx(fn);
}

/**
 * Atomically checks and reserves worst-case tokens (`estimatedPromptTokens + maxTokens`)
 * across both the requested tier bucket and the global hourly bucket prior to an LLM call.
 */
export function reserveBudgetTokens(
  sessionOrTx: DbSession | WriteTx,
  rawInput: ReserveTokensInput,
  options: ReserveBudgetTokensOptions
): TokenReservation {
  const input = parseOrThrow(ReserveTokensInputSchema, rawInput, "Invalid ReserveTokensInput");
  const tierLimits = parseOrThrow(TierHourlyLimitsSchema, options.tierHourlyLimits, "Invalid TierHourlyLimits");
  const globalLimit = parseOrThrow(z.number().int().positive(), options.globalHourlyLimit, "Invalid globalHourlyLimit");

  const clock = options.clock ?? new SystemClock();
  const nowMs = input.nowMs ?? clock.nowMs();
  if (!Number.isInteger(nowMs) || nowMs < 0) {
    throw new ValidationError(`Invalid nowMs timestamp for budget reservation: ${String(nowMs)}`);
  }

  const reserved = input.estimatedPromptTokens + input.maxTokens;
  const hourEpoch = Math.floor(nowMs / HOUR_MS);
  const reservationId = generateUuidV7(nowMs);

  const targets = [
    { bucketId: `${input.tier}:${hourEpoch}`, tierName: input.tier, limit: tierLimits[input.tier] },
    { bucketId: `global:${hourEpoch}`, tierName: "global", limit: globalLimit }
  ] as const;

  try {
    withWrite(sessionOrTx, options.tx, (wtx) => {
      const upsertStmt = wtx.prepare(
        `INSERT INTO budget_buckets (
           bucket_id, tier, hour_epoch, reserved_tokens, actual_tokens, token_limit, request_count, updated_at
         ) VALUES (?, ?, ?, 0, 0, ?, 0, ?)
         ON CONFLICT(bucket_id) DO UPDATE SET token_limit = excluded.token_limit`
      );
      const selectStmt = wtx.prepare(
        "SELECT reserved_tokens, actual_tokens, token_limit FROM budget_buckets WHERE bucket_id = ?"
      );

      for (const target of targets) {
        upsertStmt.run(target.bucketId, target.tierName, hourEpoch, target.limit, nowMs);
        const row = selectStmt.get(target.bucketId) as
          | { readonly reserved_tokens: number; readonly actual_tokens: number; readonly token_limit: number }
          | undefined;
        if (row === undefined) {
          throw new StorageError(`Budget bucket missing after upsert: ${target.bucketId}`);
        }
        if (row.reserved_tokens + row.actual_tokens + reserved > row.token_limit) {
          throw new BudgetExceededError(
            `Budget exceeded for ${target.bucketId}: used=${row.reserved_tokens + row.actual_tokens}, requested=${reserved}, limit=${row.token_limit}`,
            {
              details: {
                bucketId: target.bucketId,
                tier: input.tier,
                hourEpoch,
                reservedTokens: row.reserved_tokens,
                actualTokens: row.actual_tokens,
                requestedTokens: reserved,
                tokenLimit: row.token_limit
              }
            }
          );
        }
      }

      const updateStmt = wtx.prepare(
        `UPDATE budget_buckets
         SET reserved_tokens = reserved_tokens + ?,
             request_count = request_count + 1,
             updated_at = ?
         WHERE bucket_id = ?`
      );
      for (const target of targets) {
        updateStmt.run(reserved, nowMs, target.bucketId);
      }
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      options.logger?.critical("Hourly token budget exceeded", err.details);
    }
    throw err;
  }

  return {
    reservationId,
    tier: input.tier,
    hourEpoch,
    reservedTokens: reserved
  };
}

/**
 * Reconciles a previous token reservation against actual usage or abort outcome.
 * Idempotent per `reservationId` via transactional `daemon_meta` deduplication.
 */
export function reconcileBudgetTokens(
  sessionOrTx: DbSession | WriteTx,
  rawInput: ReconcileTokensInput,
  options: ReconcileBudgetTokensOptions = {}
): ReconcileTokensResult {
  const input = parseOrThrow(ReconcileTokensInputSchema, rawInput, "Invalid ReconcileTokensInput");
  const clock = options.clock ?? new SystemClock();
  const nowMs = input.nowMs ?? clock.nowMs();
  if (!Number.isInteger(nowMs) || nowMs < 0) {
    throw new ValidationError(`Invalid nowMs timestamp for budget reconciliation: ${String(nowMs)}`);
  }

  const finalCharge =
    input.actualInputTokens !== null && input.actualOutputTokens !== null
      ? input.actualInputTokens + input.actualOutputTokens
      : input.outcome === "aborted_pre_response" &&
          input.actualInputTokens === null &&
          input.actualOutputTokens === null
        ? 0
        : Math.max(input.reservedTokens, (input.actualInputTokens ?? 0) + (input.actualOutputTokens ?? 0));

  return withWrite(sessionOrTx, options.tx, (wtx): ReconcileTokensResult => {
    const metaKey = `budget_reconciled:${input.reservationId}`;
    const dedupResult = wtx
      .prepare(
        `INSERT OR IGNORE INTO daemon_meta (meta_key, meta_value, updated_at)
         VALUES (?, ?, ?)`
      )
      .run(metaKey, String(finalCharge), nowMs);

    if (Number(dedupResult.changes) === 0) {
      return { reconciled: false, chargedTokens: 0 };
    }

    wtx
      .prepare("DELETE FROM daemon_meta WHERE meta_key LIKE 'budget_reconciled:%' AND updated_at < ?")
      .run(nowMs - 2 * 3_600_000);

    const bucketIds = [`${input.tier}:${input.hourEpoch}`, `global:${input.hourEpoch}`] as const;
    const updateStmt = wtx.prepare(
      `UPDATE budget_buckets
       SET reserved_tokens = MAX(0, reserved_tokens - ?),
           actual_tokens = actual_tokens + ?,
           updated_at = ?
       WHERE bucket_id = ?`
    );

    for (const bucketId of bucketIds) {
      updateStmt.run(input.reservedTokens, finalCharge, nowMs, bucketId);
    }

    return { reconciled: true, chargedTokens: finalCharge };
  });
}

/**
 * Creates a BudgetBreaker bound to a DbSession, Clock, tier/global hourly limits, and Logger.
 */
export function createBudgetBreaker(options: CreateBudgetBreakerOptions): BudgetBreaker {
  const clock = options.clock ?? new SystemClock();
  const tierHourlyLimits = parseOrThrow(
    TierHourlyLimitsSchema,
    options.tierHourlyLimits,
    "Invalid TierHourlyLimits"
  );
  const globalHourlyLimit = parseOrThrow(
    z.number().int().positive(),
    options.globalHourlyLimit,
    "Invalid globalHourlyLimit"
  );

  return {
    reserveTokens(input: ReserveTokensInput, tx?: WriteTx): TokenReservation {
      return reserveBudgetTokens(options.session, input, {
        clock,
        tierHourlyLimits,
        globalHourlyLimit,
        logger: options.logger,
        tx
      });
    },

    reconcileTokens(input: ReconcileTokensInput, tx?: WriteTx): ReconcileTokensResult {
      return reconcileBudgetTokens(options.session, input, { clock, tx });
    }
  };
}
