import { z } from "zod/v4";
import {
  ConflictError,
  ExecutionKindSchema,
  OutboxEffectKind,
  OutboxEffectKindSchema,
  OutboxStatus,
  OutboxStatusSchema,
  StorageError,
  SystemClock,
  TaskStatus,
  ValidationError,
  generateUuidV7,
  isNarinError,
  type Clock,
  type DbSession,
  type Logger,
  type OutboxEffectKind as OutboxEffectKindType,
  type ReadTx,
  type SqlRow,
  type WriteTx
} from "../../shared/index.ts";

const NonEmptyIdSchema = z.string().min(1).max(256);
const EpochMsSchema = z.number().int().nonnegative();
const StepSchema = z.number().int().min(1);

export const OutboxPayloadSchema = z
  .looseObject({
    severity: z.enum(["INFO", "WARN", "CRITICAL"]).optional(),
    title: z.string().min(1).optional(),
    body: z.string().optional(),
    action: z.string().min(1).optional(),
    job_id: z.string().min(1).optional(),
    app_id: z.string().min(1).optional(),
    artifact_sha256: z.string().min(1).optional(),
    evidence_path: z.string().min(1).optional(),
    approved_by: z.string().min(1).optional(),
    approved_at_ms: EpochMsSchema.optional()
  })
  .describe("Structured JSON object payload stored in outbox_effects.payload_json")
  .meta({ id: "OutboxPayload", title: "OutboxPayload" });
export type OutboxPayload = z.infer<typeof OutboxPayloadSchema>;

export const NoticeEffectKindSchema = z.enum([
  OutboxEffectKind.DISCORD_NOTICE,
  OutboxEffectKind.HTTP_CALLBACK
]);
export type NoticeEffectKind = z.infer<typeof NoticeEffectKindSchema>;

export const StageInitialStatusSchema = z.enum([
  OutboxStatus.PENDING,
  OutboxStatus.AWAITING_APPROVAL
]);
export type StageInitialStatus = z.infer<typeof StageInitialStatusSchema>;

export const StageExecutionAndOutboxInputSchema = z.object({
  execId: NonEmptyIdSchema.optional(),
  outboxId: NonEmptyIdSchema.optional(),
  taskId: NonEmptyIdSchema,
  agentId: NonEmptyIdSchema.nullable().optional(),
  accountId: NonEmptyIdSchema.nullable().optional(),
  executionKind: ExecutionKindSchema,
  step: StepSchema.optional(),
  effectKind: OutboxEffectKindSchema,
  targetChannel: z.string().min(1),
  payloadJson: z.string().min(2).optional(),
  payload: OutboxPayloadSchema.optional(),
  status: StageInitialStatusSchema.optional(),
  evidencePath: z.string().min(1).nullable().optional(),
  remoteJobId: z.string().min(1).nullable().optional(),
  workerId: z.string().min(1).nullable().optional(),
  nowMs: EpochMsSchema.optional()
});
export type StageExecutionAndOutboxInput = z.input<typeof StageExecutionAndOutboxInputSchema>;

export const StageNoticeOutboxInputSchema = z.object({
  outboxId: NonEmptyIdSchema.optional(),
  taskId: NonEmptyIdSchema.nullable().optional(),
  execId: NonEmptyIdSchema.nullable().optional(),
  step: StepSchema.optional(),
  idempotencyKey: z.string().min(1).optional(),
  effectKind: NoticeEffectKindSchema,
  targetChannel: z.string().min(1),
  payloadJson: z.string().min(2).optional(),
  payload: OutboxPayloadSchema.optional(),
  nowMs: EpochMsSchema.optional()
});
export type StageNoticeOutboxInput = z.input<typeof StageNoticeOutboxInputSchema>;

export const OutboxEffectRowSchema = z.object({
  outbox_id: NonEmptyIdSchema,
  exec_id: NonEmptyIdSchema.nullable(),
  task_id: NonEmptyIdSchema.nullable(),
  step: StepSchema,
  idempotency_key: z.string().min(1),
  effect_kind: OutboxEffectKindSchema,
  target_channel: z.string().min(1),
  payload_json: z.string(),
  status: OutboxStatusSchema,
  remote_ref: z.string().nullable(),
  external_ack_at: EpochMsSchema.nullable(),
  created_at: EpochMsSchema,
  updated_at: EpochMsSchema
});
export type OutboxEffectRecord = z.infer<typeof OutboxEffectRowSchema>;

export const UnackedRemoteOutboxRowSchema = z.object({
  outbox_id: NonEmptyIdSchema,
  exec_id: NonEmptyIdSchema.nullable(),
  task_id: NonEmptyIdSchema,
  idempotency_key: z.string().min(1),
  target_channel: z.string().min(1),
  payload_json: z.string(),
  created_at: EpochMsSchema,
  updated_at: EpochMsSchema
});
export type UnackedRemoteOutboxRecord = z.infer<typeof UnackedRemoteOutboxRowSchema>;

export type StageExecutionAndOutboxResult = {
  readonly execId: string;
  readonly outboxId: string;
  readonly idempotencyKey: string;
  readonly status: StageInitialStatus;
};

export type StageNoticeOutboxResult = {
  readonly outboxId: string;
  readonly idempotencyKey: string;
};

export type RecordOutboxAckOptions = {
  readonly completeExecution?: boolean;
  readonly completeTask?: boolean;
};

export type RecordAckInput = {
  readonly idempotencyKey: string;
  readonly remoteRef: string;
  readonly completeExecution?: boolean;
  readonly completeTask?: boolean;
  readonly nowMs?: number;
};

export type OutboxDispatcherOptions = {
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

export interface OutboxDispatcher {
  stageEffect(input: StageExecutionAndOutboxInput, tx?: WriteTx): StageExecutionAndOutboxResult;
  stageNoticeOutbox(input: StageNoticeOutboxInput, tx?: WriteTx): StageNoticeOutboxResult;
  claimPendingOutbox(
    outboxId: string,
    expectedKind: OutboxEffectKindType,
    tx?: WriteTx,
    nowMs?: number
  ): boolean;
  recordAck(input: RecordAckInput, tx?: WriteTx): boolean;
  suppressUnackedNotifications(tx?: WriteTx, nowMs?: number): number;
  listUnackedRemoteOutbox(tx?: ReadTx): UnackedRemoteOutboxRecord[];
  getById(outboxId: string, tx?: ReadTx): OutboxEffectRecord | undefined;
  getByIdempotencyKey(idempotencyKey: string, tx?: ReadTx): OutboxEffectRecord | undefined;
}

export type DbWriteTarget = DbSession | WriteTx;
export type DbReadTarget = DbSession | ReadTx;

function isDbSession(target: DbSession | ReadTx): target is DbSession {
  return "withWriteTx" in target && typeof target.withWriteTx === "function";
}

function runWrite<T>(target: DbWriteTarget, fn: (tx: WriteTx) => T): T {
  return isDbSession(target) ? target.withWriteTx(fn) : fn(target);
}

function runRead<T>(target: DbReadTarget, fn: (tx: ReadTx) => T): T {
  return isDbSession(target) ? target.withReadTx(fn) : fn(target);
}

function parseSafe<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new ValidationError(`${label}: ${res.error.message}`);
  }
  return res.data;
}

function resolveValidatedPayloadJson(
  payloadJson: string | undefined,
  payload: OutboxPayload | undefined
): string {
  if (payloadJson !== undefined) {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(payloadJson);
    } catch (err) {
      throw new ValidationError("Outbox payloadJson is not valid JSON", { cause: err });
    }
    const validated = parseSafe(OutboxPayloadSchema, parsedRaw, "Invalid OutboxPayload");
    return JSON.stringify(validated);
  }
  if (payload !== undefined) {
    const validated = parseSafe(OutboxPayloadSchema, payload, "Invalid OutboxPayload");
    return JSON.stringify(validated);
  }
  throw new ValidationError("Either payloadJson or payload must be provided for outbox effect");
}

function mapSqliteWriteError(err: unknown, context: string): never {
  if (err instanceof ConflictError || err instanceof ValidationError) {
    throw err;
  }
  if (err !== null && typeof err === "object") {
    const rec = err as { readonly message?: unknown; readonly cause?: unknown };
    const causeMsg =
      rec.cause !== null && typeof rec.cause === "object" && "message" in rec.cause
        ? String((rec.cause as { readonly message?: unknown }).message ?? "")
        : "";
    const msg = `${typeof rec.message === "string" ? rec.message : ""} ${causeMsg}`;
    if (msg.includes("UNIQUE constraint failed")) {
      throw new ConflictError(`${context}: unique constraint conflict`, { cause: err });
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

function mapOutboxRow(row: SqlRow | undefined): OutboxEffectRecord | undefined {
  return row === undefined ? undefined : parseSafe(OutboxEffectRowSchema, row, "Invalid outbox_effects row");
}

/**
 * Atomically stages an execution (RUNNING), an outbox_effects row (PENDING or AWAITING_APPROVAL,
 * external_ack_at = NULL) with deterministic idempotency_key = "${execId}:${step}", and transitions
 * the owning task to RUNNING inside a single BEGIN IMMEDIATE transaction.
 */
export function stageExecutionAndOutbox(
  target: DbWriteTarget,
  rawInput: StageExecutionAndOutboxInput
): StageExecutionAndOutboxResult {
  const input = parseSafe(StageExecutionAndOutboxInputSchema, rawInput, "Invalid StageExecutionAndOutboxInput");
  const nowMs = input.nowMs ?? Date.now();
  const execId = input.execId ?? generateUuidV7(nowMs);
  const outboxId = input.outboxId ?? generateUuidV7(nowMs);
  const step = input.step ?? 1;
  const idempotencyKey = `${execId}:${step}`;
  const initialStatus: StageInitialStatus = input.status ?? OutboxStatus.PENDING;
  const canonicalPayloadJson = resolveValidatedPayloadJson(input.payloadJson, input.payload);

  try {
    return runWrite(target, (tx) => {
      tx.prepare(
        `INSERT INTO executions (
           exec_id, task_id, agent_id, account_id, execution_kind, step, idempotency_key,
           status, evidence_path, remote_job_id, worker_id, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?, NULL)`
      ).run(
        execId,
        input.taskId,
        input.agentId ?? null,
        input.accountId ?? null,
        input.executionKind,
        step,
        idempotencyKey,
        input.evidencePath ?? null,
        input.remoteJobId ?? null,
        input.workerId ?? null,
        nowMs
      );

      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind,
           target_channel, payload_json, status, external_ack_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
      ).run(
        outboxId,
        execId,
        input.taskId,
        step,
        idempotencyKey,
        input.effectKind,
        input.targetChannel,
        canonicalPayloadJson,
        initialStatus,
        nowMs,
        nowMs
      );

      const taskUpdateRes = tx
        .prepare(
          "UPDATE tasks SET status = ?, reconcile_deadline_ms = NULL, updated_at = ? WHERE task_id = ? AND status IN ('QUEUED', 'RUNNING')"
        )
        .run(TaskStatus.RUNNING, nowMs, input.taskId);
      if (Number(taskUpdateRes.changes) !== 1) {
        throw new ConflictError(
          `Cannot stage execution/outbox for task ${input.taskId}: task is not QUEUED or RUNNING`
        );
      }

      return {
        execId,
        outboxId,
        idempotencyKey,
        status: initialStatus
      };
    });
  } catch (err) {
    mapSqliteWriteError(err, "stageExecutionAndOutbox");
  }
}

/**
 * Inserts a discord_notice or http_callback row into outbox_effects (execId and taskId nullable)
 * without altering executions or overwriting tasks.status.
 */
export function stageNoticeOutbox(
  target: DbWriteTarget,
  rawInput: StageNoticeOutboxInput
): StageNoticeOutboxResult {
  const input = parseSafe(StageNoticeOutboxInputSchema, rawInput, "Invalid StageNoticeOutboxInput");
  const nowMs = input.nowMs ?? Date.now();
  const outboxId = input.outboxId ?? generateUuidV7(nowMs);
  const step = input.step ?? 1;
  const idempotencyKey = input.idempotencyKey ?? `notice:${outboxId}:${step}`;
  const canonicalPayloadJson = resolveValidatedPayloadJson(input.payloadJson, input.payload);

  try {
    return runWrite(target, (tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind,
           target_channel, payload_json, status, external_ack_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, ?, ?)`
      ).run(
        outboxId,
        input.execId ?? null,
        input.taskId ?? null,
        step,
        idempotencyKey,
        input.effectKind,
        input.targetChannel,
        canonicalPayloadJson,
        nowMs,
        nowMs
      );

      return {
        outboxId,
        idempotencyKey
      };
    });
  } catch (err) {
    mapSqliteWriteError(err, "stageNoticeOutbox");
  }
}

/**
 * Atomically transitions an unacknowledged PENDING outbox row to DISPATCHING before external I/O.
 */
export function claimPendingOutbox(
  target: DbWriteTarget,
  outboxId: string,
  expectedKind: OutboxEffectKindType,
  nowMs: number
): boolean {
  const id = parseSafe(NonEmptyIdSchema, outboxId, "Invalid outboxId");
  const kind = parseSafe(OutboxEffectKindSchema, expectedKind, "Invalid expectedKind");
  const ts = parseSafe(EpochMsSchema, nowMs, "Invalid nowMs");

  try {
    return runWrite(target, (tx) => {
      const res = tx
        .prepare(
          `UPDATE outbox_effects
           SET status = 'DISPATCHING', updated_at = ?
           WHERE outbox_id = ? AND status = 'PENDING' AND external_ack_at IS NULL AND effect_kind = ?`
        )
        .run(ts, id, kind);
      return Number(res.changes) === 1;
    });
  } catch (err) {
    mapSqliteWriteError(err, "claimPendingOutbox");
  }
}

/**
 * Marks an unacknowledged PENDING or DISPATCHING outbox row as ACKED with external_ack_at and
 * remote_ref. Completes execution/task ONLY when explicitly requested; ACKED rows never transition again.
 */
export function recordOutboxAck(
  target: DbWriteTarget,
  idempotencyKey: string,
  remoteRef: string,
  nowMs: number,
  opts: RecordOutboxAckOptions = {}
): boolean {
  const key = parseSafe(z.string().min(1), idempotencyKey, "Invalid idempotencyKey");
  const ref = parseSafe(z.string().min(1), remoteRef, "Invalid remoteRef");
  const ts = parseSafe(EpochMsSchema, nowMs, "Invalid nowMs");

  try {
    return runWrite(target, (tx) => {
      const outbox = tx
        .prepare(
          `SELECT exec_id, task_id
           FROM outbox_effects
           WHERE idempotency_key = ?
             AND external_ack_at IS NULL
             AND status IN ('PENDING', 'DISPATCHING')`
        )
        .get(key) as { readonly exec_id: string | null; readonly task_id: string | null } | undefined;

      if (!outbox) {
        return false;
      }

      const updateRes = tx
        .prepare(
          `UPDATE outbox_effects
           SET status = 'ACKED', external_ack_at = ?, remote_ref = ?, updated_at = ?
           WHERE idempotency_key = ?
             AND external_ack_at IS NULL
             AND status IN ('PENDING', 'DISPATCHING')`
        )
        .run(ts, ref, ts, key);

      if (Number(updateRes.changes) !== 1) {
        return false;
      }

      if (opts.completeExecution === true && outbox.exec_id !== null) {
        tx.prepare(
          `UPDATE executions
           SET status = 'COMPLETED', finished_at = COALESCE(finished_at, ?)
           WHERE exec_id = ? AND status = 'RUNNING'`
        ).run(ts, outbox.exec_id);
      }

      if (opts.completeTask === true && outbox.task_id !== null) {
        tx.prepare(
          `UPDATE tasks
           SET status = 'COMPLETED', completed_at = COALESCE(completed_at, ?), updated_at = ?
           WHERE task_id = ? AND status = 'RUNNING'`
        ).run(ts, ts, outbox.task_id);
      }

      return true;
    });
  } catch (err) {
    mapSqliteWriteError(err, "recordOutboxAck");
  }
}

/**
 * Suppresses unacknowledged PENDING discord_notice and http_callback rows as RECOVERED_SUPPRESSED
 * during boot recovery so stale notifications are never replayed.
 */
export function suppressUnackedNotifications(target: DbWriteTarget, nowMs: number): number {
  const ts = parseSafe(EpochMsSchema, nowMs, "Invalid nowMs");

  try {
    return runWrite(target, (tx) => {
      const res = tx
        .prepare(
          `UPDATE outbox_effects
           SET status = 'RECOVERED_SUPPRESSED', updated_at = ?
           WHERE status = 'PENDING'
             AND external_ack_at IS NULL
             AND effect_kind IN ('discord_notice', 'http_callback')`
        )
        .run(ts);
      return Number(res.changes);
    });
  } catch (err) {
    mapSqliteWriteError(err, "suppressUnackedNotifications");
  }
}

/**
 * Lists unacknowledged PENDING antigravity_dispatch rows for RUNNING or RECONCILING tasks,
 * preserving idempotency_key for safe replay or QUERY_JOB reconciliation.
 */
export function listUnackedRemoteOutbox(target: DbReadTarget): UnackedRemoteOutboxRecord[] {
  return runRead(target, (tx) =>
    tx
      .prepare(
        `SELECT oe.outbox_id, oe.exec_id, oe.task_id, oe.idempotency_key, oe.target_channel, oe.payload_json, oe.created_at, oe.updated_at
         FROM outbox_effects oe
         JOIN tasks t ON t.task_id = oe.task_id
         WHERE oe.status = 'PENDING'
           AND oe.external_ack_at IS NULL
           AND oe.effect_kind = 'antigravity_dispatch'
           AND t.status IN ('RUNNING', 'RECONCILING')
         ORDER BY oe.created_at ASC`
      )
      .all()
      .map((row) => parseSafe(UnackedRemoteOutboxRowSchema, row, "Invalid unacked remote outbox row"))
  );
}

/**
 * Creates a transactional outbox dispatcher backed by DbSession, Clock, and Logger.
 */
export function createOutboxDispatcher(options: OutboxDispatcherOptions): OutboxDispatcher {
  const { session, logger } = options;
  const clock = options.clock ?? new SystemClock();

  return {
    stageEffect(input: StageExecutionAndOutboxInput, tx?: WriteTx): StageExecutionAndOutboxResult {
      const nowMs = input.nowMs ?? clock.nowMs();
      const result = stageExecutionAndOutbox(tx ?? session, { ...input, nowMs });
      logger?.debug("Staged execution and outbox effect", {
        execId: result.execId,
        outboxId: result.outboxId,
        idempotencyKey: result.idempotencyKey,
        effectKind: input.effectKind,
        status: result.status
      });
      return result;
    },

    stageNoticeOutbox(input: StageNoticeOutboxInput, tx?: WriteTx): StageNoticeOutboxResult {
      const nowMs = input.nowMs ?? clock.nowMs();
      const result = stageNoticeOutbox(tx ?? session, { ...input, nowMs });
      logger?.debug("Staged notice outbox effect", {
        outboxId: result.outboxId,
        idempotencyKey: result.idempotencyKey,
        effectKind: input.effectKind,
        taskId: input.taskId ?? null,
        execId: input.execId ?? null
      });
      return result;
    },

    claimPendingOutbox(
      outboxId: string,
      expectedKind: OutboxEffectKindType,
      tx?: WriteTx,
      nowMs?: number
    ): boolean {
      const claimed = claimPendingOutbox(tx ?? session, outboxId, expectedKind, nowMs ?? clock.nowMs());
      if (claimed) {
        logger?.debug("Claimed pending outbox effect for dispatch", {
          outboxId,
          expectedKind
        });
      }
      return claimed;
    },

    recordAck(input: RecordAckInput, tx?: WriteTx): boolean {
      const acked = recordOutboxAck(
        tx ?? session,
        input.idempotencyKey,
        input.remoteRef,
        input.nowMs ?? clock.nowMs(),
        {
          completeExecution: input.completeExecution,
          completeTask: input.completeTask
        }
      );
      if (acked) {
        logger?.debug("Recorded outbox ACK", {
          idempotencyKey: input.idempotencyKey,
          remoteRef: input.remoteRef,
          completeExecution: input.completeExecution === true,
          completeTask: input.completeTask === true
        });
      }
      return acked;
    },

    suppressUnackedNotifications(tx?: WriteTx, nowMs?: number): number {
      const count = suppressUnackedNotifications(tx ?? session, nowMs ?? clock.nowMs());
      if (count > 0) {
        logger?.info("Suppressed unacknowledged notification outbox rows", { count });
      }
      return count;
    },

    listUnackedRemoteOutbox(tx?: ReadTx): UnackedRemoteOutboxRecord[] {
      return listUnackedRemoteOutbox(tx ?? session);
    },

    getById(outboxId: string, tx?: ReadTx): OutboxEffectRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, outboxId, "Invalid outboxId");
      return runRead(tx ?? session, (rtx) =>
        mapOutboxRow(rtx.prepare("SELECT * FROM outbox_effects WHERE outbox_id = ?").get(id))
      );
    },

    getByIdempotencyKey(idempotencyKey: string, tx?: ReadTx): OutboxEffectRecord | undefined {
      const key = parseSafe(z.string().min(1), idempotencyKey, "Invalid idempotencyKey");
      return runRead(tx ?? session, (rtx) =>
        mapOutboxRow(rtx.prepare("SELECT * FROM outbox_effects WHERE idempotency_key = ?").get(key))
      );
    }
  };
}
