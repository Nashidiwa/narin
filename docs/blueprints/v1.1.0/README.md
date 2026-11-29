# Blueprints — `v1.1.0` Reserved Contracts

> **Status:** `Reserved / Pre-Draft`. Up: [`../README.md`](../README.md), [`../v1.0.0/README.md`](../v1.0.0/README.md), [`../../roadmap/v1.1.0/README.md`](../../roadmap/v1.1.0/README.md), [`../../rfcs/README.md`](../../rfcs/README.md).

---

## 1. Planned Additive Artifacts

1. **Workstation Playwright E2E Offload ([`../../roadmap/v1.1.0/01-workstation-playwright-e2e.md`](../../roadmap/v1.1.0/01-workstation-playwright-e2e.md)):**
   - Bridge frame & `ToolPackPort` extensions for `@playwright/mcp` (`Apache-2.0`) executed strictly on the workstation `runner-client` (`0 MB` VPS RSS).
2. **Interactive Web Liaison ([`../../roadmap/v1.1.0/02-interactive-web-liaison.md`](../../roadmap/v1.1.0/02-interactive-web-liaison.md)):**
   - Mutating HTTP, CSRF, and session contracts extending `DashboardUiPort` over reverse-proxy TLS / Tailscale Serve (`FORK-9` Option A, [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md)).
3. **Pass-2 Additive DDL (`PRAGMA user_version >= 2`):**
   - Strictly additive schema migrations placed in `v1.1.0/`; never modify frozen [`../v1.0.0/01-database-schema.md`](../v1.0.0/01-database-schema.md).
