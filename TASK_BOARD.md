# `narin` — Milestone & Roadmap Index

> **Status & Provenance:** Authoritative high-level milestone index for the `narin` Sentinel Control Plane and Dual-Role MCP Hub. Derived from [`./AGENTS.md`](./AGENTS.md) (§3), [`./LICENSE`](./LICENSE), [`./ARCHITECTURE.md`](./ARCHITECTURE.md), [`./CONVENTIONS.md`](./CONVENTIONS.md), [`./docs/research/README.md`](./docs/research/README.md), [`./docs/research/rounds/r1-r2/README.md`](./docs/research/rounds/r1-r2/README.md), [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md), [`./docs/rfcs/README.md`](./docs/rfcs/README.md), [`./docs/adr/README.md`](./docs/adr/README.md), [`./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md`](./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md), [`./docs/roadmap/README.md`](./docs/roadmap/README.md), [`./docs/blueprints/README.md`](./docs/blueprints/README.md), [`./docs/catalogs/README.md`](./docs/catalogs/README.md), and [`./docs/ops/README.md`](./docs/ops/README.md). Granular slice specs live under `docs/roadmap/v1.0.0/`, `v1.1.0/`, and `v1.2.0/`.

---

## 1. Planning Phase & Governance Index

| Milestone / Domain | Scope | Authoritative Specs | Status |
|---|---|---|---|
| **M1** | Exploratory Research, Red-Team Critique & Decision Forks | [`./docs/research/README.md`](./docs/research/README.md), [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md), [`./docs/research/rounds/r1-r2/RESEARCH_NOTES.md`](./docs/research/rounds/r1-r2/RESEARCH_NOTES.md), [`./docs/research/rounds/r1-r2/r1-red-team-report.md`](./docs/research/rounds/r1-r2/r1-red-team-report.md), [`./docs/research/rounds/r1-r2/r2-red-team-report.md`](./docs/research/rounds/r1-r2/r2-red-team-report.md) | `COMPLETE` |
| **M2** | Target Architecture & Engineering Conventions | [`./ARCHITECTURE.md`](./ARCHITECTURE.md), [`./CONVENTIONS.md`](./CONVENTIONS.md) | `COMPLETE` |
| **M3** | Sequential `v1.0.0` & `v1.1.0` Roadmaps & Milestone Index | [`./TASK_BOARD.md`](./TASK_BOARD.md), [`./docs/roadmap/README.md`](./docs/roadmap/README.md), [`./docs/roadmap/v1.0.0/README.md`](./docs/roadmap/v1.0.0/README.md), [Slices `01`–`07` Index](#2-v100-implementation-milestone-index-slices-0107) | `COMPLETE` |
| **M4** | Versioned Interface Contracts, DDL & Recovery Blueprints | [`./docs/blueprints/README.md`](./docs/blueprints/README.md), [`./docs/blueprints/v1.0.0/README.md`](./docs/blueprints/v1.0.0/README.md), [`./docs/blueprints/v1.1.0/README.md`](./docs/blueprints/v1.1.0/README.md), [`./docs/blueprints/v1.2.0/README.md`](./docs/blueprints/v1.2.0/README.md) | `COMPLETE` |
| **ADRs** | Immutable Architecture Decision Records (`ADR-0001`–`ADR-0030`) | [`./docs/adr/README.md`](./docs/adr/README.md), [`./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md`](./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md) | `COMPLETE` |
| **Ecosystem Catalog** | Open-Source MCPs, LLM Providers/Harnesses & Skills (`AGPL-3.0 §13`) | [`./docs/catalogs/README.md`](./docs/catalogs/README.md), [`./docs/catalogs/MCP_AND_SKILLS_CATALOG.md`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md) | `COMPLETE` |
| **Prod Ops & Security** | 3-Tier OS Separation, `narin-ops`, IMDSv2/SSRF & GitHub Guardrails | [`./docs/ops/README.md`](./docs/ops/README.md), [`./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md) | `COMPLETE` |
| **RFCs & Docs Governance** | `v1.1+`/`v2` Proposal Lifecycle, Size Budgets & Split Triggers | [`./docs/rfcs/README.md`](./docs/rfcs/README.md), [`./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md`](./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md), [`./CONVENTIONS.md` §8](./CONVENTIONS.md#8-documentation-scalability-size-budgets--split-thresholds) | `COMPLETE` |

---

## 2. `v1.0.0` Implementation Milestone Index (Slices `01`–`07`)

Execution proceeds strictly sequentially along the acyclic downward DAG (`shared` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06` <- `07`) defined in [`./CONVENTIONS.md`](./CONVENTIONS.md) §3.2 and indexed in [`./docs/roadmap/v1.0.0/README.md`](./docs/roadmap/v1.0.0/README.md).

| Order / Slice | Roadmap Spec | Target Components | Owned SQLite Tables | Prerequisites (DAG) | Status |
|---|---|---|---|---|---|
| **01** | [`01-runtime-and-storage.md`](./docs/roadmap/v1.0.0/01-runtime-and-storage.md) | Package manifest, TypeScript configs, shared kernel (`9` modules w/ `ssrf.ts`), Slice `01` runtime & storage (`7` modules) | `projects`, `tasks`, `executions`, `accounts`, `daemon_meta` (plus `PRAGMA user_version` DDL for all `14` canonical tables) | `M1`–`M4` specs; Node `>= 24.0.0` | `COMPLETE` |
| **02** | [`02-guardrails-and-recovery.md`](./docs/roadmap/v1.0.0/02-guardrails-and-recovery.md) | Slice `02` guardrails, outbox & boot recovery (`7` modules) | `outbox_effects`, `loop_breaker_windows`, `budget_buckets` | Slice `01` | `COMPLETE` |
| **03** | [`03-governance-and-memory.md`](./docs/roadmap/v1.0.0/03-governance-and-memory.md) | Slice `03` governance, precedents & crash-safe memory (`7` modules) | `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts` | Slices `01`–`02` | `PLANNED` (`FORK-4` approved) |
| **04** | [`04-llm-gateway-and-council.md`](./docs/roadmap/v1.0.0/04-llm-gateway-and-council.md) | Slice `04` LLM gateway, hybrid router, `tainted_context` & council (`8` modules) | `council_debates` | Slices `01`–`03` | `PLANNED` |
| **05** | [`05-mcp-hub-and-quota-pool.md`](./docs/roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md) | Slice `05` MCP hub, bridge, quota pool & `workstation.ts` / `bridge-schemas.ts` parity (`8` modules) + workstation `runner` entrypoint | Operates on `accounts`, `tasks`, `executions`, `outbox_effects`, `daemon_meta` via `01`/`02` ports | Slices `01`–`04` | `PLANNED` (`FORK-1`, `FORK-2` approved) |
| **06** | [`06-channels-scheduler-hardening.md`](./docs/roadmap/v1.0.0/06-channels-scheduler-hardening.md) | Slice `06` channels, scheduler, 6-subcommand `ops-shim` & hardening (`6` modules), `daemon` & `cli` entrypoints, `narin.service` | `schedules` | Slices `01`–`05` | `PLANNED` (`FORK-3`, `FORK-5` approved) |
| **07** | [`07-optional-packs-setup-ui.md`](./docs/roadmap/v1.0.0/07-optional-packs-setup-ui.md) | Slice `07` optional `ToolPackPort` packs (`web`, `github`, `ops_deploy`), `DashboardUiPort`, `@clack/prompts` setup wizard (`7` modules) | Reuses `outbox_effects`, `executions`, `daemon_meta`, `schedules` (`0` new tables) | Slices `01`–`06` | `PLANNED` (`FORK-6`, `FORK-7`, `FORK-9` approved) |

> **Release-Lifecycle Compaction Rule ([`CONVENTIONS.md` §8](./CONVENTIONS.md#8-documentation-scalability-size-budgets--split-thresholds)):** Retain granular slice rows (`01`–`0N`) strictly for the currently active release (`v1.0.0`) plus next-release deferred stubs (`v1.1.0`). Upon release sign-off (`COMPLETE`), compact the completed release's multi-row slice table into a single summary row inside a `Completed Releases` table linking [`./docs/roadmap/README.md`](./docs/roadmap/README.md) (`docs/roadmap/<version>/README.md`) and [`./docs/blueprints/README.md`](./docs/blueprints/README.md) (`docs/blueprints/<version>/README.md`), keeping `TASK_BOARD.md <= 120` NE lines (`<= 15,360` B; `200` NE hard cap).

---

## 3. Deferred Milestone Indexes (`v1.1.0` & `v1.2.0` `RFC-0001`)

Capabilities deferred beyond `v1.0.0` are indexed in [`./docs/roadmap/v1.1.0/README.md`](./docs/roadmap/v1.1.0/README.md) & [`./docs/roadmap/v1.2.0/README.md`](./docs/roadmap/v1.2.0/README.md) (`docs/blueprints/v1.2.0/` remains `DRAFT / NON-BINDING` until `v1.0.0` + `v1.1.0` ship):

| Release / Slice | Roadmap Spec | Target Components | Storage Footprint | Prerequisites | Status |
|---|---|---|---|---|---|
| **`v1.1.0` / 01** | [`01-workstation-playwright-e2e.md`](./docs/roadmap/v1.1.0/01-workstation-playwright-e2e.md) | Workstation `@playwright/mcp` E2E (`workstation.packs.playwright`) | `0` VPS tables (`<= 2 MB` pointer) | `v1.0.0` (`01`–`07`) | `DEFERRED` (`v1.1.0`) |
| **`v1.1.0` / 02** | [`02-interactive-web-liaison.md`](./docs/roadmap/v1.1.0/02-interactive-web-liaison.md) | Interactive Web Liaison (TLS, anti-CSRF, chat & `/approve`) + dev search | Reuses `outbox_effects`/`tasks` | `v1.0.0`, `v1.1.0` `01` | `DEFERRED` (`FORK-9`) |
| **`v1.2.0` / 01** | [`01-quota-ledger-ssrf-and-migration.md`](./docs/roadmap/v1.2.0/01-quota-ledger-ssrf-and-migration.md) | Extend `v1.0.0` `ssrf.ts`, `QuotaLedgerPort`, `user_version = 2`, `llm.endpoints` | `quota_windows`, `sleep_scope_key` | `v1.0.0`, `v1.1.0` | `DEFERRED` (`RFC-0001`) |
| **`v1.2.0` / 02** | [`02-multi-provider-router-and-compaction.md`](./docs/roadmap/v1.2.0/02-multi-provider-router-and-compaction.md) | `04/providers/` (`schema-normalizer`, OpenRouter), `TypedLlmError`, Stage-0.5 | Uses `QuotaLedgerPort` (`0` new) | `v1.2.0` `01` | `DEFERRED` (`FORK-10`/`11`) |
| **`v1.2.0` / 03** | [`03-workstation-multi-cli-and-setup.md`](./docs/roadmap/v1.2.0/03-workstation-multi-cli-and-setup.md) | `CliHarnessAdapter` (`agy`/`claude_code`/`codex`/`gemini_cli`), scrubbing, UI | Uses `QuotaLedgerPort` (`0` new) | `v1.2.0` `01`–`02` | `DEFERRED` (`RFC-0001`) |

---

## 4. Approved Architectural Forks (`FORK-1`..`FORK-11`)

All Round 1–2 (`FORK-1`–`FORK-9`) and Round 5 (`FORK-10`–`FORK-11`) forks are resolved (`0` pending). Port interfaces in [`02a-shared-ports.md`](./docs/blueprints/v1.0.0/02a-shared-ports.md#2-srcsharedportsts-typescript-interfaces-fork-1fork-9--runtime-ports) §2 & [`RFC-0001`](./docs/rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) isolate each selection:

| Fork ID | Status | Topic | Approved Selection & ADR | Isolating Boundary (Shared Ports) | Affected Slice |
|---|---|---|---|---|---|
| **FORK-1** | `APPROVED` | VPS <-> Workstation NAT Traversal | **(A)** Outbound TLS WS / Pull-Queue Bridge (`/bridge/ws`, `15s` ping/pong, `session_epoch`, `5s`/`15s` lease) — `ADR-0010` | `WorkerBridgePort` | Slice `05` |
| **FORK-2** | `APPROVED` | Antigravity Local Trigger & Account Switching | **(A)** Headless `agy -p --output-format stream-json` + `permissions.allow` + Profile Switcher + Worktree Ledger (fallback **(C)**) — `ADR-0011` | `WorkstationExecutorAdapter`, `AccountCredentialProvider` | Slice `05` |
| **FORK-3** | `APPROVED` | `v1` Liaison Channel Scope | **(A)** CLI + Cache-Trimmed Discord (`oceanic.js` or `ws` + `discord-api-types`) + Minimal HTTP API — `ADR-0012` | `ChannelAdapterPort`, `ChannelAdapterRegistry` | Slice `06` |
| **FORK-4** | `APPROVED` | `Rolling Precedents` Write Governance (`principles.md`) | **(A)** Staged `proposed_precedents` in SQLite + Human `/approve` Gate — `ADR-0013` | `PrecedentGovernancePort` | Slice `03` (`04`, `06`) |
| **FORK-5** | `APPROVED (Conditional Trigger)` | Runtime Stack & Go Fallback Criterion | **(A)** Node.js 24 LTS + `Zod v4` + Bare-Metal `systemd` (`(B)` Go only if `<= 384 MB` VPS or Docker-on-512MB) — `ADR-0014` | Runtime-neutral `14` DDL tables, `z.toJSONSchema()`, `9` states | Global (`01`–`07`) |
| **FORK-6** | `APPROVED` | Production Promotion Gate Default (`packs.ops_deploy`) | **(A)** Autonomous Staging + Human `/approve deploy <id>` Prod Gate (optional per-app `auto_promote_patch: true`) — `ADR-0021` | `HostOpsShimPort`, `ToolPackPort` | Slices `06`–`07` |
| **FORK-7** | `APPROVED` | GitHub Automation Identity Model (`packs.github`) | **(A)** Dedicated GitHub App + Optional PAT Fallback + Opt-In Dedicated Bot User Account (`bot_account.enabled: false`, `R2-9` gates) — `ADR-0022` | `GitHubPort`, `ToolPackPort` | Slice `07` |
| **FORK-8** | `RESOLVED_AUTONOMOUSLY` | Default Web Search Provider (`packs.web`) | **Tavily + Exa Co-Defaults** (`Brave` + remote `SearXNG` selectable; self-hosted SearXNG rejected) — `AD-10` / `ADR-0015` | `SearchProviderPort` | Slice `07` |
| **FORK-9** | `APPROVED` | Companion Dashboard `v1.0.0` Scope (`ui.dashboard`) | **(A)** CLI Setup Wizard (`@clack/prompts`) + Static `<= 150 KB` EN/VI Guides & Read-Only SSE Micro-UI on `127.0.0.1`/Tailscale (`v1.0.0`), Interactive Web Liaison (`v1.1.0`) — `ADR-0023` | `DashboardUiPort`, `SetupWizard` | `v1.0.0` `07`, `v1.1.0` `02` |
| **FORK-10** | `APPROVED` | OpenRouter `:free` & Non-ZDR Policy | **(A)** Opt-In `public_ok`-Only (`allowFreeTier: false` default; banned from tainted/private/Council/Auditor/mutating turns) — `ADR-0029` | `LlmTransportPort` (`privacyPolicy`) | `v1.2.0` `01`–`02` |
| **FORK-11** | `APPROVED` | Upstream API Key Custody Model | **(A)** Direct Provider Keys in `0600` `.env` Primary + OpenRouter Credits for Overflow — `ADR-0030` | `LlmTransportPort`, `QuotaLedgerPort` | `v1.2.0` `01`–`02` |

---

## 5. Global `v1.0.0` Exit Gates & Release Readiness

`v1.0.0` is exit-ready only when every vertical slice `01`–`07` passes its deterministic test suite and all global repository gates below succeed:

1. **Typecheck & Production Build:** `tsc --noEmit` exits `0` and `tsc -p tsconfig.build.json` emits clean ESM JavaScript excluding co-located test files.
2. **Full Test Suite Under Production Memory Guard:** `node --max-old-space-size=128 --optimize-for-size --test` passes all co-located unit and integration test suites with exit code `0` (`--optimize-for-size` passed directly on the `node` CLI, never inside `NODE_OPTIONS`).
3. **Storage & State Machine Invariants:** `/var/lib/narin/state.db` contains strictly the `14` canonical tables (`0` new tables added by Slice `07`) versioned via `PRAGMA user_version` with zero FTS5 SQL triggers, enforces the `9` canonical task states (`WARN_DEGRADED` severity-only), and verifies the `512`-byte offset-`0` 3-line evidence header pipeline (`O_CREAT | O_RDWR | O_TRUNC`, zero `O_APPEND`).
4. **Memory & Isolation Ceiling:** Daemon steady-state RSS remains `~65–105 MB` and burst RSS stays `<= 185 MB` (`233 MB` worst-case w/ `ExecutionSlotLockPort` mutex < `MemoryMax=256M`, `0 MB` idle RSS for disabled Slice `07` modules).
5. **AGPL-3.0 §13 & Cleanliness:** CI license gate permits strictly `MIT`, `ISC`, `0BSD`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0` (excl. Exhibit B), `GPL-3.0-only`/`GPL-3.0-or-later`, `AGPL-3.0-only`/`AGPL-3.0-or-later`, and Public Domain (`discord.js` banned); `GET /source`, `/license`, `/about`, and MCP `sourceUrl` expose the Corresponding Source link; `git status --porcelain` shows zero untracked test or temporary artifacts.
