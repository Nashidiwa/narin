# Round 5 Design: Multi-Account Quota Ledger, Smart Routing & `v1.0.0` Readiness Seams

> **Status:** Round 5 Exploratory Architecture Design (Sub-Phase 1 of [`PLAYBOOK.md`](../../PLAYBOOK.md))  
> **Scope:** DAG-clean `QuotaLedgerPort`, `quota_windows`, `quota_group_id`, 7-class `TypedLlmError` taxonomy, `04a:437` & `LoopBreaker` fixes, Stage-0.5 deterministic 3-pass Route Planner, pre-first-byte fallback, `LlmTransportPort` vs. `WorkerBridgePort` separation, safe quota-saving controls, and the `v1.0.0` vs. `RFC-0001` versioning split.  
> **Related Artifacts:** [`./README.md`](./README.md) | [`./multi-provider-router-research.md`](./multi-provider-router-research.md) | [`./red-team-report.md`](./red-team-report.md) | [`RFC-0001`](../../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) | [`ADR-0026`](../../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md) | [`ADR-0027`](../../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md) | [`ADR-0028`](../../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md) | [`DECISION_FORKS.md`](../../DECISION_FORKS.md)

---

## 1. Multi-Account & Multi-Window Quota Architecture

### 1.1 Solving the Slice `04` <-> Slice `05` DAG Structural Split

In `v1.0.0`, [`01-database-schema.md`](../../../blueprints/v1.0.0/01-database-schema.md) defines `accounts` (defaulting `provider = 'antigravity'`) while [`04c-router-council-and-quota.md`](../../../blueprints/v1.0.0/04c-router-council-and-quota.md) (`quota-pool.ts`) resides in **Slice `05`**, above Slice `04` (`04-llm-gateway-and-council`) in the strict downward DAG (`src/shared/` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06` <- `07`). Because Slice `04` MUST NOT import Slice `05`, multi-provider VPS API key routing in `RFC-0001` requires a shared port abstraction:

- **`QuotaLedgerPort` in `src/shared/ports.ts` (`RFC-0001` / `ADR-0027`):** Exposes synchronous/transactional account and quota-window queries (`selectReadyRouteAccount`, `recordQuotaOutcome`, `wakeNextSleepingTask`) implemented over Slice `01`/`02` `withWriteTx` repositories and injected into both Slice `04` (`LlmRouter`, filtering `account_kind = 'api_key'`) and Slice `05` (`WorkstationBridge`, filtering `account_kind = 'cli_profile'`) via `src/app/daemon.ts`. `recordQuotaOutcome` and `wakeNextSleepingTask` tag and match `tasks.sleep_scope_key` so each pool wakes only its own sleeping tasks.
- **Zero Raw Secrets in SQLite:** `accounts` and `llm_endpoints` store ONLY `secret_ref` (environment variable name in `0600` `.env`, e.g., `OPENROUTER_API_KEY`) for `api_key` rows or `profile_ref` (opaque workstation profile label) for `cli_profile` rows. Plaintext API keys and OAuth tokens are banned from `state.db`.
- **Single Pre/Post-Turn Commit Discipline:** Empirical Node `v24.15.0` testing under `01-database-schema.md` PRAGMAs (`WAL`, `synchronous = FULL`) confirmed `100` sequential `BEGIN IMMEDIATE ... COMMIT` writes impose a **`102.7x` write-amplification penalty** (`23.62 ms` vs. `0.23 ms` on fast local NVMe; hundreds of milliseconds on VPS block storage), risking `/bridge/ws` `5,000 ms` `DELIVERED` lease starvation. Therefore, quota and budget updates MUST execute **at most once pre-turn (reservation) and once post-turn (reconciliation / rate-limit header update)** -- NEVER per SSE stream chunk.

### 1.2 `quota_group_id` & Multi-Window `quota_windows` (`PRAGMA user_version = 2`)

Single-column `cooldown_until` on `accounts` fails for modern LLM quotas where multiple keys share an upstream limit (Gemini enforces limits **per GCP Project**, OpenRouter `:free` enforces `20 RPM` and `50`/`1,000 RPD` **per account** across all API keys) and where providers enforce simultaneous multi-horizon limits (`RPM`, `ITPM`, `OTPM`, `RPD_UTC`, `RPD_PT`, `credits_microusd`).

In `RFC-0001` (`PRAGMA user_version = 2`):
- **`accounts` Additive Columns:** `account_kind TEXT NOT NULL DEFAULT 'cli_profile'` (`'cli_profile' | 'api_key'`), `quota_group_id TEXT` (shared billing/GCP-project/OpenRouter-account scope; defaults to `account_id`), `secret_ref TEXT`, `tier_scope TEXT`.
- **`quota_windows` Table:** Keyed by `PRIMARY KEY (scope_key, window_kind)` where `scope_key` is `'group:' || quota_group_id` or `'account:' || account_id`:
  - `window_kind`: `'rpm' | 'tpm' | 'itpm' | 'otpm' | 'rpd_utc' | 'rpd_pt' | 'credits_microusd'`
  - `limit_value INTEGER`, `remaining_value INTEGER`, `reset_at_ms INTEGER` (normalized to VPS UTC epoch ms from `Retry-After`, `X-RateLimit-Reset`, RFC 3339 `anthropic-ratelimit-*-reset`, `google.rpc.RetryInfo.retryDelay`, `00:00 UTC`, or midnight `America/Los_Angeles` PT), `updated_at INTEGER NOT NULL`.
- **`tasks` Sleep-Scope Isolation (`PRAGMA user_version = 2`):** Add nullable `sleep_scope_key TEXT` on `tasks` (storing e.g. `'kind:api_key'`, `'kind:cli_profile'`, or `'provider:<id>'`) with composite index `idx_tasks_sleep_scope ON tasks(status, sleep_scope_key, priority, created_at)`, and scope `daemon_meta` coalesced alert keys as `'quota_sleep_alert_active:' || sleepScopeKey`. This prevents mixed Slice `04` (`api_key`) and Slice `05` (`cli_profile`) exhaustion from causing priority ping-pong starvation or premature alert clearing.
- **Shared-Pool Cooldown Prevention:** When a `429` or `RPD` exhaustion hits a shared `quota_group_id`, the cooldown applies to the `group:<quota_group_id>` scope immediately, preventing fruitless rotation across sibling keys in the same exhausted GCP project or OpenRouter account.

---

## 2. 7-Class `TypedLlmError` Taxonomy & `v1.0.0` Bug Fixes

`v1.0.0` [`04c-router-council-and-quota.md`](../../../blueprints/v1.0.0/04c-router-council-and-quota.md) (`recordQuotaExhaustion`) places every error into transient `COOLDOWN`, while [`04a-boot-recovery-outbox-breakers.md`](../../../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md) line `437` (`reconcileBudgetTokens`) charges full worst-case `reservedTokens` whenever `actualTokens === null`, and `checkAndRecordLoopBreaker` (`04a:329`) trips `QUARANTINED_MANUAL` after `5` task wakes in `600_000 ms`.

### 2.1 7-Class `TypedLlmError` Taxonomy

| Error Class | Triggering Provider Signals | Account / Group State Mutation | Routing & Recovery Action |
|---|---|---|---|
| **`TRANSIENT_RATE_LIMIT`** | OpenAI `429 rate_limit_exceeded`, OpenRouter `openrouter_free_tier_per_minute`, Anthropic `429 rate_limit_error`, Gemini `429 RESOURCE_EXHAUSTED` w/ `RetryInfo` | `COOLDOWN` on `account_id` or `quota_group_id` until `vpsNowMs + (retryAfterMs ?? opaqueBackoff) + 5000` | Pre-first-byte failover to another ready group/provider; `SLEEPING_QUOTA` if none ready. |
| **`PROVIDER_OVERLOADED`** | Anthropic `529 overloaded_error`, `502`/`503`, OpenRouter `upstream_provider_shared_pool` | Short route-level cooldown on `(provider_id, model_id)`; do NOT penalize sibling keys on the same upstream | Cross-provider pre-first-byte failover (e.g., Anthropic -> OpenRouter/OpenAI) or jittered retry. |
| **`DAILY_QUOTA_EXHAUSTED`** | OpenRouter `openrouter_free_tier_daily` (`00:00 UTC`), Gemini RPD (`midnight America/Los_Angeles`) | `COOLDOWN` on `quota_group_id` until deterministic `nextResetUtcMs` | Immediate pre-first-byte failover to paid/local route; eliminate 5-minute polling spam. |
| **`BILLING_EXHAUSTED`** | OpenRouter `402`, OpenAI `429 insufficient_quota`, Anthropic `enforced_spend_limit_reached`, Mistral `0`-limit free tier `429` | **`DISABLED`** (`last_error_code = 'BILLING_EXHAUSTED'`) + 1 coalesced `CRITICAL` alert | Never auto-retry on same billing pool; pre-first-byte failover only to an independent funded pool. |
| **`AUTH_INVALID`** | `401` / `403` invalid, expired, or revoked credential | **`DISABLED`** (`last_error_code = 'AUTH_INVALID'`) + `CRITICAL` alert | Never retry; fail over only to a distinct credential. |
| **`SCHEMA_OR_CONTEXT_ERROR`** | `400 context_length_exceeded`, Gemini `INVALID_ARGUMENT`, schema mismatch | **Zero account cooldown** (payload fault, not quota fault) | Do not penalize `accounts`/`quota_windows`; retry once with non-destructive compaction or fail cleanly. |
| **`NETWORK_TRANSIENT`** | Pre-first-byte TCP reset, TLS handshake error, DNS timeout, stream stall before first semantic byte | Increment transient strike counter (`3` strikes -> short `60s` route cooldown) | Bounded retry / pre-first-byte failover. |

### 2.2 Critical Fixes for `04a:437`, `LoopBreaker` (`R5-9`), and Staggered Wakeup

1. **`reconcileBudgetTokens` Zero-Usage Fix (`04a:437`):** Distinguish `outcome: "aborted_pre_response"` (network error, `429`/`529`/`402`, or `AbortSignal` before any response tokens were generated -> `finalCharge = 0`, releasing `reserved_tokens` cleanly) from `"completed_unreported_usage"` (provider completed response with `null` usage -> `finalCharge = reservedTokens`).
2. **`LoopBreaker` 3-Scope Bypass for Deterministic Quota Rotation (`R5-9`):** Internal `QUOTA_ROTATE_NEXT_ACCOUNT` (`04c:313`) and `QUOTA_SINGLE_SLOT_WAKEUP` (`04c:345`) re-dispatches MUST bypass `checkAndRecordLoopBreaker` (`04a:328-375`) across all three scopes (`task`, `fingerprint`, and `global`), bounded instead by `MAX_LLM_TURNS_PER_TASK`, `quota_group_id` cooldowns, and `min_wake_interval_ms`. Reserving `LoopBreaker` strictly for external ingress and recovery wakes prevents `>5` quota rotations or wakeups inside `15` minutes from falsely quarantining healthy tasks via `LOOP_BREAKER_TASK` or `LOOP_BREAKER_FINGERPRINT` or bursting `global:daemon`.
3. **Scoped & Rate-Paced Single-Slot Wakeup:** `selectReadyAccount` (`04c:229`, using parenthesized SQL `WHERE provider = ? AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))`) and `wakeSingleSleepingTask` (`04c:328`) MUST filter by `provider` / `account_kind` (`v1.0.0` filters `provider = 'antigravity'`), and `RFC-0001` wakes MUST filter `tasks.sleep_scope_key` and track coalesced `daemon_meta` alerts per `'quota_sleep_alert_active:' || sleepScopeKey` while enforcing a jittered `min_wake_interval_ms` pacing window after `00:00 UTC` / midnight PT resets.

---

## 3. Consolidation with `hybrid-router.ts` & Deterministic Stage-0.5 Route Planner

### 3.1 Preserving Stage-0 & Semantic Tier Authority

- **Stage 0 (`04c/hybrid-router.ts`, `0` LLM tokens):** Remains intact (`/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`, Project Gatekeeper, `agents_registry.status`, `LoopBreaker`).
- **Tiers Remain Security/Budget Authorities:** `fast | medium | heavy` (`tasks.requested_tier`, `escalate_turn` `MAX_ESCALATIONS = 1`, `MAX_LLM_TURNS_PER_TASK = 4`, `FAST_LIAISON_ALLOWED_TOOLS`) continue to govern tool authorization and turn budgets.
- **Stage-0.5 Deterministic 3-Pass Route Planner (`0` LLM tokens):** Runs immediately before `LlmTransportPort.completeTurn()` to produce an ordered candidate list of `(endpoint_id, model_id, account_id, quota_group_id)`:

```text
TurnContext (tier, task_kind, tainted_context, sourceChannel, compiledTools, response_schema)
  |
  +--> Pass 1: Privacy & Taint Gate (Fail-Closed)
  |      Derive effectivePrivacyTier ("zdr_strict" | "standard" | "public_ok").
  |      If tainted_context || sourceChannel == "mcp" || private repo/memory -> "zdr_strict".
  |      Exclude :free and non-ZDR endpoints when privacyTier != "public_ok".
  |      On OpenRouter ("zdr_strict"): force provider { zdr: true, data_collection: "deny", allow_fallbacks: false }.
  |      0 candidates -> fail closed (PrivacyPolicyError; never downgrade to :free).
  |
  +--> Pass 2: Capability & Tool Lock Gate
  |      Require supportsToolCalls (if compiledTools.length > 0), supportsStructuredJson (if response_schema),
  |      minContextWindow >= estimatedPromptTokens + max_tokens, and frontier reasoning floor
  |      (ban :free / weak models from Conflict Council, Exception Auditor, and mutating turns).
  |
  +--> Pass 3: Deterministic Complexity Scoring & Cost/Quota Ranking
         complexityScore (0..100) = tierBase(fast=20, medium=55, heavy=85)
           + (audit_recovery || probe_anomaly || conflict_detected ? 20 : 0)
           + (escalation_count * 15) + toolComplexityBoost + promptSizeBoost.
         Rank eligible routes with ready quota_windows by priority -> cost_tier -> remaining headroom.
```

### 3.2 Strict Pre-First-Byte / Pre-Side-Effect Fallback Boundary

- **Invariant:** In-process failover across accounts or models inside `LlmTransportPort` is permitted **ONLY before the first semantic byte (`text_delta` / `tool_call_start`) is emitted to `TurnRunner` AND before any `outbox_effects` or mutating tool has executed in the current step.**
- **Prohibition on Mid-Stream Failover:** Once partial text or partial `tool_use` JSON deltas have been delivered or a mutating tool (`idempotency_key = "${exec_id}:${step}"`) has committed, automatic fallback is forbidden; errors surface cleanly to `TurnRunner` / `BootRecovery` state transitions.
- **OpenRouter `models[]` Guard:** Disable OpenRouter server-side `models: [...]` fallback (`allow_fallbacks: false`) whenever `tools.length > 0`, `response_schema !== undefined`, or `effectivePrivacyTier !== "public_ok"`, ensuring `narin`'s local schema normalizer, `BudgetBreaker`, and `quota_windows` maintain deterministic control.

### 3.3 Strict Separation: `LlmTransportPort` vs. `WorkerBridgePort` (`/bridge/ws`)

`LlmTransportPort` (Slice `04`) and `WorkerBridgePort` (Slice `05`) MUST remain strictly decoupled:
- **`LlmTransportPort`:** Stateless single-turn VPS HTTPS inference (`completeTurn`) governed by `BudgetBreaker`, `TurnSecurityContext`, `FAST_LIAISON_ALLOWED_TOOLS`, and `z.toJSONSchema()` tool contracts.
- **`WorkerBridgePort` / `WorkstationExecutorAdapter`:** Stateful multi-step coding execution on the Workstation (`coding_harness`) in isolated Git worktrees with 2-phase `DELIVERED`/`EXEC_STARTED` leases, `180s` heartbeats, `PAUSED_SLEEP` clock-jump protection, and `900s` `RECONCILING` recovery ([`02c-outbound-bridge-and-workstation.md`](../../../blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md)).
- **`RFC-0001` Multi-CLI Generalization:** Add `harness_id: "agy" | "claude_code" | "codex" | "gemini_cli"` and `model_hint` to `WorkerBridgePort` / `JOB_DISPATCH`, implemented via a `CliHarnessAdapter` registry inside `05/runner-client.ts` (`agy -p --output-format stream-json`, `claude -p --output-format stream-json`, `codex exec --json`, `gemini -p --output-format stream-json`) plus mandatory credential redaction on outbound `/bridge/ws` frames (scrubbing/bounding `QuotaExhaustedFrameSchema.error_code`, dynamically scrubbing active `envOverrides` token values from `AccountCredentialProvider`, and scrubbing line-buffered stdout/stderr before chunking `evidence_chunk_utf8` to prevent cross-chunk secret splits).

---

## 4. Safe Quota-Saving Mechanisms

1. **Stage-0 & Scheduled `0`-Token Probes:** Keep `hybrid-router.ts` commands and `croner` health/GC ticks at `0` LLM tokens (`ARCHITECTURE.md`).
2. **Prefix Prompt Caching Alignment:** Place invariant `Core Rules`, agent identity, and sorted compiled tool schemas at the start of `system_prompt` (moving volatile timestamps, turn counters, and task IDs to the tail of `user_prompt`), and emit Anthropic `cache_control: { type: "ephemeral" }` breakpoints on static prefix blocks.
3. **Capability-Aware Tool Schema Pruning:** Compile only authorized tools (`compileAuthorizedToolNames`) per turn so `fast` Liaison turns serialize only the `3` `FAST_LIAISON_ALLOWED_TOOLS` schemas instead of full `ToolPackPort` definitions.
4. **Non-Destructive Prompt-Window Compaction (Safe Alternative to `9router` RTK):**
   - **Never** mutate raw `/var/lib/narin/evidence/<exec_id>.log` files or raw `/memory/**/*.md` records on disk.
   - **Never** compact `Conflict Council` or `Exception Auditor` verification inputs (`task_kind === 'audit_recovery'` or `conflict_detected === 1`), preserving forensic fidelity.
   - **Boundary-Safe Inner Truncation:** When compacting oversized tool/diff outputs inside the ephemeral prompt buffer, truncate strictly *inside* `<untrusted_external_content source="..." tainted="true">...</untrusted_external_content>` (never slicing opening/closing delimiters) and append `[COMPACTED: omitted N lines; full evidence at /var/lib/narin/evidence/<exec_id>.log]`.

---

## 5. Versioning Split & `v1.0.0` Preparatory Refinements

Per [`ADR-0028`](../../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), `v1.0.0` retains full implementation readiness with **zero `01-database-schema.md` DDL changes** (`14` tables, `PRAGMA user_version = 1`), while authorizing strictly backward-compatible optional seams (applied when Slice `01`-`07` implementation or controlled additive readiness updates occur) and deferring all multi-provider routing/DDL to `RFC-0001+` (`v1.1.0` / `v1.2+`).

### 5.1 Minimal Additive `v1.0.0` Readiness Seams vs. Untouched `01-database-schema.md`

| Blueprint Target | Minimal Additive `v1.0.0` Seam | Compatibility Guarantee |
|---|---|---|
| [`01-database-schema.md`](../../../blueprints/v1.0.0/01-database-schema.md) | **UNTOUCHED (`0` DDL changes)** | Preserves `14` canonical tables, `0` triggers, and `PRAGMA user_version = 1` for `v1.0.0`. |
| [`02a-shared-ports.md`](../../../blueprints/v1.0.0/02a-shared-ports.md) | Optional `LlmCompletionRequest` fields (`messages?`, `model_hint?`, `endpoint_id?`, `privacy_tier?`, `tainted_context?`, `idempotency_key?`); `LlmCompletionResult.tool_calls[].call_id?` (non-empty synthesized fallback) and `LlmCompletionResult.tool_calls[].provider_meta?` (plus optional top-level `provider_meta?`, `provider_id?`, `model_id?`, `endpoint_id?`, `account_id?`, `latency_ms?`, `cost_microusd?`); optional `harness_id?`/`model_hint?` on `BridgeDispatchRequest`; optional `error_kind?: string` on `BridgeQuotaEvent`; optional `provider?: string` on `AccountCredentialProvider` methods. | Purely optional TS properties (`?:`); all `v1.0.0` callers and test mocks compile and run unchanged. |
| [`02c-outbound-bridge-and-workstation.md`](../../../blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md) | `supported_harnesses: z.array(z.string().min(1)).default(["agy"])` on `WorkerHelloFrameSchema`; `harness_id: z.string().min(1).default("agy")` + `model_hint?: string` on `JobDispatchFrameSchema`; `error_kind?: string` on `QuotaExhaustedFrameSchema` (`protocol_version: z.literal(1)`), mirroring `BridgeQuotaEvent.error_kind?` in `02a`. | Zod `.default(["agy"])` / `.default("agy")` / `.optional()` guarantees `v1.0.0` frames omitting these fields still pass `.safeParse()`, while `v1.0.0` `runner-client.ts` enforces `harness_id === "agy"`. |
| [`03b-runtime-config-schema.md`](../../../blueprints/v1.0.0/03b-runtime-config-schema.md) | Keep `tierHourlyTokenLimits` & `globalHourlyTokenLimit` unchanged; add optional `defaultEndpoint?`, `privacyPolicy?`, and `endpoints?` (env-var refs only + `superRefine` literal key rejection). | Existing `v1.0.0` `narin.yaml` validates identically with zero new required keys. |
| [`04a-boot-recovery-outbox-breakers.md`](../../../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md) (`:437`) | Update `reconcileBudgetTokens` to accept `outcome: "completed" \| "aborted_pre_response"` (default `"completed"`), charging `0` when `"aborted_pre_response"` and `actualTokens === null`. | Fixes pre-response error budget drain (`R5-8`) without changing `budget_buckets` schema. |
| [`04c-router-council-and-quota.md`](../../../blueprints/v1.0.0/04c-router-council-and-quota.md) | Scope `selectReadyAccount` (`04c:229`, parenthesized `WHERE provider = ? AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))`) & `wakeSingleSleepingTask` by `provider = 'antigravity'` (or optional `provider = "antigravity"` parameter). | Prevents `05/quota-pool.ts` from selecting future `api_key` rows (`R5-11`) while keeping `accounts` schema untouched. |
| [`04d-taint-and-prod-deploy.md`](../../../blueprints/v1.0.0/04d-taint-and-prod-deploy.md) | Forward `tainted_context` and derived `privacy_tier` into `LlmCompletionRequest` inside `TurnRunner`. | Propagates taint state across `LlmTransportPort` from `v1.0.0` Day 1 at `0 MB` cost. |

### 5.2 Deferred `RFC-0001` Scope (`v1.1.0` / `v1.2+`, `PRAGMA user_version = 2`)

All remaining multi-provider extensions remain cleanly deferred to `RFC-0001`:
1. `src/shared/ssrf.ts` shared `ADR-0017` egress guard (normalizing `::ffff:127.0.0.1`, rejecting `0.0.0.0/8` & `::`, blocking loopback hits on `cfg.http.port` including `0.0.0.0` wildcard listeners, and pinning resolved IPs via `node:http`/`node:https` `request({ lookup })` since Node 24 global `fetch()` lacks a custom `lookup`) + Slice `04` `providers/` HTTP/SSE/schema adapters (`openai`, `openrouter`, `anthropic`, `gemini`, `openai-compat`, with Gemini `$id`/`default`/`const`/`["T","null"]` normalization and OpenAI `strict: true` stripping `format`/`pattern`/`minLength`/`maxLength`/`minimum`/`maximum`/`default` while keeping local Zod `.safeParse()` authoritative) + `LocalChildRunner` env allowlist hardening.
2. `QuotaLedgerPort` (`src/shared/ports.ts`) + `PRAGMA user_version = 2` additive DDL (`tasks.sleep_scope_key` + `idx_tasks_sleep_scope`, scoped `daemon_meta` `'quota_sleep_alert_active:' || sleepScopeKey`, `accounts.account_kind`, `accounts.quota_group_id`, `accounts.secret_ref`, `quota_windows`, `executions.execution_kind` widening to `'remote_workstation'`, `outbox_effects.effect_kind` widening to `'workstation_dispatch'`, `cost_microusd`).
3. Stage-0.5 deterministic 3-pass Route Planner, 7-class `TypedLlmError` state machine, 3-scope `LoopBreaker` bypass for `QUOTA_ROTATE_NEXT_ACCOUNT` / `QUOTA_SINGLE_SLOT_WAKEUP`, pre-first-byte failover, prefix prompt caching, and non-destructive compaction.
4. `WorkstationExecutorAdapter` multi-CLI `CliHarnessAdapter` registry (`claude_code`, `codex`, `gemini_cli`, `agy`) + outbound `/bridge/ws` secret scrubbing (`QuotaExhaustedFrameSchema.error_code`, dynamic `envOverrides` token values, and line-buffered stdout/stderr scrubbed before `evidence_chunk_utf8` chunking).
5. Resolution of user-decision forks [`FORK-10` and `FORK-11`](../../DECISION_FORKS.md) prior to Sub-Phase 3/4 roadmap and blueprint expansion.
