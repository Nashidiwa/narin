# Blueprint v1.2.0 / 02 — Multi-Provider Normalizer, 7-Class Errors, Stage-0.5 & Compaction

> **Status:** `DRAFT / NON-BINDING (Contract-Intent Only — Deferred until v1.0.0 + v1.1.0 ship; detailed implementation code begins only when v1.2.0 opens)`
> **Provenance:** Draft contract intent for `v1.2.0` Slice [`02`](../../roadmap/v1.2.0/02-multi-provider-router-and-compaction.md) (`RFC-0001`). Governed by [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md`](../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md`](../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md`](../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), and [`../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md).

---

## 1. Non-Mutating Schema Normalizer & `<think>` Isolation (`04/providers/schema-normalizer.ts`)

- **Zero Source Mutation:** Compilers clone/transform `z.toJSONSchema()` outputs without mutating source schemas, recursing through `properties`, `items`, `anyOf`, `oneOf`, `allOf`, and `$defs`.
- **OpenAI `strict: true`:** Preserve `additionalProperties: false`, strip unsupported string/numeric constraints (`format`, `pattern`, `minLength`, `maxLength`, `minimum`, `maximum`, `default`), rewrite optional properties as nullable and include all property keys in `required` (constructing `out["required"]` after traversing keys so original `required` never overwrites it), and strip `null -> undefined` on non-nullable `.optional()` fields prior to authoritative local `Zod v4` `.safeParse()`.
- **Google Gemini Native (`generateContent`):** Inline non-cyclic `$defs`/`$ref`, strip `$schema`/`$id`/`default`/`additionalProperties`/`propertyNames`, convert `const: X` -> `enum: [X]`, collapse Zod v4 `{ anyOf: [T, { type: "null" }] }` and `type: [T, "null"]` -> `{ ...T, nullable: true }`, synthesize non-empty `call_${turn}_${idx}` when `call_id` is omitted, and preserve `thoughtSignature` in `provider_meta`.
- **OpenAI-Compat & `<think>`:** Strip `<think>...</think>` and outer Markdown JSON fences prior to `JSON.parse()` + `.safeParse()`.

---

## 2. 7-Class `LlmTransportError` Classifier (`04/providers/error-classifier.ts`)

- Imports `LlmTransportError` and `LlmTransportErrorKind` strictly via `src/shared/index.ts` (never deep-importing `shared/ports.ts`).
- Maps HTTP status + provider error codes into the 7 canonical classes:
  - `AUTH_INVALID` (`401`, plus non-WAF `403` auth/key errors -> `DISABLED` + alert; distinguish Cloudflare/WAF `403` into transient/overloaded);
  - `BILLING_EXHAUSTED` (`402`, `insufficient_quota`, `enforced_spend_limit_reached`, Anthropic `400` credit-balance exhaustion, Mistral `0`-limit -> `DISABLED` + alert);
  - `DAILY_QUOTA_EXHAUSTED` (`openrouter_free_tier_daily` / RPD exhaustion -> reset at `00:00 UTC` / midnight PT);
  - `TRANSIENT_RATE_LIMIT` (`429` -> `COOLDOWN` via `Retry-After` / `X-RateLimit-Reset` / `RetryInfo.retryDelay`);
  - `PROVIDER_OVERLOADED` (`529`, `502`, `503`, `upstream_provider_shared_pool`);
  - `SCHEMA_OR_CONTEXT_ERROR` (`400` schema/context, `INVALID_ARGUMENT`, `context_length_exceeded` -> zero account cooldown);
  - `NETWORK_TRANSIENT` (timeouts, TLS/socket resets).

---

## 3. Stage-0.5 3-Pass Route Planner, Pre-First-Byte Failover & Compaction

- **Pass 1 (Fail-Closed Privacy & Taint Gate):** Latch `effectivePrivacy = "zdr_strict"` whenever `tainted_context === true`, `sourceChannel === "mcp"`, or private repo / private `/memory/` context is read. Enforce `ADR-0029` (`FORK-10`): `:free` requires `allowFreeTier === true && effectivePrivacy === "public_ok"` and is banned from Auditor, Conflict Council, and mutating turns (permitted across non-mutating `public_ok` turns without artificially restricting by tier). Disqualify `!c.supportsZdr` when `effectivePrivacy === "zdr_strict"`; fail closed with `PrivacyPolicyError` if zero routes remain.
- **Pass 2 (Capability Lock) & Pass 3 (Ranking):** Filter by `supportsToolCalls`, `supportsStructuredJson`, and `minContextWindow >= estimatedPromptTokens + maxTokens`; rank direct `.env` keys ahead of OpenRouter credit overflow (`FORK-11`).
- **Pre-First-Byte Failover & OpenRouter Controls:** Failover across eligible endpoints occurs strictly while `firstSemanticByteEmitted === false` and zero `outbox_effects` were committed. On ALL non-`public_ok` turns (both `"zdr_strict"` and `"standard"` per `ADR-0027` / `ADR-0029`), OpenRouter payloads hard-set `provider: { zdr: true, data_collection: "deny", allow_fallbacks: false, require_parameters: true }` and omit `plugins`.
- **Non-Destructive Prompt Compaction:** Truncate strictly inner bodies inside `<untrusted_external_content>` tags (preserving delimiters and `/var/lib/narin/evidence/` pointer), and never compact Auditor or Conflict Council turns.
