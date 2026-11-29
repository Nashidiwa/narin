# `narin` `v1.1.0` Deferred Roadmap Hub

> **Scope & Planning Status:** Index for capabilities intentionally deferred beyond the `v1.0.0` baseline ([`../v1.0.0/01-runtime-and-storage.md`](../v1.0.0/01-runtime-and-storage.md) .. [`../v1.0.0/07-optional-packs-setup-ui.md`](../v1.0.0/07-optional-packs-setup-ui.md)) in accordance with [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), and [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md). Sequential `v1.1.0` slices: [`./01-workstation-playwright-e2e.md`](./01-workstation-playwright-e2e.md) and [`./02-interactive-web-liaison.md`](./02-interactive-web-liaison.md).

---

## Deferred `v1.1.0` Capabilities

1. **Workstation Playwright E2E Offload ([`01-workstation-playwright-e2e.md`](./01-workstation-playwright-e2e.md) — `workstation.packs.playwright` / `workstation_e2e_v1_1_0`):**
   - Offloads headless Chromium browser verification (`@playwright/mcp`, `Apache-2.0`) strictly to the developer workstation `runner-client` over `WorkerBridgePort` (`/bridge/ws`), preserving `0 MB` Chromium RSS on the `< 1 GB` VPS host (`AD-10`).
   - Full evaluation criteria, staging origin allowlisting, and trace summary constraints are documented in [`../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../catalogs/MCP_AND_SKILLS_CATALOG.md) §2–§3.
2. **Experimental DuckDuckGo `SearchProviderPort` Fallback ([`02-interactive-web-liaison.md`](./02-interactive-web-liaison.md)):**
   - Non-production development search adapter behind `SearchProviderPort` (`packs.web`), kept outside `v1.0.0` defaults (`Tavily` / `Exa` / `Brave` / remote `SearXNG`) due to upstream SERP scraping fragility and VPS IP rate-limit exposure ([`../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../catalogs/MCP_AND_SKILLS_CATALOG.md) §2).
3. **Interactive Web Liaison ([`02-interactive-web-liaison.md`](./02-interactive-web-liaison.md) — `FORK-9` Approved Option A, [`ADR-0023`](../../adr/ADR-0023-companion-dashboard-v1-scope.md)):**
   - Authenticated interactive approvals and web chat over reverse-proxy TLS (Caddy or Tailscale Serve + anti-CSRF tokens + strong session hashing) extending the `v1.0.0` static localhost/Tailscale read-only SSE micro-UI (`DashboardUiPort`).
