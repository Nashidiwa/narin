# Target System Architecture (`narin` — Sentinel Control Plane & Dual-Role MCP Hub)

> **Status & Provenance:** Target architecture for `narin` governed by [`AGENTS.md`](./AGENTS.md), [`CONVENTIONS.md`](./CONVENTIONS.md), [`TASK_BOARD.md`](./TASK_BOARD.md), [`RFC-0001`](./docs/rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md), [`ADR Registry`](./docs/adr/README.md) (`ADR-0001`–`ADR-0030`), [`DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md), [`Blueprints`](./docs/blueprints/README.md), [`Catalog`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md), [`Ops`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md), and [`Roadmaps`](./docs/roadmap/README.md).

---

## 1. System Topology & Component Boundaries

### 1.1 Deployment, Runtime & Memory Budget Envelope (`AD-1`, `AD-2`, `FORK-5`)
`narin` runs as a single-process **Node.js 24 LTS** daemon under bare-metal `systemd` (`narin.service`), eliminating the `100–180 MB` RSS overhead of `dockerd`/`containerd`/proxy sidecars. Strict `< 1 GB RAM` VPS cgroup ceilings apply (`narin.service` `MemoryMax=256M`; `narin-ops.service` `MemoryMax=64M` with `30s` idle-exit).

| Parameter | Locked Specification | Rationale & Invariant |
|---|---|---|
| **Runtime** | Node.js 24 LTS (`>= 24.0.0`), ESM (`dist/` prod; `.ts` dev/test), `Zod v4` (`zod/v4`) | `34.92 MB` idle; `44.83–47.98 MB` w/ `node:sqlite`+HTTP; `~65–105 MB` steady; `~130–185 MB` burst. |
| **V8 Guard** | CLI `--max-old-space-size=128 --optimize-for-size` (`NODE_OPTIONS="--max-old-space-size=128"`) | Amends [`RESEARCH_NOTES.md`](./docs/research/rounds/r1-r2/RESEARCH_NOTES.md#22-selected-runtime--deployment-architecture): `--optimize-for-size` in `NODE_OPTIONS` exits `9` on `v24.15.0`. |
| **SQLite** | Single `node:sqlite` `DatabaseSync` (`4–8 MB`), `cache_size=-2000`, `mmap_size=0`, `temp_store=FILE` | Avoids multi-connection cache bloat and C++ addon build failures (`M1 Invariant #5`). |
| **`systemd`** | `User=narin`, `SupplementaryGroups=narin-ops`, `LoadCredential=` (+`PR_SET_DUMPABLE=0`), `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `ReadWritePaths=/var/lib/narin -/run/narin-ops/ops.sock`, `MemoryHigh=200M`, `MemoryMax=256M` | Blocks `/proc/$PPID/environ` & `ops.sock` child bypasses; keeps `/opt/narin/dist/` read-only while `/var/lib/narin/repo` is writable (`AD-11`, [`ADR-0016`](./docs/adr/ADR-0016-three-tier-vps-privilege-atomic-rollback.md)). |
| **Burst Cap** | `max_concurrent_local_scripts=1` (`<= 40 MB`) + `packs.web` (`512 KB` HTML, `~5–15 MB`) share `ExecutionSlotLockPort` | Serialized burst stays `185 + 8 + max(15, 40) = 233 MB < MemoryMax=256M` (`AD-10`). |
| **Core vs. Opt.** | `~45–65 MB` Core; `~65–105 MB` steady; `0 MB` idle for disabled `ToolPackPort`/`ui.dashboard`/CLI | Lazy `await import(...)` keeps disabled modules out of V8 heap (`AD-10`, `AD-14`). |
| **OOM Tel.** | Linux cgroup v2 `memory.events` (`oom`, `oom_kill`), `systemd` `Result=oom-kill`, `heartbeat_liveness`, `CLEAN_SHUTDOWN` | Replaces `dmesg` (`EPERM` under `ProtectKernelLogs=yes`). |
| **Go Fallback** | `FORK-5`: `go-sdk`, `ncruces/go-sqlite3`/`modernc.org/sqlite`, `discordgo`, `google/jsonschema-go` | Triggered only for `<= 384 MB` micro-VPS or Docker-on-512MB hosts. |

---

### 1.2 Vertical-Slice Component Architecture
Code uses strictly ordered vertical slices (`01`..`07`) over `src/shared/` in an **acyclic downward DAG** (`shared` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06` <- `07`), wired at `src/app/`. Cross-slice calls use `index.ts` barrels (plus zero-VPS/zero-DB `05/workstation.ts` and `07/setup.ts`) and injected ports; `daemon.ts` lazy-loads enabled `07/` modules via `await import(...)`.

```text
  [07-optional-packs-setup-ui] (Lazy await import; packs.web/github/ops_deploy, DashboardUiPort, setup.ts)
        |
        v
  [06-channels-scheduler-hardening] (CLI, Discord, HTTP API, GET /source, croner, narin-ops.socket)
        |
        +---------------------------------------------+
        v                                             v
  [05-mcp-hub-and-quota-pool] --(05->04 index.ts)--> [04-llm-gateway-and-council]
  (Inbound /mcp, WS /bridge/ws, <--[WorkerBridgePort]- (Router, fast lock, tainted_context,
   Quota Pool, workstation.ts)   (via shared/ports)    escalate_turn, 2-rd Council, 10% Auditor)
        |                                             |
        +----------------------+----------------------+
                               v
  [03-governance-and-memory] (1-way Git .md->SQLite, proposed_precedents, atomic /memory+FTS5, DocReader)
                               |
                               v
  [02-guardrails-and-recovery] (Sync Boot Gate, Outbox, Loop/Budget Breakers, LocalChildRunner, SlotLock)
                               |
                               v
  [01-runtime-and-storage] (Single DatabaseSync WAL+FULL, Watchdog, 512B EvidenceStore, cgroup v2 Tel.)
                               |
                               v
  [src/shared/] (Zod v4 Config/Errors, Clock, Redacting Logger, UUIDv7, ssrf.ts, Ports)
```

> **Diagram Edge Note:** `05 -> 04` calls `04/index.ts` downward; `04 -> 05` dispatches via injected `WorkerBridgePort` (`src/shared/ports.ts`). `runner.ts` imports strictly `shared/index.ts` + `05/workstation.ts`; `cli.ts` uses HTTP client mode + injected setup loader (Slice `07` wires `await import(...)`).

| Layer / Slice | Owned Responsibilities | SQLite Tables Owned | Public Ports / Contracts |
|---|---|---|---|
| **`src/shared/`** | `Zod v4` schemas, `NarinError`, logger, `Clock`, UUIDv7, `ssrf.ts` (`9` files) | None | `Clock`, `Logger`, `WriteTx`, `ReadTx`, `SafeEgressClient`, `WorkerBridgePort`, `PrecedentGovernancePort`, `ChannelAdapterPort`, `LlmTransportPort`, `ToolPackPort`, `SearchProviderPort`, `GitHubPort`, `HostOpsShimPort`, `DashboardUiPort`, `ExecutionSlotLockPort` |
| **`01-runtime-and-storage`** | Single `DatabaseSync`, PRAGMAs, DDL, WAL watchdog, evidence, cgroup v2 | `projects`, `tasks`, `executions`, `accounts`, `daemon_meta` | `DbSession`, `EvidenceStore`, `HealthTelemetry`, repos |
| **`02-guardrails-and-recovery`** | Boot Gate, outbox, Loop/Budget Breakers, `LocalChildRunner`, `CLEAN_SHUTDOWN` | `outbox_effects`, `loop_breaker_windows`, `budget_buckets` | `BootRecoveryGate`, `OutboxDispatcher`, `CircuitBreakers`, `LocalChildRunner`, `ExecutionSlotLockPort` |
| **`03-governance-and-memory`** | Git `.md`->SQLite sync, `proposed_precedents`, atomic `/memory`+FTS5, `DocReader` | `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts` | `ConfigSyncService`, `MemoryStore`, `MemorySearch`, `DocReader`, `PrecedentGovernancePort` |
| **`04-llm-gateway-and-council`** | LLM client, Tier-0 router, `fast` lock, `tainted_context`, `escalate_turn`, Council, Auditor | `council_debates` | `HybridRouter`, `TurnRunner`, `CouncilArbiter`, `AuditorService`, `ToolRegistry` |
| **`05-mcp-hub-and-quota-pool`** | Scoped Bearer (`operator_admin`), `/mcp`, `/bridge/ws`, Quota Pool (`LIMIT 1`), `workstation.ts` | Operates `accounts`, `tasks`, `executions`, `outbox_effects`, `daemon_meta` | `McpHttpRouter`, `WorkerBridgePort`, `QuotaPoolManager`, `WorkstationRunnerClient` |
| **`06-channels-scheduler-hardening`** | Shared `node:http` (`/mcp`, HTTP API, `GET /source`), CLI, Discord, `croner`, `narin-ops.socket` | `schedules` | `ChannelAdapterRegistry`, `CronScheduler`, `HostOpsShimPort` |
| **`07-optional-packs-setup-ui`** | Lazy `ToolPackPort` (`web`, `github`, `ops_deploy`), `dashboard-ui.ts` (`<=150 KB`), wizard | Reuses `outbox_effects`, `executions`, `daemon_meta`, `schedules` (0 new) | `ToolPackPort` packs, `DashboardUiPort`, `SetupWizard` (`07/setup.ts`) |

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
  Ingress/Cron --(Gatekeeper+Breaker)--> [QUEUED] <--(LIMIT 1 wakeup)-- [SLEEPING_QUOTA]
                                           |  ^                                 ^
                             (Slot+ExecTx) v  | (/approve|/resume)              | (All cooled)
   [COMPLETED] <--(Evidence Gate)-- [RUNNING] -+-> [VETO_BLOCKING] --(/cancel)-> [FAILED]
                                     |     |                                       ^
                   (Boot: local)     v     v (Boot: remote)                        |
                   [CRASHED_UNKNOWN]         [RECONCILING] --(deadline/unknown)----+
                          |                        |
         (<=1 retry)------+----(>1 / breaker)------+------> [QUARANTINED_MANUAL]
```

| From | To | Trigger | Mandatory Guard & SQLite Persistence (`BEGIN IMMEDIATE`) |
|---|---|---|---|
| `(new)` | `QUEUED` | Channel / HTTP / `croner` | Project Gatekeeper, `agents_registry.status='active'`, Loop Breaker PASS; counters=`0`. |
| `QUEUED` | `RUNNING` | Scheduler / dispatch | Acquires slot; inserts `executions` (`RUNNING`, `idempotency_key`), updates `tasks`. |
| `QUEUED`/`RUNNING` | `SLEEPING_QUOTA` | All accounts cooled down | `cooldown_until = vps_now_ms + retry_after_ms + 5000`, closes exec (`QUOTA_EXHAUSTED`), coalesces `INFO`. |
| `SLEEPING_QUOTA` | `QUEUED` | `min(cooldown_until)` expiry | **Single-slot wakeup (`RT-5.1`):** `ORDER BY priority ASC, created_at ASC LIMIT 1`. |
| `RUNNING` | `COMPLETED` | Exec + Evidence Gate | `evidence_path` in `/var/lib/narin/evidence/`, non-empty, valid 512B header, integer `exit_code`. |
| `RUNNING` | `VETO_BLOCKING` | Auditor `VETO_BLOCKING` | `Core Rules`/prod/evidence violation; marks `executions='VETOED'`, freezes only this `task_id`. |
| `RUNNING` | `QUARANTINED_MANUAL` | Breaker, `turns>=max`, `disabled` | Marks `executions='FAILED'`, sets `QUARANTINED_MANUAL`, emits `CRITICAL` notice. |
| `RUNNING` | `FAILED` | Fatal error / `/cancel` | Marks `executions='FAILED'`, `tasks='FAILED'`. |
| `RUNNING` | `CRASHED_UNKNOWN` | Boot Gate (local) | `recovery_attempts++`; `<=1` queues 1 `audit_recovery`; `>1` -> `QUARANTINED_MANUAL` (`0` LLM). |
| `RUNNING` | `RECONCILING` | Boot Gate (remote) | Sets `reconcile_deadline_ms = vps_now_ms + 900_000` (15m); awaits `query_job(idempotency_key)`. |
| `CRASHED_UNKNOWN` | `COMPLETED`/`QUEUED`/`QUARANTINED_MANUAL`/`FAILED` | `audit_recovery` | Verifies evidence + `outbox_effects.external_ack_at`; retries only if zero unacked mutations. |
| `RECONCILING` | `RUNNING`/`COMPLETED`/`FAILED` | `query_job` pre-deadline | Re-attaches active lease or finalizes with valid evidence. |
| `RECONCILING` | `QUARANTINED_MANUAL` | **`reconcile_deadline_ms` expiry** | **MANDATORY (`RT-5.2`):** Expiry **NEVER** auto-retries elsewhere; transitions `-> QUARANTINED_MANUAL`. |
| `VETO_BLOCKING`/`QUARANTINED_MANUAL` | `QUEUED`/`FAILED` | `/approve`, `/resume`, `/cancel` | Logs audit entry, resets bounded counters on `/resume`, transitions to `QUEUED` or `FAILED`. |

---

### 2.2 `executions` Write-Ahead Journal & Transactional Outbox
External side effects use [`04a` §2](./docs/blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#2-write-ahead-execution-journal--transactional-outbox): (1) `BEGIN IMMEDIATE` (`synchronous=FULL`) inserts `executions` (`RUNNING`) + `outbox_effects` (`PENDING` or `AWAITING_APPROVAL`, `idempotency_key = "${exec_id}:${step}"`, `external_ack_at = NULL`); daemon notices use `stageNoticeOutbox` (nullable FKs); (2) mutating dispatch claims `PENDING -> DISPATCHING` prior to external I/O, then `recordOutboxAck` sets `ACKED` (`completeExecution: false` on `antigravity_dispatch` Phase 1 `DELIVERED`); (3) `external_ack_at IS NOT NULL` never replays, `DISPATCHING` crashes reconcile (`remote_antigravity`) or quarantine (mutating), and unacked notices become `RECOVERED_SUPPRESSED`.

### 2.3 Hybrid Deterministic Router, `escalate_turn` & Conflict-Only Council
Per [`04c` §1](./docs/blueprints/v1.0.0/04c-router-council-and-quota.md#1-hybrid-router-escalate_turn-conflict-council--exception-auditor) and [`ADR-0025`](./docs/adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md)–[`ADR-0028`](./docs/adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md):
- **Stage 0 (0 Tokens):** Handles `/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`; **Project Gatekeeper** halts unknown or inactive `project_id`s; `croner` probes wake an LLM only on anomaly.
- **Stage 1 (`fast` Lock & `escalate_turn`):** `fast` turns compile strictly `FAST_LIAISON_ALLOWED_TOOLS` (`["search_memory", "get_status", "propose_dispatch", "escalate_turn"]`), excluding all `ToolPackPort` packs and mutating tools. `escalate_turn` enforces `already_escalated` + `tasks` locks (`max_escalations=1`, tunable `max_llm_turns_per_task` default `8` -> `QUARANTINED_MANUAL`).
- **Stage 2 (Auditor & Council):** Auditor wakes on probe anomaly, `audit_recovery`, `conflict_detected=true`, or **10% silent-success sampling** (`crypto.randomInt(10)===0`, pre-`COMPLETED`). Council debates solely on `conflict_detected=true` (max **2 rounds** per `attempt`, `Zod v4` JSON-diff claims); `VETO_BLOCKING` freezes only the affected `task_id` (`WARN_DEGRADED` is non-blocking).
- **`v1.2.0` (`RFC-0001`, `DRAFT / CONTRACT-INTENT`):** Deferred multi-provider `LlmTransportPort` adapters, Stage-0.5 planner, pre-first-byte failover, compaction, and `user_version = 2` (`04a` `aborted_pre_response` seam active in `v1.0.0`).

### 2.4 Quota Pool Rotation & `SLEEPING_QUOTA` Wakeup
Per [`04c` §2](./docs/blueprints/v1.0.0/04c-router-council-and-quota.md#2-quota-pool-rotation--single-slot-limit-1-sleeping_quota-wakeup): Bridge emits relative `retry_after_ms` (`cooldown_until = vps_now_ms + retry_after_ms + 5000`); opaque errors step `5m -> 15m -> 60m -> 4h` cap. Exhaustion enters `SLEEPING_QUOTA` with 1 coalesced `INFO` alert (reset on woken success, `/cancel`, or zero sleepers) and 1 `min(cooldown_until)` timer waking **1 task** (`ORDER BY priority ASC, created_at ASC LIMIT 1`, stampede-guarded, `quota_retry_count` bounded, `RT-5.1`). `v1.0.0` filters `provider = 'antigravity'` across selection, `recordQuotaExhaustion`, and wakeup, exempting internal quota rotations from `LoopBreaker`; `v1.2.0` (`DRAFT`) adds `QuotaLedgerPort` and `quota_windows`.

### 2.5 Boot Crash Recovery Gate (Synchronous Pre-Trigger Invariant)
Runs synchronously **before** listeners ([`04a` §1](./docs/blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#1-canonical-task-lifecycle--synchronous-boot-crash-recovery-gate)): (1) inspect `CLEAN_SHUTDOWN`, `heartbeat_liveness`, cgroup v2 `memory.events` (`oom`, `oom_kill`), `Result=oom-kill` (`dmesg` banned); (2) reconcile `DISPATCHING` outbox rows first (`antigravity_dispatch` -> `RECONCILING`, mutating -> `QUARANTINED_MANUAL`), then scan `RUNNING` executions (excluding pending/approved outbox rows; `local` -> `CRASHED_UNKNOWN` propagating `tainted_context` to `audit_recovery`, `> 1` -> `QUARANTINED_MANUAL`; `remote` -> `RECONCILING` `+900_000 ms`) + orphan `RUNNING` tasks; (3) sync `.md` -> `agents_registry` and lazy `/memory` FTS5 micro-batches (`<= 25` files / `<= 512 KB`), clear leaked `budget_buckets.reserved_tokens`; (4) unlock listeners, `wal_checkpoint`, and `reconcile_deadline_ms` expiry timer.

---

## 3. Data Flows & Ownership

### 3.1 Storage Ownership Split (14 Canonical SQLite Tables)
`/var/lib/narin/state.db` holds strictly **14 canonical tables**: `projects`, `tasks`, `executions`, `outbox_effects`, `accounts`, `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts`, `council_debates`, `loop_breaker_windows`, `budget_buckets`, `schedules`, and `daemon_meta` ([`01-database-schema.md`](./docs/blueprints/v1.0.0/01-database-schema.md)). Round 2 packs and `ui.dashboard` add **0 new SQLite tables**.

| Data Domain | Owner | Location | Sync & Mutability |
|---|---|---|---|
| Agent specs, playbooks, `Core Rules` | Human / Git | `/agents/*.md`, `/playbooks/*.md`, `principles.md` | **One-way Git `.md` -> SQLite** (`agents_registry`, `daemon_meta`); runtime read-only. |
| `Rolling Precedents` (`FORK-4`) | Human -> `principles.md` | `proposed_precedents` -> `principles.md` | Agents stage in SQLite; `/approve` writes `principles.md`. |
| Internal & external `/memory` | Runtime / `/mcp` | `/memory/**/*.md` + `memory_files` + `memory_fts` | Temp+`fsyncSync`+`linkSync` (`O_EXCL`)/`renameSync` -> `BEGIN IMMEDIATE` (`/memory/external/` tagged `mcp_external`, `tainted=1`). |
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
`propose_precedent()` inserts `PENDING` into `proposed_precedents`; only `/approve precedent <id>` updates `## Rolling Precedents` (70-line cap) via `fsyncSync` + `renameSync` ([`03a` §2.4](./docs/blueprints/v1.0.0/03a-frontmatter-and-governance.md#24-principlesmd--staged-proposed_precedents-fork-4-default)).

### 3.5 Streaming 512-Byte Offset-0 3-Line Evidence Pipeline (`AD-6`)
- `01/evidence-store.ts` opens `/var/lib/narin/evidence/<exec_id>.log` (`O_CREAT|O_RDWR|O_TRUNC`, `0o640`; **`O_APPEND` banned**), writes a `512`B offset-`0` 3-line header (`exit_code`, `timestamp`, UTF-8 `command`), streams `child-runner.ts` at offset `512` (`2 MiB` cap: `2_096_594` + `46`B marker), patches bytes `0..63` via `fs.writeSync(..., 0)` + `fsyncSync`, and verifies `realpathSync()` + non-`PENDING` before `COMPLETED` ([`04b` §1](./docs/blueprints/v1.0.0/04b-evidence-and-memory-sync.md#1-streaming-512-byte-offset-0-evidence-writer--reaper-01evidence-storets)).

---

## 4. Guardrails, Security & Blast Radius

### 4.1 Deterministic Circuit Breakers (`AD-5`)
- **Hierarchical Loop Breaker (`loop_breaker_windows`):** Quarantines `task_id` (`> 5`/10m), blocks `(source_channel, dedup_fingerprint, project_id)` retries (`> 5`/15m), caps global wakes (`20/min`); exempts internal quota rotations (`ADR-0028`).
- **Pre-Call Budget Breaker (`budget_buckets`):** Reserves `estimated_prompt_tokens + max_tokens` in `BEGIN IMMEDIATE` across tier/global hourly buckets and reconciles on completion ([`04a` §3](./docs/blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#3-hierarchical-loop-breaker--pre-call-budget-breaker-02-guardrails-and-recovery)).

### 4.2 Child Process, Disk, Inbound MCP & Bridge Hardening
- **Local Scripts & Disk:** `spawn(..., { shell: false })` w/ minimal env allowlist (`PATH`, `LANG`, `HOME=/nonexistent`), `ExecutionSlotLockPort` (`max_concurrent_local_scripts=1` shared w/ `packs.web`), `timeout_ms=15_000`, `2 MiB` cap; reaper enforces **14d TTL AND 256 MB FIFO** + `< 10%` `statfs` emergency reclaim.
- **Inbound `/mcp` ([`02b`](./docs/blueprints/v1.0.0/02b-inbound-mcp-and-http-api.md)):** Loopback/WG/mTLS (`operator_admin` separated from `append_only`, `64 KB` body cap, `Content-Encoding` rejected); constant-time `SHA-256` + `timingSafeEqual`; `read_docs` `realpathSync()` + segment jail; `append_logs` (`yaml.stringify`, `linkSync` `O_EXCL`, `<= 16 KB`, `30 rpm`).
- **Outbound `/bridge/ws` ([`02c`](./docs/blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md)):** `2.5 MiB` `maxPayload` (`<= 768 KiB` `evidence_chunk_utf8`), `15s` ping/pong (`30s` dead), persisted `session_epoch`, `5s`/`15s` lease (`DELIVERED` keeps `executions='RUNNING'`), `30–60s` heartbeats (`180s` stall), `ABORT_JOB`, `agy -p` (`--detach` worktree), `> 15s` sleep jump check.

### 4.3 Host Ops Shim (`narin-ops`) & AGPL-3.0 §13 Compliance (`AD-2`, `AD-9`, `AD-11`)
- **3-Tier OS Separation & `narin-ops.socket`:** `docker.sock`, `docker-socket-proxy`, and `sudo -n` (disabled by `NoNewPrivileges=yes`) are **banned**. Tier 1 `narin` (`SupplementaryGroups=narin-ops`, `LoadCredential=ops_ipc_token` + `PR_SET_DUMPABLE=0`) calls Tier 2 `narin-ops.service` (`/run/narin-ops/ops.sock`, `MemoryMax=64M`, `30s` idle-exit, FD-3 adoption, `/etc/narin-ops/allowlist.json`, `shell: false`, `--` markers) across **6 subcommands** (`status`, `logs --tail <1..200>`, `restart`, `stage-deploy`, `promote-prod` w/ atomic symlink + Tier 2 `30s` rollback, `rollback-prod`); `narin*`/`narin-ops*` mutation triggers `VETO_BLOCKING` ([`03c`](./docs/blueprints/v1.0.0/03c-systemd-and-narin-ops.md), [`Ops`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md)).
- **AGPL-3.0 §13:** Exposes `GET /source`, `GET /license`, `Link: <url>; rel="source"` headers, MCP `sourceUrl`, Discord/CLI `/about`; CI allows `MIT`, `ISC`, `0BSD`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0` (excluding Exhibit B), `GPL-3.0-only`/`GPL-3.0-or-later`, `AGPL-3.0-only`/`AGPL-3.0-or-later`, Public Domain.

### 4.4 Security, SSRF, `tainted_context` & UI Guards (`AD-11`–`AD-15`, `FORK-10`–`FORK-11`)
- **`tainted_context` & ZDR ([`04d`](./docs/blueprints/v1.0.0/04d-taint-and-prod-deploy.md), [`04e`](./docs/blueprints/v1.0.0/04e-github-external-pr-gate.md)):** External text (plus `ops_logs` and tainted `/memory/` hits) persists monotonic `tasks.tainted_context=1` in `<untrusted_external_content>`, blocking mutating tools (approved outbox actions run deterministically without LLM re-entry; `verify_release` never clears taint); tainted research may stage `AWAITING_APPROVAL` external PRs (`diff_sha256`), while push/PR requires `/approve github_external_pr <id> <sha_prefix> --ack-tainted`; fork `pull_request_target` is banned.
- **3-Layer SSRF (`AD-12`, [`ADR-0026`](./docs/adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md)):** OCI IMDSv2-only; `nftables` (`ct state established,related accept`, `socket cgroupv2` for workloads, DNS port `53` incl. Tailscale `100.100.100.100`, drops `169.254.0.0/16` & private/NAT64/special CIDRs); `src/shared/ssrf.ts` (`v1.0.0` Slice `01`: IPv4/IPv6 bitmask check, `request({ lookup })` IP pin, `autoSelectFamily: false`, TLS SNI, decompressed cap).
- **Wizard, Micro-UI & i18n (`AD-14`, `AD-15`):** `narin init`/`setup` exits (`0 MB` RSS); `DashboardUiPort` serves `<= 150 KB` static UI + SSE (`<= 8` clients, strict `Host` + `Sec-Fetch-Site` + `CSP` + loopback/allowlisted Tailscale guard); EN/VI isolate under `guides/{en,vi}/` & `assets/*/i18n/`.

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
