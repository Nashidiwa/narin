# `narin` — Milestone & Roadmap Index

> **Status & Provenance:** Authoritative high-level milestone index for the `narin` Sentinel Control Plane and Dual-Role MCP Hub. Derived from [`./AGENTS.md`](./AGENTS.md) (§3.3), [`./CONCEPT.md`](./CONCEPT.md), [`./LICENSE`](./LICENSE), [`./ARCHITECTURE.md`](./ARCHITECTURE.md), [`./CONVENTIONS.md`](./CONVENTIONS.md), [`./docs/research/RESEARCH_NOTES.md`](./docs/research/RESEARCH_NOTES.md), [`./docs/research/RED_TEAM_REPORT.md`](./docs/research/RED_TEAM_REPORT.md), and [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md). Per [`./AGENTS.md`](./AGENTS.md) §3.3, granular task specifications reside strictly inside the vertical-slice roadmap files under `docs/roadmap/v1/`.

---

## 1. Planning Phase Milestones (`M1`–`M4` Index)

| Milestone | Sub-Phase Scope | Authoritative Deliverables | Status |
|---|---|---|---|
| **M1** | Exploratory Research, Red-Team Critique & Decision Forks | [`./docs/research/RESEARCH_NOTES.md`](./docs/research/RESEARCH_NOTES.md), [`./docs/research/RED_TEAM_REPORT.md`](./docs/research/RED_TEAM_REPORT.md), [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) | `COMPLETE` |
| **M2** | Target Architecture & Engineering Conventions | [`./ARCHITECTURE.md`](./ARCHITECTURE.md), [`./CONVENTIONS.md`](./CONVENTIONS.md) | `COMPLETE` |
| **M3** | Sequential `v1` Roadmap & Milestone Index | [`./TASK_BOARD.md`](./TASK_BOARD.md), [Slices `01`–`06` Roadmap Index](#2-v1-implementation-milestone-index-slices-0106) | `COMPLETE` |
| **M4** | Interface Contracts, DDL & Recovery Blueprints | [`01-database-schema.md`](./docs/blueprints/01-database-schema.md), [`02-mcp-contracts.md`](./docs/blueprints/02-mcp-contracts.md), [`03-config-and-frontmatter.md`](./docs/blueprints/03-config-and-frontmatter.md), [`04-state-machines-recovery.md`](./docs/blueprints/04-state-machines-recovery.md) | `COMPLETE` |

---

## 2. `v1` Implementation Milestone Index (Slices `01`–`06`)

Execution proceeds strictly sequentially along the acyclic downward DAG (`shared` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06`) defined in [`./CONVENTIONS.md`](./CONVENTIONS.md) §3.2.

| Order / Slice | Roadmap Spec | Target Components | Owned SQLite Tables | Prerequisites (DAG) | Status |
|---|---|---|---|---|---|
| **01** | [`01-runtime-and-storage.md`](./docs/roadmap/v1/01-runtime-and-storage.md) | `package.json`, `tsconfig.json`, `tsconfig.build.json`, shared kernel (`8` modules), Slice `01` runtime & storage (`7` modules) | `projects`, `tasks`, `executions`, `accounts`, `daemon_meta` (plus `PRAGMA user_version` DDL for all `14` canonical tables) | `M1`–`M4` specs; Node `>= 24.0.0` | `PLANNED` |
| **02** | [`02-guardrails-and-recovery.md`](./docs/roadmap/v1/02-guardrails-and-recovery.md) | Slice `02` guardrails, outbox & boot recovery (`7` modules) | `outbox_effects`, `loop_breaker_windows`, `budget_buckets` | Slice `01` | `PLANNED` |
| **03** | [`03-governance-and-memory.md`](./docs/roadmap/v1/03-governance-and-memory.md) | Slice `03` governance, precedents & crash-safe memory (`7` modules) | `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts` | Slices `01`–`02` | `PLANNED` (`FORK-4` default) |
| **04** | [`04-llm-gateway-and-council.md`](./docs/roadmap/v1/04-llm-gateway-and-council.md) | Slice `04` LLM gateway, hybrid router & council (`8` modules) | `council_debates` | Slices `01`–`03` | `PLANNED` |
| **05** | [`05-mcp-hub-and-quota-pool.md`](./docs/roadmap/v1/05-mcp-hub-and-quota-pool.md) | Slice `05` MCP hub, bridge & quota pool (`6` modules), workstation `runner` entrypoint | Operates on `accounts`, `tasks`, `executions`, `outbox_effects` via `01`/`02` ports | Slices `01`–`04` | `PLANNED` (`FORK-1`, `FORK-2` defaults) |
| **06** | [`06-channels-scheduler-hardening.md`](./docs/roadmap/v1/06-channels-scheduler-hardening.md) | Slice `06` channels, scheduler & hardening (`6` modules), `daemon` & `cli` entrypoints, `narin.service` | `schedules` | Slices `01`–`05` | `PLANNED` (`FORK-3`, `FORK-5` defaults) |

---

## 3. Architectural Fork Tracking (`FORK-1`..`FORK-5`)

Per [`./AGENTS.md`](./AGENTS.md) §4 and [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) §2, `v1` roadmap and blueprint specifications target each fork's **Recommended Default** behind explicit boundary interfaces in the shared ports module ([`02-mcp-contracts.md`](./docs/blueprints/02-mcp-contracts.md) §5).

| Fork ID | Status | Topic | Active Recommended Default | Isolating Boundary (Shared Ports) | Affected Slice |
|---|---|---|---|---|---|
| **FORK-1** | `PENDING_SIGN_OFF` | VPS <-> Workstation NAT Traversal | **(A)** Outbound TLS WebSocket / Pull-Queue Bridge (`/bridge/ws`, `15s` ping/pong, `session_epoch`, `5s`/`15s` lease) | `WorkerBridgePort` | Slice `05` (injected into `04` via daemon wiring) |
| **FORK-2** | `PENDING_SIGN_OFF` | Antigravity Local Trigger & Account Switching | **(A)** Headless `agy -p --output-format stream-json` + `permissions.allow` + Profile Switcher + Worktree Ledger (graceful fallback to **(C)**) | `WorkstationExecutorAdapter`, `AccountCredentialProvider` | Slice `05` |
| **FORK-3** | `PENDING_SIGN_OFF` | `v1` Liaison Channel Scope | **(A)** CLI + Cache-Trimmed Discord (`oceanic.js` or `ws` + `discord-api-types`) + Minimal Authenticated HTTP API | `ChannelAdapterPort`, `ChannelAdapterRegistry` | Slice `06` |
| **FORK-4** | `PENDING_SIGN_OFF` | `Rolling Precedents` Write Governance (`principles.md`) | **(A)** Staged `proposed_precedents` in SQLite + Human `/approve` Gate | `PrecedentGovernancePort` | Slice `03` (consumed by `04`, `06`) |
| **FORK-5** | `CONDITIONAL_TRIGGER` | Runtime Stack & Go Fallback Criterion | **(A)** Node.js 24 LTS + `Zod v4` + Bare-Metal `systemd` (`(B)` Go fallback triggered only for `<= 384 MB` VPS or Docker-on-512MB) | Runtime-neutral `14` DDL tables, `z.toJSONSchema()`, `9` task states | Global (Slices `01`–`06`) |

---

## 4. Global `v1` Exit Gates & Release Readiness

`v1` is exit-ready only when every vertical slice `01`–`06` passes its deterministic test suite and all global repository gates below succeed:

1. **Typecheck & Production Build:** `tsc --noEmit` exits `0` and `tsc -p tsconfig.build.json` emits clean ESM JavaScript to `dist/` excluding co-located test files.
2. **Full Test Suite Under Production Memory Guard:** `node --max-old-space-size=128 --optimize-for-size --test` passes all co-located unit and integration test suites with exit code `0` (`--optimize-for-size` passed directly on the `node` CLI, never inside `NODE_OPTIONS`).
3. **Storage & State Machine Invariants:** `/var/lib/narin/state.db` contains strictly the `14` canonical tables versioned via `PRAGMA user_version` with zero FTS5 SQL triggers, enforces the `9` canonical task states (`WARN_DEGRADED` severity-only), and verifies the `512`-byte offset-`0` 3-line evidence header pipeline (`O_CREAT | O_RDWR | O_TRUNC`, zero `O_APPEND`).
4. **Memory & Isolation Ceiling:** Daemon steady-state RSS remains `~65–105 MB` and burst RSS stays `<= 185 MB` within `systemd` `MemoryHigh=200M` / `MemoryMax=256M` (`max_concurrent_local_scripts = 1`).
5. **AGPL-3.0 §13 & Cleanliness:** CI license gate permits strictly `MIT`, `ISC`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0`, `GPL-3.0`, `AGPL-3.0`, and Public Domain (`discord.js` banned); `GET /source`, `/about`, and MCP `sourceUrl` expose the Corresponding Source link; `git status --porcelain` shows zero untracked test or temporary artifacts.
