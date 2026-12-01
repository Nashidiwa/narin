# Blueprint 02b — Inbound Streamable HTTP `/mcp` & Minimal HTTP API

> **Provenance:** Split from legacy `Blueprint 02` (§2, §6) into frozen `v1.0.0` baseline ([`./README.md`](./README.md)). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md`](../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md), [`../../roadmap/v1.0.0/06-channels-scheduler-hardening.md`](../../roadmap/v1.0.0/06-channels-scheduler-hardening.md), [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md), [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md), and [`./02a-shared-ports.md`](./02a-shared-ports.md).

---

## 1. Inbound Streamable HTTP `/mcp` (`05-mcp-hub-and-quota-pool/inbound-mcp.ts`)

### 1.1 Transport, Auth & AGPL-3.0 §13 Binding

- **Endpoint & Network Guard:** `@modelcontextprotocol/server` v2 + `@modelcontextprotocol/node` (`NodeStreamableHTTPServerTransport`) mount on `/mcp` inside the shared `node:http` server bound strictly to `127.0.0.1` or a WireGuard/mTLS interface. Plain HTTP binding outside loopback is rejected at startup (`ValidationError`). Stateful sessions bind `mcp-session-id` strictly to authenticated `token.id` (bounded by `maxMcpSessions <= 32` and idle TTL) or run stateless per-request scope-filtered `McpServer`.
- **Scoped Bearer Auth (`05/auth.ts`):** Every `/mcp` and `/api/*` request requires `Authorization: Bearer <token>`. The daemon hashes the presented token with `SHA-256` and compares all configured `tokenSha256` digests in constant time using `crypto.timingSafeEqual` (no early loop exit).
  - Missing or invalid token -> HTTP `401` (JSON-RPC `-32001`); insufficient scope -> HTTP `403` (JSON-RPC `-32003`); compressed `Content-Encoding` (`gzip`/`deflate`/`br`/`zstd`) on `/mcp` or `/api/*` -> HTTP `415` before the `64 KB` body cap; middleware parses/bounds raw JSON and passes `parsedBody` to `NodeStreamableHTTPServerTransport`, while tool-handler rejections inside `tools/call` emit JSON-RPC errors / `isError: true`.
- **Scope Matrix:**
  - `read_only`: permits `search_memory`, `read_docs`, `GET /api/status`, `GET /api/tasks`, and read-only `POST /api/commands` (`status`, `quota`, `about`).
  - `append_only`: permits `append_logs` ONLY (never authorizes `/approve` or operator mutations).
  - `operator_admin`: implicitly permits `read_only` routes plus mutating `POST /api/commands` (`run`, `approve`, `resume`, `cancel`) and `POST /api/precedents/:id/approve`; forbidden on `workstation-runner` / external log tokens.
  - `bridge_worker`: permits `/bridge/ws` WebSocket upgrade and `WORKER_HELLO`.
  - **MCP Lifecycle Methods:** Any valid `read_only` or `append_only` token permits `initialize`, `notifications/initialized`, `ping`, `tools/list` (filtered to token scopes), `GET /mcp`, and `DELETE /mcp`, while per-tool authorization runs in `tools/call`.
- **AGPL-3.0 §13 Disclosure:** MCP `initialize` metadata exposes `sourceUrl` matching `NarinConfig.mcp.sourceUrl` and `GET /source`; all `/api/*` and `/mcp` HTTP responses emit `Link: <<sourceUrl>>; rel="source"`.

### 1.2 Canonical Tool Name Reconciliation

Earlier baseline ideation (`CONCEPT.md` and `RESEARCH_NOTES.md`) referenced `read docs` / `read_doc` and `append logs` / `append_log`. Canonical `v1` MCP registration locks the plural identifiers **`search_memory`**, **`read_docs`**, and **`append_logs`**.

### 1.3 Inbound MCP `Zod v4` Contracts

```ts
import { z } from "zod/v4";

const MEMORY_TAG_PATTERN = new RegExp("^(project|topic|severity):[a-z0-9_-]{1,54}$");
const LOG_ID_PATTERN = new RegExp("^[a-z0-9][a-z0-9_-]{2,63}$");
const TOPIC_PATTERN = new RegExp("^[a-z0-9_-]{1,64}$");
const PROJECT_ID_PATTERN = new RegExp("^[a-z0-9_-]{1,64}$");
const SINGLE_LINE_TITLE_PATTERN = new RegExp("^[^\\r\\n]{1,120}$");
// Runtime validator checks configured NarinConfig.evidenceDir; template regex reflects default path.
const EVIDENCE_PATH_PATTERN = new RegExp("^/var/lib/narin/evidence/[a-zA-Z0-9._-]+\\.log$");
const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");

export const SearchMemoryInputSchema = z.object({
  query: z.string().min(1).max(512).describe("Full-text search query sanitized before FTS5 MATCH"),
  tags: z.array(z.string().regex(MEMORY_TAG_PATTERN)).max(12).optional().describe("Optional tag filters (project:*, topic:*, severity:*)"),
  project_id: z.string().min(1).max(64).optional().describe("Optional project_id filter"),
  source: z.enum(["council", "local_script", "mcp_external", "human"]).optional().describe("Optional memory origin filter"),
  include_tainted: z.boolean().default(false).describe("Include tainted/external memory hits (latches tainted_context when true)"),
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
  tainted: z.boolean(),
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
  project_id: z.string().regex(PROJECT_ID_PATTERN).describe("Project scope identifier or global"),
  topic: z.string().regex(TOPIC_PATTERN).describe("Topic slug for topic:<slug> tag"),
  severity: z.enum(["info", "warn", "error", "critical"]).describe("Log severity for severity:<level> tag"),
  title: z.string().regex(SINGLE_LINE_TITLE_PATTERN).describe("Concise single-line log title"),
  body: z.string().min(1).max(15360).describe("Markdown body; total file serialization must not exceed 16384 bytes"),
  evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN).optional().describe("Optional /var/lib/narin/evidence pointer"),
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

### 1.4 Security Bounds (`read_docs` & `append_logs`)

- **`read_docs` Root Jail (`03/doc-reader.ts`):** Strips leading `/` before resolving relative to `repoDir`, rejects `.env*`, `*.db*`, `*.local.md`, `.git`, `*.tmp.*`, and `..` segments case-insensitively lexically *before* `fs.realpathSync()` (avoiding existence oracles), verifies `st.isFile()` and bounded size (`<= 1 MiB`), and permits access **only** when `realPath === principlesRealPath` or `realPath.startsWith(allowedRootReal + path.sep)` for existing `/agents`, `/playbooks`, and `/memory` dirs (`PathTraversalError` / `-32003` / `403`).
- **`append_logs` Bounds (`03/memory-store.ts`):** Enforces a `64 KB` raw HTTP stream body cap prior to `JSON.parse()` on all JSON/MCP routes. Serializes frontmatter strictly via `yaml.stringify()`, rejects serialized UTF-8 files exceeding `16_384` bytes (`-32602` / `413`), publishes atomically via sibling temp + `fsyncSync` + `fs.linkSync(tmpPath, absTarget)` (`EEXIST` -> `409 Conflict`, true `O_EXCL` semantics, never `existsSync` + `renameSync`) + `unlinkSync(tmpPath)`, counts all attempts (including rejected calls) against `<= 30` calls per `60_000 ms` per token (`-32029` / `429`), forces `source = "mcp_external"` and `tainted = 1`, and commits in one `BEGIN IMMEDIATE`.

### 1.5 Concrete JSON-RPC 2.0 & `z.toJSONSchema()` Wire Examples

`initialize` response example (actual `protocolVersion` is negotiated dynamically by `@modelcontextprotocol/server` v2) advertising AGPL-3.0 §13 `sourceUrl`:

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
      "pattern": "^[a-z0-9_-]{1,64}$",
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
      "pattern": "^[^\\r\\n]{1,120}$",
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
      "pattern": "^/var/lib/narin/evidence/[a-zA-Z0-9._-]+\\.log$",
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

## 2. Minimal HTTP API (`06-channels-scheduler-hardening/http-api.ts`)

The shared `node:http` server binds strictly to `127.0.0.1` or WireGuard/mTLS (`0.0.0.0` plain HTTP rejected) with bounded `headersTimeout` (`<= 15s`) and `requestTimeout` (`<= 30s`). Loopback/Tailscale checks on `/health` and `/dashboard/*` MUST validate `Host` (`127.0.0.1:<port>`, `[::1]:<port>`, `localhost:<port>`, or `allowedHostHeaders`), `Sec-Fetch-Site` (`same-origin`/`none`), and explicit Tailscale peer IPs (`allowedTailscalePeerIps`)—never trusting spoofable `Tailscale-User-*` headers or `127.0.0.1` peer IP behind a public local reverse proxy. Earlier shorthand paths (`/tasks`, `/precedents/:id/approve`) are canonically mounted under `/api/*`:

| Route | Method | Auth Scope | Purpose & `Zod v4` Contract |
|---|---|---|---|
| `/health` | `GET` | Loopback peer + `Host` check | 0-token liveness (`status`, `uptime_s`, `db_wal_bytes`, `oom_kill_delta`, `worker_connected`) |
| `/source`, `/license` | `GET` | Public | AGPL-3.0 §13 Corresponding Source offer (`license`, `source_url`, `version`, `commit`) + full `LICENSE` |
| `/mcp` | `POST` / `GET` / `DELETE` | Bearer (`read_only` / `append_only`) | Mounted `@modelcontextprotocol/server` Streamable HTTP transport |
| `/bridge/ws` | `GET` (`Upgrade: websocket`) | Bearer (`bridge_worker`) | Mounted `ws` Outbound Workstation Bridge |
| `/api/status` | `GET` | Bearer (`read_only`+) | 9-state task summary counts, quota account pool state, active `session_epoch` map |
| `/api/tasks` | `GET` | Bearer (`read_only`+) | Query tasks (`status`, `project_id`, `limit` `1..100`) |
| `/api/commands` | `POST` | Bearer (`read_only` for `status`/`quota`/`about`; `operator_admin` for mutations) | Tier-0 commands validated via `HttpCommandSchema`; `/approve` supports `deploy`, `github_external_pr`, `precedent`; actor stamped from `token.id` |
| `/api/precedents/:id/approve` | `POST` | Bearer (`operator_admin`) | Approves or rejects a `proposed_precedents` entry (`^[A-Za-z0-9_-]{1,64}$`) via `PrecedentGovernancePort` (`FORK-4`); `decided_by` stamped from `token.id` |
| `/dashboard` | `GET` | Loopback/Tailscale + `Host`/CSP | Optional static vanilla HTML/CSS/JS companion micro-UI shell (`<= 150 KB`, CSP `default-src 'self'; script-src 'self'; object-src 'none'`, `textContent`-only rendering, AGPL-3.0 §5(d)/§13 notices) |
| `/dashboard/i18n/:locale` | `GET` | Loopback/Tailscale + `Host` | Root-jailed `en`/`vi` UI dictionary JSON (`assets/dashboard/i18n/{en,vi}.json`) |
| `/dashboard/guides/:locale/:slug` | `GET` | Loopback/Tailscale + `Host` | Root-jailed (`en|vi`, `^[a-z0-9-]{1,64}$`, `realpathSync`) localized operator guide from `guides/{en,vi}/` |
| `/dashboard/events` | `GET` | Loopback/Tailscale + `Host`/`Sec-Fetch-Site` | Read-only SSE telemetry stream (`< 2 MB` active RSS, `15s` heartbeat, `maxSseClients <= 8`) |

Interactive mutating web chat and browser-based `/approve` mutations are deferred to `v1.1.0` ([`../../roadmap/v1.1.0/02-interactive-web-liaison.md`](../../roadmap/v1.1.0/02-interactive-web-liaison.md)), and workstation E2E browser execution is deferred to [`../../roadmap/v1.1.0/01-workstation-playwright-e2e.md`](../../roadmap/v1.1.0/01-workstation-playwright-e2e.md).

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
  source_channel_hint: z.enum(["cli", "http"]).optional()
}).meta({ id: "HttpCommandRequest", title: "POST /api/commands Request" });

export const HttpPrecedentDecisionSchema = z.object({
  decision: z.enum(["approve", "reject"]).default("approve")
}).meta({ id: "HttpPrecedentDecision", title: "POST /api/precedents/:id/approve Request" });
```

Concrete JSON response contract for `GET /source` and `POST /api/commands`:

```json
{
  "license": "AGPL-3.0",
  "source_url": "https://git.example.org/org/narin",
  "version": "1.0.0",
  "commit": "<BUILD_GIT_SHA>",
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
  "required": ["command"],
  "properties": {
    "command": {
      "type": "string",
      "enum": ["status", "run", "approve", "resume", "cancel", "quota", "about"]
    },
    "args": {
      "type": "array",
      "default": [],
      "maxItems": 16,
      "items": { "type": "string", "maxLength": 256 }
    },
    "project_id": { "type": "string", "minLength": 1, "maxLength": 64 },
    "source_channel_hint": { "type": "string", "enum": ["cli", "http"] }
  }
}
```
