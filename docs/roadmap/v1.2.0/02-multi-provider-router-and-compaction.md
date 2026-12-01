# `v1.2.0` Slice 02 — Multi-Provider Router, Stage-0.5 Planner & Compaction (`02-multi-provider-router-and-compaction`)

> **Provenance:** Sub-Phase 3 deferred `v1.2.0` vertical-slice roadmap for Slice `04` multi-provider LLM routing (`RFC-0001`). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md`](../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md`](../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md`](../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), and [`../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`RFC-0001`](../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) (§2.1–§2.4, §3 Red-Team controls) and [`./01-quota-ledger-ssrf-and-migration.md`](./01-quota-ledger-ssrf-and-migration.md).
2. **Upstream Code Dependencies:**
   - `v1.2.0` Slice `01` (`src/shared/ssrf.ts`, `QuotaLedgerPort`, `PRAGMA user_version = 2`, `NarinConfigSchema.llm`) and `v1.0.0` Slice `04` (`04-llm-gateway-and-council/`).
3. **Runtime, DAG & Memory Invariants:**
   - Executed under `node --max-old-space-size=128 --optimize-for-size` (`0` vendor LLM SDK packages; `0` VPS router sidecars).
   - Strict `04 -> 05` zero-import DAG preserved (`QuotaLedgerPort` injected from `daemon.ts`).

---

## Deliverables

1. **In-Process Multi-Provider Wire & Schema Layer (`src/slices/04-llm-gateway-and-council/providers/`):**
   - `schema-normalizer.ts`: Non-mutating JSON Schema compiler translating `z.toJSONSchema()` outputs per provider:
     - *Gemini Native (`generateContent` / `streamGenerateContent?alt=sse`):* Strip `$schema`, `$id`, `default`, `additionalProperties`, `propertyNames`, `$defs`, `$ref` (inline non-cyclic local refs); convert `const: X` -> `enum: [X]` and `type: [T, "null"]` -> `{ type: T, nullable: true }`; synthesize deterministic `call_${turn}_${idx}` when `call_id` is omitted or `""`; preserve `thoughtSignature` in `provider_meta`.
     - *OpenAI Chat/Responses (`strict: true`):* Preserve `additionalProperties: false`, strip unsupported string/numeric constraint keywords, map optional props to nullable + `required`.
     - *Anthropic Messages (`/v1/messages`):* Map `input_schema`, emit top-level `system` blocks with `cache_control: { type: "ephemeral" }`, parse named SSE events.
     - *OpenAI-Compat & OpenRouter:* Parameterized capability flags (`supportsStrictJsonSchema`, `supportsParallelToolCalls`, `stripThinkBlocks`, `stripMarkdownJsonFences`), stripping `<think>...</think>` strictly before JSON parsing; OpenRouter sets `HTTP-Referer` only from `NarinConfig.mcp.sourceUrl`, bans `plugins[]`, and stream-parses `/api/v1/models` retaining compact structs (`<= 256 KB` heap cap).
   - `error-classifier.ts`: Maps HTTP/SSE errors into the 7-class `TypedLlmError` union (`TRANSIENT_RATE_LIMIT`, `PROVIDER_OVERLOADED`, `DAILY_QUOTA_EXHAUSTED`, `BILLING_EXHAUSTED` -> `DISABLED`, `AUTH_INVALID` -> `DISABLED`, `SCHEMA_OR_CONTEXT_ERROR` -> `0` cooldown, `NETWORK_TRANSIENT`).
2. **Stage-0.5 Route Planner, Failover & Non-Destructive Compaction (`04-llm-gateway-and-council/`):**
   - `route-planner.ts`: Deterministic `0`-token 3-pass planner (Pass 1 fail-closed `tainted_context` / `privacyTier` ZDR + `FORK-10` `public_ok`-only `:free` gate; Pass 2 capability/tool/role floors banning `:free` from Council/Auditor/mutating turns; Pass 3 complexity scoring + `FORK-11` direct `.env` keys primary -> OpenRouter overflow ranking against `QuotaLedgerPort`).
   - `llm-client.ts` & `turn-runner.ts` updates: Strict **pre-first-byte / pre-`outbox_effects`** cross-account/model failover (`allow_fallbacks: false` on OpenRouter for tool/schema/non-`public_ok` turns); prefix-stable `system_prompt` ordering; and **non-destructive prompt-window compaction** truncating strictly inside `<untrusted_external_content>` tags (never mutating `/var/lib/narin/evidence/` or compacting Auditor/conflict turns).

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/04-llm-gateway-and-council/*.test.ts`
2. **Deterministic & Adversarial Test Assertions:**
   - **Schema & `<think>` Drift:** Assert Gemini compilation strips `$schema`/`additionalProperties` and preserves `thoughtSignature` + non-empty `call_id`; `<think>{"fake":1}</think>` never overrides real output JSON.
   - **7-Class Error & Pre-First-Byte Invariant:** `402`/`insufficient_quota`/`401` transition `accounts.status = 'DISABLED'`; `400` causes zero cooldown; mock stream error after emitting 1 semantic delta **forbids** automatic failover.
   - **Taint ZDR & `FORK-10` / `FORK-11` Routing:** `tainted_context = true` or `"internal"` repo prompt disqualifies `:free` and enforces `{ zdr: true, data_collection: "deny", allow_fallbacks: false }` (throwing `PrivacyPolicyError` if `0` ZDR routes); `"public_ok"` with `allowFreeTier: true` permits `:free`; direct `.env` endpoints outrank OpenRouter overflow; `400`-model stream parse adds `< 2 MB` steady heap.
   - **Non-Destructive Compaction:** Assert disk evidence file bytes remain unaltered and Auditor turns receive uncompacted inputs; compacted prompt preserves opening/closing `<untrusted_external_content>` delimiters.
