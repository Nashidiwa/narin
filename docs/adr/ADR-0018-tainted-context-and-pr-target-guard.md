# ADR-0018: `tainted_context` Runtime Guard & Fork `pull_request_target` Ban

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-13` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §4, [`MCP_AND_SKILLS_CATALOG.md`](../catalogs/MCP_AND_SKILLS_CATALOG.md) §3, [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#critical-r2-1--prompt-injection-to-production-rce-via-untrusted-web--github-payloads) §R2-1, [`§R2-6`](../research/rounds/r1-r2/r2-red-team-report.md#high-r2-6--ci-supply-chain-poisoning-via-pull_request_target)

## Context
Autonomous ingestion of web pages (`web_fetch`), GitHub Issues/PRs/comments, or `/memory/external/` logs exposes LLM turns to indirect prompt injection (`R2-1`), while `pull_request_target` workflows expose repository secrets and write tokens to untrusted forks (`R2-6`).

## Decision
Tag any turn ingesting external untrusted content with **`tainted_context = true`**, wrap inputs in `<untrusted_external_content>` structural delimiters, and **code-block** state-mutating tools (`ops_deploy.promote_prod`, `github.merge`, `propose_precedent`, config writes) during tainted turns unless cleared by an independent deterministic verification gate or human `/approve`. Ban autonomous agent triggers on fork `pull_request_target` workflows.

## Consequences
- **Positive:** Neutralizes prompt-injection-to-RCE and CI `Comment and Control` supply-chain attacks deterministically in runtime code.
- **Negative / Constraints:** Workflows combining external issue research and production actions must separate read/taint phases from verified execution phases.
