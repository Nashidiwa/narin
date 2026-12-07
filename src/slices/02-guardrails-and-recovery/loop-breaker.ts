import { z } from "zod/v4";
import {
  SourceChannelSchema,
  SystemClock,
  ValidationError,
  type Clock,
  type DbSession,
  type Logger,
  type SourceChannel,
  type WriteTx
} from "../../shared/index.ts";

export const LoopBreakerLimitsSchema = z.object({
  taskMax: z.number().int().positive().default(5),
  taskMs: z.number().int().positive().default(600_000),
  fpMax: z.number().int().positive().default(5),
  fpMs: z.number().int().positive().default(900_000),
  globalMax: z.number().int().positive().default(20),
  globalMs: z.number().int().positive().default(60_000)
});

export type LoopBreakerLimits = z.infer<typeof LoopBreakerLimitsSchema>;

const P0_GLOBAL_EXEMPT_CHANNELS: ReadonlySet<SourceChannel> = new Set(["cron", "recovery", "cli"]);

export const DEFAULT_LOOP_BREAKER_LIMITS: LoopBreakerLimits = {
  taskMax: 5,
  taskMs: 600_000,
  fpMax: 5,
  fpMs: 900_000,
  globalMax: 20,
  globalMs: 60_000
};

export const LoopBreakerInternalReasonSchema = z.enum([
  "QUOTA_ROTATE_NEXT_ACCOUNT",
  "QUOTA_SINGLE_SLOT_WAKEUP"
]);

export type LoopBreakerInternalReason = z.infer<typeof LoopBreakerInternalReasonSchema>;

export const LoopBreakerCheckInputSchema = z.object({
  taskId: z.string().min(1).nullable(),
  projectId: z.string().min(1),
  sourceChannel: SourceChannelSchema,
  dedupFingerprint: z.string().min(1),
  priority: z.number().int().optional(),
  internalReason: LoopBreakerInternalReasonSchema.nullable().optional(),
  bypassInternalQuota: z.boolean().optional(),
  limits: LoopBreakerLimitsSchema.partial().optional(),
  nowMs: z.number().int().nonnegative().optional()
});

export type LoopBreakerCheckInput = {
  readonly taskId: string | null;
  readonly projectId: string;
  readonly sourceChannel: SourceChannel;
  readonly dedupFingerprint: string;
  readonly priority?: number;
  readonly internalReason?: LoopBreakerInternalReason | null;
  readonly bypassInternalQuota?: boolean;
  readonly limits?: Partial<LoopBreakerLimits>;
  readonly nowMs?: number;
};

export type LoopBreakerScope = "task" | "fingerprint" | "global";

export type LoopBreakerCheckResult = {
  readonly allowed: boolean;
  readonly trippedScope: LoopBreakerScope | null;
};

export type CreateLoopBreakerOptions = {
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly limits?: Partial<LoopBreakerLimits>;
  readonly logger?: Logger;
};

export type CheckAndRecordLoopBreakerOptions = {
  readonly clock?: Clock;
  readonly limits?: Partial<LoopBreakerLimits>;
  readonly logger?: Logger;
  readonly tx?: WriteTx;
};

export interface LoopBreaker {
  readonly limits?: LoopBreakerLimits;
  checkAndRecord(input: LoopBreakerCheckInput, tx?: WriteTx): LoopBreakerCheckResult;
  resetTaskWindow(taskId: string, tx?: WriteTx): number;
}

type WindowDescriptor = {
  readonly key: string;
  readonly scope: LoopBreakerScope;
  readonly durationMs: number;
  readonly limit: number;
};

type WindowUpdate = {
  readonly w: WindowDescriptor;
  readonly windowStart: number;
  readonly nextCount: number;
  readonly tripped: boolean;
};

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
 * Evaluates and updates hierarchical task, fingerprint, and global loop-breaker windows
 * atomically inside a write transaction. Internal quota re-dispatches bypass all 3 scopes.
 */
export function checkAndRecordLoopBreaker(
  sessionOrTx: DbSession | WriteTx,
  rawInput: LoopBreakerCheckInput,
  options: CheckAndRecordLoopBreakerOptions = {}
): LoopBreakerCheckResult {
  const input = parseOrThrow(LoopBreakerCheckInputSchema, rawInput, "Invalid LoopBreakerCheckInput");

  // ADR-0028: internal quota rotation and single-slot wakeup bypass all three scopes without DB writes.
  if (
    input.bypassInternalQuota === true ||
    input.internalReason === "QUOTA_ROTATE_NEXT_ACCOUNT" ||
    input.internalReason === "QUOTA_SINGLE_SLOT_WAKEUP"
  ) {
    return { allowed: true, trippedScope: null };
  }

  const clock = options.clock ?? new SystemClock();
  const nowMs = input.nowMs ?? clock.nowMs();
  if (!Number.isInteger(nowMs) || nowMs < 0) {
    throw new ValidationError(`Invalid nowMs timestamp for loop breaker: ${String(nowMs)}`);
  }

  const resolvedLimits = parseOrThrow(
    LoopBreakerLimitsSchema,
    {
      ...DEFAULT_LOOP_BREAKER_LIMITS,
      ...options.limits,
      ...input.limits
    },
    "Invalid LoopBreakerLimits"
  );

  const windows: readonly WindowDescriptor[] = [
    ...(input.taskId !== null
      ? [
          {
            key: `task:${input.taskId}`,
            scope: "task" as const,
            durationMs: resolvedLimits.taskMs,
            limit: resolvedLimits.taskMax
          }
        ]
      : []),
    {
      key: `fp:${input.sourceChannel}:${input.dedupFingerprint}:${input.projectId}`,
      scope: "fingerprint" as const,
      durationMs: resolvedLimits.fpMs,
      limit: resolvedLimits.fpMax
    },
    {
      key: "global:daemon",
      scope: "global" as const,
      durationMs: resolvedLimits.globalMs,
      limit: resolvedLimits.globalMax
    }
  ];

  const result = withWrite(sessionOrTx, options.tx, (wtx): { readonly result: LoopBreakerCheckResult; readonly wakeCount: number } => {
    const selectStmt = wtx.prepare(
      "SELECT window_start_ms, wake_count FROM loop_breaker_windows WHERE window_key = ?"
    );

    const updates: WindowUpdate[] = windows.map((w) => {
      const existing = selectStmt.get(w.key) as
        | { readonly window_start_ms: number; readonly wake_count: number }
        | undefined;
      const effectiveStart = existing !== undefined ? Math.min(existing.window_start_ms, nowMs) : nowMs;
      const expired = existing === undefined || nowMs - effectiveStart >= w.durationMs;
      const nextCount = expired ? 1 : existing.wake_count + 1;
      const windowStart = expired ? nowMs : effectiveStart;
      const exemptP0 =
        w.scope === "global" && input.priority === 0 && P0_GLOBAL_EXEMPT_CHANNELS.has(input.sourceChannel);
      return {
        w,
        windowStart,
        nextCount,
        tripped: !exemptP0 && nextCount > w.limit
      };
    });

    const trippedItem = updates.find((u) => u.tripped);

    // Anti-self-DoS invariant: when task/fp trips, don't increment global; when global trips, don't poison task/fp.
    const toPersist = trippedItem
      ? trippedItem.w.scope === "global"
        ? updates.filter((u) => u.w.scope === "global")
        : updates.filter((u) => u.w.scope !== "global")
      : updates;

    const upsertStmt = wtx.prepare(
      `INSERT INTO loop_breaker_windows (
         window_key, scope_type, source_channel, dedup_fingerprint, project_id, task_id,
         window_start_ms, window_duration_ms, wake_count, tripped_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(window_key) DO UPDATE SET
         window_start_ms = excluded.window_start_ms,
         window_duration_ms = excluded.window_duration_ms,
         wake_count = excluded.wake_count,
         tripped_at = excluded.tripped_at,
         updated_at = excluded.updated_at`
    );

    for (const u of toPersist) {
      upsertStmt.run(
        u.w.key,
        u.w.scope,
        u.w.scope === "fingerprint" ? input.sourceChannel : null,
        u.w.scope === "fingerprint" ? input.dedupFingerprint : null,
        u.w.scope === "global" ? null : input.projectId,
        u.w.scope === "task" ? input.taskId : null,
        u.windowStart,
        u.w.durationMs,
        u.nextCount,
        u.tripped ? nowMs : null,
        nowMs
      );
    }

    if (
      trippedItem !== undefined &&
      input.taskId !== null &&
      (trippedItem.w.scope === "task" || trippedItem.w.scope === "fingerprint")
    ) {
      const reason =
        trippedItem.w.scope === "task" ? "LOOP_BREAKER_TASK" : "LOOP_BREAKER_FINGERPRINT";
      wtx
        .prepare(
          "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = ?, updated_at = ? WHERE task_id = ? AND status NOT IN ('COMPLETED', 'FAILED')"
        )
        .run(reason, nowMs, input.taskId);
    }

    return {
      result: trippedItem
        ? { allowed: false, trippedScope: trippedItem.w.scope }
        : { allowed: true, trippedScope: null },
      wakeCount: trippedItem?.nextCount ?? 0
    };
  });

  if (result.result.trippedScope === "global") {
    options.logger?.critical("Global loop breaker tripped", {
      scope: "global",
      windowKey: "global:daemon",
      wakeCount: result.wakeCount,
      limit: resolvedLimits.globalMax,
      windowMs: resolvedLimits.globalMs,
      projectId: input.projectId,
      sourceChannel: input.sourceChannel,
      taskId: input.taskId
    });
  } else if (result.result.trippedScope !== null) {
    options.logger?.warn("Loop breaker tripped", {
      scope: result.result.trippedScope,
      wakeCount: result.wakeCount,
      projectId: input.projectId,
      sourceChannel: input.sourceChannel,
      taskId: input.taskId
    });
  }

  return result.result;
}

/**
 * Creates a LoopBreaker bound to a DbSession, Clock, optional default limits, and optional Logger.
 */
export function createLoopBreaker(options: CreateLoopBreakerOptions): LoopBreaker {
  const clock = options.clock ?? new SystemClock();
  const baseLimits = options.limits
    ? parseOrThrow(
        LoopBreakerLimitsSchema,
        { ...DEFAULT_LOOP_BREAKER_LIMITS, ...options.limits },
        "Invalid LoopBreakerLimits"
      )
    : DEFAULT_LOOP_BREAKER_LIMITS;

  return {
    limits: baseLimits,
    checkAndRecord(input: LoopBreakerCheckInput, tx?: WriteTx): LoopBreakerCheckResult {
      return checkAndRecordLoopBreaker(options.session, input, {
        clock,
        limits: baseLimits,
        logger: options.logger,
        tx
      });
    },

    resetTaskWindow(taskId: string, tx?: WriteTx): number {
      const validTaskId = parseOrThrow(z.string().min(1), taskId, "Invalid taskId");
      return withWrite(options.session, tx, (wtx) => {
        const res = wtx
          .prepare("DELETE FROM loop_breaker_windows WHERE window_key = ?")
          .run(`task:${validTaskId}`);
        return Number(res.changes);
      });
    }
  };
}
