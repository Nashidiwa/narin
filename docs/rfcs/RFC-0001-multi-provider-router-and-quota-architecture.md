# RFC-0001: Multi-Provider LLM Router, Quota Ledger & Smart Routing Architecture

- **RFC ID:** `RFC-0001`
- **Status:** `Accepted [ADR-0025..ADR-0030]`
- **Target Version:** `v1.2.0` (`ADR-0028` readiness seams staged for `v1.0.0`)
- **Lifecycle:** `Draft -> Red-Teamed -> Accepted [ADR-NNNN] / Rejected -> Archived`
- **Linked ADRs/Forks:** [`ADR-0025`](../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`ADR-0026`](../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`ADR-0027`](../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`ADR-0028`](../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), [`ADR-0029`](../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), [`ADR-0030`](../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md), [`FORK-10` & `FORK-11`](../research/DECISION_FORKS.md) (`APPROVED`)
- **Research Dossier:** [`r5/README.md`](../research/rounds/r5/README.md) | [`multi-provider-router-research.md`](../research/rounds/r5/multi-provider-router-research.md) | [`quota-and-smart-routing-design.md`](../research/rounds/r5/quota-and-smart-routing-design.md) | [`red-team-report.md`](../research/rounds/r5/red-team-report.md)

---

## 1. Context & Problem

The `v1.0.0` baseline defines [`LlmTransportPort`](../blueprints/v1.0.0/02a-shared-ports.md) (`completeTurn`) and [`NarinConfigSchema.llm`](../blueprints/v1.0.0/03b-runtime-config-schema.md) solely in terms of three abstract tiers (`fast | medium | heavy`) and hourly token caps (`budget_buckets`), while [`accounts`](../blueprints/v1.0.0/01-database-schema.md) and [`quota-pool.ts`](../blueprints/v1.0.0/04c-router-council-and-quota.md) sit in Slice `05` (`05-mcp-hub-and-quota-pool`) tied to Workstation `agy -p --output-format stream-json` execution.

Extending `narin` to route across multiple direct LLM APIs (OpenAI, Anthropic, Google Gemini), `OpenRouter` (ZDR, paid, and opt-in `:free`), local/OpenAI-compatible endpoints (Ollama, Groq, Mistral, DeepSeek), and additional Workstation subscription CLIs (`claude`, `codex`, `gemini`) surfaces five structural gaps in the `v1.0.0` contracts:
1. **Tight `04` vs. `05` DAG Coupling:** Slice `04` (`04-llm-gateway-and-council`) cannot import Slice `05` (`05/quota-pool.ts`) under the acyclic downward DAG (`src/shared/` <- `01`..`07`), yet both VPS API routing (`04`) and Workstation CLI execution (`05`) require transactional quota custody in `state.db`.
2. **Protocol & Schema Drift:** `Zod v4` `z.toJSONSchema()` emits `$schema`, `$id`, `default`, `const`, `type: [T, "null"]`, constraint keywords, and `additionalProperties: false` while omitting `.optional()` keys from `required` -- required by OpenAI `strict: true` (minus unsupported string/numeric constraints) but rejected (`400 INVALID_ARGUMENT`) by Gemini `functionDeclarations`. `LlmCompletionResult.tool_calls` also omits `call_id?` and opaque `tool_calls[].provider_meta?` (`thoughtSignature`, plus optional top-level `provider_meta?`).
3. **Coarse Error & Shared-Quota Handling:** `recordQuotaExhaustion` (`04c:251`) puts all errors into transient `COOLDOWN` (causing infinite loops on `402` / `insufficient_quota` / `0`-limit Mistral routes), lacks `quota_group_id` for shared GCP-project or OpenRouter-account limits, collides with `LoopBreaker` (`04a:329`, falsely quarantining tasks after `5` rotations), and `reconcileBudgetTokens` (`04a:437`) charges worst-case `reservedTokens` on pre-response `null`-usage errors.
4. **Missing Taint/Privacy & SSRF Seams:** `LlmCompletionRequest` lacks `tainted_context` and `privacy_tier`, creating exfiltration risk onto `:free` / non-ZDR endpoints; `AD-12` SSRF checks live in Slice `07` (`packs.web`), leaving custom Slice `04` `baseUrl` targets unguarded.
5. **Hardcoded Workstation CLI Frame Schema:** `02c` `BridgeFrameSchema` sets `additionalProperties: false` without `harness_id` or `supported_harnesses` fields.

---

## 2. Proposed Design

### 2.1 Hybrid In-Process Router Topology (`ADR-0025`)

- **VPS LLM Inference (`LlmTransportPort` in Slice `04`):** Implement zero-dependency HTTPS/SSE provider adapters in `src/slices/04-llm-gateway-and-council/providers/` using Node 24 native `fetch`, `ReadableStream` line parsing, and `Zod v4` (adding `~0-2 MB` incremental RSS on the shared `128 MB` V8 heap, `0` new npm packages, `0` sidecar daemons).
- **Workstation Coding CLIs (`WorkerBridgePort` in Slice `05`):** Keep consumer subscription CLIs (`agy`, `claude_code`, `codex`, `gemini_cli`) strictly isolated on the Workstation over `/bridge/ws` (`WorkstationExecutorAdapter` + `CliHarnessAdapter` registry in `05/runner-client.ts`). Enforce outbound `/bridge/ws` scrubbing (`QuotaExhaustedFrameSchema.error_code` bounded/scrubbed, dynamic `envOverrides` token values scrubbed from `AccountCredentialProvider`, and line-buffered stdout/stderr scrubbed *before* chunking `evidence_chunk_utf8` to prevent cross-chunk secret splits) alongside `02a` `BridgeQuotaEvent.error_kind?` symmetry. Never proxy consumer OAuth tokens on the VPS and never route `LlmTransportPort` turns through Workstation coding CLIs.

### 2.2 Multi-Provider Protocol, Schema & SSRF Layer (`ADR-0026`)

- **Non-Mutating Schema Compiler (`providers/schema-normalizer.ts`):**
  - *OpenAI Chat Completions (`/v1/chat/completions`) & Responses (`/v1/responses`):* Preserve `additionalProperties: false`, rewrite `.optional()` properties as nullable + included in `required` when `strict: true` is active, strip unsupported string/numeric constraint keywords (`format`, `pattern`, `minLength`, `maxLength`, `minimum`, `maximum`, `default`) while keeping local Zod `.safeParse()` as the authoritative validator, and map `response_format.json_schema` vs. `text.format`.
  - *Anthropic Messages (`/v1/messages`):* Map `tools[].inputSchema` -> `tools[].input_schema`, emit top-level `system` block arrays with `cache_control: { type: "ephemeral" }`, and parse named SSE events (`content_block_start` / `input_json_delta` / `content_block_stop`).
  - *Google Gemini Native (`generateContent` / `streamGenerateContent?alt=sse`, preferred over `/v1beta/openai/`):* Map `systemInstruction` / `contents` / `functionDeclarations`, strip `$schema`, `$id`, `default`, `additionalProperties`, `propertyNames`, and `$defs`/`$ref` (inlining bounded local refs), convert `const: X` -> `enum: [X]` and `type: [T, "null"]` -> `{ type: T, nullable: true }`, synthesize non-empty deterministic `tool_calls[].call_id?` (`call_${turn}_${idx}`) when omitted or `""`, and preserve `thoughtSignature` in `tool_calls[].provider_meta?` (plus optional top-level `provider_meta?`).
  - *OpenAI-Compat Cloud & Local (Groq, Cerebras, Together, Mistral, DeepSeek, Ollama):* Parameterize capability flags (`supportsStrictJsonSchema`, `supportsParallelToolCalls`, `stripThinkBlocks`, `stripMarkdownJsonFences`). Strip `<think>...</think>` and fences strictly before `JSON.parse()` + `.safeParse()`.
  - *OpenRouter (`/api/v1/chat/completions`, `/responses`):* Attach `HTTP-Referer` (pinned to public `NarinConfig.mcp.sourceUrl` or omitted), `X-OpenRouter-Title`, and explicit `provider` routing controls (`zdr`, `data_collection`, `allow_fallbacks`, `require_parameters`, `only`, `ignore`, `sort`, `max_price`); hard-ban server-side `plugins[]`; stream-parse `/api/v1/models` retaining compact allowlisted structs (`<= 256 KB` heap cap).
- **Shared `AD-12` SSRF Guard (`src/shared/ssrf.ts`):** Extract `validateAndPinEgressUrl()` and `safeExternalFetch()` into `src/shared/` for both Slice `04` and Slice `07`. Require `baseUrl` values from static `narin.yaml` only, enforce `redirect: "manual"` (`maxRedirects: 0`), normalize IPv4-mapped IPv6 (`::ffff:127.0.0.1`), reject `0.0.0.0/8` & `::`, pin DNS-resolved IPs via `node:http`/`node:https` `request({ lookup })` (since Node 24 global `fetch()` lacks a custom `lookup`), and support explicit config-only `"loopback_allowlisted"` / `"private_lan_allowlisted"` policies for local Ollama/vLLM while unconditionally blocking `169.254.169.254/32`, `fe80::/10`, and any loopback IP hitting `narin`'s own listener (`cfg.http.port`, including wildcard `0.0.0.0`).
- **`LocalChildRunner` Env Scrubbing:** `02/child-runner.ts` passes a strict minimal env allowlist (`PATH`, `LANG`, `HOME=/nonexistent`) to `spawn(..., { shell: false })`, preventing repo scripts from reading `process.env` LLM keys. `NarinConfigSchema.superRefine` rejects literal key prefixes (`sk-`, `sk-ant-`, `sk-or-`, `AIza`, `gsk_`).

### 2.3 DAG-Clean `QuotaLedgerPort`, `quota_windows` & 7-Class Error Machine (`ADR-0026`, `ADR-0027`)

- **DAG-Clean Ownership:** Define `QuotaLedgerPort` in `src/shared/ports.ts` (backed by Slice `01`/`02` synchronous `BEGIN IMMEDIATE` repositories and injected in `src/app/daemon.ts`), separating Slice `04` (`account_kind = 'api_key'`) from Slice `05` (`account_kind = 'cli_profile'`) with zero `04 -> 05` imports.
- **`quota_windows` & `quota_group_id` (`PRAGMA user_version = 2`):** Track multi-horizon limits (`rpm`, `tpm`, `itpm`, `otpm`, `rpd_utc`, `rpd_pt`, `credits_microusd`) keyed by `(scope_key, window_kind)` (`group:<quota_group_id>` or `account:<account_id>`), executing **at most 1 pre-turn reservation and 1 post-turn commit** (never per-chunk).
- **7-Class `TypedLlmError`:** Classify `TRANSIENT_RATE_LIMIT` (`COOLDOWN` via `Retry-After` / `X-RateLimit-Reset` / `RetryInfo.retryDelay`), `PROVIDER_OVERLOADED` (`529` -> cross-provider failover), `DAILY_QUOTA_EXHAUSTED` (deterministic `00:00 UTC` / midnight PT reset), `BILLING_EXHAUSTED` (`402` / `insufficient_quota` / `enforced_spend_limit_reached` / Mistral `0`-limit -> **`DISABLED`** + alert), `AUTH_INVALID` (`401`/`403` -> **`DISABLED`** + alert), `SCHEMA_OR_CONTEXT_ERROR` (zero account cooldown), and `NETWORK_TRANSIENT`. Internal `QUOTA_ROTATE_NEXT_ACCOUNT` and `QUOTA_SINGLE_SLOT_WAKEUP` re-dispatches bypass `checkAndRecordLoopBreaker` (`04a:328-375`) across all three scopes (`task`, `fingerprint`, `global`), bounded instead by `MAX_LLM_TURNS_PER_TASK`, `quota_group_id` cooldowns, and `min_wake_interval_ms`; fix `04a:437` pre-response `0`-charge reconciliation; and pace `wakeSingleSleepingTask` (`LIMIT 1` + `tasks.sleep_scope_key` + `min_wake_interval_ms`).

### 2.4 Stage-0.5 Smart Route Planner, Pre-First-Byte Fallback & Safe Quota Saving (`ADR-0027`)

- **Stage-0.5 3-Pass Deterministic Route Planner (`0` tokens):** Preserves Stage-0 `hybrid-router.ts` and `fast | medium | heavy` security/turn authority (`FAST_LIAISON_ALLOWED_TOOLS`, `MAX_ESCALATIONS = 1`), executing:
  1. *Pass 1 (Privacy & Taint Gate):* Latches `effectivePrivacyTier` (`"zdr_strict"` whenever `tainted_context === true`, `sourceChannel === "mcp"`, or private repo/memory context), disqualifying `:free` / non-ZDR routes and forcing OpenRouter `{ zdr: true, data_collection: "deny", allow_fallbacks: false }` (fail-closed if `0` routes remain).
  2. *Pass 2 (Capability & Tool Lock):* Enforces `supportsToolCalls`, `supportsStructuredJson`, `minContextWindow`, and frontier reasoning floors (banning `:free`/weak models from Council, Auditor, and mutating turns).
  3. *Pass 3 (Complexity & Cost/Quota Ranking):* Computes deterministic `complexityScore` (`0..100`) and picks the highest-priority ready candidate with available `quota_windows` headroom.
- **Pre-First-Byte / Pre-`outbox_effects` Fallback Only:** Cross-account/model failover is allowed strictly before the first semantic SSE byte is emitted and before any mutating tool / `outbox_effects` record executes.
- **Safe Quota Saving:** Prefix-stable `system_prompt` + `cache_control: { type: "ephemeral" }`, capability-pruned tool schemas, and **non-destructive prompt-window compaction** (inner-only truncation inside `<untrusted_external_content>` tags; never mutating `/var/lib/narin/evidence/` or compacting Auditor/conflict turns).

---

## 3. Red-Team Stress Test

Summary of [`red-team-report.md`](../research/rounds/r5/red-team-report.md) (`R5-1`-`R5-12`, `VETO-1`-`VETO-5`):

- **`< 1 GB` RAM & V8 Heap (`R5-1`, `R5-11`):** Empirical Node `v24.15.0` probing under `--max-old-space-size=128 --optimize-for-size` measured `heap_size_limit = 131.00 MB`, `+3.89 MB` RSS inflation on a raw `0.60 MB` 400-model catalog, and `102.7x` write amplification (`23.62 ms` vs. `0.23 ms`) for `100` sequential `WAL`+`FULL` commits. **Controls:** Ban sidecars (`9router` `150-300 MB`, `LiteLLM` `500+ MB`) and vendor SDKs (`VETO-1`); discard raw `/api/v1/models` payloads keeping compact allowlisted structs (`<= 256 KB`); commit SQLite strictly once pre-turn and once post-turn.
- **`AGPL-3.0` Section 13 & License Allowlist (`R5-2`):** Rejected `LiteLLM` commercial `LITELLM_LICENSE`; `0` new runtime npm dependencies keep SPDX allowlist 100% clean; `HTTP-Referer` pins strictly to public `NarinConfig.mcp.sourceUrl`; any network-exposed endpoint preserves `/source`.
- **OAuth ToS, SSRF, `tainted_context` & Credential Blast Radius (`R5-3`-`R5-5`, `R5-10`, `R5-11`):**
  - Hard ban on VPS OAuth custody (`VETO-2`); scrub CLI credentials from `JOB_RESULT` on `/bridge/ws`; keep coding CLIs out of `LlmTransportPort`.
  - Fail-closed ZDR / `data_collection: "deny"` / `allow_fallbacks: false` on `tainted_context` or private contexts (`VETO-3`), banning OpenRouter server plugins.
  - Shared `src/shared/ssrf.ts` (`maxRedirects: 0`), config-only `baseUrl`, `LocalChildRunner` minimal env allowlist, and `NarinConfigSchema.superRefine` literal-key rejection (`VETO-5`).
- **Mid-Turn Fallback, `04a:437` & `LoopBreaker` Self-DoS (`R5-6`-`R5-9`):** Pre-first-byte-only fallback, `DISABLED` on `402`/`insufficient_quota`, `0`-charge pre-response fix in `04a:437`, `quota_group_id` cooldowns, and 3-scope `LoopBreaker` (`task`, `fingerprint`, `global`) bypass for `QUOTA_ROTATE_NEXT_ACCOUNT` / `QUOTA_SINGLE_SLOT_WAKEUP` (`VETO-4`).

---

## 4. Migration & Compatibility

Per [`ADR-0028`](../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), `v1.0.0` vs. `RFC-0001` cleanly separates additive readiness seams from deferred schema/router expansion:

1. **`v1.0.0` Baseline (`PRAGMA user_version = 1`, [`01-database-schema.md`](../blueprints/v1.0.0/01-database-schema.md) Untouched):**
   - Zero DDL changes (`14` canonical tables, `0` triggers).
   - Minimal backward-compatible readiness seams authorized for pre-Slice-01/Sub-Phase-4 alignment: optional telemetry/taint fields on `LlmCompletionRequest`/`LlmCompletionResult` (`tool_calls[].call_id?`, `tool_calls[].provider_meta?`, plus optional top-level `provider_meta?`), `BridgeDispatchRequest`, and `BridgeQuotaEvent.error_kind?` (`02a`); `.default("agy")` `supported_harnesses`/`harness_id` and `error_kind?` fields on `BridgeFrameSchema` (`02c`); optional `endpoints`/`privacyPolicy` keys on `NarinConfigSchema.llm` (`03b`); `outcome: "aborted_pre_response"` `0`-charge handling in `reconcileBudgetTokens` (`04a:437`); parenthesized `WHERE provider = 'antigravity' AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))` filter in `selectReadyAccount` (`04c:229`) and `provider` scoping in `wakeSingleSleepingTask` (`04c:328`); and taint propagation in `TurnRunner` (`04d`).
2. **`RFC-0001` Migration (`PRAGMA user_version = 2` in `docs/blueprints/v1.1.0/`):**
   - Additive DDL in Slice `01` `migrations.ts`: add nullable `sleep_scope_key TEXT` on `tasks` (storing e.g. `'kind:api_key'`, `'kind:cli_profile'`, or `'provider:<id>'`) with composite index `idx_tasks_sleep_scope ON tasks(status, sleep_scope_key, priority, created_at)`, and scope `daemon_meta` coalesced sleep alert keys per sleep scope (`'quota_sleep_alert_active:' || sleepScopeKey`) so mixed Slice `04` (`api_key`) and Slice `05` (`cli_profile`) exhaustion never causes priority ping-pong starvation or premature alert clearing; add `account_kind`, `quota_group_id`, `secret_ref`, `tier_scope` to `accounts`; create `quota_windows`; widen `executions.execution_kind` (`'remote_workstation'`), `outbox_effects.effect_kind` (`'workstation_dispatch'`), and add `cost_microusd`.
   - Backfill existing `accounts` rows to `account_kind = 'cli_profile'`, `quota_group_id = account_id`, preserving 100% compatibility with `v1.0.0` `state.db` files.
   - User-decision forks [`FORK-10` and `FORK-11`](../research/DECISION_FORKS.md) are resolved (`ADR-0029` Option A: `public_ok`-only `:free`, `ADR-0030` Option A: direct `.env` keys primary + OpenRouter overflow), with sequential execution decomposed into [`docs/roadmap/v1.2.0/`](../roadmap/v1.2.0/README.md).

---

## 5. Alternatives Considered

1. **Deploy `9router` (`MIT`) as Local Sidecar on VPS:** Rejected (`ADR-0025`). Consumes `~150-300 MB` RSS (breaching `MemoryMax=256M`), proxies consumer OAuth tokens (ToS ban + VPS isolation breach), splits SQLite/`db.json` custody, and applies lossy RTK truncation that risks slicing `<untrusted_external_content>` boundaries.
2. **Deploy `LiteLLM` (`MIT` + `LITELLM_LICENSE`) or `OneAPI` / `CLIProxyAPI` (`MIT`, Go):** Rejected (`ADR-0025`). `LiteLLM` requires `~500+ MB` RAM and a commercial enterprise license; `OneAPI` and `CLIProxyAPI` violate `AD-10` zero-sidecar custody, and `CLIProxyAPI` triggers consumer OAuth bans.
3. **Pure `OpenRouter`-Only Transport:** Rejected (`ADR-0025`). Creates single-vendor outage coupling (`402` negative balance blocks `:free`), imposes a `~5%` BYOK fee above free tier, centralizes upstream API keys in cloud custody, and cannot reach local Ollama/vLLM or direct Anthropic prefix caching.
4. **Bundle Official Vendor SDKs (`openai`, `@anthropic-ai/sdk`, `@google/genai`):** Rejected (`ADR-0025`). Adds `~10-25 MB` heap/SBOM footprint inside the `131.00 MB` V8 ceiling and embeds inconsistent SDK retry loops that conflict with `BudgetBreaker`, `AbortSignal`, and `src/shared/ssrf.ts`.
5. **Expose Workstation CLIs Behind `LlmTransportPort`:** Rejected (`ADR-0025`). Coding CLIs execute implicit filesystem/shell loops that bypass `FAST_LIAISON_ALLOWED_TOOLS`, `tainted_context`, and `response_schema`.
