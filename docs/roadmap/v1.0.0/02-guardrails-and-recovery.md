# Slice 02 — Guardrails, Outbox & Boot Recovery (`02-guardrails-and-recovery`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `02-guardrails-and-recovery`. Upstream: [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../LICENSE`](../../../LICENSE), [`../../research/rounds/r1-r2/RESEARCH_NOTES.md`](../../research/rounds/r1-r2/RESEARCH_NOTES.md), [`../../research/rounds/r1-r2/r1-red-team-report.md`](../../research/rounds/r1-r2/r1-red-team-report.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-5`, `AD-6`, `AD-8`). Blueprinted in [`01-database-schema.md`](../../blueprints/v1.0.0/01-database-schema.md) and [`04a-boot-recovery-outbox-breakers.md`](../../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§2.1 Task Lifecycle, §2.2 Transactional Outbox, §2.5 Boot Crash Recovery Gate, §3.5 Evidence Streaming, §4.1 Circuit Breakers, §4.2 Child Isolation).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1–§4, §7.3 Slice `02` Adversarial Suites).
2. **Upstream Code Dependencies:**
   - `src/shared/index.ts` and `src/slices/01-runtime-and-storage/index.ts` (Slice `01` built and verified passing).
3. **Runtime, DAG & Banned-API Invariants:**
   - Execute tests and dev runs with `--max-old-space-size=128 --optimize-for-size` directly on the `node` CLI (`NODE_OPTIONS` must never contain `--optimize-for-size`).
   - Strict downward DAG: `src/slices/02-guardrails-and-recovery/` imports strictly `../../shared/index.ts`, `../01-runtime-and-storage/index.ts`, `node:*`, and `zod/v4`. Deep imports (`../01-runtime-and-storage/db.ts`), `new DatabaseSync(...)`, and imports from Slices `03`–`07` are prohibited.
   - Banned child-process APIs: `child_process.exec()`, `child_process.execSync()` on unbounded output, `shell: true`, and `chunks.push(chunk)` in-memory stdout/stderr buffering.

---

## Deliverables

1. **Owned SQLite Tables (via Slice `01` `DbSession` & Repositories):**
   - Operational owner of `outbox_effects`, `loop_breaker_windows`, and `budget_buckets` (plus transactional state transitions on `tasks` and `executions`).

2. **Slice `02` Modules (`src/slices/02-guardrails-and-recovery/` — 7 modules + co-located tests):**
   - `child-runner.ts` (+ `child-runner.test.ts`): `createLocalChildRunner({ allowlist, evidenceStore, slotLock, clock, timeoutMs = 15_000, logger })`:
     - Validates command binary and argument array against a `Zod v4` explicit allowlist schema (`shell: false`, zero shell interpolation), passes `buildSanitizedChildEnv()` (`PATH`, `LANG`, `HOME=/nonexistent`, stripping `*API_KEY*`/`*TOKEN*`/`*SECRET*`/`*PAT*`/`*PASSWORD*`/`*PRIVATE_KEY*`), and injects `--max-old-space-size` for child `node` commands (paired with daemon `PR_SET_DUMPABLE=0`).
     - Serializes execution via exported `ExecutionSlotLockPort` enforcing **`max_concurrent_local_scripts = 1`** (shared with Slice `07` `packs.web`, bounding worst-case burst within `MemoryMax=256M` via `narin-ops` `MemoryMax=64M` idle-exit).
     - Spawns `child_process.spawn(cmd, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] })`, streams `stdout`/`stderr` chunks directly into `evidenceStore.openWriter(execId, cmdLine)` starting at byte offset `512`, terminates via `SIGTERM` -> `2_000 ms` grace -> `SIGKILL` on `timeout_ms = 15_000` or `2_096_594`-byte body cap breach (`2_097_152` total bytes including `46`-byte truncation marker), and calls `finalize(exitCode, clock.nowIsoUtc())`.
   - `loop-breaker.ts` (+ `loop-breaker.test.ts`): `createLoopBreaker({ session, clock, logger })`:
     - Atomic `BEGIN IMMEDIATE` evaluation across 3 hierarchical windows in `loop_breaker_windows` (external ingress and recovery wakes ONLY; internal `QUOTA_ROTATE_NEXT_ACCOUNT` and `QUOTA_SINGLE_SLOT_WAKEUP` re-dispatches bypass all 3 scopes per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md); supports nullable `taskId` pre-insert and never increments `global:daemon` when `task`/`fingerprint` trips):
       1. Per-`task_id`: trips at `> 5` wakes per `10 min`, transitioning `task_id -> QUARANTINED_MANUAL`.
       2. Cross-retry `(source_channel, dedup_fingerprint, project_id)`: trips at `> 5` wakes per `15 min`, blocking retry-minted fresh `task_id`s.
       3. Global rate cap: `> 20` wakes per `1 min`, deferring non-P0 tasks and emitting a `CRITICAL` alert.
   - `budget-breaker.ts` (+ `budget-breaker.test.ts`): `createBudgetBreaker({ session, clock, tierHourlyLimits, globalHourlyLimit, logger })`:
     - `reserveTokens({ tier, estimatedPromptTokens, maxTokens })`: inside `withWriteTx` prior to any LLM HTTP call, deducts `reserved = estimatedPromptTokens + maxTokens` from both per-tier (`fast`/`medium`/`heavy`) and global `budget_buckets` (`hour_epoch`); throws `BudgetExceededError` + emits `CRITICAL` alert on breach.
     - `reconcileTokens({ reservationId, actualInputTokens, actualOutputTokens, outcome })`: adjusts bucket usage to actual tokens on clean completion (idempotent per `reservationId`); accepts `outcome: "completed" | "aborted_pre_response"` (`ADR-0028` `04a` §3 fix), charging `0` (releasing `reserved`) on `"aborted_pre_response"` when `actualTokens === null` while retaining `reserved` on `"completed"` streams missing usage metadata.
   - `outbox.ts` (+ `outbox.test.ts`): `createOutboxDispatcher({ session, clock, logger })`:
     - Validates payloads with `OutboxPayloadSchema` (`Zod v4`) and enforces deterministic `idempotency_key = "${exec_id}:${step}"`.
     - Step 1 (`stageEffect` + `stageNoticeOutbox`): `stageEffect` inserts `executions` (`RUNNING`) + `outbox_effects` (`PENDING` or `AWAITING_APPROVAL`, `external_ack_at = NULL`); `stageNoticeOutbox` inserts daemon/task notices (`exec_id`/`task_id` nullable) without overwriting `tasks.status = 'RUNNING'`.
     - Step 2 (`claimPendingOutbox`): atomically transitions `PENDING -> DISPATCHING` inside `withWriteTx` before external I/O outside SQLite forwarding `idempotency_key`.
     - Step 3 (`recordAck`): inside `withWriteTx`, updates `status = 'ACKED'`, `external_ack_at = clock.nowMs()`, `remote_ref`, optionally completing `executions`/`tasks` only when `completeExecution`/`completeTask` are explicitly `true` (after Evidence Gate check; `false` for `antigravity_dispatch` Phase 1 `DELIVERED`).
     - `suppressUnackedNotifications()`: marks unacknowledged Discord/HTTP notification rows `RECOVERED_SUPPRESSED` during boot recovery (preventing duplicate replay; `external_ack_at IS NOT NULL` rows are never replayed).
   - `boot-recovery.ts` (+ `boot-recovery.test.ts`): `runBootRecoveryGate({ session, cgroupTelemetry, outbox, stateDir, clock, logger })` and `enforceReconcileDeadlines({ session, clock, outbox })`:
     - Executes **synchronously on startup before any trigger listener (`croner`, `/mcp`, HTTP API, `/bridge/ws`, Discord) starts**.
     - Inspects `/var/lib/narin/CLEAN_SHUTDOWN` absence, `/var/lib/narin/heartbeat_liveness`, and Slice `01` cgroup v2 `memory.events` (`oom`, `oom_kill`) / `systemd` `Result=oom-kill` telemetry inside the same recovery `BEGIN IMMEDIATE` transaction (zero `dmesg`).
     - Clears any leaked `budget_buckets.reserved_tokens > 0` and reconciles `outbox_effects WHERE status = 'DISPATCHING'` **before** `inFlight` (`antigravity_dispatch` -> `RECONCILING`; mutating -> `QUARANTINED_MANUAL` with `BOOT_MID_DISPATCH_AMBIGUOUS`, 0 `audit_recovery`).
     - Scans `executions WHERE status = 'RUNNING'` (excluding `AWAITING_APPROVAL` / `REJECTED` / `PENDING` / `DISPATCHING` outbox rows) + orphan `RUNNING` tasks inside `withWriteTx`:
       - `0` rows: records clean-between-turns recovery (`WARN` alert with OOM context if detected), clears `CLEAN_SHUTDOWN`, refreshes `heartbeat_liveness`.
       - `>= 1` `local_turn` / `local_script` / `audit_recovery` rows: transitions task `RUNNING -> CRASHED_UNKNOWN`, increments `tasks.recovery_attempts`. If `execution_kind === 'audit_recovery'` or `recovery_attempts > 1`, transitions immediately to `QUARANTINED_MANUAL` with **0 LLM calls**; otherwise queues `1` non-blocking `audit_recovery` task preserving parent `tainted_context`.
       - `>= 1` `remote_antigravity` rows: transitions task `RUNNING -> RECONCILING` with `reconcile_deadline_ms = vps_now_ms + 900_000` (15 min), preserving unacked `outbox_effects.idempotency_key` for `QUERY_JOB`.
     - `enforceReconcileDeadlines()`: transitions any `RECONCILING` task past `reconcile_deadline_ms` **unconditionally to `QUARANTINED_MANUAL`** (plus marks linked `antigravity_dispatch` outbox rows `FAILED`) with a `CRITICAL` outbox alert (**never auto-retries on another account**).
   - `shutdown.ts` (+ `shutdown.test.ts`): `createShutdownController({ session, childRunner, walWatchdog, stateDir, clock, logger })`: handles `SIGTERM`/`SIGINT` by draining the active local child script (bounded grace), running `PRAGMA wal_checkpoint(TRUNCATE)`, atomically writing `/var/lib/narin/CLEAN_SHUTDOWN` (`temp + fsyncSync + renameSync`), and closing `DatabaseSync`.
   - `index.ts`: Public Slice `02` barrel exporting `LocalChildRunner`, `ExecutionSlotLockPort` (`createExecutionSlotLock`), `LoopBreaker`, `BudgetBreaker`, `CircuitBreakers`, `OutboxDispatcher`, `claimPendingOutbox`, `BootRecoveryGate`, `enforceReconcileDeadlines`, and `ShutdownHandler`.

3. **Ordered Implementation Sub-Steps:**
   1. Implement `outbox.ts` + `outbox.test.ts` (required for recovery notices and side-effect idempotency).
   2. Implement `child-runner.ts` + `child-runner.test.ts`.
   3. Implement `loop-breaker.ts` + `budget-breaker.ts` + co-located tests.
   4. Implement `boot-recovery.ts`, `shutdown.ts`, `index.ts`, and co-located tests.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/02-guardrails-and-recovery/*.test.ts`
2. **Deterministic & Adversarial Test Assertions (`CONVENTIONS.md` §7.3):**
   - **Streaming Child Runner:** Concurrent invocations serialize (`max_concurrent_local_scripts = 1`); command exceeding `15_000 ms` receives `SIGTERM` -> `SIGKILL`; process streaming `> 5 MiB` terminates cleanly at `2_097_152` bytes with valid `512`-byte header and `46`-byte truncation marker while `heapUsed` delta stays `< 10 MB`; non-allowlisted command rejects pre-spawn.
   - **Hierarchical Loop Breaker:** `5` distinct `task_id`s sharing `(source_channel, dedup_fingerprint, project_id)` trip on attempt `6`; per-`task_id` breach sets `tasks.status = 'QUARANTINED_MANUAL'`; global `> 20/min` cap defers non-P0 tasks.
   - **Budget Breaker:** Pre-call `reserveTokens` rejects breaches against tier or global hourly cap before invoking LLM transport; normal completion reconciles delta; `outcome: "aborted_pre_response"` with `actualTokens === null` releases `reserved` (`0` charge), while `"completed"` missing usage retains full `reserved` charge; boot recovery clears leaked `reserved_tokens > 0`.
   - **Transactional Outbox:** `ACKED` rows never replay; unacked Discord/HTTP rows transition to `RECOVERED_SUPPRESSED`; unacked `remote_antigravity` rows retain `idempotency_key` for `QUERY_JOB`.
   - **Boot Recovery & Reconcile Expiry:** `RUNNING` local execution transitions `-> CRASHED_UNKNOWN` (`recovery_attempts = 1`) and queues 1 `audit_recovery`; simulated 2nd crash (`recovery_attempts = 2`) transitions directly `-> QUARANTINED_MANUAL` with `0` LLM calls; `RUNNING` remote execution transitions `-> RECONCILING` (`+900_000 ms`), and `reconcile_deadline_ms` expiry transitions unconditionally `RECONCILING -> QUARANTINED_MANUAL` without cross-account retry.
   - **Clean Shutdown:** `SIGTERM` handler drains, checkpoints WAL, writes `/var/lib/narin/CLEAN_SHUTDOWN`, and subsequent boot gate logs clean startup.
