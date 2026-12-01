# Round 5 Research Dossier (`Sub-Phase 1`: Multi-Provider Router, Quota & Smart Routing)

> **Status:** `SUB-PHASE 1 COMPLETE` (Exploratory Research, Red-Team Critique & `RFC-0001` Proposal; stopped before Sub-Phases 2-4 per [`PLAYBOOK.md`](../../PLAYBOOK.md)). Up: [`../../README.md`](../../README.md) | Fork Ledger: [`../../DECISION_FORKS.md`](../../DECISION_FORKS.md) | RFC Hub: [`../../../rfcs/README.md`](../../../rfcs/README.md) | ADR Hub: [`../../../adr/README.md`](../../../adr/README.md).

---

## 1. Dossier Contents

| Artifact | Scope & Key Conclusions | Size Budget |
|---|---|---|
| [`./multi-provider-router-research.md`](./multi-provider-router-research.md) | Self-build vs. `9router`/`LiteLLM`/`OneAPI`/`CLIProxyAPI` vs. `OpenRouter`-only vs. Hybrid matrix; multi-provider HTTP/SSE/`z.toJSONSchema()`/CLI matrix; shared `src/shared/ssrf.ts` (`ADR-0017`) & env scrubbing; Decision Log (`D5-1`-`D5-8`) | `<= 46,080 B` |
| [`./quota-and-smart-routing-design.md`](./quota-and-smart-routing-design.md) | DAG-clean `QuotaLedgerPort` (`04` vs. `05`), `quota_windows` (`RPM`/`ITPM`/`OTPM`/`RPD_UTC`/`RPD_PT`), `quota_group_id`, 7-class `TypedLlmError`, `04a:437` & `LoopBreaker` fixes, Stage-0.5 3-pass Route Planner, pre-first-byte fallback, safe quota saving, `v1.0.0` vs. `RFC-0001` split | `<= 46,080 B` |
| [`./red-team-report.md`](./red-team-report.md) | Adversarial critique (`R5-1`-`R5-12`) across all 8 mandatory surfaces, empirical Node `v24.15.0` heap (`131.00 MB`) & SQLite `WAL`+`FULL` (`102.7x`) probe results, and `VETO-1`-`VETO-5` | `<= 40,960 B` |

---

## 2. Linked RFC, ADRs & Pending Decision Forks

| Artifact | Role in Round 5 Output |
|---|---|
| [`RFC-0001`](../../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) | Multi-slice `v1.1.0` / `v1.2+` proposal (`Status: Red-Teamed`) specifying in-process `LlmTransportPort` adapters, `QuotaLedgerPort`, `PRAGMA user_version = 2` DDL, Stage-0.5 routing, and `/bridge/ws` multi-CLI harnesses |
| [`ADR-0025`](../../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md) | Hybrid in-process `LlmTransportPort` router + Workstation `/bridge/ws` CLI isolation (rejects VPS router sidecars, vendor SDKs, and VPS consumer OAuth custody) |
| [`ADR-0026`](../../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md) | Provider-specific schema/stream normalization, 7-class `TypedLlmError`, pre-first-byte fallback invariant, shared `src/shared/ssrf.ts` (`maxRedirects: 0`), and `LocalChildRunner` env allowlist |
| [`ADR-0027`](../../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md) | Fail-closed `tainted_context` / `privacy_tier` routing (`zdr: true`, `data_collection: "deny"`), DAG-clean `QuotaLedgerPort`, zero-secret SQLite refs, and non-destructive compaction |
| [`ADR-0028`](../../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md) | Versioning split (`01-database-schema.md` `user_version = 1` untouched) and controlled minimal additive `v1.0.0` readiness seams (`02a`, `02c`, `03b`, `04a:437`, `04c`, `04d`) |
| [`DECISION_FORKS.md`](../../DECISION_FORKS.md) | Pending user forks **`FORK-10`** (`:free` / non-ZDR policy for `public_ok` vs. `internal` turns) and **`FORK-11`** (Direct `.env` API keys primary vs. OpenRouter BYOK primary) marked `BLOCKED_ON_USER` |
