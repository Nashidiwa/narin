# `v1.1.0` Slice 02 — Interactive Web Liaison & Dev Search Fallback (`02-interactive-web-liaison`)

> **Provenance:** Sub-Phase 3 deferred `v1.1.0` vertical-slice roadmap for authenticated Interactive Web Liaison (`FORK-9` Approved Option A) and optional DuckDuckGo `SearchProviderPort` development adapter. Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../ops/PROD_VPS_AND_GITHUB_SECURITY.md) (§6), [`../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../catalogs/MCP_AND_SKILLS_CATALOG.md) (§2), [`../../adr/ADR-0019-clack-setup-wizard-and-static-dashboard.md`](../../adr/ADR-0019-clack-setup-wizard-and-static-dashboard.md), [`../../adr/ADR-0020-scalable-docs-and-i18n-boundary.md`](../../adr/ADR-0020-scalable-docs-and-i18n-boundary.md), and [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§6.1 EN/VI Boundary), [`../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../ops/PROD_VPS_AND_GITHUB_SECURITY.md) (§6), [`../../adr/ADR-0019-clack-setup-wizard-and-static-dashboard.md`](../../adr/ADR-0019-clack-setup-wizard-and-static-dashboard.md), [`../../adr/ADR-0020-scalable-docs-and-i18n-boundary.md`](../../adr/ADR-0020-scalable-docs-and-i18n-boundary.md), and [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md).
2. **`v1.0.0` & `v1.1.0` Upstream Roadmap Slices:**
   - `v1.0.0` Slices [`01`](../v1.0.0/01-runtime-and-storage.md) through [`07`](../v1.0.0/07-optional-packs-setup-ui.md) (extending `07/dashboard-ui.ts`, `07/web-pack.ts`, and `06/http-api.ts`).
   - `v1.1.0` Slice [`01-workstation-playwright-e2e.md`](./01-workstation-playwright-e2e.md).
3. **Security, Memory & Localization Invariants:**
   - Maintain `MemoryHigh=200M` / `MemoryMax=256M` headroom (`0 MB` idle when `ui.dashboard.enabled = false`).
   - Preserve `NarinConfigSchema.http.superRefine` ban on plain unencrypted `0.0.0.0`; interactive remote access requires reverse-proxy TLS (Caddy or Tailscale Serve).
   - Keep all `src/**` and `docs/**` 100% pure technical English; place interactive UI translation strings strictly inside `assets/dashboard/i18n/{en,vi}.json`.

---

## Deliverables

1. **SQLite Footprint:**
   - Reuses `outbox_effects`, `tasks`, and `proposed_precedents` through Slices `01`–`04` ports (`0` new production-required tables).

2. **Interactive Web Liaison & Dev Adapter Deliverables:**
   - **Authenticated Session & Anti-CSRF Layer (`07/dashboard-ui.ts` extension):**
     - Password hashing via `node:crypto` `scrypt` (or `Argon2`) with timing-safe verification and `HttpOnly`, `SameSite=Strict`, `Secure` session cookies.
     - Mandatory anti-CSRF token validation on every mutating route (`POST /api/commands`, `/approve precedent <id>`, `/approve deploy <id>`, `/approve github_external_pr <id>`).
     - Strict `Content-Security-Policy` headers and `AGPL-3.0 §13` `/source` footer link.
   - **Web Chat (`ChannelAdapterPort` parity):**
     - Bridges authenticated Web Liaison prompts into `04/HybridRouter` with identical `FAST_LIAISON_ALLOWED_TOOLS` read-only locking and `tainted_context` enforcement as Discord/CLI.
   - **Bilingual EN/VI Dictionary Updates:**
     - Extends `assets/dashboard/i18n/{en,vi}.json` with interactive chat, approval confirmation, and session status keys without embedding non-English literals in `src/**`.
   - **Optional Experimental DuckDuckGo Dev Adapter (`07/web-pack.ts`):**
     - Non-production `SearchProviderPort` (`MIT`, explicitly disabled when `NODE_ENV=production`) for local developer experiments without API keys.

3. **Ordered Implementation Sub-Steps:**
   1. Implement session auth (`scrypt` + `timingSafeEqual`) and anti-CSRF middleware on `DashboardUiPort` mutating routes.
   2. Wire `ChannelAdapterPort` web chat and `/approve` actions to `06/http-api.ts` and `04/HybridRouter` while keeping `v1.0.0` read-only mode toggleable.
   3. Update `assets/dashboard/i18n/{en,vi}.json` and static UI script within `< 200 KB` asset budget.
   4. Add optional non-production DuckDuckGo `SearchProviderPort` dev adapter guarded against prod activation.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/07-optional-packs-setup-ui/*.test.ts`
2. **Deterministic & Adversarial Security Assertions:**
   - **Auth & CSRF Enforcement:** Unauthenticated or CSRF-missing mutating requests (`POST /api/commands`, approvals) return HTTP `401`/`403` cleanly.
   - **Plain `0.0.0.0` Rejection:** Startup config validation rejects `0.0.0.0` without TLS; valid Caddy/Tailscale reverse-proxy config passes with `MemoryMax=256M` RSS headroom preserved.
   - **Dev-Only DuckDuckGo Guard & i18n Boundary:** DuckDuckGo adapter throws `ValidationError` if enabled in production config; zero Vietnamese characters or strings appear inside `src/**` or `docs/**`.
