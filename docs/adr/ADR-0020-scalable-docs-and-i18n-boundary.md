# ADR-0020: Scalable `docs/` Hierarchy & Isolated `guides/{en,vi}/` Boundary

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-15` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`AGENTS.md`](../../AGENTS.md) §1, [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#10-long-term-documentation-scalability-architecture) §9–§10

## Context
Round 1 documentation placed architecture decisions inline inside a `40.9 KB` `ARCHITECTURE.md` and lacked dedicated homes for MCP/skill catalogs, production security runbooks, multi-version roadmaps, and bilingual EN/VI operator guides—risking pure-English lint conflicts (`AGENTS.md` §1) and `TASK_BOARD.md` bloat.

## Decision
Adopt a scalable documentation hierarchy separating `docs/research/`, `docs/adr/` (immutable ADRs), `docs/catalogs/`, `docs/ops/`, `docs/roadmap/`, and `docs/blueprints/`, while keeping all technical specifications, root docs, code, and comments in **100% pure technical English**. Isolate bilingual EN/VI end-user guides and dashboard localization dictionaries strictly under **`guides/{en,vi}/`** and **`assets/dashboard/i18n/{en,vi}.json`**.

## Consequences
- **Positive:** Enables clean long-term growth across `v1.0.0`, `v1.1.0`, and `v2` without breaking pure-English CI governance or `TASK_BOARD.md` indexing limits.
- **Negative / Constraints:** Adding `guides/vi/` in implementation requires explicit localization-path exemptions in verification lint rules and top-level links from `TASK_BOARD.md` / `ARCHITECTURE.md` in `M2_R2`/`M3_R2`.
