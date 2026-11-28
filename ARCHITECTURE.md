# Target System Architecture (`narin` — Sentinel Control Plane & Dual-Role MCP Hub)

> **Status & Provenance:** Authoritative Sub-Phase 2 target architecture synthesized from [`./CONCEPT.md`](./CONCEPT.md), [`./AGENTS.md`](./AGENTS.md), [`./LICENSE`](./LICENSE), [`./docs/research/RESEARCH_NOTES.md`](./docs/research/RESEARCH_NOTES.md) (`AD-1`..`AD-9`), [`./docs/research/RED_TEAM_REPORT.md`](./docs/research/RED_TEAM_REPORT.md) (`RT-1.1`..`RT-6.3`), and [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) (`FORK-1`..`FORK-5`). All subsystems build against each fork's **Recommended Default** while isolating swappable boundaries behind explicit ports. Implementation rules, exact module layout, and testing standards are specified in [`./CONVENTIONS.md`](./CONVENTIONS.md).

---

## 1. System Topology & Component Boundaries

### 1.1 Deployment, Runtime & Memory Budget Envelope (`AD-1`, `AD-2`, `FORK-5`)

`narin` operates as a single-process **Node.js 24 LTS** daemon under an unprivileged bare-metal `systemd` service (`narin.service`), eliminating the `100–180 MB` RSS overhead of `dockerd`, `containerd`, and container proxy sidecars on `< 1 GB` VPS hosts.

| Parameter / Layer | Locked Specification | Rationale & Invariant |
|---|---|---|
| **Process Runtime** | Node.js 24 LTS (`>= 24.0.0`), strict ESM (`dist/` in prod; native `.ts` type stripping in dev/test), `Zod v4` (`zod@^4`, `zod/v4`) | Measured `34.92 MB` bare idle; `44.83–47.98 MB` with `node:sqlite` + FTS5 + `node:http`; `~65–105 MB` steady-state; `~130–185 MB` burst. |
| **V8 Memory Guard** | Direct CLI flags `--max-old-space-size=128 --optimize-for-size` (`NODE_OPTIONS="--max-old-space-size=128"` max when env var is used) | Forces major GC compaction before reaching OS cgroup caps. **Node 24 CLI Constraint (amends M1 [`./docs/research/RESEARCH_NOTES.md`](./docs/research/RESEARCH_NOTES.md)):** `--optimize-for-size` is disallowed inside `NODE_OPTIONS` on Node.js `v24.15.0` (exit code `9`) and MUST be passed exclusively on the `node` CLI (`node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js`, `... --watch src/app/daemon.ts`, `... --test`). |
| **SQLite Engine & Cache** | Single `node:sqlite` `DatabaseSync` connection (`4–8 MB` page cache + `-shm`), `cache_size = -2000`, `mmap_size = 0`, `temp_store = FILE` | Eliminates multi-connection cache multiplication and C++ addon compilation failures (`M1 Invariant #5`). |
| **`systemd` Isolation** | `User=narin`, `DynamicUser=no`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `StateDirectory=narin`, `ReadWritePaths=/var/lib/narin`, `MemoryHigh=200M`, `MemoryMax=256M` | Grants explicit write access strictly to `/var/lib/narin` under `ProtectSystem=strict` (`M1 Invariant #3`). |
| **Local Child Script Cap** | `max_concurrent_local_scripts = 1` (`<= 40 MB` peak child RSS), or transient `systemd-run --scope` cgroup isolation when host policy permits | Bounds worst-case simultaneous burst to `185 + 8 + 40 = 233 MB < MemoryMax=256M` (`M1 Invariant #1`). |
| **Unprivileged OOM Telemetry** | Reads Linux cgroup v2 `memory.events` (`oom`, `oom_kill`), `systemd` `Result=oom-kill` property, `/var/lib/narin/heartbeat_liveness`, and `/var/lib/narin/CLEAN_SHUTDOWN` | Replaces `dmesg`, which fails with `EPERM` under `ProtectKernelLogs=yes` / `dmesg_restrict=1`. |
| **Go Conditional Fallback (`FORK-5`)** | Designated fallback (`modelcontextprotocol/go-sdk`, `ncruces/go-sqlite3`/`modernc.org/sqlite`, `discordgo`, `google/jsonschema-go`) | Triggered exclusively for `<= 384 MB` micro-VPS tiers or mandatory Docker-on-512MB deployments. |

---

### 1.2 Vertical-Slice Component Architecture

The codebase is organized into six strictly ordered vertical slices (`01`..`06`) over a pure shared kernel (`src/shared/`), mapped 1:1 to `docs/roadmap/v1/01..06-*.md` and compiled/wired at `src/app/`. Dependencies follow a strict **acyclic downward DAG** (`shared` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06`). Cross-slice calls use public `index.ts` contracts and injected ports—never deep internal imports or higher-numbered slice imports.

```text
                          +-----------------------------------------+
                          | 06-channels-scheduler-hardening         |
                          | - CLI | Cache-Trimmed Discord | HTTP API|
                          | - croner Probes & AGPL-3.0 §13 /source  |
                          | - Host Ops Shim Client (narin-ops)      |
                          +--------------------+--------------------+
                                               |
                +------------------------------+------------------------------+
                v                                                             v
+-------------------------------+  05 -> 04 (direct index.ts)  +-------------------------------+
| 05-mcp-hub-and-quota-pool     |----------------------------->| 04-llm-gateway-and-council    |
| - Inbound HTTP /mcp Server    |                              | - Deterministic Tier-0 Router |
| - Outbound WS /bridge/ws      |<---[WorkerBridgePort]--------| - LLM Gateway & Tool Lock     |
| - Workstation runner-client   |  04 -> 05 (injected port     | - escalate_turn & 2-Rd Council|
| - Quota Pool & LIMIT 1 Wakeup |   in src/shared/, no import) | - Exception Auditor (10%)     |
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
                                 | - Local Child Runner (1x/15s) |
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
                                 | - Zod v4 Contracts & Errors   |
                                 | - Clock, Redacting Logger, IDs|
                                 +-------------------------------+
```

> **Diagram Edge Note:** `05 -> 04` invokes `04`'s public `index.ts` downward, whereas `04 -> 05` dispatches exclusively through the injected `WorkerBridgePort` interface (`src/shared/ports.ts`, wired in `src/app/daemon.ts`) with zero `04 -> 05` module import. `05` (`inbound-mcp.ts`) calls downward into `03` (`search_memory`, `read_docs`, `append_logs`) and `02`/`01`.

#### Component & Table Ownership Matrix

| Layer / Slice | Owned Modules & Responsibilities | Primary SQLite Tables Owned | Public Ports / Contracts Exposed |
|---|---|---|---|
| **`src/shared/`** | `Zod v4` (`zod/v4`, `z.toJSONSchema()`) domain/wire schemas, `NarinError` hierarchy, secret-redacting logger, UTC `Clock` & UUIDv7 IDs, narrow `WriteTx`/`ReadTx` port types | None | `Clock`, `Logger`, `WriteTx`, `ReadTx`, port interfaces (`WorkerBridgePort`, `PrecedentGovernancePort`, `ChannelAdapterPort`) |
| **`01-runtime-and-storage`** | Single serialized `DatabaseSync` (`/var/lib/narin/state.db`), PRAGMAs, forward-only DDL migrations, `wal_checkpoint` watchdog, `/var/lib/narin/evidence` storage primitive (`evidence-store.ts` w/ 512B offset-0 3-line header writer, header verifier, 14d/256MB reaper, `< 10%` `statfs`), cgroup v2 `memory.events` + `heartbeat_liveness`, core CRUD repositories | `projects`, `tasks`, `executions`, `accounts`, `daemon_meta` | `DbSession` (`withWriteTx`, `withReadTx`), `EvidenceStore`, `HealthTelemetry`, core repositories |
| **`02-guardrails-and-recovery`** | Synchronous pre-trigger Boot Crash Recovery Gate, transactional `outbox_effects` (`idempotency_key`), Hierarchical Loop Breaker, Pre-Call Budget Breaker, bounded local child script runner (`child-runner.ts` w/ `max_concurrent_local_scripts = 1`, `timeout_ms = 15_000`, `MAX_EVIDENCE_BYTES = 2 * 1024 * 1024`), `SIGTERM`/`SIGINT` `CLEAN_SHUTDOWN` drain | `outbox_effects`, `loop_breaker_windows`, `budget_buckets` | `BootRecoveryGate`, `OutboxDispatcher`, `CircuitBreakers`, `LocalChildRunner` |
| **`03-governance-and-memory`** | Unidirectional Git `.md` -> SQLite config cache sync (`agents_registry`), clean-Git validation (excluding `/memory/external/`, evidence, `state.db*`), last-known-good snapshot fallback, `disabled` agent marking, staged `proposed_precedents` + human `/approve` gate, crash-safe `/memory` writer + micro-batch FTS5 indexer, `fs.realpathSync()` root-jailed doc reader | `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts` | `ConfigSyncService`, `MemoryStore`, `MemorySearch`, `DocReader`, `PrecedentGovernancePort` |
| **`04-llm-gateway-and-council`** | External LLM HTTP adapter w/ pre-call budget hook, deterministic Tier-0 router + Project Gatekeeper, `fast` read-only tool compiler, single-turn executor + Evidence Gate, `escalate_turn` (`max_escalations = 1`, `max_llm_turns_per_task = 4`), conflict-only 2-round JSON-diff council, Exception-Only Auditor (10% silent-success sampling, `VETO_BLOCKING` vs `WARN_DEGRADED`) | `council_debates` | `HybridRouter`, `TurnRunner`, `CouncilArbiter`, `AuditorService` |
| **`05-mcp-hub-and-quota-pool`** | Scoped Bearer auth (`timingSafeEqual`), Inbound Streamable HTTP `/mcp` (`@modelcontextprotocol/server`, `<= 16 KB`/`30 rpm` `/memory/external/`), Outbound TLS WebSocket / Pull-Queue Bridge (`/bridge/ws`, `15s` `PING`/`PONG`, `session_epoch`, `5s`/`15s` 2-phase lease, `30–60s` heartbeats, `180s` stall), Quota Pool (`retry_after_ms`, `5m->15m->60m->4h`, `LIMIT 1` wakeup), workstation `runner-client` (`agy -p`, worktree, local ledger, sleep clock-jump detection) | Operates on `accounts`, `tasks`, `executions`, `outbox_effects` via Slice `01`/`02` ports | `McpHttpRouter`, `WorkerBridgePort`, `QuotaPoolManager`, `WorkstationRunnerClient` |
| **`06-channels-scheduler-hardening`** | Shared `node:http` server (`/mcp` + HTTP API + `GET /source`), CLI channel, cache-trimmed Discord client (`oceanic.js` or `ws` + `discord-api-types`; `discord.js` banned), `croner` + SQLite `next_run_at` 0-token health probes + WAL/evidence GC ticks, AGPL-3.0 §13 endpoints (`GET /source`, `/about`), `narin-ops` host shim client | `schedules` | `ChannelAdapterRegistry`, `CronScheduler`, `HostOpsShimPort` |

---

### 1.3 Configurable Boundary Annotations (`FORK-1`..`FORK-5`)

Until human sign-off on [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md), all subsystems target each fork's **Recommended Default** while isolating the architectural fork behind a strict interface port:

| Fork | Port / Boundary | Active Default (M2–M4) | Swappable Alternatives Without Core Rewrite |
|---|---|---|---|
| **FORK-1** | `WorkerBridgePort` (`05-mcp-hub-and-quota-pool`) | **(A) Outbound TLS WebSocket / Pull-Queue Bridge** (`/bridge/ws` + workstation `runner.ts`) | **(B)** Direct MCP Client over WireGuard/Tailscale, or **(C)** Reverse SSH tunnel (`autossh -R`) behind identical `dispatchJob`, `queryJob`, `onHeartbeat`, and `onComplete` contracts. |
| **FORK-2** | `WorkstationExecutorAdapter` & `AccountCredentialProvider` | **(A) Headless `agy -p --output-format stream-json`** + `permissions.allow` + multi-profile switcher + Git worktree per `job_id` | **(C)** Single-account manual rotation (profile-switching disabled via config flag), or **(B)** IDE MCP plugin emitting identical `DELIVERED` / `EXEC_STARTED` / heartbeat / result frames. |
| **FORK-3** | `ChannelAdapterRegistry` (`06-channels-scheduler-hardening`) | **(A) CLI + Cache-Trimmed Discord + Minimal HTTP API** | **(B)** Disable HTTP Liaison API routes (retaining `/mcp` and `GET /source`), or **(C)** Disable Discord Gateway via `channels.discord.enabled = false` (`~25–40 MB` RSS saved). |
| **FORK-4** | `PrecedentGovernancePort` (`03-governance-and-memory`) | **(A) Staged `proposed_precedents` in SQLite + Human `/approve` Gate** | **(B)** Auto-append + 70-line chronological prune implementation behind `submitPrecedent()` if autonomous writes are later authorized. |
| **FORK-5** | Runtime-Neutral Specs & Fallback Criterion | **(A) Node.js 24 LTS + `Zod v4` + Bare-metal `systemd`** | **(B) Go Fallback** (`go-sdk`, `ncruces/go-sqlite3`/`modernc.org/sqlite`, `discordgo`, `google/jsonschema-go`) activated only for `<= 384 MB` VPS or Docker-on-512MB hosts. All 14 DDL tables, JSON contracts, and 9 task states are runtime-neutral. |

---

## 2. State Machines & Invariants

### 2.1 Task Lifecycle State Machine (9 Canonical States)

Every task row in `tasks` occupies exactly one of the **9 canonical states**: `QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED`. (`WARN_DEGRADED` is a non-blocking Auditor verdict severity recorded on executions/memory, not a task state.)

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

#### Exact Transition Matrix & Persistence Invariants

| From | To | Trigger | Mandatory Guard & SQLite Persistence (`BEGIN IMMEDIATE`) |
|---|---|---|---|
| `(new)` | `QUEUED` | Channel / HTTP / `croner` ingress | Passes Project Gatekeeper (`projects` lookup), `agents_registry.status = 'active'`, and Hierarchical Loop Breaker. Inserts `tasks` (`escalation_count = 0`, `llm_turn_count = 0`, `recovery_attempts = 0`). |
| `QUEUED` | `RUNNING` | Scheduler / worker dispatch | Acquires execution slot; inserts `executions` (`status = 'RUNNING'`, `idempotency_key = '${exec_id}:${step}'`), sets `tasks.status = 'RUNNING'`. |
| `QUEUED` / `RUNNING` | `SLEEPING_QUOTA` | All Antigravity accounts in cooldown | Updates `accounts.cooldown_until = vps_now_ms + retry_after_ms + 5000`, closes active `executions` (`QUOTA_EXHAUSTED`), sets `tasks.status = 'SLEEPING_QUOTA'`, enqueues coalesced `INFO` outbox notice. |
| `SLEEPING_QUOTA` | `QUEUED` | `min(cooldown_until)` timer expiry | **Single-slot serialized wakeup (`RT-5.1`):** selects strictly `ORDER BY priority ASC, created_at ASC LIMIT 1`. Transitions only that single task; next task pops only after lease acquisition succeeds. |
| `RUNNING` | `COMPLETED` | Execution + deterministic Evidence Gate pass | **Evidence Gate:** every referenced `evidence_path` verified on disk inside `/var/lib/narin/evidence/` (non-empty, valid 512-byte 3-line header, non-`PENDING` integer `exit_code`). Updates `executions = 'COMPLETED'`, `tasks = 'COMPLETED'`. Eligible for 10% Auditor sampling. |
| `RUNNING` | `VETO_BLOCKING` | Auditor `VETO_BLOCKING` ruling | Violations of `Core Rules`, unauthorized prod mutation, or fabricated evidence. Marks `executions = 'VETOED'`, freezes **only** this `task_id` in `VETO_BLOCKING`, emits incident brief via outbox. |
| `RUNNING` | `QUARANTINED_MANUAL` | Loop Breaker trip, `llm_turn_count >= 4`, or agent `disabled` mid-run | Marks `executions = 'FAILED'`, sets `tasks.status = 'QUARANTINED_MANUAL'`, emits static `CRITICAL` outbox notice. |
| `RUNNING` | `FAILED` | Unrecoverable error, human `/cancel`, or retries exhausted | Marks `executions = 'FAILED'`, `tasks.status = 'FAILED'`. |
| `RUNNING` | `CRASHED_UNKNOWN` | **Boot Recovery Gate** (`local_turn` / `local_script`) | Executed synchronously before enabling triggers. Increments `tasks.recovery_attempts`. If `recovery_attempts <= 1`, queues 1 non-blocking `audit_recovery` task; if `recovery_attempts > 1`, transitions immediately to `QUARANTINED_MANUAL` with 0 LLM calls. |
| `RUNNING` | `RECONCILING` | **Boot Recovery Gate** (`remote_antigravity`) | Executed synchronously before enabling triggers. Sets `reconcile_deadline_ms = vps_now_ms + 900_000` (15 min). Awaits workstation reconnect + `query_job(idempotency_key)`. |
| `CRASHED_UNKNOWN` | `COMPLETED` / `QUEUED` / `QUARANTINED_MANUAL` / `FAILED` | `audit_recovery` completion | Inspects evidence headers and `outbox_effects.external_ack_at`. Re-queues only if idempotent with zero unacknowledged external mutations; otherwise `QUARANTINED_MANUAL`. |
| `RECONCILING` | `RUNNING` / `COMPLETED` / `FAILED` | Bridge reconnect `query_job(idempotency_key)` before `reconcile_deadline_ms` | Re-attaches lease (`RUNNING`) if active on workstation; finalizes `COMPLETED`/`FAILED` if finished with valid evidence. |
| `RECONCILING` | `QUARANTINED_MANUAL` | **`reconcile_deadline_ms` expiry** (or unknown/split `query_job`) | **MANDATORY INVARIANT (`M1 Invariant #2`, `RT-5.2`):** Expiry **NEVER** auto-retries on another account. Transitions unconditionally `RECONCILING -> QUARANTINED_MANUAL` with a `CRITICAL` outbox alert. |
| `VETO_BLOCKING` / `QUARANTINED_MANUAL` | `QUEUED` / `FAILED` | Human `/approve`, `/resume`, or `/cancel` | Explicit human action logs audit entry, resets bounded retry/recovery counters on `/resume`, and transitions to `QUEUED` or `FAILED`. |

---

### 2.2 `executions` Write-Ahead Journal & Transactional Outbox

Every external side effect (Discord post, Antigravity `dispatch_job`, `narin-ops` service restart) follows a strict two-step **Transactional Outbox** (`outbox_effects`):

1. **Pre-Effect Commit (`BEGIN IMMEDIATE`):**
   - Persist `executions` row (`exec_id`, `task_id`, `execution_kind`, `status = 'RUNNING'`, `started_at`).
   - Persist `outbox_effects` row with deterministic `idempotency_key = "${exec_id}:${step}"`, `target_channel`, `payload_json`, `status = 'PENDING'`, `external_ack_at = NULL`.
   - `COMMIT` synchronously (`PRAGMA synchronous = FULL`).
2. **External I/O & ACK Recording:**
   - Execute the network or IPC call **outside** any SQLite transaction, forwarding `idempotency_key`.
   - On provider/workstation ACK, run a brief `BEGIN IMMEDIATE` update: `SET status = 'ACKED', external_ack_at = vps_now_ms, remote_ref = <job_id|msg_id>`.
3. **Crash Replay Prevention:**
   - Rows with `external_ack_at IS NOT NULL` are never replayed.
   - Unacknowledged `remote_antigravity` rows trigger `query_job(idempotency_key)` on workstation reconnect before any retry. Unacknowledged Discord/HTTP rows are marked `RECOVERED_SUPPRESSED` and folded into a single consolidated recovery brief.

---

### 2.3 Hybrid Deterministic Router, `escalate_turn` & Conflict-Only Council

1. **Stage 0 — Deterministic Router (0 LLM Tokens):**
   - Intercepts structured commands (`/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`).
   - Executes **Project Gatekeeper**: checks `project_id` against SQLite `projects`. Unrecognized `project_id`s (not flagged as new onboarding) halt dispatch and request human confirmation via Liaison.
   - Executes `croner` deterministic health probes (HTTP checks, `narin-ops logs`, disk %, cgroup `memory.events`); wakes an LLM only on probe failure or anomaly.
2. **Stage 1 — Single-Turn Execution & `escalate_turn`:**
   - **`fast` Capability Lock:** Liaison `fast` turns compile strictly with read-only tools (`search_memory`, `get_status`, `propose_dispatch`). State-mutating and Antigravity dispatch tools are excluded from tool schemas and rejected at runtime if called.
   - **`escalate_turn(reason, target_tier="heavy")`:** Enforces two independent locks:
     1. In-memory per-turn lock (`already_escalated = true`) preventing recursive re-runs inside one turn.
     2. Persistent SQLite lock on `tasks` (`escalation_count` with `max_escalations = 1`, `llm_turn_count` with `max_llm_turns_per_task = 4`).
     Breaching `max_llm_turns_per_task = 4` without reaching a terminal state transitions the task to `QUARANTINED_MANUAL`.
3. **Stage 2 — Exception-Only Auditor & Conflict-Only Council:**
   - **Auditor Wake Triggers (Exhaustive):** (1) deterministic probe failure/anomaly, (2) boot `audit_recovery` (`recovery_attempts <= 1`), (3) explicit `conflict_detected = true`, or (4) **10% silent-success sampling** post-Evidence-Gate (`crypto.randomInt(10) === 0`).
   - **Conflict-Only 2-Round JSON-Diff Debate (`council_debates`):** Activated solely on `conflict_detected = true`, capped at **2 rounds maximum** (`round = 1 | 2`), constrained by `Zod v4` schema to structured JSON-diff claims (`claim_id`, `target_path`, `action`, `principle_ref`, `risk_level`, `evidence_paths`) with zero prose padding.
   - **Scoped Vetoes:** `VETO_BLOCKING` freezes only the affected `task_id`; `WARN_DEGRADED` logs a non-blocking drift notice without halting queues.

---

### 2.4 Quota Pool Rotation & `SLEEPING_QUOTA` Wakeup

- **Relative Cooldown Contract:** Bridge reports relative `retry_after_ms` (eliminating workstation clock-skew loops). VPS computes `cooldown_until = vps_now_ms + retry_after_ms + 5000`.
- **Opaque Error Backoff:** Unparseable rate-limit failures increment `accounts.consecutive_opaque_errors` and step `retry_after_ms` along `5m (300_000) -> 15m (900_000) -> 60m (3_600_000) -> 4h (14_400_000 cap)`, resetting to `0` on clean completion.
- **Account Selection:** `SELECT * FROM accounts WHERE status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= :now) ORDER BY priority ASC, last_used_at ASC LIMIT 1`.
- **Single-Slot Serialized Wakeup (`RT-5.1`):** When all accounts are exhausted, tasks enter `SLEEPING_QUOTA`, one timer schedules for `min(cooldown_until)`, and Liaison emits at most 1 coalesced `INFO` alert per episode. On timer expiry, strictly 1 task (`ORDER BY priority ASC, created_at ASC LIMIT 1`) transitions to `QUEUED`/`RUNNING`; subsequent sleeping tasks pop only after lease acquisition succeeds.

---

### 2.5 Boot Crash Recovery Gate (Synchronous Pre-Trigger Invariant)

Executed on daemon boot **before** starting `croner`, Inbound MCP `/mcp`, HTTP API task endpoints, Outbound Bridge `/bridge/ws`, or Discord Gateway:

1. **Unprivileged OOM & Liveness Check:** Inspect `/var/lib/narin/CLEAN_SHUTDOWN` absence, `/var/lib/narin/heartbeat_liveness`, cgroup v2 `memory.events` (`oom`, `oom_kill` vs `daemon_meta`), and `systemd` `Result=oom-kill` (never `dmesg`).
2. **Static Config & Micro-Batch FTS5 Sync:** Run one-way `.md` -> `agents_registry` sync and startup `/memory` FTS5 reconciliation (`<= 25` files and `<= 512 KB` per `BEGIN IMMEDIATE` micro-batch).
3. **Active Journal Scan (`executions WHERE status = 'RUNNING'` inside `BEGIN IMMEDIATE`):**
   - `0 rows`: Clean idle/between-turn restart. Emit `WARN` outbox notice (with OOM telemetry if detected), refresh `heartbeat_liveness`, clear `CLEAN_SHUTDOWN`, and unlock triggers.
   - `>= 1 rows`:
     - **Local (`local_turn` / `local_script`):** Transition to `CRASHED_UNKNOWN` and increment `tasks.recovery_attempts`. If `recovery_attempts <= 1`, queue 1 non-blocking `audit_recovery` task; if `recovery_attempts > 1`, transition directly to `QUARANTINED_MANUAL` with 0 LLM calls (blocking boot-crash loops).
     - **Remote (`remote_antigravity`):** Transition to `RECONCILING` with `reconcile_deadline_ms = vps_now_ms + 900_000`.
4. **Unlock Triggers & Watchdogs:** Start HTTP/MCP server, Outbound Bridge, Discord client, `croner`, `wal_checkpoint` watchdog, and `reconcile_deadline_ms` expiry timer (unconditionally enforcing `RECONCILING -> QUARANTINED_MANUAL`).

---

## 3. Data Flows & Ownership

### 3.1 Storage Ownership Split (14 Canonical SQLite Tables)

The transactional database `/var/lib/narin/state.db` contains exactly **14 canonical tables**: `projects`, `tasks`, `executions`, `outbox_effects`, `accounts`, `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts`, `council_debates`, `loop_breaker_windows`, `budget_buckets`, `schedules`, and `daemon_meta`.

| Data Domain | Canonical Owner | Storage Location | Sync Direction & Mutability |
|---|---|---|---|
| Agent specs, playbooks, `Core Rules` | Human / Git | `/agents/*.md`, `/playbooks/*.md`, `principles.md` | **One-way Git `.md` -> SQLite** (`agents_registry`, `daemon_meta`). Runtime read-only. |
| `Rolling Precedents` (`FORK-4`) | Human-approved -> `principles.md` | SQLite `proposed_precedents` -> `principles.md` | Agents stage proposals in SQLite only; human `/approve` writes `principles.md`. |
| Long-term memory (internal) | Runtime + Git/human | `/memory/*.md` + `memory_files` + `memory_fts` | Temp-file + `fsyncSync` + atomic `renameSync` first -> `BEGIN IMMEDIATE` SQLite commit. |
| External MCP logs | Inbound MCP (`append_logs`) | `/memory/external/*.md` + `memory_files` + `memory_fts` | Excluded from static Git clean-tree aborts; tagged `source: mcp_external`. |
| Transactional state | Control Plane daemon | `/var/lib/narin/state.db` (`WAL`, `synchronous=FULL`) | Single `DatabaseSync` connection; `BEGIN IMMEDIATE` writes only. |
| Raw execution evidence | Control Plane / Bridge | `/var/lib/narin/evidence/<exec_id>.log` | Streamed directly to disk FDs (`2 MiB` cap, 14d TTL / 256 MB FIFO). |
| Workstation job isolation | `runner-client` | Workstation Git worktrees + local SQLite/JSONL ledger | Isolated per `job_id`, keyed by `idempotency_key`. |

---

### 3.2 Unidirectional Git `.md` -> SQLite Config Cache Sync

- **Clean-Tree Validation (`RT-2.3`, `M1 Invariant #4`):**
  - Verify `.git/index.lock` is absent and scan `/agents/*.md`, `/playbooks/*.md`, and `principles.md` for Git conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`).
  - **Runtime Exclusion Invariant:** `/memory/external/`, `/var/lib/narin/evidence/`, and `state.db*` are explicitly excluded from static clean-Git checks so active external MCP appends, evidence writes, or DB activity never abort boot or `SIGHUP` config reloads.
- **Schema Guard & Snapshot Fallback:** Validate each YAML frontmatter + body via `Zod v4`. On parse failure for any file, retain the prior valid JSON snapshot in `agents_registry.last_good_json` (or `daemon_meta` for global config snapshots) and emit a `CRITICAL` alert.
- **Deletion Safety:** Missing `/agents/*.md` files mark `agents_registry.status = 'disabled'` instead of deleting rows, preserving foreign-key integrity on `tasks` and `executions`.

---

### 3.3 Crash-Safe `/memory` Write & Micro-Batch FTS5 Indexing (`AD-4`, `M1 Invariants #4 & #5`)

- **Zero SQLite FTS5 Triggers:** `CREATE TRIGGER` syncing `memory_files` -> `memory_fts` is prohibited (`6.35x` autocommit latency penalty).
- **Runtime Single-File Write Order (`M1 Invariant #4`):**
  1. Write full Markdown + YAML frontmatter to a sibling temp file (`/memory/<subdir>/.tmp-<uuid>.md`), call `fs.fsyncSync(fd)`, and `fs.closeSync(fd)`.
  2. Atomically move into place via `fs.renameSync(tmpPath, targetPath)`.
  3. Compute SHA-256 `contentHash`.
  4. Inside a single `BEGIN IMMEDIATE` transaction, upsert `memory_files` (`path`, `tags_json`, `source`, `fts_indexed_hash = contentHash`, `updated_at`) and update `memory_fts` (`DELETE` prior doc rowid if present, `INSERT` new rowid + content + tags), then `COMMIT`.
- **Startup / Re-Sync Micro-Batches:** Walk `/memory/**/*.md` and compare SHA-256 against `memory_files.fts_indexed_hash`. Index dirty/missing entries in micro-batches capped at **both `<= 25` files AND `<= 512 KB` raw text per `BEGIN IMMEDIATE` transaction**, yielding via `setImmediate` between batches.
- **Single `DatabaseSync` Connection & WAL Watchdog (`M1 Invariant #5`):** Open strictly **1** `DatabaseSync` connection on the Node 24 event-loop thread (or 1 serialized writer + max 1 short-lived synchronous reader whose `withReadTx()` helper never spans an `await`), configured with `journal_mode = WAL`, `synchronous = FULL`, `busy_timeout = 5000`, `foreign_keys = ON`, `cache_size = -2000`, `temp_store = FILE`, `mmap_size = 0`, and `journal_size_limit = 16777216` (16 MB). Periodic watchdog executes `PRAGMA wal_checkpoint(PASSIVE)` (escalating to `RESTART`/`TRUNCATE` when idle; alerting Auditor if `-wal > 32 MiB` and `busy === 1`).

---

### 3.4 Staged `Rolling Precedents` Flow (`FORK-4` Default)

1. An LLM turn or `audit_recovery` calls `propose_precedent(rule_text, rationale, source_task_id)`.
2. `PrecedentGovernancePort` inserts a `PENDING` row into `proposed_precedents` (zero runtime write to `principles.md`).
3. Liaison notifies the human operator with `proposal_id` and diff preview.
4. Upon `/approve precedent <proposal_id>`, deterministic code reads `principles.md`, appends the approved line under `## Rolling Precedents`, prunes oldest lines beyond the 70-line section cap, writes via sibling temp-file + `fsyncSync` + `fs.renameSync`, updates `proposed_precedents.status = 'APPROVED'`, and records an audit trail entry.

---

### 3.5 Streaming 512-Byte Offset-0 3-Line Evidence Pipeline (`AD-6`, `M1 Invariant #5`)

`evidence-store.ts` (`01-runtime-and-storage`) writes `/var/lib/narin/evidence/<exec_id>.log` in `O(1)` RAM with zero `2 MiB` buffering or file rewrites:

1. **Fixed 512-Byte Offset-0 3-Line Header Reservation:**
   - Open file descriptor exclusively with `O_CREAT | O_RDWR | O_TRUNC` (mode `0o640`). **`O_APPEND` is strictly prohibited** (on POSIX/Linux, `O_APPEND` forces all writes to EOF and silently overrides positional `pwrite` at offset `0`).
   - Write an exact `512`-byte ASCII/UTF-8 header block at byte offset `0`:
     - **Bytes `0..23` (`24` bytes):** `"exit_code: PENDING     \n"` (`"exit_code: "` [11B] + `"PENDING".padEnd(12, " ")` [7B + 5 spaces = 12B] + `"\n"` [1B]).
     - **Bytes `24..63` (`40` bytes):** `"timestamp: <ISO-8601 UTC padded>\n"` (`"timestamp: "` [11B] + 28-char space-padded ISO-8601 UTC string + `"\n"` [1B]).
     - **Bytes `64..511` (`448` bytes):** `"command: <sanitized single-line>\n"` (`"command: "` [9B] + `\r`/`\n`-stripped command truncated to `<= 438` UTF-8 bytes at a valid UTF-8 code-point boundary via `Buffer`-based byte slicing—never naive `String.prototype.slice(0, 438)`—and padded with ASCII spaces to exact `438` bytes + `"\n"` [1B]).
   - Execute `fs.writeSync(fd, headerBuf, 0, 512, 0)`.
2. **Body Streaming Starting at Offset `512`:**
   - `child-runner.ts` (`02-guardrails-and-recovery`) streams `stdout`/`stderr` chunks sequentially through `EvidenceStore` starting at byte offset `512`.
   - Strict total file cap is `MAX_EVIDENCE_BYTES = 2 * 1024 * 1024` (`2_097_152` bytes; `2_096_640` body bytes after the 512-byte header). Reserve the `46`-byte truncation marker (`"\n[TRUNCATED: MAX_EVIDENCE_BYTES 2MB EXCEEDED]\n"`) inside the `2_096_640`-byte body budget (`2_096_594` max streamed body bytes + `46`-byte marker = `2_097_152` total file bytes). On cap breach, write only up to the `2_096_594`-byte streamed limit, append the `46`-byte marker, and terminate the child (`SIGTERM` -> `2_000 ms` -> `SIGKILL`).
3. **Positional Header Patch on Exit (`pwrite` Bytes `0..63`):**
   - On child close (`code`, `signal`), resolve integer `exitCode = code ?? (signal === 'SIGKILL' ? 137 : signal === 'SIGTERM' ? 143 : 1)`.
   - Construct exact `64`-byte `patchBuf`:
     - Bytes `0..23` (`24` bytes): `"exit_code: " + String(exitCode).padEnd(12, " ") + "\n"`
     - Bytes `24..63` (`40` bytes): `"timestamp: " + endIsoUtc.padEnd(28, " ") + "\n"`
   - Execute positional `fs.writeSync(fd, patchBuf, 0, 64, 0)`, followed by `fs.fsyncSync(fd)` and `fs.closeSync(fd)`.
4. **Zero-Token Completion Verification Gate:** Before `RUNNING -> COMPLETED`, runtime reads strictly bytes `0..511` of each referenced `evidence_path`, asserts `fs.realpathSync()` resolution inside `/var/lib/narin/evidence/`, and verifies `exit_code` matches `/^exit_code:\s*(-?\d+)\s*$/` (not `PENDING`), `timestamp` is valid ISO-8601 UTC, and `command` is non-empty.

---

## 4. Guardrails, Security & Blast Radius

### 4.1 Deterministic Circuit Breakers (`AD-5`)

- **Hierarchical Loop Breaker (`loop_breaker_windows`):**
  1. **Per-`task_id`:** Transitions `task_id -> QUARANTINED_MANUAL` when wakes exceed `MAX_TASK_WAKES_PER_WINDOW` (`5` per `10 min`).
  2. **Cross-Retry Fingerprint `(source_channel, dedup_fingerprint, project_id)`:** Blocks/quarantines new tasks matching an exhausted fingerprint (`5` per `15 min`), preventing retry loops that mint new `task_id`s.
  3. **Global Rate Cap (`MAX_GLOBAL_WAKES_PER_MIN`):** Caps total LLM/worker wakes daemon-wide (`20/min`), deferring non-P0 tasks and raising a `CRITICAL` alert.
- **Pre-Call Worst-Case Token Budget Breaker (`budget_buckets`):**
  - Inside `BEGIN IMMEDIATE` prior to LLM HTTP dispatch, deducts `reserved = estimated_prompt_tokens + max_tokens` from both per-tier (`fast`/`medium`/`heavy`) and global hourly buckets.
  - Aborts pre-request on breach with a `CRITICAL` alert.
  - On stream completion, reconciles `reserved` against actual `input_tokens + output_tokens`; aborted/timed-out streams lacking usage metadata retain the conservative `reserved` charge.

---

### 4.2 Child Process, Disk, Inbound MCP & Bridge Hardening

- **Local Child Script Isolation (`child-runner.ts` in `02-guardrails-and-recovery`):**
  - Strict command allowlist (`shell: false`, explicit argument arrays, zero shell interpolation).
  - **`max_concurrent_local_scripts = 1`** serialized async mutex (keeping worst-case burst `185 + 8 + 40 = 233 MB < MemoryMax=256M`), `timeout_ms = 15_000`, `MAX_EVIDENCE_BYTES = 2 * 1024 * 1024`.
- **Evidence Store Retention & `ENOSPC` Guard (`evidence-store.ts` in `01-runtime-and-storage`):**
  - Persistent disk path `/var/lib/narin/evidence` (`StateDirectory=narin`, `ProtectSystem=strict`).
  - Dual-bound reaper enforces **14-day TTL AND 256 MB global FIFO cap** (evicting oldest closed logs first).
  - Pre-write `statfs` check: `< 10%` free disk halts non-critical evidence/log writes, triggers emergency FIFO prune, and emits `CRITICAL` alert.
- **Inbound MCP (`/mcp`) Hardening (`05-mcp-hub-and-quota-pool`):**
  - Bound strictly to `127.0.0.1` or WireGuard/mTLS (`0.0.0.0` plain HTTP forbidden).
  - Scoped Bearer tokens (`read_only`, `append_only`, `bridge_worker`) verified via SHA-256 digest + `crypto.timingSafeEqual`.
  - `read_docs`: canonicalizes via `fs.realpathSync()` and asserts `realPath.startsWith(allowedRootReal + path.sep)` for `/agents`, `/playbooks`, `/memory`, `principles.md` (blocking `.env*`, `*.db*`, `*.local.md`, `.git/`).
  - `append_logs`: capped at `<= 16 KB` per call and `<= 30 rpm` per token, writing exclusively into `/memory/external/` with `source: mcp_external`.
- **Outbound Workstation Bridge (`/bridge/ws`, `05-mcp-hub-and-quota-pool`):**
  - `15s` application-level WebSocket `PING`/`PONG` (`30s` dead timeout) and monotonic `session_epoch` fencing closing zombie sockets for `worker_id`.
  - 2-phase leased claim (`5s` `DELIVERED` ACK + `15s` `EXEC_STARTED` lease) and `30–60s` heartbeats (`180s` stall timeout).
  - Workstation `runner-client`: local SQLite/JSONL idempotency ledger keyed by `idempotency_key` + `job_id`, dedicated Git worktree per `job_id`, `agy -p --output-format stream-json` with `permissions.allow` + stream-output progress timeout, and OS sleep clock-jump detection (`delta > 15s` -> `PAUSED_SLEEP`/abort).

---

### 4.3 Host Ops Shim (`narin-ops`) & AGPL-3.0 §13 Compliance (`AD-2`, `AD-9`)

- **Host Ops Boundary:** Both raw `/var/run/docker.sock` and `docker-socket-proxy` are **prohibited**. Containerized supervision, when enabled, routes exclusively through **`narin-ops`** (restricted Unix socket or `sudo -n /usr/local/bin/narin-ops`) limited to `restart <allowlisted-service>` and `logs --tail 200 <allowlisted-service>`, exposing zero `Config.Env` secrets.
- **AGPL-3.0 §13 Remote Source Offer & License Gate:**
  - HTTP server exposes `GET /source` (Corresponding Source URL, version/commit, AGPL-3.0 notice).
  - Inbound `/mcp` advertises `sourceUrl` in server capabilities/metadata.
  - Discord and CLI expose `/about` returning the Corresponding Source link.
  - CI dependency license allowlist permits strictly `MIT`, `ISC`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0`, `GPL-3.0`, `AGPL-3.0`, and Public Domain.

---

## 5. Downstream Alignment Contract (`M3` & `M4`)

| Downstream Artifact | Mandatory Contracts Locked by This Architecture |
|---|---|
| **`TASK_BOARD.md` & `docs/roadmap/v1/01..06-*.md`** | Decompose implementation strictly along slices `01-runtime-and-storage` through `06-channels-scheduler-hardening` (`evidence-store.ts` in `01`; `child-runner.ts` in `02`), each specifying `Prerequisites`, `Deliverables`, and `Verification`. |
| **`docs/blueprints/01-database-schema.md`** | Define exact DDL, indexes, and startup PRAGMAs for all **14 canonical tables** (`projects`, `tasks`, `executions`, `outbox_effects`, `accounts`, `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts`, `council_debates`, `loop_breaker_windows`, `budget_buckets`, `schedules`, `daemon_meta`) with zero FTS triggers. |
| **`docs/blueprints/02-mcp-contracts.md`** | Define `Zod v4` / `z.toJSONSchema()` schemas for Inbound `/mcp` tools (`search_memory`, `read_docs`, `append_logs`) and Outbound Bridge frames (`JOB_DISPATCH`, `DELIVERED`, `EXEC_STARTED`, `HEARTBEAT`, `JOB_RESULT`, `QUOTA_EXHAUSTED`, `PAUSED_SLEEP`, `QUERY_JOB`). |
| **`docs/blueprints/03-config-and-frontmatter.md`** | Define YAML frontmatter templates (`/agents`, `/playbooks`, `/memory`, `principles.md`), runtime config schema, `narin.service` (`ProtectSystem=strict`, `StateDirectory=narin`, `ReadWritePaths=/var/lib/narin`), and `narin-ops` shim policy. |
| **`docs/blueprints/04-state-machines-recovery.md`** | Provide deterministic pseudo-code for the 9-state Task Lifecycle, Boot Crash Recovery Gate (`reconcile_deadline_ms` expiry -> `QUARANTINED_MANUAL`), `LIMIT 1` `SLEEPING_QUOTA` wakeup, `escalate_turn`, crash-safe `/memory` + FTS5 micro-batch sync, and 512-byte offset-0 positional `pwrite` evidence header pipeline. |
