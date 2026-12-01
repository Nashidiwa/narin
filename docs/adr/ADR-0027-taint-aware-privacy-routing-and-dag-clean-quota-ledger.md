# ADR-0027: Taint-Aware Privacy-Tier Routing, DAG-Clean `QuotaLedgerPort` & Non-Destructive Compaction

> **Status:** `Accepted` *(Round 5 Research -- Autonomous Engineering Decision)*  
> **Date:** `2026-11-30`  
> **Source ID:** `RFC-0001` ([`RFC-0001`](../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md))  
> **Related:** [`ADR-0004`](./ADR-0004-sqlite-wal-fts5-one-way-sync.md), [`ADR-0006`](./ADR-0006-disk-evidence-streaming-io.md), [`ADR-0008`](./ADR-0008-quota-serialization-boot-recovery.md), [`ADR-0018`](./ADR-0018-tainted-context-and-pr-target-guard.md), [`ADR-0025`](./ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`ADR-0026`](./ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`quota-and-smart-routing-design.md`](../research/rounds/r5/quota-and-smart-routing-design.md), [`red-team-report.md`](../research/rounds/r5/red-team-report.md), [`01-database-schema.md`](../blueprints/v1.0.0/01-database-schema.md), [`04d-taint-and-prod-deploy.md`](../blueprints/v1.0.0/04d-taint-and-prod-deploy.md)

## Context
Baseline `v1.0.0` blueprints (`04d-taint-and-prod-deploy.md`) enforce `tainted_context` mutating-tool blocks locally, but `LlmCompletionRequest` (`02a-shared-ports.md`) carries no taint or privacy tier metadata across the outbound LLM inference boundary. In a multi-provider router supporting `:free` and variable-retention endpoints, an untrusted-payload turn or `/memory`-enriched prompt falling back on `429` to a `:free` endpoint can silently exfiltrate private repository code or secrets into third-party training/logging pipelines. Simultaneously, `01-database-schema.md` places `accounts` in Slice `01` while `05/quota-pool.ts` sits in Slice `05` (above Slice `04` in the strict downward DAG `shared <- 01..07`), and empirical Node `v24.15.0` probes (`--max-old-space-size=128 --optimize-for-size`) confirmed a `102.7x` commit-latency penalty (`23.62 ms` vs `0.23 ms`) for per-chunk SQLite `WAL` + `synchronous=FULL` writes plus `~3.05x` V8 heap inflation when caching full `/api/v1/models` JSON payloads.

## Decision
Enforce four security, storage, and token-efficiency invariants for `RFC-0001+`:

1. **Fail-Closed `tainted_context` & Privacy-Tier Routing:**
   - Propagate `tainted_context: boolean` (`TurnSecurityContext`) and `privacyTier` (`"zdr_strict" | "standard" | "public_ok"`) into `LlmCompletionRequest` and Stage-0.5 route selection.
   - Any turn with `tainted_context === true`, `sourceChannel === "mcp"`, or private repository, `/memory`, or secret-adjacent context MUST resolve to a non-public privacy tier (`zdr_strict` / `internal`) and MUST hard-filter out `:free` and non-ZDR endpoints (`allowFreeWhenTainted: false`).
   - On OpenRouter for any non-`public_ok` turn, force `provider: { zdr: true, data_collection: "deny", allow_fallbacks: false, require_parameters: true }` and **hard-ban OpenRouter server-side plugins (`plugins[]`)** so web/file plugins never bypass `ADR-0017` SSRF or ZDR bounds. If `0` qualifying ZDR routes remain, fail closed with `PrivacyPolicyError` (never silently downgrade to `:free`).
   - Enforce minimum capability floors: `:free` and sub-frontier models are permanently banned from `Conflict Council`, `Exception Auditor`, and mutating tool turns (`medium` / `heavy`).

2. **DAG-Clean `QuotaLedgerPort` & `quota_windows` (`PRAGMA user_version = 2`):**
   - Define `QuotaLedgerPort` in `src/shared/ports.ts`, backed by Slice `01`/`02` synchronous `BEGIN IMMEDIATE` repositories and injected via `src/app/daemon.ts` so Slice `04` (`LlmRouter`) and Slice `05` (`WorkstationBridge`) share one transactional quota ledger with **zero `04 -> 05` imports**.
   - Under `RFC-0001` (`PRAGMA user_version = 2`), separate `accounts.account_kind` (`'api_key'` for Slice `04` vs `'cli_profile'` for Slice `05`), add `quota_group_id` (`pool_id`) for shared GCP-project or OpenRouter-account limits, add `quota_windows` keyed by `(scope_key, window_kind)` (`rpm | tpm | itpm | otpm | rpd_utc | rpd_pt | credits_microusd`) storing `limit_value`, `remaining_value`, and VPS-UTC-normalized `reset_at_ms`, add nullable `tasks.sleep_scope_key TEXT` (e.g., `'kind:api_key'`, `'kind:cli_profile'`, or `'provider:<id>'`, indexed on `(status, sleep_scope_key, priority, created_at)`), and scope coalesced `daemon_meta` alert keys (`'quota_sleep_alert_active:' || sleepScopeKey`) so mixed Slice `04`/`05` `SLEEPING_QUOTA` wakeups cannot ping-pong starve.
   - Enforce rate-paced `LIMIT 1` wakeup (`min_wake_interval_ms`) across RPD reset boundaries (`00:00 UTC` / midnight `America/Los_Angeles` PT) so sleeping tasks do not immediately stampede `5-20 RPM` caps.

3. **Zero Raw Secrets in SQLite, Compact Catalog Projection & Single-Commit Telemetry:**
   - `accounts` and `llm_endpoints` persist **only** `secret_ref` (an env var name resolved from `0600` `.env`, e.g., `OPENROUTER_API_KEY`) or `profile_ref` (workstation profile alias) -- **zero raw API keys or OAuth tokens in SQLite**.
   - Enforce strictly **at most 1 `BEGIN IMMEDIATE` pre-call reservation + 1 post-turn reconciliation commit per turn** under `WAL` + `synchronous=FULL` (permanently banning per-SSE-chunk SQLite writes).
   - Never retain raw `/api/v1/models` or `/api/v1/endpoints/zdr` JSON payloads on the V8 heap: stream-parse and project strictly allowlisted model capability structs (`<= 256 KB` cap), discarding raw JSON immediately.

4. **Non-Destructive Prompt-Window Compaction & Prefix Caching Alignment:**
   - Reject lossy `9router`-style RTK truncation on persisted artifacts: **never** mutate raw `/var/lib/narin/evidence/<exec_id>.log` or `/memory/` files on disk, **never** compact Auditor inputs (`task_kind === 'audit_recovery'` or `conflict_detected === 1`) or `verify_release` evidence outputs.
   - When compacting oversized tool/diff outputs inside the ephemeral prompt buffer, truncate **only** the inner body inside `<untrusted_external_content source="..." tainted="true">...</untrusted_external_content>`, preserving opening and closing taint delimiters verbatim and appending `[COMPACTED: omitted N lines; full evidence at /var/lib/narin/evidence/<exec_id>.log]`.
   - Keep `system_prompt`, `Core Rules`, and compiled tool definitions byte-stable at the front of each turn (placing timestamps and dynamic IDs at the end of `user_prompt`) to maximize provider prompt prefix caching (`cache_control: { type: "ephemeral" }`).

## Consequences
- **Positive:** Guarantees fail-closed data governance for tainted and confidential prompts, preserves `04 -> 05` acyclic slice layering, prevents `WAL` `fsync` stalls on `/bridge/ws` leases, bounds V8 catalog memory far below `131 MB`, and maintains exact Auditor evidence fidelity during prompt compaction.
- **Negative / Constraints:** Requires `PRAGMA user_version = 2` schema migration for multi-window quota state (`RFC-0001`, deferred per `ADR-0028`) and declines inference whenever ZDR constraints leave zero eligible routes.
