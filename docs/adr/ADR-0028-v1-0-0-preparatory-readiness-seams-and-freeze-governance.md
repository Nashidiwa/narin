# ADR-0028: `v1.0.0` Preparatory Readiness Seams & Controlled Additive Freeze Governance

> **Status:** `Accepted` *(Round 5 Research -- Autonomous Engineering Decision)*  
> **Date:** `2026-11-30`  
> **Source ID:** `RFC-0001` ([`RFC-0001`](../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md))  
> **Related:** [`ADR-0024`](./ADR-0024-documentation-scalability-and-lifecycle.md), [`ADR-0025`](./ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`ADR-0026`](./ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`ADR-0027`](./ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`blueprints/README.md`](../blueprints/README.md), [`PLAYBOOK.md`](../research/PLAYBOOK.md), [`01-database-schema.md`](../blueprints/v1.0.0/01-database-schema.md), [`02a-shared-ports.md`](../blueprints/v1.0.0/02a-shared-ports.md), [`02c-outbound-bridge-and-workstation.md`](../blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md), [`03b-runtime-config-schema.md`](../blueprints/v1.0.0/03b-runtime-config-schema.md), [`04a-boot-recovery-outbox-breakers.md`](../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md), [`04c-router-council-and-quota.md`](../blueprints/v1.0.0/04c-router-council-and-quota.md), [`04d-taint-and-prod-deploy.md`](../blueprints/v1.0.0/04d-taint-and-prod-deploy.md)

## Context
Baseline `docs/blueprints/v1.0.0/` is marked `FROZEN BASELINE` (`ADR-0024`), yet Round 5 Red-Team verification uncovered five narrow `v1.0.0` wire/interface/accounting seams that either create immediate reliability bugs (`reconcileBudgetTokens` charging full `reservedTokens` on `null`-usage transport errors at `04a:437`; `selectReadyAccount` and `wakeSingleSleepingTask` lacking a `provider` filter at `04c:228,328`) or lock wire and TypeScript interfaces too rigidly (`LlmCompletionResult.tool_calls` omitting `call_id` and `provider_meta` at `02a:199`; `BridgeFrameSchema` omitting optional `supported_harnesses` / `harness_id` / `model_hint` while `02c:185` sets `additionalProperties: false` at `protocol_version: 1`). Conversely, pulling full multi-provider HTTP adapters, smart complexity routing, multi-CLI harnesses, or `PRAGMA user_version = 2` DDL into `v1.0.0` would destabilize Slices `01`-`07`.

## Decision
Establish a strict **versioning split between minimal backward-compatible `v1.0.0` readiness seams and deferred `RFC-0001` (`v1.1+` / `v1.2+`) scope**, coupled with a **controlled additive freeze-amendment rule**:

1. **`v1.0.0` Minimal Backward-Compatible Readiness Seams (Authorized Additive Deltas):**
   - **`01-database-schema.md` Remains Strictly Untouched:** Retain the exact `14`-table DDL and `PRAGMA user_version = 1` with **zero schema changes** in `v1.0.0`.
   - **`02a-shared-ports.md` (Optional Properties & Typed Errors):**
     - Add optional fields to `LlmCompletionRequest` (`messages?`, `model_hint?`, `endpoint_id?`, `privacy_tier?`, `tainted_context?`, `idempotency_key?`).
     - Extend `LlmCompletionResult.tool_calls[]` with optional `call_id?` (populated with a non-empty synthesized `call_${turn}_${idx}` fallback when upstream omits or returns `""`) and `provider_meta?: Record<string, unknown>`, add optional top-level `provider_meta?: Record<string, unknown>` plus optional result telemetry (`provider_id?`, `model_id?`, `endpoint_id?`, `account_id?`, `latency_ms?`, `cost_microusd?`), and define the typed `LlmTransportError` union (`ADR-0026`).
     - Add optional `harness_id?` and `model_hint?` to `BridgeDispatchRequest`, mirror optional `error_kind?: string` onto `BridgeQuotaEvent` (matching `02c` `QuotaExhaustedFrameSchema`), and add optional `provider?: string` to `AccountCredentialProvider.listProfiles(provider?)` / `prepareProfile(accountId, provider?)`.
   - **`02c-outbound-bridge-and-workstation.md` (Non-Locking Additive Bridge Fields):**
     - Add optional/defaulted fields (`supported_harnesses: z.array(z.string().min(1)).default(["agy"])` on `WorkerHelloFrameSchema`, `harness_id: z.string().min(1).default("agy")` and `model_hint: z.string().min(1).optional()` on `JobDispatchFrameSchema`, and `error_kind?: string` on `QuotaExhaustedFrameSchema`) without locking `protocol_version: 1` against future additive capability negotiation. In `v1.0.0`, `runner-client.ts` accepts `harness_id === "agy"` identically to today.
   - **`03b-runtime-config-schema.md` (Optional `llm` Extension & Literal Secret Guard):**
     - Keep `tierHourlyTokenLimits` and `globalHourlyTokenLimit` unchanged; add optional `defaultEndpoint?`, `privacyPolicy?`, and `endpoints?` under `NarinConfigSchema.llm` (`v1.0.0` `narin.yaml` validates unchanged) plus `superRefine` rejection of literal API key prefixes (`sk-`, `sk-ant-`, `sk-or-`, `AIza`, `gsk_`).
   - **`04a-boot-recovery-outbox-breakers.md` (`04a:437` Zero-Usage Error & `LoopBreaker` Bypass Alignment):**
     - Fix `reconcileBudgetTokens` to distinguish `"aborted_pre_response"` (`0` actual token charge, release `reserved_tokens`) from `"completed_unreported_usage"` (fallback charge `reservedTokens`) when `actualTokens === null`.
     - Align the internal dispatch exemption contract with `04c`: internal `QUOTA_ROTATE_NEXT_ACCOUNT` and `QUOTA_SINGLE_SLOT_WAKEUP` re-dispatches **bypass `checkAndRecordLoopBreaker` (`04a:328-375`) across all three scopes (`task`, `fingerprint`, `global`)**, reserving `LoopBreaker` strictly for external ingress/recovery wakes.
   - **`04c-router-council-and-quota.md` (Provider-Scoped Readiness & `LoopBreaker` Exemption):**
     - Add parenthesized `provider = 'antigravity'` filtering (`WHERE provider = 'antigravity' AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))` for `04c:229`, or optional `provider` parameter defaulting to `'antigravity'`) to `selectReadyAccount` (`04c:228-232`) and `wakeSingleSleepingTask` (`04c:328-330`) so `05/quota-pool.ts` never selects future `api_key` rows or wakes mismatched tasks.
     - Pair `recordQuotaExhaustion` (`04c:313`) / `wakeSingleSleepingTask` (`04c:345`) with `04a`'s 3-scope `checkAndRecordLoopBreaker` bypass so internal `QUOTA_ROTATE_NEXT_ACCOUNT` and `QUOTA_SINGLE_SLOT_WAKEUP` re-dispatches bypass `task`, `fingerprint`, and `global` windows, bounded instead by `MAX_LLM_TURNS_PER_TASK`, `quota_group_id` cooldowns, and `min_wake_interval_ms`.
   - **`04d-taint-and-prod-deploy.md` (Taint Propagation Hook):**
     - Pass `tainted_context: turnState.tainted_context` and `privacy_tier` when `TurnRunner` constructs `LlmCompletionRequest`.

2. **Explicitly Deferred `RFC-0001+` Scope (`v1.1+` / `v1.2+`):**
   - `PRAGMA user_version = 2` DDL (`quota_windows`, `accounts.account_kind`, `accounts.quota_group_id`, `accounts.secret_ref`, nullable `tasks.sleep_scope_key TEXT` indexed on `(status, sleep_scope_key, priority, created_at)` plus scoped `daemon_meta` keys `'quota_sleep_alert_active:' || sleepScopeKey`, widened `executions.execution_kind` / `outbox_effects.effect_kind`, `cost_microusd`) staged for `docs/blueprints/v1.1.0/`.
   - Multi-provider HTTP/SSE adapters (`providers/schema-normalizer.ts`, `openrouter`, `anthropic`, `gemini`, `openai-compat`) and `src/shared/ssrf.ts` multi-endpoint routing.
   - `QuotaLedgerPort` implementation, Stage-0.5 complexity scoring, and cross-provider pre-first-byte failover.
   - Workstation `CliHarnessAdapter` registry (`claude`, `codex`, `gemini` alongside `agy`).
   - Non-destructive prompt-window compaction and Anthropic `cache_control` prefix breakpoints.

3. **Controlled Additive Freeze Governance:**
   - During Round 5 Sub-Phase 1 (`PLAYBOOK.md`), `docs/blueprints/v1.0.0/` MUST remain completely untouched.
   - Once Round 5 Sub-Phase 1 closes and prior to Slice `01` implementation, this ADR authorizes a **single controlled additive readiness amendment pass** strictly scoped to the six `v1.0.0` blueprint refinements listed in §1 above (`02a`, `02c`, `03b`, `04a`, `04c`, `04d`), preserving `01-database-schema.md` (`user_version = 1`), keeping each file `<= 550` lines and `<= 28,672` bytes (`ADR-0024`), and citing `ADR-0028` in each file's provenance header. Any breaking or schema-changing evolution remains banned from `v1.0.0/` and enters `docs/blueprints/v1.1.0/`.

## Consequences
- **Positive:** Preserves `v1.0.0` Slice `01`-`07` implementation readiness with zero DDL changes, fixes the `04a:437` token-drain bug and `04c` provider-mismatch hazard before code is written, and guarantees forward-compatible `02a`/`02c`/`03b` seams for `RFC-0001`.
- **Negative / Constraints:** Requires one bounded pre-Slice-`01` additive amendment commit to six `v1.0.0` blueprint files (outside Sub-Phase 1) and defers multi-provider smart routing and `user_version = 2` quota tables to `v1.1+`/`v1.2+`.
