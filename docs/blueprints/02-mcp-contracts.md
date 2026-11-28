# Blueprint 02 — MCP Hub, Outbound Bridge, Shared Ports & HTTP API Contracts

> **Provenance:** Authoritative Sub-Phase 4 wire, schema, and interface contract blueprint. Synthesized from [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md) (§1.2, §1.3, §2.4, §4.2, §4.3), [`../../CONVENTIONS.md`](../../CONVENTIONS.md) (§1.4, §2, §3.2), [`../roadmap/v1/05-mcp-hub-and-quota-pool.md`](../roadmap/v1/05-mcp-hub-and-quota-pool.md), [`../roadmap/v1/06-channels-scheduler-hardening.md`](../roadmap/v1/06-channels-scheduler-hardening.md), and [`../research/DECISION_FORKS.md`](../research/DECISION_FORKS.md) (`AD-7`, `AD-8`, `AD-9`, `FORK-1`..`FORK-4`).

---

## 1. Validation & Wire-Contract Standard (`Zod v4`)

All MCP tools, WebSocket bridge frames, and HTTP API payloads are defined once in **TypeScript using `Zod v4`** (`import { z } from "zod/v4"`) and exported to JSON Schema via native **`z.toJSONSchema(schema)`**. `zod@^3`, `zod-to-json-schema`, and `zod/v4-mini` are banned. Every trust boundary calls `.safeParse()` and maps failures deterministically to JSON-RPC `-32602` or HTTP `400` without unchecked casts.

---

## 2. Inbound Streamable HTTP `/mcp` (`05-mcp-hub-and-quota-pool/inbound-mcp.ts`)

### 2.1 Transport, Auth & AGPL-3.0 §13 Binding

- **Endpoint & Network Guard:** `@modelcontextprotocol/server` v2 mounts on `/mcp` inside the shared `node:http` server bound strictly to `127.0.0.1` or a WireGuard/mTLS interface. Binding plain HTTP to `0.0.0.0` is rejected at startup (`ValidationError`).
- **Scoped Bearer Auth (`05/auth.ts`):** Every `/mcp` request requires `Authorization: Bearer <token>`. The daemon hashes the presented token with `SHA-256` and compares the `32`-byte digest against configured `tokenSha256` records strictly using `crypto.timingSafeEqual`.
  - Missing or invalid token -> HTTP `401` (JSON-RPC `-32001`).
  - Insufficient scope -> HTTP `403` (JSON-RPC `-32003`).
- **Scope Matrix:**
  - `read_only`: permits `search_memory` and `read_docs`.
  - `append_only`: permits `append_logs`.
  - `bridge_worker`: permits `/bridge/ws` WebSocket upgrade and `WORKER_HELLO`.
- **AGPL-3.0 §13 Disclosure:** MCP `initialize` response metadata exposes `sourceUrl` matching `NarinConfig.mcp.sourceUrl` and `GET /source`.

### 2.2 Canonical Tool Name Reconciliation

Earlier baseline ideation (`CONCEPT.md` and `RESEARCH_NOTES.md`) referenced `read docs` / `read_doc` and `append logs` / `append_log`. Canonical `v1` MCP registration locks the plural identifiers **`search_memory`**, **`read_docs`**, and **`append_logs`**.

### 2.3 Inbound MCP `Zod v4` Contracts

```ts
import { z } from "zod/v4";

const MEMORY_TAG_PATTERN = new RegExp("^(project|topic|severity):[a-z0-9_-]+$");
const LOG_ID_PATTERN = new RegExp("^[a-z0-9][a-z0-9_-]{2,63}$");
const TOPIC_PATTERN = new RegExp("^[a-z0-9_-]+$");
const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");

export const SearchMemoryInputSchema = z.object({
  query: z.string().min(1).max(512).describe("Full-text search query sanitized before FTS5 MATCH"),
  tags: z.array(z.string().regex(MEMORY_TAG_PATTERN)).max(12).optional().describe("Optional tag filters (project:*, topic:*, severity:*)"),
  project_id: z.string().min(1).max(64).optional().describe("Optional project_id filter"),
  source: z.enum(["council", "local_script", "mcp_external", "human"]).optional().describe("Optional memory origin filter"),
  limit: z.int().min(1).max(50).default(10).describe("Maximum number of ranked hits to return")
}).meta({ id: "SearchMemoryInput", title: "search_memory Input" });

export const SearchMemoryHitSchema = z.object({
  file_id: z.string(),
  path: z.string(),
  title: z.string(),
  snippet: z.string(),
  bm25_score: z.number(),
  tags: z.array(z.string()),
  source: z.enum(["council", "local_script", "mcp_external", "human"]),
  project_id: z.string(),
  evidence_path: z.string().nullable(),
  updated_at: z.int()
});

export const SearchMemoryOutputSchema = z.object({
  results: z.array(SearchMemoryHitSchema),
  total_returned: z.int().min(0),
  query_sanitized: z.string()
}).meta({ id: "SearchMemoryOutput", title: "search_memory Output" });

export const ReadDocsInputSchema = z.object({
  path: z.string().min(1).max(256).describe("Relative repository path under /agents, /playbooks, /memory, or principles.md"),
  offset_lines: z.int().min(1).default(1).describe("1-based starting line number"),
  limit_lines: z.int().min(1).max(400).default(200).describe("Maximum number of lines to return")
}).meta({ id: "ReadDocsInput", title: "read_docs Input" });

export const ReadDocsOutputSchema = z.object({
  canonical_path: z.string(),
  content: z.string(),
  start_line: z.int().min(1),
  end_line: z.int().min(0),
  total_lines: z.int().min(0),
  truncated: z.boolean(),
  sha256: z.string().regex(SHA256_HEX_PATTERN)
}).meta({ id: "ReadDocsOutput", title: "read_docs Output" });

export const AppendLogsInputSchema = z.object({
  id: z.string().regex(LOG_ID_PATTERN).optional().describe("Optional deterministic log identifier"),
  project_id: z.string().min(1).max(64).describe("Project scope identifier or global"),
  topic: z.string().regex(TOPIC_PATTERN).describe("Topic slug for topic:<slug> tag"),
  severity: z.enum(["info", "warn", "error", "critical"]).describe("Log severity for severity:<level> tag"),
  title: z.string().min(1).max(120).describe("Concise single-line log title"),
  body: z.string().min(1).max(15360).describe("Markdown body; total file serialization must not exceed 16384 bytes"),
  evidence_path: z.string().min(1).max(256).optional().describe("Optional /var/lib/narin/evidence pointer"),
  extra_tags: z.array(z.string().regex(MEMORY_TAG_PATTERN)).max(8).optional().describe("Optional additional structured tags")
}).meta({ id: "AppendLogsInput", title: "append_logs Input" });

export const AppendLogsOutputSchema = z.object({
  id: z.string(),
  path: z.string().startsWith("/memory/external/"),
  fts_indexed_hash: z.string().regex(SHA256_HEX_PATTERN),
  bytes_written: z.int().min(1).max(16384)
}).meta({ id: "AppendLogsOutput", title: "append_logs Output" });

export const mcpToolJsonSchemas = {
  search_memory: {
    inputSchema: z.toJSONSchema(SearchMemoryInputSchema),
    outputSchema: z.toJSONSchema(SearchMemoryOutputSchema)
  },
  read_docs: {
    inputSchema: z.toJSONSchema(ReadDocsInputSchema),
    outputSchema: z.toJSONSchema(ReadDocsOutputSchema)
  },
  append_logs: {
    inputSchema: z.toJSONSchema(AppendLogsInputSchema),
    outputSchema: z.toJSONSchema(AppendLogsOutputSchema)
  }
} as const;
```

### 2.4 Security Bounds (`read_docs` & `append_logs`)

- **`read_docs` Root Jail (`03/doc-reader.ts`):** Canonicalizes the requested path via `fs.realpathSync()` and permits access **only** when `realPath === principlesRealPath` or `realPath.startsWith(allowedRootReal + path.sep)` for `/agents`, `/playbooks`, and `/memory`. Any attempt touching `.env*`, `*.db*`, `*.local.md`, `.git/`, `..` traversal, or symlinks resolving outside allowed roots fails with `PathTraversalError` (JSON-RPC `-32003` / HTTP `403`).
- **`append_logs` Bounds (`03/memory-store.ts`):** Rejects serialized Markdown files exceeding `16_384` bytes (`16 KB`, JSON-RPC `-32602` / HTTP `413`), enforces `<= 30` calls per `60_000 ms` per token (JSON-RPC `-32029` / HTTP `429` with `retry_after_ms`), forces `source = "mcp_external"`, and writes strictly under `/memory/external/<id>.md` via atomic temp-file + `fsyncSync` + `renameSync` followed by a single `BEGIN IMMEDIATE` `memory_files` + `memory_fts` commit.

### 2.5 Concrete JSON-RPC 2.0 & `z.toJSONSchema()` Wire Examples

`initialize` response advertising AGPL-3.0 §13 `sourceUrl`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-03-26",
    "capabilities": {
      "tools": {
        "listChanged": false
      },
      "experimental": {
        "agplSourceOffer": {
          "license": "AGPL-3.0",
          "sourceUrl": "https://git.example.org/org/narin"
        }
      }
    },
    "serverInfo": {
      "name": "narin-mcp-hub",
      "version": "1.0.0"
    }
  }
}
```

`tools/call` request for `search_memory` and generated JSON Schema for `append_logs`:

```json
{
  "jsonrpc": "2.0",
  "id": 42,
  "method": "tools/call",
  "params": {
    "name": "search_memory",
    "arguments": {
      "query": "oom_kill memory.events",
      "tags": ["project:narin", "topic:ops"],
      "limit": 5
    }
  }
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "AppendLogsInput",
  "title": "append_logs Input",
  "type": "object",
  "additionalProperties": false,
  "required": ["project_id", "topic", "severity", "title", "body"],
  "properties": {
    "id": {
      "type": "string",
      "pattern": "^[a-z0-9][a-z0-9_-]{2,63}$",
      "description": "Optional deterministic log identifier"
    },
    "project_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64,
      "description": "Project scope identifier or global"
    },
    "topic": {
      "type": "string",
      "pattern": "^[a-z0-9_-]+$",
      "description": "Topic slug for topic:<slug> tag"
    },
    "severity": {
      "type": "string",
      "enum": ["info", "warn", "error", "critical"],
      "description": "Log severity for severity:<level> tag"
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 120,
      "description": "Concise single-line log title"
    },
    "body": {
      "type": "string",
      "minLength": 1,
      "maxLength": 15360,
      "description": "Markdown body; total file serialization must not exceed 16384 bytes"
    },
    "evidence_path": {
      "type": "string",
      "minLength": 1,
      "maxLength": 256,
      "description": "Optional /var/lib/narin/evidence pointer"
    },
    "extra_tags": {
      "type": "array",
      "maxItems": 8,
      "items": {
        "type": "string",
        "pattern": "^(project|topic|severity):[a-z0-9_-]+$"
      },
      "description": "Optional additional structured tags"
    }
  }
}
```

---

## 3. Outbound Workstation-to-VPS TLS WebSocket Bridge (`/bridge/ws`)

### 3.1 Server Library Designation & Security

- **Explicit `ws` (`MIT`) Designation:** Node.js 24's global `WebSocket` is a WHATWG **client** implementation with no HTTP upgrade server API. Therefore, `05-mcp-hub-and-quota-pool/outbound-bridge.ts` **explicitly designates `ws` (`MIT` license, AGPL-3.0 compatible)** attached via `WebSocketServer({ noServer: true })` to the shared `node:http` `upgrade` event on `/bridge/ws`. The workstation client (`runner-client.ts`) also uses `ws` so TLS/mTLS client certificates, custom CAs, and deterministic ping/pong timers operate identically on both ends.
- **Transport & Auth:** Served over `wss://` (TLS or WireGuard+TLS) with `Authorization: Bearer <token>` (`bridge_worker` scope verified via SHA-256 + `crypto.timingSafeEqual`).

### 3.2 Keepalive, `session_epoch` Fencing & 2-Phase Lease (`ACCEPTED` Reconciliation)

- **Keepalive:** VPS emits application-level `PING` every `15_000 ms` (`15s`). Missing two consecutive `PONG` responses (`30_000 ms`) closes the socket and triggers offline reconciliation for active remote executions.
- **Monotonic `session_epoch` Fencing:** On `WORKER_HELLO`, if `incoming.session_epoch <= active.session_epoch`, VPS closes the incoming socket immediately with WebSocket close code `4009` (`STALE_SESSION_EPOCH`). If `incoming.session_epoch > active.session_epoch`, VPS closes any prior zombie socket for that `worker_id` with close code `4008` (`SUPERSEDED_BY_NEW_EPOCH`).
- **2-Phase Lease Replacing Legacy `ACCEPTED`:** `CONCEPT.md` originally proposed a single `2–3s` `ACCEPTED` ACK. `v1` splits that legacy `ACCEPTED` handshake into two verifiable lease phases to prevent duplicate Antigravity launches across NAT drops:
  1. VPS commits `executions` (`status = 'RUNNING'`) and `outbox_effects` (`status = 'PENDING'`, `idempotency_key = "${exec_id}:${step}"`) inside `BEGIN IMMEDIATE`, then transmits `JOB_DISPATCH`.
  2. **Phase 1 (`DELIVERED` within `5_000 ms`):** Workstation persists `RECEIVED` into its local idempotency ledger and returns `DELIVERED` (confirming transport receipt). VPS marks `outbox_effects.status = 'ACKED'` and records `external_ack_at`.
  3. **Phase 2 (`EXEC_STARTED` within `15_000 ms`):** Workstation allocates the per-`job_id` Git worktree, spawns headless `agy -p --output-format stream-json` with `permissions.allow`, and emits `EXEC_STARTED`.
  4. Missing `DELIVERED` (`> 5s`) or missing `EXEC_STARTED` (`> 15s`) marks the worker `RUNNER_OFFLINE` and transitions active remote executions to `RECONCILING` (`reconcile_deadline_ms = vps_now_ms + 900_000`).
- **Execution Heartbeats & Stall:** Workstation emits `HEARTBEAT` every `30_000–60_000 ms` (`phase`, `stream_events_delta`, `elapsed_ms`). Silence exceeding `180_000 ms` transitions the execution to `RECONCILING` (and `QUARANTINED_MANUAL` if `reconcile_deadline_ms` expires).
- **Relative Quota & Sleep Frames:** Workstation emits `QUOTA_EXHAUSTED` with relative `retry_after_ms` (never absolute timestamps). VPS computes `cooldown_until = vps_now_ms + (retry_after_ms ?? opaqueBackoffMs) + 5000`. Workstation monotonic vs. wall-clock jumps `> 15_000 ms` emit `PAUSED_SLEEP` and abort the active local child cleanly.

### 3.3 Bridge Frame `Zod v4` Schemas (`bridge-schemas.ts`)

```ts
import { z } from "zod/v4";

export const WorkerHelloFrameSchema = z.object({
  type: z.literal("WORKER_HELLO"),
  worker_id: z.string().min(1).max(64),
  session_epoch: z.int().min(1),
  protocol_version: z.literal(1),
  available_accounts: z.array(z.string().min(1)),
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

export const JobDispatchFrameSchema = z.object({
  type: z.literal("JOB_DISPATCH"),
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  task_id: z.string().min(1),
  project_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  account_id: z.string().min(1),
  prompt: z.string().min(1),
  repo_ref: z.string().min(1),
  permissions_allow: z.array(z.string().min(1)),
  timeout_ms: z.int().min(1000),
  stream_idle_timeout_ms: z.int().min(1000),
  dispatched_at_ms: z.int().min(0)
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
  evidence_chunk_utf8: z.string(),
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
  error_code: z.string().min(1),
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
  state: z.enum(["UNKNOWN", "RECEIVED", "RUNNING", "COMPLETED", "FAILED", "PAUSED_SLEEP"]),
  result: JobResultPayloadSchema.optional(),
  responded_at_ms: z.int().min(0)
});

export const BridgeFrameSchema = z.discriminatedUnion("type", [
  WorkerHelloFrameSchema,
  PingFrameSchema,
  PongFrameSchema,
  JobDispatchFrameSchema,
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

### 3.4 Concrete JSON Schema for Bridge Frames (`z.toJSONSchema(BridgeFrameSchema)` Subset)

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
        "prompt": { "type": "string", "minLength": 1 },
        "repo_ref": { "type": "string", "minLength": 1 },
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
        "error_code": { "type": "string", "minLength": 1 },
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
        "state": { "type": "string", "enum": ["UNKNOWN", "RECEIVED", "RUNNING", "COMPLETED", "FAILED", "PAUSED_SLEEP"] },
        "result": {
          "type": "object",
          "required": ["job_id", "exec_id", "idempotency_key", "account_id", "status", "exit_code", "command", "summary", "diff_stat", "evidence_chunk_utf8", "evidence_truncated", "finished_at_ms"],
          "properties": {
            "job_id": { "type": "string" },
            "exec_id": { "type": "string" },
            "idempotency_key": { "type": "string" },
            "account_id": { "type": "string" },
            "status": { "type": "string", "enum": ["SUCCEEDED", "FAILED", "ABORTED"] },
            "exit_code": { "type": "integer" },
            "command": { "type": "string" },
            "summary": { "type": "string" },
            "diff_stat": { "type": "string" },
            "evidence_chunk_utf8": { "type": "string" },
            "evidence_truncated": { "type": "boolean" },
            "finished_at_ms": { "type": "integer" }
          }
        },
        "responded_at_ms": { "type": "integer", "minimum": 0 }
      }
    }
  ]
}
```

---

## 4. Workstation `runner.ts` Barrel Isolation

Per [`../../CONVENTIONS.md`](../../CONVENTIONS.md) §3.2, `src/app/runner.ts` executes on the developer workstation and must **never** open VPS `/var/lib/narin/state.db` or trigger evaluation of VPS Slices `01`–`04`. Because `src/slices/05-mcp-hub-and-quota-pool/index.ts` exports VPS modules (`inbound-mcp.ts`, `outbound-bridge.ts`, `quota-pool.ts`) that import Slices `01`–`04`, Slice `05` splits its public barrels:

- **`src/slices/05-mcp-hub-and-quota-pool/bridge-schemas.ts`:** Imports strictly `zod/v4`.
- **`src/slices/05-mcp-hub-and-quota-pool/runner-client.ts`:** Imports strictly `node:*`, `zod/v4`, `ws`, `../../shared/index.ts`, and `./bridge-schemas.ts`. Contains **zero** imports from Slices `01`–`04`, `inbound-mcp.ts`, `outbound-bridge.ts`, or `quota-pool.ts`.
- **`src/slices/05-mcp-hub-and-quota-pool/workstation.ts`:** Dedicated zero-VPS-import barrel exporting `WorkstationRunnerClient`, `bridge-schemas.ts`, and `WorkstationRunnerOptions`.
- **`src/app/runner.ts`:** Imports strictly `../shared/index.ts` and `../slices/05-mcp-hub-and-quota-pool/workstation.ts`.
- **`src/slices/05-mcp-hub-and-quota-pool/index.ts`:** VPS barrel exporting `auth.ts`, `inbound-mcp.ts`, `outbound-bridge.ts`, `quota-pool.ts`, `bridge-schemas.ts`, and re-exporting `workstation.ts` for VPS tests.

---

## 5. `src/shared/ports.ts` TypeScript Interfaces (`FORK-1`..`FORK-4` & Runtime Ports)

All interfaces conform strictly to `erasableSyntaxOnly: true` and `verbatimModuleSyntax: true` (`as const` unions, zero `enum`, zero `namespace`).

```ts
import type { z } from "zod/v4";

export type BridgeDispatchRequest = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly task_id: string;
  readonly project_id: string;
  readonly idempotency_key: string;
  readonly account_id: string;
  readonly prompt: string;
  readonly repo_ref: string;
  readonly permissions_allow: readonly string[];
  readonly timeout_ms: number;
  readonly stream_idle_timeout_ms: number;
};

export type BridgeHeartbeatEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly phase: "planning" | "coding" | "testing" | "finalizing";
  readonly stream_events_delta: number;
  readonly elapsed_ms: number;
  readonly sent_at_ms: number;
};

export type BridgeCompletionEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly account_id: string;
  readonly status: "SUCCEEDED" | "FAILED" | "ABORTED";
  readonly exit_code: number;
  readonly command: string;
  readonly summary: string;
  readonly diff_stat: string;
  readonly evidence_chunk_utf8: string;
  readonly evidence_truncated: boolean;
  readonly finished_at_ms: number;
};

export type BridgeQuotaEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly account_id: string;
  readonly retry_after_ms: number | null;
  readonly opaque_error: boolean;
  readonly error_code: string;
  readonly occurred_at_ms: number;
};

export type BridgePausedSleepEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly detected_jump_ms: number;
  readonly action_taken: "ABORTED_LOCAL_CHILD" | "PAUSED";
  readonly occurred_at_ms: number;
};

export type BridgeQueryJobResult = {
  readonly request_id: string;
  readonly idempotency_key: string;
  readonly job_id: string;
  readonly state: "UNKNOWN" | "RECEIVED" | "RUNNING" | "COMPLETED" | "FAILED" | "PAUSED_SLEEP";
  readonly result?: BridgeCompletionEvent;
  readonly responded_at_ms: number;
};

// FORK-1: VPS <-> Workstation NAT Traversal Boundary
export interface WorkerBridgePort {
  dispatchJob(req: BridgeDispatchRequest): Promise<{ readonly deliveredAtMs: number; readonly workerId: string }>;
  queryJob(idempotencyKey: string, jobId: string): Promise<BridgeQueryJobResult>;
  onHeartbeat(cb: (event: BridgeHeartbeatEvent) => void): () => void;
  onComplete(cb: (event: BridgeCompletionEvent) => void): () => void;
  onQuotaExhausted(cb: (event: BridgeQuotaEvent) => void): () => void;
  onPausedSleep(cb: (event: BridgePausedSleepEvent) => void): () => void;
  isWorkerConnected(workerId?: string): boolean;
}

// FORK-2: Workstation Headless Executor & Multi-Profile Boundary
export type ExecutorCallbacks = {
  readonly onStarted: (worktreePath: string, startedAtMs: number) => void;
  readonly onHeartbeat: (event: BridgeHeartbeatEvent) => void;
  readonly onQuotaExhausted: (event: BridgeQuotaEvent) => void;
  readonly onPausedSleep: (event: BridgePausedSleepEvent) => void;
};

export interface WorkstationExecutorAdapter {
  executeJob(req: BridgeDispatchRequest, callbacks: ExecutorCallbacks): Promise<BridgeCompletionEvent>;
  abortJob(jobId: string, reason: string): Promise<void>;
  queryLocalJob(idempotencyKey: string): Promise<BridgeQueryJobResult>;
  cleanupWorktree(jobId: string): Promise<void>;
}

export interface AccountCredentialProvider {
  supportsMultiProfile(): boolean;
  getActiveProfile(): string;
  prepareProfile(accountId: string): Promise<{ readonly profileRef: string; readonly envOverrides: Record<string, string> }>;
  listProfiles(): readonly string[];
}

// FORK-3: Liaison Channel Adapter Boundary
export type OutboundChannelNotice = {
  readonly severity: "INFO" | "WARN" | "CRITICAL";
  readonly title: string;
  readonly body: string;
  readonly task_id?: string;
  readonly evidence_path?: string;
  readonly idempotency_key?: string;
};

export type InboundChannelCommand = {
  readonly channel: "cli" | "discord" | "http";
  readonly sender_id: string;
  readonly command: "status" | "run" | "approve" | "resume" | "cancel" | "quota" | "about";
  readonly args: readonly string[];
  readonly project_id?: string;
  readonly received_at_ms: number;
};

export interface ChannelAdapterPort {
  readonly channelId: "cli" | "discord" | "http";
  start(): Promise<void>;
  stop(): Promise<void>;
  sendNotice(notice: OutboundChannelNotice): Promise<{ readonly remoteRef: string }>;
  onCommand(handler: (cmd: InboundChannelCommand) => Promise<string>): void;
}

export interface ChannelAdapterRegistry {
  register(adapter: ChannelAdapterPort): void;
  get(channelId: "cli" | "discord" | "http"): ChannelAdapterPort | undefined;
  broadcastNotice(notice: OutboundChannelNotice, channels?: readonly ("cli" | "discord" | "http")[]): Promise<void>;
  startAll(): Promise<void>;
  stopAll(): Promise<void>;
}

// FORK-4: Rolling Precedents Write Governance Boundary
export type PrecedentProposalInput = {
  readonly rule_text: string;
  readonly rationale: string;
  readonly source_task_id?: string;
  readonly source_exec_id?: string;
};

export type PrecedentRecord = {
  readonly proposal_id: string;
  readonly source_task_id: string | null;
  readonly source_exec_id: string | null;
  readonly rule_text: string;
  readonly rationale: string;
  readonly status: "PENDING" | "APPROVED" | "REJECTED";
  readonly decided_by: string | null;
  readonly decided_at: number | null;
  readonly created_at: number;
};

export interface PrecedentGovernancePort {
  readCoreRules(): string;
  readRollingPrecedents(): readonly string[];
  submitPrecedent(input: PrecedentProposalInput): PrecedentRecord;
  approvePrecedent(proposalId: string, decidedBy: string): PrecedentRecord;
  rejectPrecedent(proposalId: string, decidedBy: string): PrecedentRecord;
  listPendingPrecedents(): readonly PrecedentRecord[];
}

// Slice 04 LLM Transport Port
export type LlmCompletionRequest = {
  readonly tier: "fast" | "medium" | "heavy";
  readonly system_prompt: string;
  readonly user_prompt: string;
  readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }[];
  readonly max_tokens: number;
  readonly response_schema?: z.ZodType;
};

export type LlmCompletionResult = {
  readonly raw_text: string;
  readonly parsed_json: unknown;
  readonly tool_calls: readonly { readonly name: string; readonly arguments: unknown }[];
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly finish_reason: "stop" | "tool_calls" | "length" | "aborted";
};

export interface LlmTransportPort {
  completeTurn(request: LlmCompletionRequest, signal: AbortSignal): Promise<LlmCompletionResult>;
}

// Slice 06 Allowlisted Host Operations Shim Port
export interface HostOpsShimPort {
  restartService(serviceName: string): Promise<{ readonly exitCode: number; readonly output: string }>;
  readLogs(serviceName: string, tailLines: number): Promise<{ readonly exitCode: number; readonly lines: readonly string[] }>;
}
```

---

## 6. Minimal HTTP API (`06-channels-scheduler-hardening/http-api.ts`)

The shared `node:http` server binds strictly to `127.0.0.1` or WireGuard/mTLS (`0.0.0.0` plain HTTP rejected). Earlier shorthand paths (`/tasks`, `/precedents/:id/approve`) are canonically mounted under the `/api/*` namespace below:

| Route | Method | Auth Scope | Purpose & `Zod v4` Contract |
|---|---|---|---|
| `/health` | `GET` | Loopback / unauthenticated | 0-token liveness (`status`, `uptime_s`, `db_wal_bytes`, `oom_kill_delta`, `worker_connected`) |
| `/source` | `GET` | Public | AGPL-3.0 §13 Corresponding Source offer (`license: "AGPL-3.0"`, `source_url`, `version`, `commit`) |
| `/mcp` | `POST` / `GET` / `DELETE` | Bearer (`read_only` / `append_only`) | Mounted `@modelcontextprotocol/server` Streamable HTTP transport |
| `/bridge/ws` | `GET` (`Upgrade: websocket`) | Bearer (`bridge_worker`) | Mounted `ws` Outbound Workstation Bridge |
| `/api/status` | `GET` | Bearer (`read_only`) | 9-state task summary counts, quota account pool state, active `session_epoch` map |
| `/api/tasks` | `GET` | Bearer (`read_only`) | Query tasks (`status`, `project_id`, `limit` `1..100`) |
| `/api/commands` | `POST` | Bearer (`append_only`) | Tier-0 commands (`/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`) validated via `HttpCommandSchema` |
| `/api/precedents/:id/approve` | `POST` | Bearer (`append_only`) | Approves or rejects a `proposed_precedents` entry via `PrecedentGovernancePort` (`FORK-4`) |

### HTTP API Request & Response `Zod v4` Contracts

```ts
import { z } from "zod/v4";

export const HttpTasksQuerySchema = z.object({
  status: z.enum([
    "QUEUED",
    "RUNNING",
    "SLEEPING_QUOTA",
    "RECONCILING",
    "CRASHED_UNKNOWN",
    "QUARANTINED_MANUAL",
    "VETO_BLOCKING",
    "COMPLETED",
    "FAILED"
  ]).optional(),
  project_id: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25)
});

export const HttpCommandSchema = z.object({
  command: z.enum(["status", "run", "approve", "resume", "cancel", "quota", "about"]),
  args: z.array(z.string().max(256)).max(16).default([]),
  project_id: z.string().min(1).max(64).optional(),
  sender_id: z.string().min(1).max(64)
}).meta({ id: "HttpCommandRequest", title: "POST /api/commands Request" });

export const HttpPrecedentDecisionSchema = z.object({
  decision: z.enum(["approve", "reject"]).default("approve"),
  decided_by: z.string().min(1).max(64)
}).meta({ id: "HttpPrecedentDecision", title: "POST /api/precedents/:id/approve Request" });
```

Concrete JSON response contract for `GET /source` and `POST /api/commands`:

```json
{
  "license": "AGPL-3.0",
  "source_url": "https://git.example.org/org/narin",
  "version": "1.0.0",
  "commit": "release-v1.0.0",
  "corresponding_source_offer": "GNU AGPL-3.0 Section 13 remote network interaction source offer"
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "HttpCommandRequest",
  "title": "POST /api/commands Request",
  "type": "object",
  "additionalProperties": false,
  "required": ["command", "sender_id"],
  "properties": {
    "command": {
      "type": "string",
      "enum": ["status", "run", "approve", "resume", "cancel", "quota", "about"]
    },
    "args": {
      "type": "array",
      "maxItems": 16,
      "items": { "type": "string", "maxLength": 256 }
    },
    "project_id": { "type": "string", "minLength": 1, "maxLength": 64 },
    "sender_id": { "type": "string", "minLength": 1, "maxLength": 64 }
  }
}
```
