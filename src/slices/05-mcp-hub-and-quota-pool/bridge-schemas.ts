import { z } from "zod/v4";

export const SAFE_REF_PATTERN = new RegExp("^(?!-)(?!.*\\.\\.)[A-Za-z0-9._/-]{1,128}$");
export const SAFE_MODEL_HINT_PATTERN = new RegExp("^(?!-)[A-Za-z0-9._:/-]{1,128}$");
export const SAFE_JOB_ID_PATTERN = new RegExp("^(?!-)(?!.*\\.\\.)[A-Za-z0-9._-]{1,128}$");
export const MAX_SAFE_EPOCH_MS = 8_640_000_000_000_000;

const SafeJobIdSchema = z.string().regex(SAFE_JOB_ID_PATTERN);
const SafeEpochMsSchema = z.int().min(0).max(MAX_SAFE_EPOCH_MS);

export const WorkerHelloFrameSchema = z
  .object({
    type: z.literal("WORKER_HELLO"),
    worker_id: z.string().min(1).max(64),
    session_epoch: z.int().min(1),
    protocol_version: z.literal(1),
    available_accounts: z.array(z.string().min(1)),
    supported_harnesses: z.array(z.string().min(1)).default(["agy"]),
    multi_profile_supported: z.boolean(),
    sent_at_ms: SafeEpochMsSchema
  })
  .describe("Workstation bridge handshake announcing worker identity, monotonic session epoch, and capabilities");
export type WorkerHelloFrame = z.infer<typeof WorkerHelloFrameSchema>;

export const PingFrameSchema = z
  .object({
    type: z.literal("PING"),
    seq: z.int().min(1),
    sent_at_ms: SafeEpochMsSchema
  })
  .describe("VPS-to-workstation application keepalive ping frame");
export type PingFrame = z.infer<typeof PingFrameSchema>;

export const PongFrameSchema = z
  .object({
    type: z.literal("PONG"),
    seq: z.int().min(1),
    sent_at_ms: SafeEpochMsSchema
  })
  .describe("Workstation-to-VPS application keepalive pong response frame");
export type PongFrame = z.infer<typeof PongFrameSchema>;

export const JobDispatchFrameSchema = z
  .object({
    type: z.literal("JOB_DISPATCH"),
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    task_id: z.string().min(1),
    project_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    account_id: z.string().min(1),
    harness_id: z.string().min(1).default("agy"),
    model_hint: z.string().regex(SAFE_MODEL_HINT_PATTERN).optional(),
    prompt: z.string().min(1),
    repo_ref: z.string().regex(SAFE_REF_PATTERN),
    permissions_allow: z.array(z.string().min(1)),
    timeout_ms: z.int().min(1000),
    stream_idle_timeout_ms: z.int().min(1000),
    dispatched_at_ms: SafeEpochMsSchema
  })
  .describe("VPS-to-workstation job dispatch command with idempotency key and safe git ref");
export type JobDispatchFrame = z.infer<typeof JobDispatchFrameSchema>;

export const AbortJobFrameSchema = z
  .object({
    type: z.literal("ABORT_JOB"),
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    reason: z.string().min(1).max(256),
    sent_at_ms: SafeEpochMsSchema
  })
  .describe("VPS-to-workstation cancellation command for an active or queued remote job");
export type AbortJobFrame = z.infer<typeof AbortJobFrameSchema>;

export const DeliveredFrameSchema = z
  .object({
    type: z.literal("DELIVERED"),
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    received_at_ms: SafeEpochMsSchema
  })
  .describe("Phase-1 lease acknowledgement confirming durable workstation ledger receipt");
export type DeliveredFrame = z.infer<typeof DeliveredFrameSchema>;

export const ExecStartedFrameSchema = z
  .object({
    type: z.literal("EXEC_STARTED"),
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    account_id: z.string().min(1),
    worktree_path: z.string().min(1),
    started_at_ms: SafeEpochMsSchema
  })
  .describe("Phase-2 lease acknowledgement confirming worktree creation and headless CLI launch");
export type ExecStartedFrame = z.infer<typeof ExecStartedFrameSchema>;

export const HeartbeatFrameSchema = z
  .object({
    type: z.literal("HEARTBEAT"),
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    phase: z.enum(["planning", "coding", "testing", "finalizing"]),
    stream_events_delta: z.int().min(0),
    elapsed_ms: z.int().min(0),
    sent_at_ms: SafeEpochMsSchema
  })
  .describe("Workstation execution liveness heartbeat frame");
export type HeartbeatFrame = z.infer<typeof HeartbeatFrameSchema>;

export const JobResultPayloadSchema = z
  .object({
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    account_id: z.string().min(1),
    status: z.enum(["SUCCEEDED", "FAILED", "ABORTED"]),
    exit_code: z.int(),
    command: z.string().min(1).max(1024),
    summary: z.string().max(16_384),
    diff_stat: z.string().max(16_384),
    evidence_chunk_utf8: z
      .string()
      .max(786_432)
      .refine((s) => Buffer.byteLength(s, "utf8") <= 786_432, "evidence_chunk_utf8 exceeds 786432 UTF-8 bytes"),
    evidence_truncated: z.boolean(),
    finished_at_ms: SafeEpochMsSchema
  })
  .describe("Terminal job result payload shared by JOB_RESULT and QUERY_JOB_RESPONSE");
export type JobResultPayload = z.infer<typeof JobResultPayloadSchema>;

export const JobResultFrameSchema = JobResultPayloadSchema.extend({
  type: z.literal("JOB_RESULT")
}).describe("Workstation-to-VPS terminal job completion frame");
export type JobResultFrame = z.infer<typeof JobResultFrameSchema>;

export const QuotaExhaustedFrameSchema = z
  .object({
    type: z.literal("QUOTA_EXHAUSTED"),
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    account_id: z.string().min(1),
    retry_after_ms: z.int().min(0).nullable(),
    opaque_error: z.boolean(),
    error_code: z.string().min(1).max(128),
    error_kind: z.string().min(1).max(128).optional(),
    occurred_at_ms: SafeEpochMsSchema
  })
  .describe("Workstation-to-VPS relative quota exhaustion event");
export type QuotaExhaustedFrame = z.infer<typeof QuotaExhaustedFrameSchema>;

export const PausedSleepFrameSchema = z
  .object({
    type: z.literal("PAUSED_SLEEP"),
    job_id: SafeJobIdSchema,
    exec_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    detected_jump_ms: z.int().min(15001),
    action_taken: z.enum(["ABORTED_LOCAL_CHILD", "PAUSED"]),
    occurred_at_ms: SafeEpochMsSchema
  })
  .describe("Workstation-to-VPS host sleep/suspend interruption frame");
export type PausedSleepFrame = z.infer<typeof PausedSleepFrameSchema>;

export const QueryJobFrameSchema = z
  .object({
    type: z.literal("QUERY_JOB"),
    request_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    job_id: SafeJobIdSchema,
    sent_at_ms: SafeEpochMsSchema
  })
  .describe("VPS-to-workstation reconciliation query for an in-flight idempotency key");
export type QueryJobFrame = z.infer<typeof QueryJobFrameSchema>;

export const QueryJobResponseFrameSchema = z
  .object({
    type: z.literal("QUERY_JOB_RESPONSE"),
    request_id: z.string().min(1),
    idempotency_key: z.string().min(1),
    job_id: SafeJobIdSchema,
    state: z.enum([
      "UNKNOWN",
      "RECEIVED",
      "RUNNING",
      "COMPLETED",
      "FAILED",
      "ABORTED",
      "QUOTA_EXHAUSTED",
      "PAUSED_SLEEP"
    ]),
    result: JobResultPayloadSchema.optional(),
    quota: QuotaExhaustedFrameSchema.omit({ type: true }).optional(),
    responded_at_ms: SafeEpochMsSchema
  })
  .describe("Workstation-to-VPS reconciliation response from durable job ledger");
export type QueryJobResponseFrame = z.infer<typeof QueryJobResponseFrameSchema>;

export const BridgeFrameSchema = z
  .discriminatedUnion("type", [
    WorkerHelloFrameSchema,
    PingFrameSchema,
    PongFrameSchema,
    JobDispatchFrameSchema,
    AbortJobFrameSchema,
    DeliveredFrameSchema,
    ExecStartedFrameSchema,
    HeartbeatFrameSchema,
    JobResultFrameSchema,
    QuotaExhaustedFrameSchema,
    PausedSleepFrameSchema,
    QueryJobFrameSchema,
    QueryJobResponseFrameSchema
  ])
  .meta({ id: "BridgeFrame", title: "Outbound Bridge WebSocket Frame" });

export type BridgeFrame = z.infer<typeof BridgeFrameSchema>;

export const BridgeFrameJsonSchema = z.toJSONSchema(BridgeFrameSchema);
