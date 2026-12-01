# `narin` Request for Comments (`RFC`) Hub

> **Scope & Governance:** Staging hub for **multi-slice `v1.1+` / `v2` architectural proposals** and cross-cutting protocol/schema evolutions (`ADR-0024`). Governed by [`../../AGENTS.md`](../../AGENTS.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md), [`../../TASK_BOARD.md`](../../TASK_BOARD.md), [`../research/README.md`](../research/README.md), [`../adr/README.md`](../adr/README.md), and [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md).

---

## 1. Naming, Scope Boundary & Size Cap

- **Filename Convention:** `docs/rfcs/RFC-XXXX-kebab-title.md` (4-digit zero-padded ID starting at `RFC-0001`).
- **Scope Boundary:** Reserved strictly for multi-slice `v1.1+` / `v2` proposals or cross-cutting wire/DDL/security changes. Single-slice `v1.0.0` implementation details stay in [`../roadmap/v1.0.0/README.md`](../roadmap/v1.0.0/README.md) and [`../blueprints/v1.0.0/README.md`](../blueprints/v1.0.0/README.md).
- **Single-Read Cap:** Every RFC MUST remain `<= 46,080` bytes (`45 KiB`).

---

## 2. Mandatory Lifecycle & Required Sections

- **Lifecycle States:** `Draft -> Red-Teamed -> Accepted [ADR-NNNN] / Rejected -> Archived`
- **Required Header Metadata:** `RFC ID`, `Status`, `Target Version`, `Linked ADRs/Forks` (linked to [`../research/DECISION_FORKS.md`](../research/DECISION_FORKS.md)).
- **Required Body Sections:**
  1. `Context & Problem`
  2. `Proposed Design`
  3. `Red-Team Stress Test` (explicitly auditing `< 1 GB RAM` cgroup RSS impact, `0BSD`/modern SPDX + `AGPL-3.0 §13` license compatibility, and SSRF/`tainted_context` blast radius)
  4. `Migration & Compatibility` (additive `PRAGMA user_version >= 2` / `blueprints/v1.1.0+` contract-intent impact only; zero speculative future pseudo-code)
  5. `Alternatives Considered`

---

## 3. Active & Archived RFC Registry

| RFC ID | Title | Target Version | Status | Linked ADR / Fork | File |
|---|---|---|---|---|---|
| `RFC-0001` | Multi-Provider LLM Router, Quota Ledger & Smart Routing Architecture | `v1.2.0` (`v1.0.0` seams) | `Accepted` | [`ADR-0025`](../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md)..[`ADR-0030`](../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md), [`FORK-10`–`FORK-11`](../research/DECISION_FORKS.md) | [`./RFC-0001-multi-provider-router-and-quota-architecture.md`](./RFC-0001-multi-provider-router-and-quota-architecture.md) |
| — | *Next available ID: `RFC-0002`* | — | — | — | — |
