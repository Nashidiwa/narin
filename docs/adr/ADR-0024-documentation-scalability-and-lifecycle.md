# ADR-0024: Documentation Scalability, Versioned Blueprints & RFC Lifecycle

> **Status:** `Accepted`  
> **Date:** `2026-11-29`  
> **Source ID:** `AD-16` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`ADR-0020`](./ADR-0020-scalable-docs-and-i18n-boundary.md), [`ARCHITECTURE.md`](../../ARCHITECTURE.md), [`CONVENTIONS.md`](../../CONVENTIONS.md), [`TASK_BOARD.md`](../../TASK_BOARD.md), [`docs/blueprints/README.md`](../blueprints/README.md), [`docs/research/README.md`](../research/README.md), [`docs/rfcs/README.md`](../rfcs/README.md), [`docs/catalogs/README.md`](../catalogs/README.md), [`docs/ops/README.md`](../ops/README.md), [`docs/roadmap/README.md`](../roadmap/README.md)

## Context
By the end of Round 2 (`51` files), four scalability bottlenecks emerged prior to `v1.0.0` implementation: (1) flat monolithic blueprints (`04-state-machines-recovery.md` at `66.2 KB` / `1,743` lines, `02-mcp-contracts.md` at `55.1 KB` / `1,274` lines) and `RED_TEAM_REPORT.md` (`49.4 KB`) exceeded the `46,080 B` (`45 KiB`) single-read context limit; (2) append-only `docs/research/` files mixed resolved Round 1–2 decisions with future proposals without an RFC staging process; (3) root `ARCHITECTURE.md` (`57.6 KB`) and `CONVENTIONS.md` (`39.5 KB`) absorbed per-slice and per-pack operational details without folder `README.md` hubs; and (4) `docs/catalogs/` and `docs/ops/` lacked deterministic category-split thresholds.

## Decision
Execute the **`T1-Surgical` documentation scalability refactor** immediately pre-`v1.0.0` code (extending [`ADR-0020`](./ADR-0020-scalable-docs-and-i18n-boundary.md)) and enforce five structural invariants:
1. **Single-Read File Ceiling:** Every `.md` file under `docs/` MUST remain `<= 46,080` bytes (`45 KiB`).
2. **Versioned, Slice-Aligned Blueprints (`docs/blueprints/`):** Partition blueprints into frozen `v1.0.0/` (`01-database-schema.md` kept atomic for single-pass DDL, plus `02a..02d`, `03a..03c`, `04a..04e`, each `<= 550` lines and `<= 28,672` bytes) and reserved `v1.1.0/`, routed through `docs/blueprints/README.md`'s Slice `01`–`07` Reading Matrix (`2–4` compact blueprints per slice).
3. **Frozen Round Archives & RFC Lifecycle (`docs/research/`, `docs/rfcs/`):** Freeze Round 1–2 exploration and split Red-Team dossiers (`< 40,960 B` each) under `docs/research/rounds/r1-r2/`, keep `docs/research/DECISION_FORKS.md` as the live resolution ledger, and stage multi-slice `v1.1+` / `v2` proposals in `docs/rfcs/RFC-XXXX-kebab-title.md` (`Draft -> Red-Teamed -> Accepted [ADR-NNNN] / Rejected -> Archived`).
4. **Thin Root Docs & BFS-Reachable Folder Hubs:** Bound root documents (`TASK_BOARD.md` `<= 120` NE lines / `200` hard cap, `ARCHITECTURE.md` `<= 32,768` B, `CONVENTIONS.md` `<= 28,672` B) and route discovery through per-folder `README.md` hubs (`<= 60–100` NE lines) covering `roadmap/`, `roadmap/v1.0.0/`, `roadmap/v1.1.0/`, `blueprints/`, `research/`, `rfcs/`, `catalogs/`, `ops/`, and `adr/`.
5. **Deterministic `catalogs/` & `ops/` Split Thresholds:** Keep `MCP_AND_SKILLS_CATALOG.md` (`16.3 KB`) and `PROD_VPS_AND_GITHUB_SECURITY.md` (`18.0 KB`) intact today; split into their locked `kebab-case.md` taxonomies only when deterministic line (`> 400` NE), byte (`> 28,672` B), candidate-count, cadence, runbook, or multi-cloud thresholds trip. Legacy `UPPER_SNAKE_CASE.md` filenames are grandfathered, while all newly created or split files use `kebab-case.md`.

## Consequences
- **Positive:** Eliminates multi-read truncation on every blueprint and dossier before Slice `01`–`07` implementation starts, enables conflict-free parallel slice editing with zero `src/` coupling, and prevents future root/research sprawl. Once each `v1.0.0` slice ships in `src/`, `src/` becomes the single source of truth for signatures and schemas, and deferred versions (`v1.2.0+`) retain contract-intent specs only (zero speculative future pseudo-code).
- **Negative / Constraints:** Requires `M2_R3` root-doc thinning and repository-wide cross-link rewiring, plus CI doc-budget and link/anchor integrity verification to enforce size budgets, hub reachability, and split-file invariants.
