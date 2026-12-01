# ADR-0029: OpenRouter `:free` & Non-ZDR Endpoint `public_ok`-Only Policy

> **Status:** `Accepted` *(User-Approved `FORK-10` Option A)*  
> **Date:** `2026-12-01`  
> **Source ID:** `FORK-10` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RFC-0001`](../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md), [`ADR-0018`](./ADR-0018-tainted-context-and-pr-target-guard.md), [`ADR-0025`](./ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`ADR-0027`](./ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`ADR-0030`](./ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md), [`red-team-report.md`](../research/rounds/r5/red-team-report.md)

## Context
OpenRouter `:free` and non-Zero-Data-Retention (non-ZDR) endpoints can provide `$0` inference capacity (`50 RPD` base, or `1,000 RPD` with `>= $10` account credits), but upstream providers serving non-ZDR / `:free` routes may log or retain prompts for safety or model training. Under `narin`'s security model (`ADR-0018`, `ADR-0027`), unguarded fallback onto `:free` endpoints risks leaking `tainted_context` payloads, private repository snippets, `/memory/` records, or credentials.

## Decision
Approve **`FORK-10` Option (A) — Opt-In `public_ok`-Only (`allowFreeTier: false` Default)**:
1. **Default Disabled:** `NarinConfigSchema.llm.privacyPolicy.allowFreeTier` defaults to `false`. Unless explicitly enabled in `narin.yaml`, `:free` and non-ZDR endpoints are ineligible for all turns.
2. **Strict `public_ok` Quarantine Gate:** When `allowFreeTier: true`, `:free` and non-ZDR routes may serve **strictly** turns classified `effectivePrivacyTier === "public_ok"` (`tainted_context === false`, `sourceChannel !== "mcp"`, and zero private repository code, `/memory/`, or config/secret context).
3. **Critical-Role & Taint Ban:** `:free` and non-ZDR endpoints are permanently banned from `tainted_context === true` turns, private/`internal` repository turns, `Conflict Council`, `Exception Auditor`, and any mutating tool turn.
4. **Fail-Closed ZDR Enforcement:** On any non-`public_ok` turn routed through OpenRouter, `narin` enforces `provider: { zdr: true, data_collection: "deny", allow_fallbacks: false, require_parameters: true }` and bans server-side `plugins[]`; if zero eligible ZDR routes remain, the turn fails closed with `PrivacyPolicyError`.

## Rejected Alternatives
- **Option (B) Hard Ban on `:free` (`ZDR-Only`):** Simplest global policy, but forfeits `$0` capacity for explicitly non-confidential public summarization/scratch turns and fails if the ZDR pool is temporarily unavailable.
- **Option (C) Opt-In `:free` for Non-Secret Coding/Summary Turns:** Maximizes free-tier RPD usage, but exposes private repository context to upstream retention/training pipelines and weakens `ADR-0027` §1 isolation.

## Consequences
- **Positive:** Eliminates private repository, `/memory/`, and tainted-payload exfiltration onto `:free`/non-ZDR endpoints while preserving opt-in `$0` capacity for `public_ok` workloads.
- **Negative / Constraints:** Requires accurate project/turn `privacyTier` classification (`default: "zdr_strict"` or `"standard"`, never `"public_ok"` unless explicitly scoped) and offers zero cost reduction for private coding turns.
