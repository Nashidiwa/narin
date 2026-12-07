import { z } from "zod/v4";
import {
  SystemClock,
  ValidationError,
  type Clock,
  type DbSession,
  type Logger,
  type WriteTx
} from "../../shared/index.ts";

export const DEFAULT_QUOTA_PROVIDER = "antigravity";
export const DEFAULT_MAX_QUOTA_RETRIES = 5;
export const MAX_RETRY_AFTER_MS = 86_400_000;
export const QUOTA_COOLDOWN_BUFFER_MS = 5_000;
export const QUOTA_SLEEP_ALERT_META_KEY = "quota_sleep_alert_active";
export const OPAQUE_BACKOFF_STEPS_MS = [300_000, 900_000, 3_600_000, 14_400_000] as const;

export type DbWriteTarget = DbSession | WriteTx;

const NonEmptyStringSchema = z.string().min(1);
const EpochMsSchema = z.number().int().nonnegative();
const PositiveIntSchema = z.number().int().positive();

export const SelectedAccountSchema = z.object({
  account_id: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  profile_ref: NonEmptyStringSchema
});
export type SelectedAccount = z.infer<typeof SelectedAccountSchema>;

export const RecordQuotaExhaustionInputSchema = z.object({
  accountId: NonEmptyStringSchema,
  provider: NonEmptyStringSchema.optional(),
  execId: NonEmptyStringSchema,
  taskId: NonEmptyStringSchema,
  retryAfterMs: z.number().int().nonnegative().nullable(),
  opaqueError: z.boolean(),
  errorCode: NonEmptyStringSchema.max(128),
  vpsNowMs: EpochMsSchema,
  maxQuotaRetries: PositiveIntSchema.optional()
});
export type RecordQuotaExhaustionInput = z.infer<typeof RecordQuotaExhaustionInputSchema>;

export type RecordQuotaExhaustionResult = {
  readonly cooldownUntil: number;
  readonly taskEnteredSleep: boolean;
  readonly emitCoalescedInfo: boolean;
  readonly taskQuarantined: boolean;
  readonly taskDisposition: "slept" | "rotated" | "quarantined" | "unchanged";
};

const AvailableAccountIdsSchema = z.array(NonEmptyStringSchema).optional();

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

function isWriteTx(target: DbWriteTarget): target is WriteTx {
  return "prepare" in target && typeof target.prepare === "function";
}

function withWrite<T>(target: DbWriteTarget, fn: (tx: WriteTx) => T): T {
  return isWriteTx(target) ? fn(target) : target.withWriteTx(fn);
}

/**
 * Selects the highest-priority, least-recently-used READY (or expired COOLDOWN)
 * account for the given provider inside BEGIN IMMEDIATE, resetting cooldown_until = 0
 * and stamping last_used_at = nowMs.
 */
export function selectReadyAccount(
  target: DbWriteTarget,
  nowMs: number,
  provider: string = DEFAULT_QUOTA_PROVIDER,
  availableAccountIds?: readonly string[]
): SelectedAccount | null {
  const validNowMs = parseOrThrow(EpochMsSchema, nowMs, "Invalid nowMs");
  const validProvider = parseOrThrow(NonEmptyStringSchema, provider, "Invalid provider");
  const validAvailableIds = parseOrThrow(AvailableAccountIdsSchema, availableAccountIds, "Invalid availableAccountIds");

  return withWrite(target, (tx): SelectedAccount | null => {
    const rows = tx
      .prepare(
        `SELECT account_id, label, profile_ref
         FROM accounts
         WHERE provider = ?
           AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))
         ORDER BY priority ASC, last_used_at ASC`
      )
      .all(validProvider, validNowMs);

    const candidates = rows.map((row) => parseOrThrow(SelectedAccountSchema, row, "Invalid selected account row"));
    const allowedSet = validAvailableIds !== undefined ? new Set(validAvailableIds) : null;
    const candidate = allowedSet ? candidates.find((row) => allowedSet.has(row.account_id)) : candidates[0];

    if (!candidate) {
      return null;
    }

    tx.prepare(
      `UPDATE accounts
       SET status = 'READY',
           cooldown_until = 0,
           last_used_at = ?,
           updated_at = ?
       WHERE account_id = ?`
    ).run(validNowMs, validNowMs, candidate.account_id);

    return candidate;
  });
}

/**
 * Resets an account's consecutive opaque error streak and last_error_code upon clean completion.
 */
export function resetAccountOpaqueErrors(target: DbWriteTarget, accountId: string, nowMs: number): void {
  const validAccountId = parseOrThrow(NonEmptyStringSchema, accountId, "Invalid accountId");
  const validNowMs = parseOrThrow(EpochMsSchema, nowMs, "Invalid nowMs");

  withWrite(target, (tx) => {
    tx.prepare(
      `UPDATE accounts
       SET consecutive_opaque_errors = 0,
           last_error_code = NULL,
           updated_at = ?
       WHERE account_id = ?`
    ).run(validNowMs, validAccountId);
  });
}

/**
 * Records a workstation quota exhaustion event, stepping opaque backoff when needed,
 * rotating the task to another ready account for the same provider, or transitioning
 * the task into SLEEPING_QUOTA with a coalesced daemon_meta alert.
 */
export function recordQuotaExhaustion(
  target: DbWriteTarget,
  rawInput: RecordQuotaExhaustionInput
): RecordQuotaExhaustionResult {
  const input = parseOrThrow(RecordQuotaExhaustionInputSchema, rawInput, "Invalid RecordQuotaExhaustionInput");
  const provider = input.provider ?? DEFAULT_QUOTA_PROVIDER;

  return withWrite(target, (tx): RecordQuotaExhaustionResult => {
    const acctRow = tx
      .prepare("SELECT cooldown_until, consecutive_opaque_errors FROM accounts WHERE account_id = ?")
      .get(input.accountId);

    const existingExec = tx
      .prepare("SELECT status FROM executions WHERE exec_id = ?")
      .get(input.execId) as { readonly status?: unknown } | undefined;

    if (existingExec?.status === "QUOTA_EXHAUSTED") {
      const existingCooldownUntil = acctRow !== undefined ? Number(acctRow["cooldown_until"] ?? 0) : 0;
      return {
        cooldownUntil: existingCooldownUntil,
        taskEnteredSleep: false,
        emitCoalescedInfo: false,
        taskQuarantined: false,
        taskDisposition: "unchanged"
      };
    }

    const prevOpaque = acctRow !== undefined ? Number(acctRow["consecutive_opaque_errors"] ?? 0) : 0;

    let effectiveRetryMs = input.retryAfterMs !== null ? Math.min(input.retryAfterMs, MAX_RETRY_AFTER_MS) : null;
    // Preserve consecutive_opaque_errors across non-opaque quota failures; only clean completion resets it.
    let nextOpaqueCount = prevOpaque;
    if (effectiveRetryMs === null || input.opaqueError) {
      const idx = Math.min(prevOpaque, OPAQUE_BACKOFF_STEPS_MS.length - 1);
      effectiveRetryMs = OPAQUE_BACKOFF_STEPS_MS[idx] ?? 14_400_000;
      nextOpaqueCount = prevOpaque + 1;
    }

    const cooldownUntil = input.vpsNowMs + effectiveRetryMs + QUOTA_COOLDOWN_BUFFER_MS;

    tx.prepare(
      `UPDATE accounts
       SET status = 'COOLDOWN',
           cooldown_until = ?,
           consecutive_opaque_errors = ?,
           last_error_code = ?,
           updated_at = ?
       WHERE account_id = ?
         AND status != 'DISABLED'`
    ).run(cooldownUntil, nextOpaqueCount, input.errorCode, input.vpsNowMs, input.accountId);

    tx.prepare(
      `UPDATE executions
       SET status = 'QUOTA_EXHAUSTED',
           error_code = ?,
           finished_at = ?
       WHERE exec_id = ?
         AND status IN ('RUNNING', 'RECONCILING')`
    ).run(input.errorCode, input.vpsNowMs, input.execId);

    tx.prepare(
      `UPDATE outbox_effects
       SET status = 'FAILED',
           updated_at = ?
       WHERE exec_id = ? AND status IN ('PENDING', 'DISPATCHING')`
    ).run(input.vpsNowMs, input.execId);

    const readyCheck = tx
      .prepare(
        `SELECT account_id
         FROM accounts
         WHERE provider = ?
           AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))
         LIMIT 1`
      )
      .get(provider, input.vpsNowMs);

    let taskEnteredSleep = false;
    let emitCoalescedInfo = false;

    const taskState = tx
      .prepare(`SELECT status, quota_retry_count FROM tasks WHERE task_id = ?`)
      .get(input.taskId) as { status?: unknown; quota_retry_count?: unknown } | undefined;
    const isTaskActive =
      taskState?.status === "RUNNING" || taskState?.status === "QUEUED" || taskState?.status === "RECONCILING";
    const maxRetries = input.maxQuotaRetries ?? DEFAULT_MAX_QUOTA_RETRIES;
    const quotaRetryCount = Number(taskState?.quota_retry_count ?? 0);

    if (!isTaskActive) {
      return {
        cooldownUntil,
        taskEnteredSleep: false,
        emitCoalescedInfo: false,
        taskQuarantined: false,
        taskDisposition: "unchanged"
      };
    }

    if (quotaRetryCount >= maxRetries) {
      tx.prepare(
        `UPDATE tasks
         SET status = 'QUARANTINED_MANUAL',
             status_reason = 'QUOTA_RETRY_CAP_EXCEEDED',
             reconcile_deadline_ms = NULL,
             updated_at = ?
         WHERE task_id = ?
           AND status IN ('QUEUED', 'RUNNING', 'RECONCILING')`
      ).run(input.vpsNowMs, input.taskId);
      return {
        cooldownUntil,
        taskEnteredSleep: false,
        emitCoalescedInfo: false,
        taskQuarantined: true,
        taskDisposition: "quarantined"
      };
    }

    if (readyCheck === undefined) {
      tx.prepare(
        `UPDATE tasks
         SET status = 'SLEEPING_QUOTA',
             status_reason = 'ALL_ACCOUNTS_IN_COOLDOWN',
             reconcile_deadline_ms = NULL,
             updated_at = ?
         WHERE task_id = ?
           AND status IN ('QUEUED', 'RUNNING', 'RECONCILING')`
      ).run(input.vpsNowMs, input.taskId);
      taskEnteredSleep = true;

      const meta = tx
        .prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = ?")
        .get(QUOTA_SLEEP_ALERT_META_KEY);
      if (meta === undefined || meta["meta_value"] !== "1") {
        tx.prepare(
          `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
           VALUES (?, '1', ?)
           ON CONFLICT(meta_key) DO UPDATE SET
             meta_value = '1',
             updated_at = excluded.updated_at`
        ).run(QUOTA_SLEEP_ALERT_META_KEY, input.vpsNowMs);
        emitCoalescedInfo = true;
      }
      return {
        cooldownUntil,
        taskEnteredSleep,
        emitCoalescedInfo,
        taskQuarantined: false,
        taskDisposition: "slept"
      };
    }

    tx.prepare(
      `UPDATE tasks
       SET status = 'QUEUED',
           quota_retry_count = quota_retry_count + 1,
           status_reason = 'QUOTA_ROTATE_NEXT_ACCOUNT',
           reconcile_deadline_ms = NULL,
           updated_at = ?
       WHERE task_id = ?
         AND status IN ('QUEUED', 'RUNNING', 'RECONCILING')`
    ).run(input.vpsNowMs, input.taskId);

    return {
      cooldownUntil,
      taskEnteredSleep: false,
      emitCoalescedInfo: false,
      taskQuarantined: false,
      taskDisposition: "rotated"
    };
  });
}

/**
 * Clears the coalesced quota_sleep_alert_active flag when no SLEEPING_QUOTA tasks remain
 * (for example after a woken task succeeds, after /cancel, or when the sleep queue drains).
 */
export function clearQuotaSleepAlertIfEmpty(target: DbWriteTarget, vpsNowMs: number): boolean {
  const validNowMs = parseOrThrow(EpochMsSchema, vpsNowMs, "Invalid vpsNowMs");

  return withWrite(target, (tx): boolean => {
    const remaining = tx.prepare("SELECT 1 FROM tasks WHERE status = 'SLEEPING_QUOTA' LIMIT 1").get();
    if (remaining !== undefined) {
      return false;
    }

    tx.prepare(
      `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
       VALUES (?, '0', ?)
       ON CONFLICT(meta_key) DO UPDATE SET
         meta_value = '0',
         updated_at = excluded.updated_at`
    ).run(QUOTA_SLEEP_ALERT_META_KEY, validNowMs);

    tx.prepare(
      `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
       VALUES ('discord_quota_sleep_alert_sent', '0', ?)
       ON CONFLICT(meta_key) DO UPDATE SET
         meta_value = '0',
         updated_at = excluded.updated_at`
    ).run(validNowMs);

    return true;
  });
}

/**
 * Wakes strictly one SLEEPING_QUOTA task (ORDER BY priority ASC, created_at ASC LIMIT 1)
 * when at least one account for the provider is ready and no QUOTA_SINGLE_SLOT_WAKEUP
 * probe task is currently QUEUED or RUNNING.
 */
export function wakeSingleSleepingTask(
  target: DbWriteTarget,
  vpsNowMs: number,
  provider: string = DEFAULT_QUOTA_PROVIDER,
  maxQuotaRetries: number = DEFAULT_MAX_QUOTA_RETRIES
): string | null {
  const validNowMs = parseOrThrow(EpochMsSchema, vpsNowMs, "Invalid vpsNowMs");
  const validProvider = parseOrThrow(NonEmptyStringSchema, provider, "Invalid provider");
  const validMaxRetries = parseOrThrow(PositiveIntSchema, maxQuotaRetries, "Invalid maxQuotaRetries");

  return withWrite(target, (tx): string | null => {
    const inFlightWake = tx
      .prepare(
        `SELECT 1
         FROM tasks
         WHERE status IN ('QUEUED', 'RUNNING')
           AND status_reason IN ('QUOTA_SINGLE_SLOT_WAKEUP', 'QUOTA_ROTATE_NEXT_ACCOUNT')
         LIMIT 1`
      )
      .get();
    if (inFlightWake !== undefined) {
      return null;
    }

    const ready = tx
      .prepare(
        `SELECT account_id
         FROM accounts
         WHERE provider = ?
           AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))
         LIMIT 1`
      )
      .get(validProvider, validNowMs);
    if (ready === undefined) {
      return null;
    }

    while (true) {
      const sleeping = tx
        .prepare(
          `SELECT task_id, quota_retry_count
           FROM tasks
           WHERE status = 'SLEEPING_QUOTA'
           ORDER BY priority ASC, created_at ASC
           LIMIT 1`
        )
        .get();

      if (sleeping === undefined) {
        clearQuotaSleepAlertIfEmpty(tx, validNowMs);
        return null;
      }

      const taskId = String(sleeping["task_id"]);
      const quotaRetryCount = Number(sleeping["quota_retry_count"] ?? 0);

      if (quotaRetryCount >= validMaxRetries) {
        tx.prepare(
          `UPDATE tasks
           SET status = 'QUARANTINED_MANUAL',
               status_reason = 'QUOTA_RETRY_CAP_EXCEEDED',
               updated_at = ?
           WHERE task_id = ?`
        ).run(validNowMs, taskId);
        continue;
      }

      tx.prepare(
        `UPDATE tasks
         SET status = 'QUEUED',
             quota_retry_count = quota_retry_count + 1,
             status_reason = 'QUOTA_SINGLE_SLOT_WAKEUP',
             updated_at = ?
         WHERE task_id = ?`
      ).run(validNowMs, taskId);

      return taskId;
    }
  });
}

export type CreateQuotaPoolServiceOptions = {
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly defaultProvider?: string;
  readonly maxQuotaRetries?: number;
};

export interface QuotaPoolService {
  selectReadyAccount(options?: {
    readonly provider?: string;
    readonly availableAccountIds?: readonly string[];
    readonly nowMs?: number;
    readonly tx?: WriteTx;
  }): SelectedAccount | null;
  resetAccountOpaqueErrors(accountId: string, nowMs?: number, tx?: WriteTx): void;
  recordQuotaExhaustion(
    input: Omit<RecordQuotaExhaustionInput, "vpsNowMs"> & { readonly vpsNowMs?: number },
    tx?: WriteTx
  ): RecordQuotaExhaustionResult;
  clearQuotaSleepAlertIfEmpty(vpsNowMs?: number, tx?: WriteTx): boolean;
  wakeSingleSleepingTask(options?: {
    readonly provider?: string;
    readonly maxQuotaRetries?: number;
    readonly vpsNowMs?: number;
    readonly tx?: WriteTx;
  }): string | null;
}

/**
 * Creates a QuotaPoolService wrapping DbSession, Clock, and Logger for Slice 05/06 coordination.
 */
export function createQuotaPoolService(options: CreateQuotaPoolServiceOptions): QuotaPoolService {
  const { session, logger } = options;
  const clock = options.clock ?? new SystemClock();
  const defaultProvider = parseOrThrow(
    NonEmptyStringSchema,
    options.defaultProvider ?? DEFAULT_QUOTA_PROVIDER,
    "Invalid defaultProvider"
  );
  const defaultMaxQuotaRetries = parseOrThrow(
    PositiveIntSchema,
    options.maxQuotaRetries ?? DEFAULT_MAX_QUOTA_RETRIES,
    "Invalid maxQuotaRetries"
  );

  return {
    selectReadyAccount(opts = {}): SelectedAccount | null {
      const nowMs = opts.nowMs ?? clock.nowMs();
      const provider = opts.provider ?? defaultProvider;
      return selectReadyAccount(opts.tx ?? session, nowMs, provider, opts.availableAccountIds);
    },

    resetAccountOpaqueErrors(accountId: string, nowMs?: number, tx?: WriteTx): void {
      resetAccountOpaqueErrors(tx ?? session, accountId, nowMs ?? clock.nowMs());
    },

    recordQuotaExhaustion(input, tx?: WriteTx): RecordQuotaExhaustionResult {
      const vpsNowMs = input.vpsNowMs ?? clock.nowMs();
      const provider = input.provider ?? defaultProvider;
      const result = recordQuotaExhaustion(tx ?? session, {
        maxQuotaRetries: input.maxQuotaRetries ?? defaultMaxQuotaRetries,
        ...input,
        provider,
        vpsNowMs
      });

      if (result.taskDisposition === "slept") {
        logger?.info("Quota pool exhausted for provider; task entered SLEEPING_QUOTA", {
          provider,
          accountId: input.accountId,
          taskId: input.taskId,
          execId: input.execId,
          cooldownUntil: result.cooldownUntil,
          emitCoalescedInfo: result.emitCoalescedInfo
        });
      } else if (result.taskDisposition === "quarantined") {
        logger?.warn("Quota retry cap exceeded; task transitioned to QUARANTINED_MANUAL", {
          provider,
          accountId: input.accountId,
          taskId: input.taskId,
          execId: input.execId,
          cooldownUntil: result.cooldownUntil
        });
      } else if (result.taskDisposition === "rotated") {
        logger?.info("Account entered cooldown; task rotated to next ready account", {
          provider,
          accountId: input.accountId,
          taskId: input.taskId,
          execId: input.execId,
          cooldownUntil: result.cooldownUntil
        });
      } else {
        logger?.info("Account entered cooldown; task status unchanged", {
          provider,
          accountId: input.accountId,
          taskId: input.taskId,
          execId: input.execId,
          cooldownUntil: result.cooldownUntil
        });
      }

      return result;
    },

    clearQuotaSleepAlertIfEmpty(vpsNowMs?: number, tx?: WriteTx): boolean {
      const cleared = clearQuotaSleepAlertIfEmpty(tx ?? session, vpsNowMs ?? clock.nowMs());
      if (cleared) {
        logger?.debug("Cleared quota_sleep_alert_active because SLEEPING_QUOTA queue is empty");
      }
      return cleared;
    },

    wakeSingleSleepingTask(opts = {}): string | null {
      const vpsNowMs = opts.vpsNowMs ?? clock.nowMs();
      const provider = opts.provider ?? defaultProvider;
      const maxRetries = opts.maxQuotaRetries ?? defaultMaxQuotaRetries;
      const wokenTaskId = wakeSingleSleepingTask(opts.tx ?? session, vpsNowMs, provider, maxRetries);

      if (wokenTaskId !== null) {
        logger?.info("Woke single SLEEPING_QUOTA task via single-slot probe", {
          provider,
          taskId: wokenTaskId
        });
      }

      return wokenTaskId;
    }
  };
}
