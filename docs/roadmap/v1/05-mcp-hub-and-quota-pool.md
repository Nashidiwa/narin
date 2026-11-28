# Slice 05 — Dual-Role MCP Hub, Bridge & Quota Pool (`05-mcp-hub-and-quota-pool`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `05-mcp-hub-and-quota-pool` and `src/app/runner.ts`. Upstream: [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md), [`./02-guardrails-and-recovery.md`](./02-guardrails-and-recovery.md), [`./03-governance-and-memory.md`](./03-governance-and-memory.md), [`./04-llm-gateway-and-council.md`](./04-llm-gateway-and-council.md). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../CONCEPT.md`](../../../CONCEPT.md), [`../../../LICENSE`](../../../LICENSE), [`../../research/RESEARCH_NOTES.md`](../../research/RESEARCH_NOTES.md), [`../../research/RED_TEAM_REPORT.md`](../../research/RED_TEAM_REPORT.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-7`, `AD-8`, `AD-9`, `FORK-1`, `FORK-2`).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.2 DAG & `05 -> 04` / `WorkerBridgePort` Boundary, §1.3 `FORK-1` & `FORK-2`, §2.1 `SLEEPING_QUOTA` & `RECONCILING`, §2.4 Quota Pool Rotation, §4.2 Inbound MCP & Outbound Bridge Hardening, §4.3 AGPL-3.0 §13 `sourceUrl`).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1–§3, §2.2 `z.toJSONSchema()`, §3.2 `src/app/runner.ts` Import Boundary, §7.3 Slice `05` Adversarial Suites).
   - M4 Blueprints: `docs/blueprints/02-mcp-contracts.md`, `docs/blueprints/04-state-machines-recovery.md`.
2. **Upstream Code Dependencies:**
   - `src/shared/index.ts` (`WorkerBridgePort`, `WorkstationExecutorAdapter`, `AccountCredentialProvider`, `Clock`, `Logger`, `NarinError`, `TaskStatus`).
   - `src/slices/01-runtime-and-storage/index.ts` (`DbSession`, `EvidenceStore`, `AccountRepo`, `TaskRepo`, `ExecutionRepo`, `DaemonMetaRepo`).
   - `src/slices/02-guardrails-and-recovery/index.ts` (`OutboxDispatcher`, `CircuitBreakers`).
   - `src/slices/03-governance-and-memory/index.ts` (`MemorySearch`, `DocReader`, `MemoryStore`).
   - `src/slices/04-llm-gateway-and-council/index.ts` (downward `05 -> 04` completion, escalation, and audit hooks).
3. **Package, Network & Isolation Invariants:**
   - Add AGPL-3.0-compatible dependencies `@modelcontextprotocol/server` and `@modelcontextprotocol/client` v2 (plus TLS WebSocket library if not using Node built-in WebSocket client) to `package.json`; validate all payloads with `Zod v4` `.safeParse()` + `z.toJSONSchema()`.
   - Executed under `node --max-old-space-size=128 --optimize-for-size` (`NODE_OPTIONS` excludes `--optimize-for-size`).
   - Inbound `/mcp` binds strictly to `127.0.0.1` or WireGuard/mTLS (`0.0.0.0` plain HTTP rejected at config/startup).
   - `src/app/runner.ts` runs on the developer workstation (never opens VPS `/var/lib/narin/state.db`) and imports strictly `src/shared/index.ts` and `src/slices/05-mcp-hub-and-quota-pool/index.ts` (zero imports from `01`–`04` or `06`).

---

## Deliverables

1. **Operated SQLite Tables (via Slice `01`/`02` Ports):**
   - `accounts`, `tasks`, `executions`, `outbox_effects`, `daemon_meta` (plus isolated workstation-local ledger in `runner-client.ts`).

2. **Slice `05` Modules & Workstation Entrypoint (`src/slices/05-mcp-hub-and-quota-pool/` — 6 modules + `src/app/runner.ts` + co-located tests):**
   - `auth.ts` (+ `auth.test.ts`): Scoped Bearer token verifier (`read_only`, `append_only`, `bridge_worker`):
     - Compares SHA-256 token digests strictly via `crypto.timingSafeEqual`.
     - Enforces per-token sliding/fixed-window rate limiting (`<= 30 rpm` for `append_logs`).
   - `inbound-mcp.ts` (+ `inbound-mcp.test.ts`): `@modelcontextprotocol/server` v2 Streamable HTTP router (`/mcp`):
     - Advertises AGPL-3.0 §13 `sourceUrl` in MCP server metadata/capabilities.
     - Registers `search_memory` (read-only FTS5 BM25 via `03/MemorySearch`), `read_docs` (root-jailed via `03/DocReader` `fs.realpathSync()` blocking `.env*`, `*.db*`, `*.local.md`, `.git/`, and symlinks), and `append_logs` (`append_only` scope, `<= 16 KB` (`16_384` bytes) cap, `<= 30 rpm`, writing strictly into `/memory/external/` with `source: 'mcp_external'`).
     - Maps `Zod v4` `.safeParse()` rejections to JSON-RPC `-32602`.
   - `outbound-bridge.ts` (+ `outbound-bridge.test.ts`): Implements `WorkerBridgePort` (`FORK-1` Default) over `/bridge/ws`:
     - Enforces `15s` application-level `PING`/`PONG` (`30s` dead timeout) and monotonic `session_epoch` fencing closing stale zombie sockets per `worker_id`.
     - Validates every WebSocket control frame (`JOB_DISPATCH`, `DELIVERED`, `EXEC_STARTED`, `HEARTBEAT`, `JOB_RESULT`, `QUOTA_EXHAUSTED`, `PAUSED_SLEEP`, `QUERY_JOB`) with `Zod v4` `.safeParse()`.
     - Enforces 2-phase leased claim (`5s` `DELIVERED` ACK + `15s` `EXEC_STARTED` lease) and `30–60s` heartbeats (`180s` stall timeout).
     - Records `outbox_effects` ACK (`external_ack_at`) via Slice `02`, dispatches `QUERY_JOB(idempotency_key)` on reconnect for `RECONCILING` tasks before `reconcile_deadline_ms` expiry, and streams incoming `JOB_RESULT` artifacts into `/var/lib/narin/evidence/<exec_id>.log` via Slice `01` `EvidenceStore` (512-byte offset-`0` header + `fsyncSync`) prior to Evidence Gate verification.
   - `quota-pool.ts` (+ `quota-pool.test.ts`): Account pool & `SLEEPING_QUOTA` coordinator:
     - Selects next account via `SELECT * FROM accounts WHERE status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= :now) ORDER BY priority ASC, last_used_at ASC LIMIT 1`.
     - Computes `cooldown_until = vps_now_ms + retry_after_ms + 5000` strictly from relative `retry_after_ms` (zero workstation clock trust).
     - Steps opaque rate-limit errors along `5m (300_000) -> 15m (900_000) -> 60m (3_600_000) -> 4h (14_400_000 cap)` via `accounts.consecutive_opaque_errors`, resetting to `0` on clean completion.
     - **Single-Slot Serialized Wakeup (`RT-5.1`):** On `min(cooldown_until)` timer expiry, transitions strictly `1` task (`ORDER BY priority ASC, created_at ASC LIMIT 1`) from `SLEEPING_QUOTA -> QUEUED`; subsequent sleeping tasks pop only after lease acquisition succeeds, with at most `1` coalesced `INFO` alert per exhaustion episode.
   - `runner-client.ts` (+ `runner-client.test.ts`): Workstation execution engine implementing `WorkstationExecutorAdapter` and `AccountCredentialProvider` (`FORK-2` Default, graceful fallback to single-account `(C)`):
     - Persists `RECEIVED` into a workstation-local idempotency ledger keyed by `idempotency_key` + `job_id` before spawning.
     - Creates an isolated Git worktree per `job_id`, invokes headless `agy -p --output-format stream-json` with `permissions.allow` + stream-output progress timeout, answers `QUERY_JOB`, and detects OS sleep clock jumps (`delta > 15_000 ms` -> `PAUSED_SLEEP` / abort).
   - `index.ts`: Public Slice `05` barrel exporting `createAuthVerifier`, `createMcpHttpRouter`, `OutboundBridge` (`WorkerBridgePort`), `QuotaPoolManager`, `WorkstationRunnerClient`, and `Zod v4` MCP/Bridge schemas.
   - `src/app/runner.ts` (+ `src/app/runner.test.ts`): Workstation CLI entrypoint wiring TLS WebSocket `/bridge/ws` client and `WorkstationRunnerClient`.

3. **Ordered Implementation Sub-Steps:**
   1. Define `Zod v4` MCP tool and Bridge control frame schemas (`auth.ts`, `inbound-mcp.ts`, `outbound-bridge.ts`).
   2. Implement `auth.ts` and `inbound-mcp.ts` (`@modelcontextprotocol/server` v2, `sourceUrl`, `read_docs`, `append_logs`) + tests.
   3. Implement `quota-pool.ts` (`retry_after_ms`, opaque backoff, `LIMIT 1` wakeup, coalesced alert) + tests.
   4. Implement `outbound-bridge.ts` (`WorkerBridgePort`, `session_epoch`, `5s`/`15s` lease, `180s` stall, `QUERY_JOB`, `EvidenceStore` persistence) + tests.
   5. Implement `runner-client.ts`, `src/app/runner.ts`, `index.ts`, and verify `runner.ts` import isolation (`shared` + `05` only).

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/05-mcp-hub-and-quota-pool/*.test.ts src/app/runner.test.ts`
2. **Deterministic & Adversarial Test Assertions (`CONVENTIONS.md` §7.3):**
   - **Bind & Scoped Auth Guard:** `0.0.0.0` plain HTTP config is rejected; invalid tokens or `read_only` calling `append_logs` fail `timingSafeEqual`/scope checks (`401`/`403`).
   - **Traversal & Symlink Rejection:** `read_docs` rejects `../../.env`, `../state.db`, `.git/HEAD`, `secrets.local.md`, and out-of-root symlinks via `fs.realpathSync()`.
   - **`append_logs` Bounds:** `16_385`-byte payload fails (`-32602`/413); `31`st call within `60s` fails (`429`); valid call writes strictly into `/memory/external/` with `source: 'mcp_external'`.
   - **Bridge Fencing, Leases & Reconcile:** Higher `session_epoch` closes stale zombie socket; missed `5s` `DELIVERED` or `15s` `EXEC_STARTED` triggers `RUNNER_OFFLINE`; missed `2` pongs (`30s`) closes connection; `180s` without heartbeat marks stall; `RECONCILING` expiry transitions unconditionally `-> QUARANTINED_MANUAL` (never auto-retries on another account).
   - **Quota Pool & `LIMIT 1` Wakeup:** Relative `retry_after_ms` sets `cooldown_until = vps_now_ms + retry_after_ms + 5000`; opaque failures step `300_000 -> 900_000 -> 3_600_000 -> 14_400_000` ms; `10` `SLEEPING_QUOTA` tasks wake strictly `1` task (`ORDER BY priority ASC, created_at ASC LIMIT 1`) with at most `1` coalesced `INFO` alert.
   - **Workstation Runner Resilience:** Duplicate `JOB_DISPATCH` with identical `idempotency_key` deduplicates via local ledger; simulated `> 15s` sleep clock jump emits `PAUSED_SLEEP` and aborts child; silent `agy -p` stream triggers progress timeout.
