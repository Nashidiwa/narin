# Target System Architecture (`narin` — Sentinel Control Plane & Dual-Role MCP Hub)

> **Status & Provenance:** Target architecture for `narin` governed by [`AGENTS.md`](./AGENTS.md), [`CONVENTIONS.md`](./CONVENTIONS.md), [`TASK_BOARD.md`](./TASK_BOARD.md), [`RFC-0001`](./docs/rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md), [`ADR Registry`](./docs/adr/README.md) (`ADR-0001`–`ADR-0030`), [`DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md), [`Blueprints`](./docs/blueprints/README.md), [`Catalog`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md), [`Ops`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md), and [`Roadmaps`](./docs/roadmap/README.md).

---

## 1. System Topology & Component Boundaries

### 1.1 Deployment, Runtime & Memory Budget Envelope (`AD-1`, `AD-2`, `FORK-5`)
`narin` runs as a single-process **Node.js 24 LTS** daemon under bare-metal `systemd` (`narin.service`), eliminating the `100–180 MB` RSS overhead of `dockerd`/`containerd`/proxy sidecars on `< 1 GB` VPS hosts.

| Parameter | Locked Specification | Rationale & Invariant |
|---|---|---|
| **Runtime** | Node.js 24 LTS (`>= 24.0.0`), ESM (`dist/` prod; `.ts` dev/test), `Zod v4` (`zod/v4`) | `34.92 MB` idle; `44.83–47.98 MB` w/ `node:sqlite`+FTS5+HTTP; `~65–105 MB` steady; `~130–185 MB` burst. |
| **V8 Guard** | CLI `--max-old-space-size=128 --optimize-for-size` (`NODE_OPTIONS="--max-old-space-size=128"` max) | Amends [`RESEARCH_NOTES.md`](./docs/research/rounds/r1-r2/RESEARCH_NOTES.md#22-selected-runtime--deployment-architecture): `--optimize-for-size` in `NODE_OPTIONS` exits `9` on Node `v24.15.0`. |
| **SQLite** | Single `node:sqlite` `DatabaseSync` (`4–8 MB` cache+`-shm`), `cache_size=-2000`, `mmap_size=0`, `temp_store=FILE` | Avoids multi-connection cache bloat and C++ addon build failures (`M1 Invariant #5`). |
| **`systemd`** | `User=narin`, `DynamicUser=no`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `StateDirectory=narin`, `ReadWritePaths=/var/lib/narin`, `MemoryHigh=200M`, `MemoryMax=256M` | Restricts writes to `/var/lib/narin`; aligns with 3-tier OS separation (`AD-11`, [`ADR-0016`](./docs/adr/ADR-0016-three-tier-vps-privilege-atomic-rollback.md)). |
| **Burst Cap** | `max_concurrent_local_scripts=1` (`<= 40 MB`) + `packs.web` (`512 KB` HTML, `~5–15 MB`) share `ExecutionSlotLockPort` | Serialized burst stays `185 + 8 + max(15, 40) = 233 MB < MemoryMax=256M` (`AD-10`). |
| **Core vs. Opt.** | `~45–65 MB` Core; `~65–105 MB` steady (`bridge`+`discord`+`mcp.inbound`); `0 MB` idle for disabled `ToolPackPort`/`ui.dashboard`/CLI | Lazy `await import(...)` keeps disabled modules out of V8 heap (`AD-10`, `AD-14`). |
| **OOM Tel.** | Linux cgroup v2 `memory.events` (`oom`, `oom_kill`), `systemd` `Result=oom-kill`, `heartbeat_liveness`, `CLEAN_SHUTDOWN` | Replaces `dmesg` (`EPERM` under `ProtectKernelLogs=yes`). |
| **Go Fallback** | `FORK-5`: `go-sdk`, `ncruces/go-sqlite3`/`modernc.org/sqlite`, `discordgo`, `google/jsonschema-go` | Triggered only for `<= 384 MB` micro-VPS or Docker-on-512MB hosts. |

---

### 1.2 Vertical-Slice Component Architecture
Code uses strictly ordered vertical slices (`01`..`07`) over `src/shared/` in an **acyclic downward DAG** (`shared` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06` <- `07`), wired at `src/app/`. Cross-slice calls use `index.ts` barrels (plus zero-VPS/zero-DB `05/workstation.ts` and `07/setup.ts`) and injected ports; `daemon.ts` lazy-loads enabled `07/` modules via `await import(...)`.

```text
                          +-----------------------------------------+
                          | 07-optional-packs-setup-ui (Lazy/Setup) |
                          | - packs.web | packs.github | ops_deploy |
                          | - DashboardUiPort (static + SSE)        |
                          | - setup-wizard.ts & setup.ts (zero-DB)  |
                          +--------------------+--------------------+
                                               | (daemon.ts lazy import;
                                               v  injects ports into 04/06)
                          +-----------------------------------------+
                          | 06-channels-scheduler-hardening         |
                          | - CLI | Cache-Trimmed Discord | HTTP API|
                          | - croner Probes & AGPL-3.0 §13 /source  |
                          | - HostOpsShimPort Client (narin-ops)    |
                          +--------------------+--------------------+
                                               |
                +------------------------------+------------------------------+
                v                                                             v
+-------------------------------+  05 -> 04 (direct index.ts)  +-------------------------------+
| 05-mcp-hub-and-quota-pool     |----------------------------->| 04-llm-gateway-and-council    |
| - Inbound HTTP /mcp (toggle)  |                              | - Deterministic Tier-0 Router |
| - Outbound WS /bridge/ws      |<---[WorkerBridgePort]--------| - LLM Gateway & Tool Lock     |
| - workstation.ts (runner.ts)  |  04 -> 05 (injected port     | - tainted_context Guard       |
| - Quota Pool & LIMIT 1 Wakeup |   in src/shared/, no import) | - escalate_turn & 2-Rd Council|
+-------+---------------+-------+                              +---------------+---------------+
        |               | (inbound-mcp.ts: search_memory,                      |
        |               |  read_docs, append_logs)                             |
        |               +---------------------+     +--------------------------+
        |                                     v     v
        |                        +-------------------------------+
        |                        | 03-governance-and-memory      |
        |                        | - One-Way Git .md -> SQLite   |
        |                        | - Proposed Precedents Gate    |
        |                        | - Crash-Safe /memory + FTS5   |
        |                        | - realpathSync Doc Reader     |
        |                        +---------------+---------------+
        |                                        |
        +----------------------------------------+
                                                 v
                                 +-------------------------------+
                                 | 02-guardrails-and-recovery    |
                                 | - Sync Boot Crash Recovery    |
                                 | - Execution Journal & Outbox  |
                                 | - Loop & Budget Breakers      |
                                 | - ChildRunner + SlotLockPort  |
                                 +---------------+---------------+
                                                 v
                                 +-------------------------------+
                                 | 01-runtime-and-storage        |
                                 | - Single DatabaseSync Session |
                                 | - WAL + FULL + Checkpoint WDog|
                                 | - Streaming Evidence Store    |
                                 | - Migrations & cgroup v2 Tel. |
                                 +---------------+---------------+
                                                 v
                                 +-------------------------------+
                                 | src/shared/                   |
                                 | - Zod v4 Contracts & Ports    |
                                 | - Clock, Redacting Logger, IDs|
                                 +-------------------------------+
```

> **Diagram Edge Note:** `05 -> 04` calls `04/index.ts` downward; `04 -> 05` dispatches solely through injected `WorkerBridgePort` (`src/shared/ports.ts`, wired in `daemon.ts`) with zero `04 -> 05` import. `src/app/runner.ts` imports only `src/shared/index.ts` and `05/workstation.ts` (never `05/index.ts`); `src/app/cli.ts` lazy-loads `07/setup.ts` (`zero-DB`) for `narin init`/`setup`.

| Layer / Slice | Owned Responsibilities | SQLite Tables Owned | Public Ports / Contracts |
|---|---|---|---|
| **`src/shared/`** | `Zod v4` schemas, `NarinError`, redacting logger, `Clock`, UUIDv7 (`8` files) | None | `Clock`, `Logger`, `WriteTx`, `ReadTx`, `WorkerBridgePort`, `PrecedentGovernancePort`, `ChannelAdapterPort`, `LlmTransportPort`, `ToolPackPort`, `SearchProviderPort`, `GitHubPort`, `HostOpsShimPort`, `DashboardUiPort`, `ExecutionSlotLockPort` |
| **`01-runtime-and-storage`** | Single `DatabaseSync`, PRAGMAs, DDL, WAL watchdog, evidence store, cgroup v2 telemetry | `projects`, `tasks`, `executions`, `accounts`, `daemon_meta` | `DbSession` (`withWriteTx`/`withReadTx`), `EvidenceStore`, `HealthTelemetry`, repos |
| **`02-guardrails-and-recovery`** | Boot Recovery Gate, transactional outbox, Loop/Budget Breakers, `LocalChildRunner`, `CLEAN_SHUTDOWN` | `outbox_effects`, `loop_breaker_windows`, `budget_buckets` | `BootRecoveryGate`, `OutboxDispatcher`, `CircuitBreakers`, `LocalChildRunner`, `ExecutionSlotLockPort` |
| **`03-governance-and-memory`** | Git `.md`->SQLite sync, `proposed_precedents` gate, atomic `/memory`+FTS5, `realpathSync` reader | `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts` | `ConfigSyncService`, `MemoryStore`, `MemorySearch`, `DocReader`, `PrecedentGovernancePort` |
| **`04-llm-gateway-and-council`** | LLM client, Tier-0 router + Gatekeeper, `fast` lock, `tainted_context`, `escalate_turn`, 2-rd council, 10% Auditor | `council_debates` | `HybridRouter`, `TurnRunner`, `CouncilArbiter`, `AuditorService`, `ToolRegistry` |
| **`05-mcp-hub-and-quota-pool`** | Scoped Bearer auth, `/mcp`, `/bridge/ws` (`session_epoch`), Quota Pool (`LIMIT 1`), `workstation.ts` (`8` files) | Uses `accounts`, `tasks`, `executions`, `outbox_effects` via `01`/`02` | `McpHttpRouter`, `WorkerBridgePort`, `QuotaPoolManager`, `WorkstationRunnerClient` |
| **`06-channels-scheduler-hardening`** | Shared `node:http` (`/mcp`, HTTP API, `GET /source`), CLI, trimmed Discord, `croner`, 6-cmd `narin-ops` | `schedules` | `ChannelAdapterRegistry`, `CronScheduler`, `HostOpsShimPort` |
| **`07-optional-packs-setup-ui`** | Lazy `ToolPackPort` (`web`, `github`, `ops_deploy`), `dashboard-ui.ts` (`<=150 KB` SSE), `@clack/prompts` wizard | Reuses `outbox_effects`, `executions`, `daemon_meta`, `schedules` (0 new) | `ToolPackPort` packs, `DashboardUiPort`, `SetupWizard` (`07/setup.ts`) |

---

### 1.3 Configurable Boundary Annotations (`FORK-1`..`FORK-11`)
Per [`DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) & [`ADRs`](./docs/adr/README.md), `FORK-1`..`FORK-11` (`ADR-0010`–`ADR-0014`, `ADR-0021`–`ADR-0023`, `ADR-0029`–`ADR-0030`) are resolved (`0` pending):
- **Ports ([`02a` §2](./docs/blueprints/v1.0.0/02a-shared-ports.md#2-srcsharedportsts-typescript-interfaces-fork-1fork-9--runtime-ports), [`RFC-0001`](./docs/rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md)):** `WorkerBridgePort` (`FORK-1`), `WorkstationExecutorAdapter`/`AccountCredentialProvider` (`FORK-2`), `ChannelAdapterRegistry` (`FORK-3`), `PrecedentGovernancePort` (`FORK-4`), `HostOpsShimPort` (`FORK-6`), `GitHubPort` (`FORK-7`), `SearchProviderPort` (`FORK-8`), `DashboardUiPort`/`SetupWizard` (`FORK-9`), plus `v1.2.0` `QuotaLedgerPort` + `src/shared/ssrf.ts` + `CliHarnessAdapter` + `FORK-10`/`FORK-11` gates (`ADR-0025`–`ADR-0030`), over runtime-neutral DDL/states (`FORK-5`).

---

### 1.4 Core vs. Optional Feature Architecture & Round 2 Ports (`AD-10`, `AD-14`)
`narin` separates a **Mandatory Core Baseline (`~45–65 MB` RSS)**—`src/shared/`, Slices `01`–`04`, `cli-adapter`, core `http-api` (`/health`, `/source`), and `croner`—from **Toggleable Optional Modules** lazy-loaded in `daemon.ts` via `await import(...)` (`0 MB` idle RSS when disabled):

| Module / Capability | Port / Boundary | `narin.yaml` Flag | Default | Est. VPS RSS Budget |
|---|---|---|---|---|
| **Workstation Bridge & Quota** | `WorkerBridgePort` (`05`) | `bridge.enabled` | `ON` | `~1–2 MB` |
| **Discord Liaison Gateway** | `ChannelAdapterPort` (`06`) | `channels.discord.enabled` | `ON` (`FORK-3`) | `~25–40 MB` |
| **Inbound `/mcp` Server** | `McpHttpRouter` (`05`) | `mcp.inbound.enabled` | `ON` (`127.0.0.1`/WG) | `~1–3 MB` |
| **Web Search & Fetch Pack** | `ToolPackPort` + `SearchProviderPort` (`07`) | `packs.web.enabled` | `OFF` | `0 MB` idle / `~5–15 MB` burst (slot mutex) |
| **GitHub Automation Pack** | `ToolPackPort` + `GitHubPort` (`07`) | `packs.github.enabled` *(+`bot_account: false`)* | `OFF` | `0 MB` idle / `~1–3 MB` active |
| **Prod VPS Deploy Pack** | `ToolPackPort` + `HostOpsShimPort` (`07`) | `packs.ops_deploy.enabled` | `OFF` | `~0–1 MB` |
| **Companion Static Micro-UI** | `DashboardUiPort` (`07`) | `ui.dashboard.enabled` | `OFF`/`127.0.0.1` | `0 MB` idle / `< 2 MB` SSE (`<= 150 KB`) |
| **CLI Setup Wizard** | `SetupWizard` (`07/setup.ts`) | Ephemeral (`narin init`/`setup`) | `ON` (CLI) | `0 MB` daemon RSS |
| **Workstation Playwright E2E** | `WorkerBridgePort` (`05/workstation.ts`) | `workstation.packs.playwright` | `OFF` (`v1.1.0`) | `0 MB` VPS (`300 MB–2+ GB` workstation) |

- **Zero-Sidecar Rule (`AD-10`, `ADR-0025`):** Persistent `stdio` MCP sidecars, VPS router sidecars (`9router`, `LiteLLM`, `OneAPI`, `CLIProxyAPI`), vendor LLM SDKs, self-hosted SearXNG, VPS Playwright, and Prometheus/Grafana/Datadog are **banned on the VPS** ([`MCP_AND_SKILLS_CATALOG.md`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md)).
- **Shared Ports ([`02a` §2](./docs/blueprints/v1.0.0/02a-shared-ports.md#2-srcsharedportsts-typescript-interfaces-fork-1fork-9--runtime-ports), `ADR-0028`):** `ToolPackPort` (`Zod v4`, `mutating`, `allowedWhenTainted`), `SearchProviderPort`, `GitHubPort`, `HostOpsShimPort`, `DashboardUiPort`, `ExecutionSlotLockPort`; `02a`/`02c` include optional seams (`call_id?`, `provider_meta?`, `tainted_context?`, `supported_harnesses`, `harness_id`) for `v1.2.0` (`RFC-0001`).

---

## 2. State Machines & Invariants

### 2.1 Task Lifecycle State Machine (9 Canonical States)
`tasks.status` uses strictly **9 canonical states**: `QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED` (`WARN_DEGRADED` is an Auditor verdict severity, not a task state).

```text
                    +------------------------+
                    |    Ingress / Cron      |
                    +-----------+------------+
                                | Gatekeeper + LoopBreaker PASS
                                v
          +----------------> [QUEUED] <-----------------+
          |                     |                       |
          | Single-slot LIMIT 1 | Slot + Exec Tx        | Human /approve
          | (cooldown expired)  v                       | or /resume
   [SLEEPING_QUOTA] <------ [RUNNING] ------------+     |
          ^                     |                 |     |
          | All accounts        +----------+      |     |
          | in cooldown         |          |      |     |
          |      +--------------+          |      |     |
          |      | Evidence Gate           |      v     v
          |      | PASS                    |  [VETO_BLOCKING]
          |      v                         |      |
          |  [COMPLETED]                   |      | Human /cancel
          |                                |      v
          |      Unrecoverable / /cancel   +--> [FAILED]
          |      +------------------------>+      ^
          |      |                         |      |
          |      | Boot: local RUNNING     | Boot: remote RUNNING
          |      v                         v      |
          | [CRASHED_UNKNOWN]        [RECONCILING]|
          |      |                         |      |
          |      | audit_recovery          | reconcile_deadline_ms
          |      | (<= 1 attempt)          | expired OR unknown/split
          |      v                         v      |
          +---(safe retry)       [QUARANTINED_MANUAL] <---+
                 |                         ^              |
                 +---(recovery_attempts>1)-+              |
                 +---(LoopBreaker / max_llm_turns=4)------+
```

| From | To | Trigger | Mandatory Guard & SQLite Persistence (`BEGIN IMMEDIATE`) |
|---|---|---|---|
| `(new)` | `QUEUED` | Channel / HTTP / `croner` | Project Gatekeeper, `agents_registry.status='active'`, Loop Breaker PASS; counters=`0`. |
| `QUEUED` | `RUNNING` | Scheduler / dispatch | Acquires slot; inserts `executions` (`RUNNING`, `idempotency_key`), updates `tasks`. |
| `QUEUED`/`RUNNING` | `SLEEPING_QUOTA` | All accounts cooled down | `cooldown_until = vps_now_ms + retry_after_ms + 5000`, closes exec (`QUOTA_EXHAUSTED`), coalesces `INFO`. |
| `SLEEPING_QUOTA` | `QUEUED` | `min(cooldown_until)` expiry | **Single-slot wakeup (`RT-5.1`):** `ORDER BY priority ASC, created_at ASC LIMIT 1`. |
| `RUNNING` | `COMPLETED` | Exec + Evidence Gate | `evidence_path` in `/var/lib/narin/evidence/`, non-empty, valid 512B header, integer `exit_code`. |
| `RUNNING` | `VETO_BLOCKING` | Auditor `VETO_BLOCKING` | `Core Rules`/prod/evidence violation; marks `executions='VETOED'`, freezes only this `task_id`. |
| `RUNNING` | `QUARANTINED_MANUAL` | Breaker, `turns>=4`, `disabled` | Marks `executions='FAILED'`, sets `QUARANTINED_MANUAL`, emits `CRITICAL` notice. |
| `RUNNING` | `FAILED` | Fatal error / `/cancel` | Marks `executions='FAILED'`, `tasks='FAILED'`. |
| `RUNNING` | `CRASHED_UNKNOWN` | Boot Gate (local) | `recovery_attempts++`; `<=1` queues 1 `audit_recovery`; `>1` -> `QUARANTINED_MANUAL` (`0` LLM). |
| `RUNNING` | `RECONCILING` | Boot Gate (remote) | Sets `reconcile_deadline_ms = vps_now_ms + 900_000` (15m); awaits `query_job(idempotency_key)`. |
| `CRASHED_UNKNOWN` | `COMPLETED`/`QUEUED`/`QUARANTINED_MANUAL`/`FAILED` | `audit_recovery` | Verifies evidence + `outbox_effects.external_ack_at`; retries only if zero unacked mutations. |
| `RECONCILING` | `RUNNING`/`COMPLETED`/`FAILED` | `query_job` pre-deadline | Re-attaches active lease or finalizes with valid evidence. |
| `RECONCILING` | `QUARANTINED_MANUAL` | **`reconcile_deadline_ms` expiry** | **MANDATORY (`RT-5.2`):** Expiry **NEVER** auto-retries elsewhere; transitions `-> QUARANTINED_MANUAL`. |
| `VETO_BLOCKING`/`QUARANTINED_MANUAL` | `QUEUED`/`FAILED` | `/approve`, `/resume`, `/cancel` | Logs audit entry, resets bounded counters on `/resume`, transitions to `QUEUED` or `FAILED`. |

---

### 2.2 `executions` Write-Ahead Journal & Transactional Outbox
External side effects (Discord, `dispatch_job`, `narin_ops_action`, `github_external_pr`) use [`04a` §2](./docs/blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#2-write-ahead-execution-journal--transactional-outbox): (1) `BEGIN IMMEDIATE` (`synchronous=FULL`) inserts `executions` (`RUNNING`) + `outbox_effects` (`PENDING`, `idempotency_key = "${exec_id}:${step}"`, `external_ack_at = NULL`); (2) external I/O runs outside SQLite tx, then `BEGIN IMMEDIATE` sets `status='ACKED'`, `external_ack_at=vps_now_ms`, `remote_ref`; (3) `external_ack_at IS NOT NULL` never replays, unacked remote jobs invoke `query_job(idempotency_key)`, and unacked notices become `RECOVERED_SUPPRESSED`.

### 2.3 Hybrid Deterministic Router, `escalate_turn` & Conflict-Only Council
Per [`04c` §1](./docs/blueprints/v1.0.0/04c-router-council-and-quota.md#1-hybrid-router-escalateturn-conflict-council--exception-auditor) and [`ADR-0025`](./docs/adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md)–[`ADR-0028`](./docs/adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md):
- **Stage 0 (0 Tokens):** Handles `/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`; **Project Gatekeeper** halts unknown `project_id`s; `croner` probes wake an LLM only on anomaly.
- **Stage 1 (`fast` Lock & `escalate_turn`):** `fast` Liaison turns compile strictly `FAST_LIAISON_ALLOWED_TOOLS` (`["search_memory", "get_status", "propose_dispatch"]`), excluding all `ToolPackPort` packs and mutating tools. `escalate_turn` enforces per-turn `already_escalated` + `tasks` locks (`max_escalations=1`, `max_llm_turns_per_task=4` -> `QUARANTINED_MANUAL`).
- **Stage 2 (Auditor & Council):** Auditor wakes solely on probe anomaly, `audit_recovery`, `conflict_detected=true`, or **10% silent-success sampling** (`crypto.randomInt(10)===0`). Council debates only on `conflict_detected=true` (max **2 rounds**, `Zod v4` JSON-diff claims); `VETO_BLOCKING` freezes only the affected `task_id` (`WARN_DEGRADED` is non-blocking).
- **`v1.2.0` (`RFC-0001`) Router Extension:** Adds zero-dep in-process `LlmTransportPort` adapters (OpenAI/Anthropic/Gemini/OpenAI-compat/OpenRouter; coding CLIs never behind `LlmTransportPort`), Stage-0.5 3-pass planner, pre-first-byte failover, non-destructive compaction, and `reconcileBudgetTokens` `aborted_pre_response` (`04a:437` `v1.0.0` seam).

### 2.4 Quota Pool Rotation & `SLEEPING_QUOTA` Wakeup
Per [`04c` §2](./docs/blueprints/v1.0.0/04c-router-council-and-quota.md#2-quota-pool-rotation--single-slot-limit-1-sleepingquota-wakeup): Bridge emits relative `retry_after_ms` (`cooldown_until = vps_now_ms + retry_after_ms + 5000`); opaque errors step `5m -> 15m -> 60m -> 4h` cap. Exhaustion enters `SLEEPING_QUOTA` with 1 coalesced `INFO` alert and 1 `min(cooldown_until)` timer waking **1 task** (`ORDER BY priority ASC, created_at ASC LIMIT 1`, `RT-5.1`). `v1.0.0` filters `provider = 'antigravity'` and exempts internal quota rotations/wakeups from `LoopBreaker` (`ADR-0028`); `v1.2.0` adds `QuotaLedgerPort`, `quota_windows`, `quota_group_id`, `tasks.sleep_scope_key`, and 7-class `TypedLlmError` (`PRAGMA user_version = 2`).

### 2.5 Boot Crash Recovery Gate (Synchronous Pre-Trigger Invariant)
Runs synchronously **before** `croner`, `/mcp`, HTTP, `/bridge/ws`, or Discord ([`04a` §1](./docs/blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#1-canonical-task-lifecycle--synchronous-boot-crash-recovery-gate)):
1. **OOM Check:** Inspect `CLEAN_SHUTDOWN` absence, `heartbeat_liveness`, cgroup v2 `memory.events`, `Result=oom-kill` (`dmesg` banned).
2. **Sync:** Run `.md` -> `agents_registry` sync and `/memory` FTS5 micro-batches (`<= 25` files / `<= 512 KB`).
3. **Active `RUNNING` Scan (`BEGIN IMMEDIATE`):** `0` rows -> clean; local `RUNNING` -> `CRASHED_UNKNOWN` (`<= 1` queues 1 `audit_recovery`; `> 1` -> `QUARANTINED_MANUAL`, 0 LLM); remote `RUNNING` -> `RECONCILING` (`+900_000 ms`).
4. **Unlock:** Start listeners, `wal_checkpoint` watchdog, and `reconcile_deadline_ms` expiry timer.

---

## 3. Data Flows & Ownership

### 3.1 Storage Ownership Split (14 Canonical SQLite Tables)
`/var/lib/narin/state.db` holds strictly **14 canonical tables**: `projects`, `tasks`, `executions`, `outbox_effects`, `accounts`, `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts`, `council_debates`, `loop_breaker_windows`, `budget_buckets`, `schedules`, and `daemon_meta` ([`01-database-schema.md`](./docs/blueprints/v1.0.0/01-database-schema.md)). Round 2 packs and `ui.dashboard` add **0 new SQLite tables**.

| Data Domain | Owner | Location | Sync & Mutability |
|---|---|---|---|
| Agent specs, playbooks, `Core Rules` | Human / Git | `/agents/*.md`, `/playbooks/*.md`, `principles.md` | **One-way Git `.md` -> SQLite** (`agents_registry`, `daemon_meta`); runtime read-only. |
| `Rolling Precedents` (`FORK-4`) | Human -> `principles.md` | `proposed_precedents` -> `principles.md` | Agents stage in SQLite; `/approve` writes `principles.md`. |
| Internal & external `/memory` | Runtime / `/mcp` | `/memory/**/*.md` + `memory_files` + `memory_fts` | Temp+`fsyncSync`+`renameSync` -> `BEGIN IMMEDIATE` (`/memory/external/` tagged `mcp_external`). |
| Transactional state | Control Plane | `/var/lib/narin/state.db` (`WAL`, `FULL`) | Single `DatabaseSync`; `BEGIN IMMEDIATE` writes only. |
| Raw evidence & worktrees | Control Plane / Runner | `/var/lib/narin/evidence/<exec_id>.log` + worktrees | Streamed disk FDs (`2 MiB`, 14d/256 MB); isolated worktree/ledger per `job_id`. |
| Immutable releases & i18n | `narin-ops` / Assets | `/opt/apps/<app_id>/releases/<sha>` + `guides/{en,vi}/` + `assets/*/i18n/` | Atomic symlink + `30s` rollback; `.env` (`0600`) owned by `app-<name>`; EN/VI isolated. |

### 3.2 Unidirectional Git `.md` -> SQLite Config Cache Sync
Checks `.git/index.lock` absence and zero conflict markers in `/agents/*.md`, `/playbooks/*.md`, `principles.md` (excluding `/memory/external/`, `evidence/`, `state.db*`). `Zod v4` errors retain `agents_registry.last_good_json` + emit `CRITICAL`; deleted agents set `status='disabled'` ([`03a`](./docs/blueprints/v1.0.0/03a-frontmatter-and-governance.md)).

### 3.3 Crash-Safe `/memory` Write & Micro-Batch FTS5 Indexing (`AD-4`)
- **Zero FTS5 Triggers:** `CREATE TRIGGER` on `memory_files` -> `memory_fts` is banned (`6.35x` penalty).
- **Atomic & Micro-Batches:** Write temp `.md` + `fsyncSync` + `closeSync` + `renameSync` before `BEGIN IMMEDIATE` (`memory_files.fts_indexed_hash` + `memory_fts`); startup batches cap at **`<= 25` files AND `<= 512 KB`**, yielding via `setImmediate` ([`04b` §2](./docs/blueprints/v1.0.0/04b-evidence-and-memory-sync.md#2-crash-safe-memory-writer--micro-batch-fts5-indexer-03memory-storets)).
- **Single Connection & 8 PRAGMAs:** 1 `DatabaseSync` (`WAL`, `FULL`, `busy_timeout=5000`, `foreign_keys=ON`, `cache_size=-2000`, `temp_store=FILE`, `mmap_size=0`, `journal_size_limit=16777216`) + `wal_checkpoint` watchdog (`-wal > 32 MiB` & `busy===1`).

### 3.4 Staged `Rolling Precedents` Flow (`FORK-4` Approved)
`propose_precedent()` inserts `PENDING` into `proposed_precedents`; only `/approve precedent <id>` updates `## Rolling Precedents` (70-line cap) via `fsyncSync` + `renameSync` ([`03a` §2.4](./docs/blueprints/v1.0.0/03a-frontmatter-and-governance.md#24-principlesmd--staged-proposedprecedents-fork-4-default)).

### 3.5 Streaming 512-Byte Offset-0 3-Line Evidence Pipeline (`AD-6`)
- `01/evidence-store.ts` opens `/var/lib/narin/evidence/<exec_id>.log` (`O_CREAT|O_RDWR|O_TRUNC`, `0o640`; **`O_APPEND` banned**), writes a `512`B offset-`0` 3-line header (`exit_code`, `timestamp`, UTF-8 `command`), streams `child-runner.ts` at offset `512` (`2 MiB` cap: `2_096_594` + `46`B marker), patches bytes `0..63` via `fs.writeSync(..., 0)` + `fsyncSync`, and verifies `realpathSync()` + non-`PENDING` before `COMPLETED` ([`04b` §1](./docs/blueprints/v1.0.0/04b-evidence-and-memory-sync.md#1-streaming-512-byte-offset-0-evidence-writer--reaper-01evidence-storets)).

---

## 4. Guardrails, Security & Blast Radius

### 4.1 Deterministic Circuit Breakers (`AD-5`)
- **Hierarchical Loop Breaker (`loop_breaker_windows`):** Quarantines `task_id` (`> 5`/10m), blocks `(source_channel, dedup_fingerprint, project_id)` retries (`> 5`/15m), caps global wakes (`20/min`); exempts internal quota rotations (`ADR-0028`).
- **Pre-Call Budget Breaker (`budget_buckets`):** Reserves `estimated_prompt_tokens + max_tokens` in `BEGIN IMMEDIATE` across tier/global hourly buckets and reconciles on completion ([`04a` §3](./docs/blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#3-hierarchical-loop-breaker--pre-call-budget-breaker-02-guardrails-and-recovery)).

### 4.2 Child Process, Disk, Inbound MCP & Bridge Hardening
- **Local Scripts & Disk:** `spawn(..., { shell: false })` w/ minimal env allowlist (`ADR-0026`), `ExecutionSlotLockPort` (`max_concurrent_local_scripts=1` shared w/ `packs.web`), `timeout_ms=15_000`, `2 MiB` cap; reaper enforces **14d TTL AND 256 MB FIFO** + `< 10%` `statfs` guard.
- **Inbound `/mcp` ([`02b` §1](./docs/blueprints/v1.0.0/02b-inbound-mcp-and-http-api.md#1-inbound-streamable-http-mcp-05-mcp-hub-and-quota-poolinbound-mcpts)):** `127.0.0.1`/WG/mTLS; SHA-256 + `timingSafeEqual` Bearer; `read_docs` `realpathSync()` jail (blocks `.env*`, `*.db*`, `*.local.md`, `.git/`); `append_logs` `<= 16 KB` / `30 rpm` to `/memory/external/`.
- **Outbound `/bridge/ws` ([`02c`](./docs/blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md)):** `15s` ping/pong (`30s` dead), `session_epoch`, `5s`/`15s` lease, `30–60s` heartbeats (`180s` stall), per-`job_id` worktree, `agy -p` (`v1.2.0`: `claude`/`codex`/`gemini` harnesses + line-buffered scrubbing), `> 15s` sleep jump check. Zero consumer OAuth custody on VPS (`ADR-0025`).

### 4.3 Host Ops Shim (`narin-ops`) & AGPL-3.0 §13 Compliance (`AD-2`, `AD-9`, `AD-11`)
- **3-Tier OS Separation & `narin-ops`:** `docker.sock` and `docker-socket-proxy` are **banned**. Tier 1 `narin` calls Tier 2 `narin-ops` (`/run/narin-ops/ops.sock`, `shell: false`) across **6 subcommands** (`status`, `logs --tail <1..200>`, `restart`, `stage-deploy`, `promote-prod` w/ atomic symlink + `30s` rollback, `rollback-prod`); Tier 3 `app-<name>` isolates `0600` `/etc/<app>/.env`; `narin.service` mutation triggers `VETO_BLOCKING` ([`03c`](./docs/blueprints/v1.0.0/03c-systemd-and-narin-ops.md), [`Ops`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md)).
- **AGPL-3.0 §13:** Exposes `GET /source`, MCP `sourceUrl`, Discord/CLI `/about`; CI allows `MIT`, `ISC`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0`, `GPL-3.0`, `AGPL-3.0`, Public Domain.

### 4.4 Round 2 & Round 5 Security, SSRF, `tainted_context` & UI Guards (`AD-11`–`AD-15`, `FORK-10`–`FORK-11`)
- **`tainted_context` & ZDR ([`04d`](./docs/blueprints/v1.0.0/04d-taint-and-prod-deploy.md), [`04e`](./docs/blueprints/v1.0.0/04e-github-external-pr-gate.md), [`ADR-0027`](./docs/adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`ADR-0029`](./docs/adr/ADR-0029-openrouter-free-tier-public-ok-policy.md)):** External text sets `tainted_context=true` in `<untrusted_external_content>`, blocking mutating tools until verified/approved, and forwards `privacy_tier` in `LlmCompletionRequest`. Non-`public_ok` turns fail closed on ZDR (`zdr: true`, `data_collection: "deny"`, no `plugins[]`); opt-in `:free` accepts strictly `public_ok` turns (`FORK-10`). Direct `0600` `.env` keys sit primary over OpenRouter overflow (`FORK-11`; zero raw keys in `state.db`/`narin.yaml`); fork `pull_request_target` is banned.
- **3-Layer SSRF (`AD-12`, [`ADR-0026`](./docs/adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md)):** OCI IMDSv2-only; `nftables` drops `169.254.169.254/32` & private CIDRs; `v1.2.0` `src/shared/ssrf.ts` (`maxRedirects: 0`, IP pin) guards Slice `04` LLM `baseUrl` & Slice `07` `web_fetch` (`1 MB`/`512 KB` HTML).
- **Wizard, Micro-UI & i18n (`AD-14`, `AD-15`):** `narin init`/`setup` (`@clack/prompts` + `Zod v4`) exits (`0 MB` RSS); `DashboardUiPort` serves `<= 150 KB` static UI + SSE on `127.0.0.1` (`0.0.0.0` banned); EN/VI isolate under `guides/{en,vi}/` & `assets/*/i18n/`.

---

## 5. Downstream Alignment & Folder Hub Routing

| Area / Hub | Target Entrypoint | Routed Scope |
|---|---|---|
| **Milestone Index** | [`./TASK_BOARD.md`](./TASK_BOARD.md) | Milestones, `v1.0.0` (`01`–`07`), `v1.1.0` & `v1.2.0` (`RFC-0001`), `FORK-1`..`FORK-11` |
| **Conventions** | [`./CONVENTIONS.md`](./CONVENTIONS.md) | Node 24/TS/ESM, `Zod v4`, `src/` DAG, SQLite PRAGMAs, tests, §8 doc budgets |
| **Roadmaps** | [`./docs/roadmap/README.md`](./docs/roadmap/README.md), [`v1.0.0`](./docs/roadmap/v1.0.0/README.md), [`v1.1.0`](./docs/roadmap/v1.1.0/README.md), [`v1.2.0`](./docs/roadmap/v1.2.0/README.md) | Ordered slice prerequisites, deliverables, and `#verification` suites |
| **Blueprints** | [`./docs/blueprints/README.md`](./docs/blueprints/README.md), [`v1.0.0`](./docs/blueprints/v1.0.0/README.md), [`v1.1.0`](./docs/blueprints/v1.1.0/README.md), [`v1.2.0`](./docs/blueprints/v1.2.0/README.md) | Reading Matrix, 14-table DDL (`01`), ports (`02a`–`02d`), configs (`03a`–`03c`), recovery (`04a`–`04e`) |
| **Research & RFCs** | [`./docs/research/README.md`](./docs/research/README.md), [`DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md), [`./docs/rfcs/README.md`](./docs/rfcs/README.md) | R1–R2 & R5 dossiers, live fork ledger (`FORK-1`–`FORK-11`), `RFC-0001+` |
| **ADRs** | [`./docs/adr/README.md`](./docs/adr/README.md), [`ADR-0024`](./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md) | Immutable `ADR-0001`–`ADR-0030` registry and doc scalability governance |
| **Catalogs & Ops** | [`./docs/catalogs/README.md`](./docs/catalogs/README.md) ([`Catalog`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md)), [`./docs/ops/README.md`](./docs/ops/README.md) ([`Ops`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md)) | `ToolPackPort` packs, LLM routers/harnesses, `AGPL-3.0 §13`, 3-tier OS, SSRF, GitHub |
