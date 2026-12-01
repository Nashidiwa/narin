# ADR-0030: Direct `.env` Provider Keys Primary & OpenRouter Overflow Custody

> **Status:** `Accepted` *(User-Approved `FORK-11` Option A)*  
> **Date:** `2026-12-01`  
> **Source ID:** `FORK-11` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RFC-0001`](../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md), [`ADR-0025`](./ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`ADR-0026`](./ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`ADR-0027`](./ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`ADR-0029`](./ADR-0029-openrouter-free-tier-public-ok-policy.md), [`multi-provider-router-research.md`](../research/rounds/r5/multi-provider-router-research.md)

## Context
With an in-process multi-provider router (`ADR-0025`) running on the `< 1 GB RAM` VPS, upstream API keys can be held either directly on the VPS inside `0600` `/etc/narin/.env` (referenced by `secret_ref` env var names) with OpenRouter reserved for credit-backed aggregation/overflow, or centralized inside OpenRouter's Bring-Your-Own-Key (BYOK) cloud vault under a single `OPENROUTER_API_KEY`.

## Decision
Approve **`FORK-11` Option (A) — Direct Provider Keys in `0600` `.env` First + OpenRouter Credits for Overflow**:
1. **Direct Custody Primary:** Store direct provider credentials (Anthropic, OpenAI, Google Gemini, Groq, DeepSeek, or compatible endpoints) strictly in the VPS `0600` host environment file (`/etc/narin/.env`), referenced in `narin.yaml` and SQLite `accounts.secret_ref` exclusively by environment variable name.
2. **OpenRouter Aggregation & Overflow:** Use OpenRouter credits (`OPENROUTER_API_KEY` in `0600` `.env`) as a secondary/overflow multi-model route (and opt-in `public_ok` `:free` route per `ADR-0029`), avoiding OpenRouter's `~5%` BYOK platform fee above the free tier.
3. **Native Protocol & Header Fidelity:** Direct provider routes preserve native Anthropic `cache_control: { type: "ephemeral" }` prefix caching, direct Gemini `generateContent` `thoughtSignature` handling (`ADR-0026`), and direct provider rate-limit headers without third-party proxy translation.
4. **Zero-Secret Hygiene:** `NarinConfigSchema.superRefine` rejects literal key prefixes (`sk-`, `sk-ant-`, `sk-or-`, `AIza`, `gsk_`) in `narin.yaml`, `state.db` persists zero raw secrets (`ADR-0027`), and `LocalChildRunner` strips all `*API_KEY*`/`*TOKEN*`/`*SECRET*`/`*PAT*` env vars from child processes (`ADR-0026`).

## Rejected Alternatives
- **Option (B) OpenRouter BYOK Primary:** Consolidates configuration around a single `OPENROUTER_API_KEY`, but incurs a `~5%` BYOK fee beyond the monthly free tier, places all upstream keys in external cloud custody, and subjects provider-specific features to proxy translation.

## Consequences
- **Positive:** Eliminates `~5%` BYOK overhead, retains native Anthropic prefix caching and exact provider rate-limit headers, and keeps upstream keys isolated to host `0600` `.env` custody without introducing a single-vendor SPOF.
- **Negative / Constraints:** Operators must manage separate billing/env entries for each directly configured upstream provider alongside `OPENROUTER_API_KEY` when overflow is enabled.
