# ADR-0023: Companion Dashboard `v1.0.0` Scope (`ui.dashboard`)

> **Status:** `Accepted` *(User-Approved `FORK-9` Option A)*  
> **Date:** `2026-11-29`  
> **Source ID:** `FORK-9` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`ADR-0019`](./ADR-0019-clack-setup-wizard-and-static-dashboard.md), [`ADR-0020`](./ADR-0020-scalable-docs-and-i18n-boundary.md), [`PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §6, [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#high-r2-8--unauthenticated-setup-bootstrap--exposed-companion-dashboard) §R2-8

## Context
Operators need clear bilingual EN/VI onboarding guides and live status observability without expanding the `< 1 GB RAM` VPS footprint (`MemoryMax=256M`), pulling in heavy SPA build toolchains (`10–40 MB` RSS), or exposing unauthenticated mutating web endpoints over `0.0.0.0` (`R2-8`).

## Decision
Adopt **Option (A): CLI Setup Wizard (`@clack/prompts`) + Static `<= 150 KB` EN/VI Guides & Read-Only SSE Micro-UI on `127.0.0.1`/Tailscale in `v1.0.0`**, deferring the authenticated Interactive Web Liaison (web approvals and chat over Caddy+TLS/Tailscale with anti-CSRF protection) to `v1.1.0` ([`02-interactive-web-liaison.md`](../roadmap/v1.1.0/02-interactive-web-liaison.md)) behind `DashboardUiPort`:
1. In `v1.0.0`, `narin init` / `narin setup` (`07/setup.ts`) runs ephemerally on the CLI and exits (`0 MB` daemon RSS).
2. When `ui.dashboard.enabled = true`, `DashboardUiPort` (`07/dashboard-ui.ts`) mounts strictly read-only static vanilla HTML/CSS/JS (`<= 150 KB`), `assets/dashboard/i18n/{en,vi}.json`, `guides/{en,vi}/`, and read-only SSE telemetry (`< 2 MB` active) onto Slice `06`'s `node:http` server bound to `127.0.0.1` (accessed via `ssh -L` or Tailscale Serve; plain `0.0.0.0` rejected).
3. All mutating approvals and liaison chat in `v1.0.0` remain consolidated in CLI, Discord, and authenticated `/api/commands` (`FORK-3`).

## Consequences
- **Positive:** Delivers EN/VI guides and live local status in `v1.0.0` at `0 MB` idle RSS (`< 2 MB` active SSE) without duplicating CSRF/session auth surfaces prematurely.
- **Negative / Constraints:** Browser-based interactive chat and `/approve` buttons are deferred to `v1.1.0` behind `DashboardUiPort`.
