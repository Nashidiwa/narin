# ADR-0005: Hybrid Deterministic Router, `fast` Tool Lock & Circuit Breakers

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-5` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#domain-4-runaway-llm-loops-token-amplification--veto-deadlocks) §RT-4.1–§RT-4.2, [`03a-frontmatter-and-governance.md`](../blueprints/v1.0.0/03a-frontmatter-and-governance.md), [`04a-boot-recovery-outbox-breakers.md`](../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#3-hierarchical-loop-breaker--pre-call-budget-breaker-02-guardrails-and-recovery) §3, [`04c-router-council-and-quota.md`](../blueprints/v1.0.0/04c-router-council-and-quota.md#1-hybrid-router-escalate_turn-conflict-council--exception-auditor) §1

## Context
An always-on 3-seat LLM council creates `5–9x` token amplification on routine messages, cross-turn `escalate_turn` flags risk infinite loops, `fast` classification mistakes risk state mutation, and flaky cron probes can freeze operations via un-scoped Vetoes.

## Decision
Implement a **Hybrid Deterministic Router + Single-Turn LLM + Exception-Only Auditor** (0-token routing for `/status`, `/run`, `/approve`, `/quota`, Project Gatekeeper, and health probes). Enforce `FAST_LIAISON_ALLOWED_TOOLS` (`["search_memory", "get_status", "propose_dispatch", "escalate_turn"]`) in code, deterministic 3-line evidence verification before `COMPLETED` plus 10% random Auditor sampling (pre-`COMPLETED`), persistent per-`task_id` `escalation_count` (`max_escalations = 1`, tunable `max_llm_turns_per_task` default `8`), conflict-only 2-round JSON-diff council debate, scoped `VETO_BLOCKING` vs. `WARN_DEGRADED`, hierarchical `(source_channel, dedup_fingerprint, project_id)` + `task_id` Loop Breakers, and pre-call worst-case token Budget reservations.

## Consequences
- **Positive:** Prevents token-amplification storms, cross-turn escalation loops, fabricated completions, and false-positive operational freezes.
- **Negative / Constraints:** Multi-turn autonomous exploration is bounded by `maxLlmTurnsPerTask` (`default 8`) without explicit re-dispatch.
