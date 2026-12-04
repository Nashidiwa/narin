import { z } from "zod/v4";
import {
  AccountStatus,
  AccountStatusSchema,
  AgentTier,
  AgentTierSchema,
  AuditorVerdictSeveritySchema,
  ConflictError,
  ExecutionKindSchema,
  ExecutionStatus,
  ExecutionStatusSchema,
  HeartbeatPhaseSchema,
  ProjectStatus,
  ProjectStatusSchema,
  SourceChannelSchema,
  StorageError,
  TaskKind,
  TaskKindSchema,
  TaskStatus,
  TaskStatusSchema,
  ValidationError,
  generateUuidV7,
  isNarinError,
  type DbSession,
  type ReadTx,
  type SqlRow,
  type WriteTx
} from "../../shared/index.ts";

const NonEmptyIdSchema = z.string().min(1).max(256);
const SqlBoolSchema = z.union([z.literal(0), z.literal(1)]).transform((v) => v === 1);
const EpochMsSchema = z.number().int().nonnegative();

function parseSafe<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new ValidationError(`${label}: ${res.error.message}`);
  }
  return res.data;
}

function withRead<T>(session: DbSession, tx: ReadTx | undefined, fn: (rtx: ReadTx) => T): T {
  return tx ? fn(tx) : session.withReadTx(fn);
}

function withWrite<T>(session: DbSession, tx: WriteTx | undefined, fn: (wtx: WriteTx) => T): T {
  return tx ? fn(tx) : session.withWriteTx(fn);
}

function rethrowRepoError(err: unknown, context: string): never {
  if (err instanceof ConflictError || err instanceof ValidationError) {
    throw err;
  }
  if (err !== null && typeof err === "object") {
    const rec = err as { readonly errcode?: unknown; readonly message?: unknown; readonly cause?: unknown };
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

function executeWrite<T>(
  session: DbSession,
  tx: WriteTx | undefined,
  context: string,
  fn: (wtx: WriteTx) => T
): T {
  try {
    return withWrite(session, tx, fn);
  } catch (err) {
    rethrowRepoError(err, context);
  }
}

// --- 1. Projects ---

export const ProjectRowSchema = z.object({
  project_id: NonEmptyIdSchema,
  name: z.string().min(1),
  repo_path: z.string().nullable(),
  default_branch: z.string().min(1),
  onboarding_confirmed: SqlBoolSchema,
  status: ProjectStatusSchema,
  metadata_json: z.string(),
  created_at: EpochMsSchema,
  updated_at: EpochMsSchema
});
export type ProjectRecord = z.infer<typeof ProjectRowSchema>;

export const CreateProjectInputSchema = z.object({
  project_id: NonEmptyIdSchema.optional(),
  name: z.string().min(1),
  repo_path: z.string().min(1).nullable().optional(),
  default_branch: z.string().min(1).optional(),
  onboarding_confirmed: z.boolean().optional(),
  status: ProjectStatusSchema.optional(),
  metadata_json: z.string().optional(),
  now_ms: EpochMsSchema.optional()
});
export type CreateProjectInput = z.input<typeof CreateProjectInputSchema>;

export interface ProjectRepo {
  create(input: CreateProjectInput, tx?: WriteTx): ProjectRecord;
  getById(projectId: string, tx?: ReadTx): ProjectRecord | undefined;
  list(filter?: { readonly status?: ProjectStatus }, tx?: ReadTx): ProjectRecord[];
  updateStatus(projectId: string, status: ProjectStatus, updatedAt: number, tx?: WriteTx): ProjectRecord | undefined;
  confirmOnboarding(projectId: string, confirmed: boolean, updatedAt: number, tx?: WriteTx): ProjectRecord | undefined;
}

export function createProjectRepo(session: DbSession): ProjectRepo {
  const mapRow = (row: SqlRow | undefined): ProjectRecord | undefined =>
    row === undefined ? undefined : parseSafe(ProjectRowSchema, row, "Invalid project row");

  return {
    create(rawInput: CreateProjectInput, tx?: WriteTx): ProjectRecord {
      const input = parseSafe(CreateProjectInputSchema, rawInput, "Invalid CreateProjectInput");
      const nowMs = input.now_ms ?? Date.now();
      const projectId = input.project_id ?? generateUuidV7(nowMs);
      const repoPath = input.repo_path ?? null;
      const defaultBranch = input.default_branch ?? "main";
      const onboardingConfirmed = input.onboarding_confirmed ?? true;
      const status = input.status ?? ProjectStatus.ACTIVE;
      const metadataJson = input.metadata_json ?? "{}";

      return executeWrite(session, tx, "ProjectRepo.create", (wtx) => {
        wtx
          .prepare(
            `INSERT INTO projects (
               project_id, name, repo_path, default_branch, onboarding_confirmed,
               status, metadata_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            projectId,
            input.name,
            repoPath,
            defaultBranch,
            onboardingConfirmed ? 1 : 0,
            status,
            metadataJson,
            nowMs,
            nowMs
          );
        const row = wtx.prepare("SELECT * FROM projects WHERE project_id = ?").get(projectId);
        return parseSafe(ProjectRowSchema, row, "Invalid inserted project row");
      });
    },

    getById(projectId: string, tx?: ReadTx): ProjectRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, projectId, "Invalid projectId");
      return withRead(session, tx, (rtx) => mapRow(rtx.prepare("SELECT * FROM projects WHERE project_id = ?").get(id)));
    },

    list(filter?: { readonly status?: ProjectStatus }, tx?: ReadTx): ProjectRecord[] {
      const status = filter?.status === undefined ? undefined : parseSafe(ProjectStatusSchema, filter.status, "Invalid status");
      return withRead(session, tx, (rtx) => {
        const rows =
          status === undefined
            ? rtx.prepare("SELECT * FROM projects ORDER BY created_at ASC").all()
            : rtx.prepare("SELECT * FROM projects WHERE status = ? ORDER BY created_at ASC").all(status);
        return rows.map((row) => parseSafe(ProjectRowSchema, row, "Invalid project row"));
      });
    },

    updateStatus(projectId: string, rawStatus: ProjectStatus, rawUpdatedAt: number, tx?: WriteTx): ProjectRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, projectId, "Invalid projectId");
      const status = parseSafe(ProjectStatusSchema, rawStatus, "Invalid project status");
      const updatedAt = parseSafe(EpochMsSchema, rawUpdatedAt, "Invalid updatedAt");

      return executeWrite(session, tx, "ProjectRepo.updateStatus", (wtx) => {
        wtx.prepare("UPDATE projects SET status = ?, updated_at = ? WHERE project_id = ?").run(status, updatedAt, id);
        return mapRow(wtx.prepare("SELECT * FROM projects WHERE project_id = ?").get(id));
      });
    },

    confirmOnboarding(projectId: string, confirmed: boolean, rawUpdatedAt: number, tx?: WriteTx): ProjectRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, projectId, "Invalid projectId");
      const isConfirmed = parseSafe(z.boolean(), confirmed, "Invalid confirmed flag");
      const updatedAt = parseSafe(EpochMsSchema, rawUpdatedAt, "Invalid updatedAt");

      return executeWrite(session, tx, "ProjectRepo.confirmOnboarding", (wtx) => {
        wtx
          .prepare("UPDATE projects SET onboarding_confirmed = ?, updated_at = ? WHERE project_id = ?")
          .run(isConfirmed ? 1 : 0, updatedAt, id);
        return mapRow(wtx.prepare("SELECT * FROM projects WHERE project_id = ?").get(id));
      });
    }
  };
}

// --- 2. Tasks ---

export const TaskRowSchema = z.object({
  task_id: NonEmptyIdSchema,
  project_id: NonEmptyIdSchema,
  agent_id: NonEmptyIdSchema.nullable(),
  parent_task_id: NonEmptyIdSchema.nullable(),
  source_channel: SourceChannelSchema,
  dedup_fingerprint: z.string().min(1),
  task_kind: TaskKindSchema,
  status: TaskStatusSchema,
  priority: z.number().int(),
  requested_tier: AgentTierSchema,
  escalation_count: z.number().int().min(0).max(1),
  llm_turn_count: z.number().int().nonnegative(),
  recovery_attempts: z.number().int().nonnegative(),
  quota_retry_count: z.number().int().nonnegative(),
  reconcile_deadline_ms: EpochMsSchema.nullable(),
  tainted_context: SqlBoolSchema,
  conflict_detected: SqlBoolSchema,
  payload_json: z.string(),
  status_reason: z.string().nullable(),
  created_at: EpochMsSchema,
  updated_at: EpochMsSchema,
  completed_at: EpochMsSchema.nullable()
});
export type TaskRecord = z.infer<typeof TaskRowSchema>;

export const CreateTaskInputSchema = z
  .object({
    task_id: NonEmptyIdSchema.optional(),
    project_id: NonEmptyIdSchema,
    agent_id: NonEmptyIdSchema.nullable().optional(),
    parent_task_id: NonEmptyIdSchema.nullable().optional(),
    source_channel: SourceChannelSchema,
    dedup_fingerprint: z.string().min(1),
    task_kind: TaskKindSchema.optional(),
    status: TaskStatusSchema.optional(),
    priority: z.number().int().optional(),
    requested_tier: AgentTierSchema.optional(),
    reconcile_deadline_ms: EpochMsSchema.nullable().optional(),
    tainted_context: z.boolean().optional(),
    conflict_detected: z.boolean().optional(),
    payload_json: z.string(),
    status_reason: z.string().nullable().optional(),
    now_ms: EpochMsSchema.optional()
  })
  .superRefine((val, ctx) => {
    if ((val.status ?? TaskStatus.QUEUED) === TaskStatus.RECONCILING && val.reconcile_deadline_ms == null) {
      ctx.addIssue({
        code: "custom",
        path: ["reconcile_deadline_ms"],
        message: "reconcile_deadline_ms is required when status is RECONCILING"
      });
    }
  });
export type CreateTaskInput = z.input<typeof CreateTaskInputSchema>;

export const TransitionTaskStatusInputSchema = z
  .object({
    task_id: NonEmptyIdSchema,
    status: TaskStatusSchema,
    updated_at: EpochMsSchema,
    status_reason: z.string().nullable().optional(),
    reconcile_deadline_ms: EpochMsSchema.nullable().optional(),
    completed_at: EpochMsSchema.nullable().optional(),
    requested_tier: AgentTierSchema.optional(),
    increment_llm_turn_count: z.number().int().nonnegative().optional(),
    increment_escalation_count: z.number().int().min(0).max(1).optional(),
    increment_recovery_attempts: z.number().int().nonnegative().optional(),
    increment_quota_retry_count: z.number().int().nonnegative().optional(),
    tainted_context: z.boolean().optional(),
    conflict_detected: z.boolean().optional()
  })
  .superRefine((val, ctx) => {
    if (val.status === TaskStatus.RECONCILING && val.reconcile_deadline_ms == null) {
      ctx.addIssue({
        code: "custom",
        path: ["reconcile_deadline_ms"],
        message: "reconcile_deadline_ms is required when transitioning to RECONCILING"
      });
    }
  });
export type TransitionTaskStatusInput = z.input<typeof TransitionTaskStatusInputSchema>;

export interface TaskRepo {
  create(input: CreateTaskInput, tx?: WriteTx): TaskRecord;
  getById(taskId: string, tx?: ReadTx): TaskRecord | undefined;
  listByStatus(status: TaskStatus, limit?: number, tx?: ReadTx): TaskRecord[];
  findByFingerprint(
    projectId: string,
    sourceChannel: z.infer<typeof SourceChannelSchema>,
    dedupFingerprint: string,
    tx?: ReadTx
  ): TaskRecord[];
  transitionStatus(input: TransitionTaskStatusInput, tx?: WriteTx): TaskRecord | undefined;
  markTainted(taskId: string, updatedAt: number, tx?: WriteTx): TaskRecord | undefined;
}

export function createTaskRepo(session: DbSession): TaskRepo {
  const mapRow = (row: SqlRow | undefined): TaskRecord | undefined =>
    row === undefined ? undefined : parseSafe(TaskRowSchema, row, "Invalid task row");

  return {
    create(rawInput: CreateTaskInput, tx?: WriteTx): TaskRecord {
      const input = parseSafe(CreateTaskInputSchema, rawInput, "Invalid CreateTaskInput");
      const nowMs = input.now_ms ?? Date.now();
      const taskId = input.task_id ?? generateUuidV7(nowMs);

      return executeWrite(session, tx, "TaskRepo.create", (wtx) => {
        wtx
          .prepare(
            `INSERT INTO tasks (
               task_id, project_id, agent_id, parent_task_id, source_channel, dedup_fingerprint,
               task_kind, status, priority, requested_tier, reconcile_deadline_ms,
               tainted_context, conflict_detected, payload_json, status_reason,
               created_at, updated_at, completed_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            taskId,
            input.project_id,
            input.agent_id ?? null,
            input.parent_task_id ?? null,
            input.source_channel,
            input.dedup_fingerprint,
            input.task_kind ?? TaskKind.STANDARD,
            input.status ?? TaskStatus.QUEUED,
            input.priority ?? 100,
            input.requested_tier ?? AgentTier.FAST,
            input.reconcile_deadline_ms ?? null,
            input.tainted_context ? 1 : 0,
            input.conflict_detected ? 1 : 0,
            input.payload_json,
            input.status_reason ?? null,
            nowMs,
            nowMs,
            input.status === TaskStatus.COMPLETED || input.status === TaskStatus.FAILED ? nowMs : null
          );
        const row = wtx.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId);
        return parseSafe(TaskRowSchema, row, "Invalid inserted task row");
      });
    },

    getById(taskId: string, tx?: ReadTx): TaskRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, taskId, "Invalid taskId");
      return withRead(session, tx, (rtx) => mapRow(rtx.prepare("SELECT * FROM tasks WHERE task_id = ?").get(id)));
    },

    listByStatus(rawStatus: TaskStatus, limit = 50, tx?: ReadTx): TaskRecord[] {
      const status = parseSafe(TaskStatusSchema, rawStatus, "Invalid task status");
      const safeLimit = parseSafe(z.number().int().positive().max(1000), limit, "Invalid limit");
      return withRead(session, tx, (rtx) =>
        rtx
          .prepare("SELECT * FROM tasks WHERE status = ? ORDER BY priority ASC, created_at ASC LIMIT ?")
          .all(status, safeLimit)
          .map((row) => parseSafe(TaskRowSchema, row, "Invalid task row"))
      );
    },

    findByFingerprint(
      projectId: string,
      rawChannel: z.infer<typeof SourceChannelSchema>,
      dedupFingerprint: string,
      tx?: ReadTx
    ): TaskRecord[] {
      const pId = parseSafe(NonEmptyIdSchema, projectId, "Invalid projectId");
      const channel = parseSafe(SourceChannelSchema, rawChannel, "Invalid sourceChannel");
      const fp = parseSafe(z.string().min(1), dedupFingerprint, "Invalid dedupFingerprint");
      return withRead(session, tx, (rtx) =>
        rtx
          .prepare(
            `SELECT * FROM tasks
             WHERE project_id = ? AND source_channel = ? AND dedup_fingerprint = ?
             ORDER BY created_at DESC`
          )
          .all(pId, channel, fp)
          .map((row) => parseSafe(TaskRowSchema, row, "Invalid task row"))
      );
    },

    transitionStatus(rawInput: TransitionTaskStatusInput, tx?: WriteTx): TaskRecord | undefined {
      const input = parseSafe(TransitionTaskStatusInputSchema, rawInput, "Invalid TransitionTaskStatusInput");
      return executeWrite(session, tx, "TaskRepo.transitionStatus", (wtx) => {
        const current = mapRow(wtx.prepare("SELECT * FROM tasks WHERE task_id = ?").get(input.task_id));
        if (!current) {
          return undefined;
        }
        const nextTier = input.requested_tier ?? current.requested_tier;
        const nextEscalation = current.escalation_count + (input.increment_escalation_count ?? 0);
        if (nextEscalation > 1) {
          throw new ValidationError("Task escalation_count cannot exceed 1");
        }
        const nextLlmTurns = current.llm_turn_count + (input.increment_llm_turn_count ?? 0);
        const nextRecoveryAttempts = current.recovery_attempts + (input.increment_recovery_attempts ?? 0);
        const nextQuotaRetries = current.quota_retry_count + (input.increment_quota_retry_count ?? 0);
        const nextTainted = current.tainted_context || (input.tainted_context ?? false);
        const nextConflict = input.conflict_detected ?? current.conflict_detected;
        const nextReconcileDeadline =
          input.reconcile_deadline_ms !== undefined ? input.reconcile_deadline_ms : current.reconcile_deadline_ms;
        const nextReason = input.status_reason !== undefined ? input.status_reason : current.status_reason;
        const nextCompletedAt =
          input.completed_at !== undefined
            ? input.completed_at
            : input.status === TaskStatus.COMPLETED || input.status === TaskStatus.FAILED
              ? input.updated_at
              : current.completed_at;

        wtx
          .prepare(
            `UPDATE tasks
             SET status = ?,
                 status_reason = ?,
                 reconcile_deadline_ms = ?,
                 requested_tier = ?,
                 escalation_count = ?,
                 llm_turn_count = ?,
                 recovery_attempts = ?,
                 quota_retry_count = ?,
                 tainted_context = ?,
                 conflict_detected = ?,
                 updated_at = ?,
                 completed_at = ?
             WHERE task_id = ?`
          )
          .run(
            input.status,
            nextReason,
            nextReconcileDeadline,
            nextTier,
            nextEscalation,
            nextLlmTurns,
            nextRecoveryAttempts,
            nextQuotaRetries,
            nextTainted ? 1 : 0,
            nextConflict ? 1 : 0,
            input.updated_at,
            nextCompletedAt,
            input.task_id
          );

        return mapRow(wtx.prepare("SELECT * FROM tasks WHERE task_id = ?").get(input.task_id));
      });
    },

    markTainted(taskId: string, rawUpdatedAt: number, tx?: WriteTx): TaskRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, taskId, "Invalid taskId");
      const updatedAt = parseSafe(EpochMsSchema, rawUpdatedAt, "Invalid updatedAt");

      return executeWrite(session, tx, "TaskRepo.markTainted", (wtx) => {
        wtx
          .prepare("UPDATE tasks SET tainted_context = 1, updated_at = ? WHERE task_id = ?")
          .run(updatedAt, id);
        return mapRow(wtx.prepare("SELECT * FROM tasks WHERE task_id = ?").get(id));
      });
    }
  };
}

// --- 3. Executions ---

export const ExecutionRowSchema = z.object({
  exec_id: NonEmptyIdSchema,
  task_id: NonEmptyIdSchema,
  agent_id: NonEmptyIdSchema.nullable(),
  account_id: NonEmptyIdSchema.nullable(),
  execution_kind: ExecutionKindSchema,
  step: z.number().int().min(1),
  idempotency_key: z.string().min(1),
  status: ExecutionStatusSchema,
  verdict_severity: AuditorVerdictSeveritySchema.nullable(),
  evidence_path: z.string().nullable(),
  exit_code: z.number().int().nullable(),
  remote_job_id: z.string().nullable(),
  worker_id: z.string().nullable(),
  last_heartbeat_at: EpochMsSchema.nullable(),
  heartbeat_phase: HeartbeatPhaseSchema.nullable(),
  error_code: z.string().nullable(),
  error_summary: z.string().nullable(),
  started_at: EpochMsSchema,
  finished_at: EpochMsSchema.nullable()
});
export type ExecutionRecord = z.infer<typeof ExecutionRowSchema>;

export const CreateExecutionInputSchema = z.object({
  exec_id: NonEmptyIdSchema.optional(),
  task_id: NonEmptyIdSchema,
  agent_id: NonEmptyIdSchema.nullable().optional(),
  account_id: NonEmptyIdSchema.nullable().optional(),
  execution_kind: ExecutionKindSchema,
  step: z.number().int().min(1).optional(),
  idempotency_key: z.string().min(1).optional(),
  status: ExecutionStatusSchema.optional(),
  verdict_severity: AuditorVerdictSeveritySchema.nullable().optional(),
  evidence_path: z.string().nullable().optional(),
  remote_job_id: z.string().nullable().optional(),
  worker_id: z.string().nullable().optional(),
  started_at: EpochMsSchema.optional()
});
export type CreateExecutionInput = z.input<typeof CreateExecutionInputSchema>;

export const UpdateExecutionHeartbeatInputSchema = z.object({
  exec_id: NonEmptyIdSchema,
  last_heartbeat_at: EpochMsSchema,
  heartbeat_phase: HeartbeatPhaseSchema.nullable().optional(),
  worker_id: z.string().nullable().optional()
});
export type UpdateExecutionHeartbeatInput = z.input<typeof UpdateExecutionHeartbeatInputSchema>;

export const CompleteExecutionInputSchema = z.object({
  exec_id: NonEmptyIdSchema,
  status: ExecutionStatusSchema,
  finished_at: EpochMsSchema,
  verdict_severity: AuditorVerdictSeveritySchema.nullable().optional(),
  evidence_path: z.string().nullable().optional(),
  exit_code: z.number().int().nullable().optional(),
  remote_job_id: z.string().nullable().optional(),
  error_code: z.string().nullable().optional(),
  error_summary: z.string().nullable().optional()
});
export type CompleteExecutionInput = z.input<typeof CompleteExecutionInputSchema>;

export interface ExecutionRepo {
  create(input: CreateExecutionInput, tx?: WriteTx): ExecutionRecord;
  getById(execId: string, tx?: ReadTx): ExecutionRecord | undefined;
  getByIdempotencyKey(idempotencyKey: string, tx?: ReadTx): ExecutionRecord | undefined;
  listByTaskId(taskId: string, tx?: ReadTx): ExecutionRecord[];
  listByStatus(
    status: ExecutionStatus,
    executionKind?: z.infer<typeof ExecutionKindSchema>,
    tx?: ReadTx
  ): ExecutionRecord[];
  updateHeartbeat(input: UpdateExecutionHeartbeatInput, tx?: WriteTx): ExecutionRecord | undefined;
  complete(input: CompleteExecutionInput, tx?: WriteTx): ExecutionRecord | undefined;
}

export function createExecutionRepo(session: DbSession): ExecutionRepo {
  const mapRow = (row: SqlRow | undefined): ExecutionRecord | undefined =>
    row === undefined ? undefined : parseSafe(ExecutionRowSchema, row, "Invalid execution row");

  return {
    create(rawInput: CreateExecutionInput, tx?: WriteTx): ExecutionRecord {
      const input = parseSafe(CreateExecutionInputSchema, rawInput, "Invalid CreateExecutionInput");
      const startedAt = input.started_at ?? Date.now();
      const execId = input.exec_id ?? generateUuidV7(startedAt);
      const step = input.step ?? 1;
      const idempotencyKey = input.idempotency_key ?? `${execId}:${step}`;

      return executeWrite(session, tx, "ExecutionRepo.create", (wtx) => {
        wtx
          .prepare(
            `INSERT INTO executions (
               exec_id, task_id, agent_id, account_id, execution_kind, step, idempotency_key,
               status, verdict_severity, evidence_path, remote_job_id, worker_id, started_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            execId,
            input.task_id,
            input.agent_id ?? null,
            input.account_id ?? null,
            input.execution_kind,
            step,
            idempotencyKey,
            input.status ?? ExecutionStatus.RUNNING,
            input.verdict_severity ?? null,
            input.evidence_path ?? null,
            input.remote_job_id ?? null,
            input.worker_id ?? null,
            startedAt
          );
        const row = wtx.prepare("SELECT * FROM executions WHERE exec_id = ?").get(execId);
        return parseSafe(ExecutionRowSchema, row, "Invalid inserted execution row");
      });
    },

    getById(execId: string, tx?: ReadTx): ExecutionRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, execId, "Invalid execId");
      return withRead(session, tx, (rtx) => mapRow(rtx.prepare("SELECT * FROM executions WHERE exec_id = ?").get(id)));
    },

    getByIdempotencyKey(idempotencyKey: string, tx?: ReadTx): ExecutionRecord | undefined {
      const key = parseSafe(z.string().min(1), idempotencyKey, "Invalid idempotencyKey");
      return withRead(session, tx, (rtx) =>
        mapRow(rtx.prepare("SELECT * FROM executions WHERE idempotency_key = ?").get(key))
      );
    },

    listByTaskId(taskId: string, tx?: ReadTx): ExecutionRecord[] {
      const id = parseSafe(NonEmptyIdSchema, taskId, "Invalid taskId");
      return withRead(session, tx, (rtx) =>
        rtx
          .prepare("SELECT * FROM executions WHERE task_id = ? ORDER BY started_at ASC")
          .all(id)
          .map((row) => parseSafe(ExecutionRowSchema, row, "Invalid execution row"))
      );
    },

    listByStatus(
      rawStatus: ExecutionStatus,
      rawKind?: z.infer<typeof ExecutionKindSchema>,
      tx?: ReadTx
    ): ExecutionRecord[] {
      const status = parseSafe(ExecutionStatusSchema, rawStatus, "Invalid execution status");
      const kind = rawKind === undefined ? undefined : parseSafe(ExecutionKindSchema, rawKind, "Invalid executionKind");
      return withRead(session, tx, (rtx) => {
        const rows =
          kind === undefined
            ? rtx.prepare("SELECT * FROM executions WHERE status = ? ORDER BY started_at ASC").all(status)
            : rtx
                .prepare("SELECT * FROM executions WHERE status = ? AND execution_kind = ? ORDER BY started_at ASC")
                .all(status, kind);
        return rows.map((row) => parseSafe(ExecutionRowSchema, row, "Invalid execution row"));
      });
    },

    updateHeartbeat(rawInput: UpdateExecutionHeartbeatInput, tx?: WriteTx): ExecutionRecord | undefined {
      const input = parseSafe(
        UpdateExecutionHeartbeatInputSchema,
        rawInput,
        "Invalid UpdateExecutionHeartbeatInput"
      );
      return executeWrite(session, tx, "ExecutionRepo.updateHeartbeat", (wtx) => {
        const current = mapRow(wtx.prepare("SELECT * FROM executions WHERE exec_id = ?").get(input.exec_id));
        if (!current) {
          return undefined;
        }
        wtx
          .prepare(
            `UPDATE executions
             SET last_heartbeat_at = ?,
                 heartbeat_phase = ?,
                 worker_id = ?
             WHERE exec_id = ?`
          )
          .run(
            input.last_heartbeat_at,
            input.heartbeat_phase !== undefined ? input.heartbeat_phase : current.heartbeat_phase,
            input.worker_id !== undefined ? input.worker_id : current.worker_id,
            input.exec_id
          );
        return mapRow(wtx.prepare("SELECT * FROM executions WHERE exec_id = ?").get(input.exec_id));
      });
    },

    complete(rawInput: CompleteExecutionInput, tx?: WriteTx): ExecutionRecord | undefined {
      const input = parseSafe(CompleteExecutionInputSchema, rawInput, "Invalid CompleteExecutionInput");
      return executeWrite(session, tx, "ExecutionRepo.complete", (wtx) => {
        const current = mapRow(wtx.prepare("SELECT * FROM executions WHERE exec_id = ?").get(input.exec_id));
        if (!current) {
          return undefined;
        }
        wtx
          .prepare(
            `UPDATE executions
             SET status = ?,
                 finished_at = ?,
                 verdict_severity = ?,
                 evidence_path = ?,
                 exit_code = ?,
                 remote_job_id = ?,
                 error_code = ?,
                 error_summary = ?
             WHERE exec_id = ?`
          )
          .run(
            input.status,
            input.finished_at,
            input.verdict_severity !== undefined ? input.verdict_severity : current.verdict_severity,
            input.evidence_path !== undefined ? input.evidence_path : current.evidence_path,
            input.exit_code !== undefined ? input.exit_code : current.exit_code,
            input.remote_job_id !== undefined ? input.remote_job_id : current.remote_job_id,
            input.error_code !== undefined ? input.error_code : current.error_code,
            input.error_summary !== undefined ? input.error_summary : current.error_summary,
            input.exec_id
          );
        return mapRow(wtx.prepare("SELECT * FROM executions WHERE exec_id = ?").get(input.exec_id));
      });
    }
  };
}

// --- 4. Accounts ---

export const AccountRowSchema = z.object({
  account_id: NonEmptyIdSchema,
  label: z.string().min(1),
  provider: z.string().min(1),
  profile_ref: z.string().min(1),
  status: AccountStatusSchema,
  priority: z.number().int(),
  cooldown_until: EpochMsSchema,
  consecutive_opaque_errors: z.number().int().nonnegative(),
  last_used_at: EpochMsSchema,
  last_error_code: z.string().nullable(),
  updated_at: EpochMsSchema
});
export type AccountRecord = z.infer<typeof AccountRowSchema>;

export const UpsertAccountInputSchema = z.object({
  account_id: NonEmptyIdSchema.optional(),
  label: z.string().min(1),
  provider: z.string().min(1).optional(),
  profile_ref: z.string().min(1),
  status: AccountStatusSchema.optional(),
  priority: z.number().int().optional(),
  cooldown_until: EpochMsSchema.optional(),
  consecutive_opaque_errors: z.number().int().nonnegative().optional(),
  last_used_at: EpochMsSchema.optional(),
  last_error_code: z.string().nullable().optional(),
  updated_at: EpochMsSchema.optional()
});
export type UpsertAccountInput = z.input<typeof UpsertAccountInputSchema>;

export const MarkAccountCooldownInputSchema = z.object({
  account_id: NonEmptyIdSchema,
  cooldown_until: EpochMsSchema,
  consecutive_opaque_errors: z.number().int().nonnegative(),
  last_error_code: z.string().nullable(),
  status: AccountStatusSchema.optional(),
  updated_at: EpochMsSchema
});
export type MarkAccountCooldownInput = z.input<typeof MarkAccountCooldownInputSchema>;

export interface AccountRepo {
  upsert(input: UpsertAccountInput, tx?: WriteTx): AccountRecord;
  getById(accountId: string, tx?: ReadTx): AccountRecord | undefined;
  listByProvider(provider: string, tx?: ReadTx): AccountRecord[];
  selectNextReady(provider: string, nowMs: number, tx?: WriteTx): AccountRecord | undefined;
  markCooldown(input: MarkAccountCooldownInput, tx?: WriteTx): AccountRecord | undefined;
}

export function createAccountRepo(session: DbSession): AccountRepo {
  const mapRow = (row: SqlRow | undefined): AccountRecord | undefined =>
    row === undefined ? undefined : parseSafe(AccountRowSchema, row, "Invalid account row");

  return {
    upsert(rawInput: UpsertAccountInput, tx?: WriteTx): AccountRecord {
      const input = parseSafe(UpsertAccountInputSchema, rawInput, "Invalid UpsertAccountInput");
      const updatedAt = input.updated_at ?? Date.now();
      const accountId = input.account_id ?? generateUuidV7(updatedAt);

      return executeWrite(session, tx, "AccountRepo.upsert", (wtx) => {
        wtx
          .prepare(
            `INSERT INTO accounts (
               account_id, label, provider, profile_ref, status, priority,
               cooldown_until, consecutive_opaque_errors, last_used_at, last_error_code, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(account_id) DO UPDATE SET
               label = excluded.label,
               provider = excluded.provider,
               profile_ref = excluded.profile_ref,
               status = excluded.status,
               priority = excluded.priority,
               cooldown_until = excluded.cooldown_until,
               consecutive_opaque_errors = excluded.consecutive_opaque_errors,
               last_used_at = excluded.last_used_at,
               last_error_code = excluded.last_error_code,
               updated_at = excluded.updated_at`
          )
          .run(
            accountId,
            input.label,
            input.provider ?? "antigravity",
            input.profile_ref,
            input.status ?? AccountStatus.READY,
            input.priority ?? 100,
            input.cooldown_until ?? 0,
            input.consecutive_opaque_errors ?? 0,
            input.last_used_at ?? 0,
            input.last_error_code ?? null,
            updatedAt
          );
        const row = wtx.prepare("SELECT * FROM accounts WHERE account_id = ?").get(accountId);
        return parseSafe(AccountRowSchema, row, "Invalid upserted account row");
      });
    },

    getById(accountId: string, tx?: ReadTx): AccountRecord | undefined {
      const id = parseSafe(NonEmptyIdSchema, accountId, "Invalid accountId");
      return withRead(session, tx, (rtx) => mapRow(rtx.prepare("SELECT * FROM accounts WHERE account_id = ?").get(id)));
    },

    listByProvider(provider: string, tx?: ReadTx): AccountRecord[] {
      const safeProvider = parseSafe(z.string().min(1), provider, "Invalid provider");
      return withRead(session, tx, (rtx) =>
        rtx
          .prepare("SELECT * FROM accounts WHERE provider = ? ORDER BY priority ASC, last_used_at ASC")
          .all(safeProvider)
          .map((row) => parseSafe(AccountRowSchema, row, "Invalid account row"))
      );
    },

    selectNextReady(provider: string, rawNowMs: number, tx?: WriteTx): AccountRecord | undefined {
      const safeProvider = parseSafe(z.string().min(1), provider, "Invalid provider");
      const nowMs = parseSafe(EpochMsSchema, rawNowMs, "Invalid nowMs");

      return executeWrite(session, tx, "AccountRepo.selectNextReady", (wtx) => {
        const candidate = mapRow(
          wtx
            .prepare(
              `SELECT * FROM accounts
               WHERE provider = ?
                 AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))
               ORDER BY priority ASC, last_used_at ASC
               LIMIT 1`
            )
            .get(safeProvider, nowMs)
        );

        if (!candidate) {
          return undefined;
        }

        wtx
          .prepare(
            `UPDATE accounts
             SET status = 'READY', cooldown_until = 0, last_used_at = ?, updated_at = ?
             WHERE account_id = ?`
          )
          .run(nowMs, nowMs, candidate.account_id);

        return mapRow(wtx.prepare("SELECT * FROM accounts WHERE account_id = ?").get(candidate.account_id));
      });
    },

    markCooldown(rawInput: MarkAccountCooldownInput, tx?: WriteTx): AccountRecord | undefined {
      const input = parseSafe(MarkAccountCooldownInputSchema, rawInput, "Invalid MarkAccountCooldownInput");
      const status = input.status ?? AccountStatus.COOLDOWN;

      return executeWrite(session, tx, "AccountRepo.markCooldown", (wtx) => {
        wtx
          .prepare(
            `UPDATE accounts
             SET status = ?,
                 cooldown_until = ?,
                 consecutive_opaque_errors = ?,
                 last_error_code = ?,
                 updated_at = ?
             WHERE account_id = ?`
          )
          .run(
            status,
            input.cooldown_until,
            input.consecutive_opaque_errors,
            input.last_error_code,
            input.updated_at,
            input.account_id
          );
        return mapRow(wtx.prepare("SELECT * FROM accounts WHERE account_id = ?").get(input.account_id));
      });
    }
  };
}

// --- 5. DaemonMeta ---

export const DaemonMetaRowSchema = z.object({
  meta_key: z.string().min(1),
  meta_value: z.string(),
  updated_at: EpochMsSchema
});
export type DaemonMetaRecord = z.infer<typeof DaemonMetaRowSchema>;

export interface DaemonMetaRepo {
  get(metaKey: string, tx?: ReadTx): DaemonMetaRecord | undefined;
  getValue(metaKey: string, tx?: ReadTx): string | undefined;
  set(metaKey: string, metaValue: string, updatedAt: number, tx?: WriteTx): DaemonMetaRecord;
  delete(metaKey: string, tx?: WriteTx): boolean;
  listAll(tx?: ReadTx): DaemonMetaRecord[];
}

export function createDaemonMetaRepo(session: DbSession): DaemonMetaRepo {
  const mapRow = (row: SqlRow | undefined): DaemonMetaRecord | undefined =>
    row === undefined ? undefined : parseSafe(DaemonMetaRowSchema, row, "Invalid daemon_meta row");

  return {
    get(metaKey: string, tx?: ReadTx): DaemonMetaRecord | undefined {
      const key = parseSafe(z.string().min(1), metaKey, "Invalid metaKey");
      return withRead(session, tx, (rtx) =>
        mapRow(rtx.prepare("SELECT * FROM daemon_meta WHERE meta_key = ?").get(key))
      );
    },

    getValue(metaKey: string, tx?: ReadTx): string | undefined {
      return this.get(metaKey, tx)?.meta_value;
    },

    set(metaKey: string, metaValue: string, rawUpdatedAt: number, tx?: WriteTx): DaemonMetaRecord {
      const key = parseSafe(z.string().min(1), metaKey, "Invalid metaKey");
      const value = parseSafe(z.string(), metaValue, "Invalid metaValue");
      const updatedAt = parseSafe(EpochMsSchema, rawUpdatedAt, "Invalid updatedAt");

      return executeWrite(session, tx, "DaemonMetaRepo.set", (wtx) => {
        wtx
          .prepare(
            `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(meta_key) DO UPDATE SET
               meta_value = excluded.meta_value,
               updated_at = excluded.updated_at`
          )
          .run(key, value, updatedAt);
        const row = wtx.prepare("SELECT * FROM daemon_meta WHERE meta_key = ?").get(key);
        return parseSafe(DaemonMetaRowSchema, row, "Invalid daemon_meta row");
      });
    },

    delete(metaKey: string, tx?: WriteTx): boolean {
      const key = parseSafe(z.string().min(1), metaKey, "Invalid metaKey");
      return executeWrite(session, tx, "DaemonMetaRepo.delete", (wtx) => {
        const res = wtx.prepare("DELETE FROM daemon_meta WHERE meta_key = ?").run(key);
        return Number(res.changes) > 0;
      });
    },

    listAll(tx?: ReadTx): DaemonMetaRecord[] {
      return withRead(session, tx, (rtx) =>
        rtx
          .prepare("SELECT * FROM daemon_meta ORDER BY meta_key ASC")
          .all()
          .map((row) => parseSafe(DaemonMetaRowSchema, row, "Invalid daemon_meta row"))
      );
    }
  };
}

export type StorageRepositories = {
  readonly projects: ProjectRepo;
  readonly tasks: TaskRepo;
  readonly executions: ExecutionRepo;
  readonly accounts: AccountRepo;
  readonly daemonMeta: DaemonMetaRepo;
};

export function createStorageRepositories(session: DbSession): StorageRepositories {
  return {
    projects: createProjectRepo(session),
    tasks: createTaskRepo(session),
    executions: createExecutionRepo(session),
    accounts: createAccountRepo(session),
    daemonMeta: createDaemonMetaRepo(session)
  };
}
