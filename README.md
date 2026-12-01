# narin — Sentinel Control Plane & Dual-Role MCP Hub

> **License:** GNU Affero General Public License v3.0 ([AGPL-3.0](./LICENSE)) | **Phase:** `v1.0.0` Planning Complete (Pre-Code Baseline; `src/` and `package.json` begin in Slice `01`)

`narin` is a 24/7 lightweight AI Control Plane and Dual-Role MCP Hub built for resource-constrained bare-metal VPS hosts (`< 1 GB RAM`, `systemd` `MemoryHigh=200M`, `MemoryMax=256M`), offloading heavy coding and browser execution to an authenticated workstation `runner-client` over an outbound TLS WebSocket bridge (`/bridge/ws`).

---

## 1. Core `v1.0.0` Architecture & AGPL-3.0 §13 Compliance

- **Runtime & Storage:** Single-process **Node.js 24 LTS** (`>= 24.0.0`, native TypeScript ESM, `--max-old-space-size=128 --optimize-for-size`), built-in **`node:sqlite`** (`DatabaseSync`, `WAL`, `synchronous=FULL`, `14` canonical tables, zero FTS5 SQL triggers), **`Zod v4`** (`zod/v4`, `.safeParse()`, `z.toJSONSchema()`), and built-in **`node:test`**. Steady-state RSS targets `~45–65 MB` (core) / `~65–105 MB` (with Discord + inbound `/mcp` + bridge).
- **Acyclic Vertical-Slice DAG:** Seven strictly ordered slices (`src/shared/` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06` <- `07`, with `9` modules in `src/shared/` including `ssrf.ts`) wired through thin entrypoints (`src/app/{daemon,cli,runner}.ts`).
- **Core vs. Optional `ToolPackPort`:** Persistent `stdio` MCP sidecars are banned on the VPS. Optional capabilities (`packs.web`, `packs.github`, `packs.ops_deploy`, `ui.dashboard`) lazy-load in-process via `await import(...)` (`0 MB` idle RSS when disabled).
- **Companion Setup & Micro-UI:** Ephemeral `@clack/prompts` CLI wizard (`narin init` / `narin setup`, `0 MB` daemon RSS) plus optional `<= 150 KB` static vanilla HTML/CSS/JS read-only SSE micro-UI bound strictly to `127.0.0.1` / Tailscale Serve, with EN/VI guides isolated under `guides/{en,vi}/` and `assets/*/i18n/{en,vi}.json`.
- **Security & Blast-Radius Controls:** 3-tier OS privilege separation (`narin`, 6-command `narin-ops.socket` daemon, `app-<name>`), OCI IMDSv2-only + `nftables` egress SSRF blocking + `src/shared/ssrf.ts` IP pinning, monotonic `tasks.tainted_context` quarantine, `operator_admin` auth separation, and human `/approve` gates for `Rolling Precedents`, production deployment promotion, and external GitHub PRs.
- **GNU AGPL-3.0 §13 Remote Network Compliance:** Remote users receive Corresponding Source links via `GET /source` (`Link: <url>; rel="source"` on `/api/*` and `/mcp`), MCP `sourceUrl`, and `/about` in Discord/CLI adapters. CI enforces an explicit dependency license allowlist (`MIT`, `ISC`, `0BSD`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0` excluding Exhibit B, `GPL-3.0-only`/`GPL-3.0-or-later`, `AGPL-3.0-only`/`AGPL-3.0-or-later`, Public Domain).

---

## 2. Live Specifications vs. Frozen Historical Archives

| Document / Hub | Status | Purpose & Mutability Rule |
|---|---|---|
| [`./AGENTS.md`](./AGENTS.md) | `LIVE GOVERNANCE` | Phase-aware engineering governance, skill precedence, autonomous proposals, and fork protocol |
| [`./ARCHITECTURE.md`](./ARCHITECTURE.md) | `LIVE SPEC` | Target topology, 9-state task machine, recovery gate, data flows, and security boundaries |
| [`./CONVENTIONS.md`](./CONVENTIONS.md) | `LIVE SPEC` | Node 24/TS/ESM, `Zod v4`, slice DAG, SQLite/I/O, testing, doc budgets, and skill precedence |
| [`./TASK_BOARD.md`](./TASK_BOARD.md) | `LIVE INDEX` | Active `v1.0.0` slice index (`01`–`07`), `v1.1.0`/`v1.2.0` stubs, resolved forks, and exit gates |
| [`./docs/roadmap/README.md`](./docs/roadmap/README.md) | `LIVE ROADMAP` | Versioned execution roadmaps ([`v1.0.0/`](./docs/roadmap/v1.0.0/README.md) active; [`v1.1.0/`](./docs/roadmap/v1.1.0/README.md) & [`v1.2.0/`](./docs/roadmap/v1.2.0/README.md) deferred) |
| [`./docs/adr/README.md`](./docs/adr/README.md) | `IMMUTABLE REGISTRY` | Accepted Architecture Decision Records (`ADR-0001`–`ADR-0030`; new ADRs start at `ADR-0031`) |
| [`./docs/catalogs/README.md`](./docs/catalogs/README.md) | `LIVE CATALOG` | Ecosystem MCP, search provider, and skill evaluations ([`MCP_AND_SKILLS_CATALOG.md`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md)) |
| [`./docs/ops/README.md`](./docs/ops/README.md) | `LIVE RUNBOOK` | Prod VPS hardening, `narin-ops`, SSRF, and GitHub guards ([`PROD_VPS_AND_GITHUB_SECURITY.md`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md)) |
| [`./docs/rfcs/README.md`](./docs/rfcs/README.md) | `LIVE STAGING` | Multi-slice `v1.1+` / `v2` proposal lifecycle (`RFC-0001+`) before ADR/roadmap decomposition |
| [`./docs/research/README.md`](./docs/research/README.md) | `LIVE RESEARCH HUB` | Entry point for exploratory research governance, RFC routing, and frozen round archives |
| [`./docs/research/PLAYBOOK.md`](./docs/research/PLAYBOOK.md) | `LIVE PLAYBOOK` | Reusable 4-sub-phase `/teamwork` research & Red-Team workflow for `v1.2+` / `v2` rounds |
| [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) | `LIVE LEDGER` | Compact 1-line index of resolved `AD-1`–`AD-16` / `FORK-1`–`FORK-11` and pending `FORK-12+` slots |
| [`./docs/blueprints/README.md`](./docs/blueprints/README.md) | `FROZEN v1.0.0` | `v1.0.0/` audited contracts, reserved `v1.1.0/`, and `DRAFT` contract-intent `v1.2.0/` |
| [`./docs/research/rounds/r1-r2/README.md`](./docs/research/rounds/r1-r2/README.md) | `FROZEN ARCHIVE` | Historical Round 1–2 & [`r5`](./docs/research/rounds/r5/README.md) research & Red-Team dossiers — read-only provenance |

---

## 3. Reading Paths by Intent

1. **System Overview (5 min):** [`./README.md`](./README.md) -> [`./ARCHITECTURE.md`](./ARCHITECTURE.md) -> [`./docs/adr/README.md`](./docs/adr/README.md)
2. **Implementing `v1.0.0` Slice-by-Slice:** [`./TASK_BOARD.md`](./TASK_BOARD.md) -> [`./CONVENTIONS.md`](./CONVENTIONS.md) -> [`./docs/roadmap/v1.0.0/README.md`](./docs/roadmap/v1.0.0/README.md) -> [`./docs/blueprints/README.md`](./docs/blueprints/README.md) *(use §2 Reading Matrix to load only `2–4` compact blueprints per slice)*
3. **Opening a `v1.2+` or `v2` Proposal:** [`./docs/rfcs/README.md`](./docs/rfcs/README.md) -> [`./docs/research/README.md`](./docs/research/README.md) -> [`./docs/research/PLAYBOOK.md`](./docs/research/PLAYBOOK.md) -> [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md)

---

## 4. Dev-Time Agent Skills vs. Project Precedence

Six upstream workstation skills are vendored unmodified under `.agents/skills/` strictly as **dev-time coding and verification aids** (never deployed to the VPS runtime or `dist/`):
- **`anthropics/skills` (`Apache-2.0`):** `frontend-design`, `mcp-builder`, `skill-creator`
- **`obra/superpowers`:** `systematic-debugging`, `test-driven-development`, `verification-before-completion`

**Strict Precedence Rule:** All architectural invariants and technology standards in [`./CONVENTIONS.md`](./CONVENTIONS.md) and [`./ARCHITECTURE.md`](./ARCHITECTURE.md) **ALWAYS override** conflicting defaults inside `.agents/skills/`:
- **Runtime & Transport:** Node.js 24 LTS + `node:http` + `node:sqlite` + zero-sidecar `ToolPackPort` override Python/FastMCP, `express`, `tsx`, and `stdio` sidecars in `mcp-builder`.
- **TypeScript & Validation:** `es2024`, `nodenext`, `erasableSyntaxOnly`, `rewriteRelativeImportExtensions`, and `zod/v4` `.safeParse()` override `ES2022`, `Node16`, and `.parse()`.
- **Companion UI:** Static `<= 150 KB` vanilla HTML/CSS/JS + read-only SSE on `127.0.0.1` + `i18n/{en,vi}.json` override React, Tailwind, Vite, or external CDNs in `frontend-design`.
- **Testing:** Built-in `node:test` + `node:assert/strict` + `src/shared/ports.ts` DI override Jest/Vitest `expect`, `vi.mock`, and `npm test` in `test-driven-development` and `systematic-debugging`.
