# Blueprint 02c — Outbound Workstation TLS WebSocket Bridge (`/bridge/ws`) & `runner.ts`

> **Provenance:** Split from legacy `Blueprint 02` (§3, §4) into `v1.0.0` baseline ([`./README.md`](./README.md)), amended additively per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md`](../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md), [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`FORK-1`, `FORK-2`), [`../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), and [`./02a-shared-ports.md`](./02a-shared-ports.md).

---

## 1. Outbound Workstation-to-VPS TLS WebSocket Bridge (`/bridge/ws`)

### 1.1 Server Library Designation & Security

- **Explicit `ws` (`MIT`) Designation:** Node.js 24's global `WebSocket` is a WHATWG **client** implementation with no HTTP upgrade server API. Therefore, `05-mcp-hub-and-quota-pool/outbound-bridge.ts` **explicitly designates `ws` (`MIT` license, AGPL-3.0 compatible)** attached via `WebSocketServer({ noServer: true, maxPayload: 2_621_440 })` (`2.5 MiB` hard frame cap) to the shared `node:http` `upgrade` event on `/bridge/ws`. The workstation client (`runner-client.ts`) also uses `ws` so TLS/mTLS client certificates, custom CAs, and deterministic ping/pong timers operate identically on both ends.
- **Transport, Auth & Handshake:** Served over `wss://` (TLS or WireGuard+TLS) with `Authorization: Bearer <token>` (`bridge_worker` scope verified via SHA-256 + constant-time `crypto.timingSafeEqual`). The first frame MUST be `WORKER_HELLO` within `5_000 ms`, `worker_id` MUST match the authenticated Bearer `token.id` (preventing impersonation or `4008` hijacking), and pre-`WORKER_HELLO` sockets are bounded per `token.id`.

### 1.2 Keepalive, `session_epoch` Fencing & 2-Phase Lease (`ACCEPTED` Reconciliation)

- **Keepalive:** VPS emits application-level `PING` every `15_000 ms` (`15s`). Missing two consecutive `PONG` responses (`30_000 ms`) closes the socket and triggers offline reconciliation for active remote executions.
- **Monotonic `session_epoch` Fencing:** Workstation persists `session_epoch` in its atomic JSON ledger (seeding `Math.max(persisted + 1, Date.now())`), and VPS persists the latest accepted `session_epoch` per `worker_id` in `daemon_meta`. On `WORKER_HELLO`, if `incoming.session_epoch <= active.session_epoch`, VPS closes the incoming socket immediately with `4009` (`STALE_SESSION_EPOCH:<vps_floor>`) so wiped workstation ledgers resync cleanly. If `incoming.session_epoch > active.session_epoch`, VPS closes any prior zombie socket with `4008` (`SUPERSEDED_BY_NEW_EPOCH`), and socket `close` handlers guard `active.socket === closedSocket`.
- **2-Phase Lease Replacing Legacy `ACCEPTED`:** `CONCEPT.md` originally proposed a single `2–3s` `ACCEPTED` ACK. `v1` splits that legacy `ACCEPTED` handshake into two verifiable lease phases to prevent duplicate Antigravity launches across NAT drops:
  1. VPS commits `executions` (`status = 'RUNNING'`) and `outbox_effects` (`status = 'PENDING'`, `idempotency_key = "${exec_id}:${step}"`), claims `PENDING -> DISPATCHING`, then transmits `JOB_DISPATCH`.
  2. **Phase 1 (`DELIVERED` within `5_000 ms`):** Workstation persists `RECEIVED` into its local atomic JSON ledger and returns `DELIVERED`. VPS calls `recordOutboxAck` (`ACKED`, `completeExecution: false`), keeping `executions` `'RUNNING'` until `JOB_RESULT` passes the Evidence Gate.
  3. **Phase 2 (`EXEC_STARTED` within `15_000 ms`):** Workstation allocates a per-`job_id` Git worktree (`git worktree add --detach` or unique `narin/<job_id>` branch), injects settings-file `permissions.allow` (single-account primary fallback per `ADR-0011` Option C when OS keyring blocks isolated OAuth), spawns headless `agy -p -- <prompt> --output-format stream-json` (`stdio: ["ignore", "pipe", "pipe"]`), and emits `EXEC_STARTED`.
  4. Missing `DELIVERED` (`> 5s`) or `EXEC_STARTED` (`> 15s`) closes the socket, marks the worker `RUNNER_OFFLINE`, and transitions active executions to `RECONCILING` (`+900_000 ms`); reconnect triggers `QUERY_JOB`, while late pre-deadline `JOB_RESULT` may also resolve `RECONCILING`. Pending `/cancel` `ABORT_JOB` frames queue offline and flush on reconnect.
- **Execution Heartbeats & Stall:** Workstation emits `HEARTBEAT` every `30_000–60_000 ms` (`phase`, `stream_events_delta`, `elapsed_ms`). Silence exceeding `180_000 ms` transitions the execution to `RECONCILING` (and `QUARANTINED_MANUAL` if `reconcile_deadline_ms` expires).
- **Relative Quota & Sleep Frames:** Workstation emits `QUOTA_EXHAUSTED` with relative `retry_after_ms` (never absolute timestamps). VPS computes `cooldown_until = vps_now_ms + (retry_after_ms ?? opaqueBackoffMs) + 5000`. Workstation detects sleep via both interval wall-clock overshoot (`now - lastTickWall - intervalMs > 15_000`, catching Windows Modern Standby) and monotonic drift, emitting `PAUSED_SLEEP` and aborting the active child cleanly; VPS marks the execution `FAILED` (`PAUSED_SLEEP`) and requeues the task (`QUEUED`) without incrementing opaque error backoff or `LoopBreaker`. Single-frame `evidence_chunk_utf8` caps at `<= 786_432` UTF-8 bytes (`768 KiB`) so JSON escaping never exceeds `maxPayload: 2_621_440` (`1009`).

### 1.3 Bridge Frame `Zod v4` Schemas (`bridge-schemas.ts`)

```ts
import { z } from "zod/v4";

export const WorkerHelloFrameSchema = z.object({
  type: z.literal("WORKER_HELLO"),
  worker_id: z.string().min(1).max(64),
  session_epoch: z.int().min(1),
  protocol_version: z.literal(1),
  available_accounts: z.array(z.string().min(1)),
  supported_harnesses: z.array(z.string().min(1)).default(["agy"]),
  multi_profile_supported: z.boolean(),
  sent_at_ms: z.int().min(0)
});

export const PingFrameSchema = z.object({
  type: z.literal("PING"),
  seq: z.int().min(1),
  sent_at_ms: z.int().min(0)
});

export const PongFrameSchema = z.object({
  type: z.literal("PONG"),
  seq: z.int().min(1),
  sent_at_ms: z.int().min(0)
});

const SAFE_REF_PATTERN = new RegExp("^(?!-)(?!.*\\.\\.)[A-Za-z0-9._/-]{1,128}$");
const SAFE_MODEL_HINT_PATTERN = new RegExp("^(?!-)[A-Za-z0-9._:/-]{1,128}$");

export const JobDispatchFrameSchema = z.object({
  type: z.literal("JOB_DISPATCH"),
  job_id: z.string().min(1),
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
  dispatched_at_ms: z.int().min(0)
});

export const AbortJobFrameSchema = z.object({
  type: z.literal("ABORT_JOB"),
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  reason: z.string().min(1).max(256),
  sent_at_ms: z.int().min(0)
});

export const DeliveredFrameSchema = z.object({
  type: z.literal("DELIVERED"),
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  received_at_ms: z.int().min(0)
});

export const ExecStartedFrameSchema = z.object({
  type: z.literal("EXEC_STARTED"),
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  account_id: z.string().min(1),
  worktree_path: z.string().min(1),
  started_at_ms: z.int().min(0)
});

export const HeartbeatFrameSchema = z.object({
  type: z.literal("HEARTBEAT"),
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  phase: z.enum(["planning", "coding", "testing", "finalizing"]),
  stream_events_delta: z.int().min(0),
  elapsed_ms: z.int().min(0),
  sent_at_ms: z.int().min(0)
});

export const JobResultPayloadSchema = z.object({
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  account_id: z.string().min(1),
  status: z.enum(["SUCCEEDED", "FAILED", "ABORTED"]),
  exit_code: z.int(),
  command: z.string().min(1),
  summary: z.string(),
  diff_stat: z.string(),
  evidence_chunk_utf8: z.string().max(786_432),
  evidence_truncated: z.boolean(),
  finished_at_ms: z.int().min(0)
});

export const JobResultFrameSchema = JobResultPayloadSchema.extend({
  type: z.literal("JOB_RESULT")
});

export const QuotaExhaustedFrameSchema = z.object({
  type: z.literal("QUOTA_EXHAUSTED"),
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  account_id: z.string().min(1),
  retry_after_ms: z.int().min(0).nullable(),
  opaque_error: z.boolean(),
  error_code: z.string().min(1).max(128),
  error_kind: z.string().min(1).optional(),
  occurred_at_ms: z.int().min(0)
});

export const PausedSleepFrameSchema = z.object({
  type: z.literal("PAUSED_SLEEP"),
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  detected_jump_ms: z.int().min(15001),
  action_taken: z.enum(["ABORTED_LOCAL_CHILD", "PAUSED"]),
  occurred_at_ms: z.int().min(0)
});

export const QueryJobFrameSchema = z.object({
  type: z.literal("QUERY_JOB"),
  request_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  job_id: z.string().min(1),
  sent_at_ms: z.int().min(0)
});

export const QueryJobResponseFrameSchema = z.object({
  type: z.literal("QUERY_JOB_RESPONSE"),
  request_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  job_id: z.string().min(1),
  state: z.enum(["UNKNOWN", "RECEIVED", "RUNNING", "COMPLETED", "FAILED", "ABORTED", "QUOTA_EXHAUSTED", "PAUSED_SLEEP"]),
  result: JobResultPayloadSchema.optional(),
  quota: QuotaExhaustedFrameSchema.omit({ type: true }).optional(),
  responded_at_ms: z.int().min(0)
});

export const BridgeFrameSchema = z.discriminatedUnion("type", [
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
]).meta({ id: "BridgeFrame", title: "Outbound Bridge WebSocket Frame" });

export type BridgeFrame = z.infer<typeof BridgeFrameSchema>;
```

### 1.4 Concrete JSON Schema for Bridge Frames (`z.toJSONSchema(BridgeFrameSchema)` Subset)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "BridgeDispatchAndStatusContract",
  "title": "Outbound Bridge Core Frames",
  "oneOf": [
    {
      "type": "object",
      "additionalProperties": false,
      "required": ["type", "job_id", "exec_id", "task_id", "project_id", "idempotency_key", "account_id", "prompt", "repo_ref", "permissions_allow", "timeout_ms", "stream_idle_timeout_ms", "dispatched_at_ms"],
      "properties": {
        "type": { "const": "JOB_DISPATCH" },
        "job_id": { "type": "string", "minLength": 1 },
        "exec_id": { "type": "string", "minLength": 1 },
        "task_id": { "type": "string", "minLength": 1 },
        "project_id": { "type": "string", "minLength": 1 },
        "idempotency_key": { "type": "string", "minLength": 1 },
        "account_id": { "type": "string", "minLength": 1 },
        "harness_id": { "type": "string", "minLength": 1, "default": "agy" },
        "model_hint": { "type": "string", "pattern": "^(?!-)[A-Za-z0-9._:/-]{1,128}$" },
        "prompt": { "type": "string", "minLength": 1 },
        "repo_ref": { "type": "string", "pattern": "^(?!-)(?!.*\\.\\.)[A-Za-z0-9._/-]{1,128}$" },
        "permissions_allow": { "type": "array", "items": { "type": "string", "minLength": 1 } },
        "timeout_ms": { "type": "integer", "minimum": 1000 },
        "stream_idle_timeout_ms": { "type": "integer", "minimum": 1000 },
        "dispatched_at_ms": { "type": "integer", "minimum": 0 }
      }
    },
    {
      "type": "object",
      "additionalProperties": false,
      "required": ["type", "job_id", "exec_id", "idempotency_key", "phase", "stream_events_delta", "elapsed_ms", "sent_at_ms"],
      "properties": {
        "type": { "const": "HEARTBEAT" },
        "job_id": { "type": "string", "minLength": 1 },
        "exec_id": { "type": "string", "minLength": 1 },
        "idempotency_key": { "type": "string", "minLength": 1 },
        "phase": { "type": "string", "enum": ["planning", "coding", "testing", "finalizing"] },
        "stream_events_delta": { "type": "integer", "minimum": 0 },
        "elapsed_ms": { "type": "integer", "minimum": 0 },
        "sent_at_ms": { "type": "integer", "minimum": 0 }
      }
    },
    {
      "type": "object",
      "additionalProperties": false,
      "required": ["type", "job_id", "exec_id", "idempotency_key", "account_id", "retry_after_ms", "opaque_error", "error_code", "occurred_at_ms"],
      "properties": {
        "type": { "const": "QUOTA_EXHAUSTED" },
        "job_id": { "type": "string", "minLength": 1 },
        "exec_id": { "type": "string", "minLength": 1 },
        "idempotency_key": { "type": "string", "minLength": 1 },
        "account_id": { "type": "string", "minLength": 1 },
        "retry_after_ms": { "type": ["integer", "null"], "minimum": 0 },
        "opaque_error": { "type": "boolean" },
        "error_code": { "type": "string", "minLength": 1, "maxLength": 128 },
        "error_kind": { "type": "string", "minLength": 1 },
        "occurred_at_ms": { "type": "integer", "minimum": 0 }
      }
    },
    {
      "type": "object",
      "additionalProperties": false,
      "required": ["type", "request_id", "idempotency_key", "job_id", "state", "responded_at_ms"],
      "properties": {
        "type": { "const": "QUERY_JOB_RESPONSE" },
        "request_id": { "type": "string", "minLength": 1 },
        "idempotency_key": { "type": "string", "minLength": 1 },
        "job_id": { "type": "string", "minLength": 1 },
        "state": { "type": "string", "enum": ["UNKNOWN", "RECEIVED", "RUNNING", "COMPLETED", "FAILED", "ABORTED", "QUOTA_EXHAUSTED", "PAUSED_SLEEP"] },
        "result": {
          "type": "object",
          "additionalProperties": false,
          "required": ["job_id", "exec_id", "idempotency_key", "account_id", "status", "exit_code", "command", "summary", "diff_stat", "evidence_chunk_utf8", "evidence_truncated", "finished_at_ms"],
          "properties": {
            "job_id": { "type": "string", "minLength": 1 },
            "exec_id": { "type": "string", "minLength": 1 },
            "idempotency_key": { "type": "string", "minLength": 1 },
            "account_id": { "type": "string", "minLength": 1 },
            "status": { "type": "string", "enum": ["SUCCEEDED", "FAILED", "ABORTED"] },
            "exit_code": { "type": "integer" },
            "command": { "type": "string", "minLength": 1 },
            "summary": { "type": "string" },
            "diff_stat": { "type": "string" },
            "evidence_chunk_utf8": { "type": "string", "maxLength": 786432 },
            "evidence_truncated": { "type": "boolean" },
            "finished_at_ms": { "type": "integer", "minimum": 0 }
          }
        },
        "responded_at_ms": { "type": "integer", "minimum": 0 }
      }
    }
  ]
}
```

---

## 2. Workstation `runner.ts` Barrel Isolation

Per [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) §3.2, `src/app/runner.ts` executes on the developer workstation and must **never** open VPS `/var/lib/narin/state.db` or trigger evaluation of VPS Slices `01`–`04`. Because `src/slices/05-mcp-hub-and-quota-pool/index.ts` exports VPS modules (`inbound-mcp.ts`, `outbound-bridge.ts`, `quota-pool.ts`) that import Slices `01`–`04`, Slice `05` splits its public barrels:

- **`src/slices/05-mcp-hub-and-quota-pool/bridge-schemas.ts`:** Imports strictly `zod/v4`.
- **`src/slices/05-mcp-hub-and-quota-pool/runner-client.ts`:** Imports strictly `node:*`, `zod/v4`, `ws`, `../../shared/index.ts`, and `./bridge-schemas.ts`. Contains **zero** imports from `node:sqlite`, Slices `01`–`04`, `inbound-mcp.ts`, `outbound-bridge.ts`, or `quota-pool.ts`; persists `session_epoch` and `RECEIVED`/`RUNNING`/`COMPLETED` job cache (24h TTL) in an atomic JSON file (`temp + fsyncSync + renameSync`).
- **`src/slices/05-mcp-hub-and-quota-pool/workstation.ts`:** Dedicated zero-VPS-import barrel exporting `WorkstationRunnerClient`, `bridge-schemas.ts`, and `WorkstationRunnerOptions`.
- **`src/app/runner.ts`:** Imports strictly `../shared/index.ts` and `../slices/05-mcp-hub-and-quota-pool/workstation.ts`.
- **`src/slices/05-mcp-hub-and-quota-pool/index.ts`:** VPS barrel exporting `auth.ts`, `inbound-mcp.ts`, `outbound-bridge.ts`, `quota-pool.ts`, `bridge-schemas.ts`, and re-exporting `workstation.ts` for VPS tests.
