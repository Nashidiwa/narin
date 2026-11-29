# ADR-0019: Ephemeral `@clack/prompts` Setup Wizard & Static Localhost/Tailscale Micro-UI

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-14` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#9-setup-wizard-bilingual-envi-companion-dashboard--liaison-evaluation) §9, [`PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §6, [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#high-r2-8--unauthenticated-setup-bootstrap--exposed-companion-dashboard) §R2-8

## Context
Operator onboarding needs streamlined VPS setup and bilingual guide/status inspection without introducing a heavy React/Next frontend stack, `10–40 MB` SPA RSS, or unauthenticated `0.0.0.0` web bootstrap exposure (`R2-8`).

## Decision
Implement `narin init` / `narin setup` as an **ephemeral CLI wizard** using **`@clack/prompts`** (`MIT`, `~15–20 kB`) + `Zod v4` (`--non-interactive --config <file>`, `--lang en|vi`) that writes validated `narin.yaml`, `0600` `.env`, and `systemd`/`narin-ops` templates and exits (`0 MB` daemon RSS). When Companion Dashboard routes are enabled (`ui.dashboard.enabled`), serve **static vanilla HTML/CSS/JS (`<= 150 KB`) + read-only SSE** via the existing `node:http` server bound strictly to **`127.0.0.1`** (accessed via `ssh -L` or Tailscale Serve; plain `0.0.0.0` bind banned).

## Consequences
- **Positive:** Preserves `0 MB` idle UI RSS (`< 2 MB` active SSE), eliminates frontend bundler dependencies, and closes pre-auth web-wizard attack surfaces.
- **Negative / Constraints:** `v1.0.0` product scope is locked by User-Approved [`FORK-9`](../research/DECISION_FORKS.md) Option A ([`ADR-0023`](./ADR-0023-companion-dashboard-v1-scope.md)), deferring interactive web liaison mutations to `v1.1.0`.
