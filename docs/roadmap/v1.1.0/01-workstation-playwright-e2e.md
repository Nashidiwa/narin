# `v1.1.0` Slice 01 — Workstation Playwright E2E Offload (`01-workstation-playwright-e2e`)

> **Provenance:** Sub-Phase 3 deferred `v1.1.0` vertical-slice roadmap for workstation browser E2E verification (`workstation.packs.playwright` / `workstation_e2e_v1_1_0`). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.4), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../catalogs/MCP_AND_SKILLS_CATALOG.md) (§2–§3), [`../../adr/ADR-0010-outbound-ws-workstation-bridge.md`](../../adr/ADR-0010-outbound-ws-workstation-bridge.md), and [`../../adr/ADR-0015-core-optional-toolpack-architecture.md`](../../adr/ADR-0015-core-optional-toolpack-architecture.md).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.4 Workstation Playwright E2E Offload), [`../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../catalogs/MCP_AND_SKILLS_CATALOG.md) (§2 `@playwright/mcp` & §3 `workstation_e2e_v1_1_0`), [`../../adr/ADR-0010-outbound-ws-workstation-bridge.md`](../../adr/ADR-0010-outbound-ws-workstation-bridge.md), and [`../../adr/ADR-0015-core-optional-toolpack-architecture.md`](../../adr/ADR-0015-core-optional-toolpack-architecture.md).
2. **`v1.0.0` Upstream Roadmap Slices (`01`–`07` ONLY):**
   - [`../v1.0.0/01-runtime-and-storage.md`](../v1.0.0/01-runtime-and-storage.md) through [`../v1.0.0/07-optional-packs-setup-ui.md`](../v1.0.0/07-optional-packs-setup-ui.md) (specifically `src/shared/ssrf.ts` from Slice `01`, `05/workstation.ts`, and `05/bridge-schemas.ts` — preserving the strict downward DAG with zero `05 -> 07` imports).
3. **Package, Memory & Isolation Invariants:**
   - Add `@playwright/mcp` (`Apache-2.0`) strictly to workstation runner optional dependencies (never installed or imported by the VPS `narin.service` bundle).
   - Maintain `0 MB` Chromium RSS on the `< 1 GB` VPS (`MemoryMax=256M`); target URLs MUST pass staging/allowlisted-origin validation before bridge dispatch.

---

## Deliverables

1. **SQLite & Storage Footprint:**
   - **0 new VPS SQLite tables** (executes inside workstation Git worktrees per `job_id`, returning bounded evidence summaries via `JOB_RESULT` capped at `<= 2 MB` VPS evidence storage).

2. **`v1.1.0` Workstation E2E Modules (`05/workstation.ts` & `src/app/runner.ts` extension):**
   - **`workstation.packs.playwright` (`OFF` by default):** Lazy-loaded workstation adapter over `WorkerBridgePort` (`/bridge/ws`) invoking `@playwright/mcp` strictly inside isolated per-`job_id` Git worktrees.
   - **Origin Allowlist & SSRF Guard:** Rejects IMDS (`169.254.169.254`), non-allowlisted RFC1918/loopback/CGNAT/ULA hosts, and non-`http(s):` URLs prior to workstation dispatch.
   - **`workstation_e2e_v1_1_0` Skill Contract:** Produces deterministic pass/fail assertions, truncated trace/screenshot summary pointers (`<= 2 MB` VPS evidence log), and `tainted_context = true` tagging on captured DOM output.

3. **Ordered Implementation Sub-Steps:**
   1. Extend `bridge-schemas.ts` (`Zod v4`) with `workstation.packs.playwright` job payload and bounded evidence summary schemas.
   2. Implement workstation `@playwright/mcp` adapter inside `runner-client.ts` / `workstation.ts` behind `workstation.packs.playwright` flag (`OFF` by default).
   3. Enforce origin allowlist validation and bounded `JOB_RESULT` evidence streaming (`<= 2 MB`) on the VPS bridge receiver.
   4. Add co-located workstation E2E mock tests and VPS zero-Chromium bundle assertions.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/05-mcp-hub-and-quota-pool/*.test.ts src/app/runner.test.ts`
   - CI `AGPL-3.0 §13` license gate pass (`@playwright/mcp` `Apache-2.0` allowlisted).
2. **Deterministic & Adversarial Test Assertions:**
   - **Zero VPS Chromium:** Assert `narin.service` / `daemon.ts` module graph never imports `@playwright/mcp` (`0 MB` VPS browser RSS).
   - **Origin Allowlist Guard:** Assert IMDS (`169.254.169.254`), `file://`, and non-allowlisted internal URLs fail pre-dispatch with `SecurityError`/`ValidationError`.
   - **Bounded Evidence & Worktree Isolation:** Assert oversized trace/screenshot payloads truncate cleanly at `<= 2 MB` and concurrent `job_id` runs remain isolated in separate worktrees.
