# Slice 01 — Runtime, Shared Kernel & Storage (`01-runtime-and-storage`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `01-runtime-and-storage`. Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../LICENSE`](../../../LICENSE), [`../../research/rounds/r1-r2/RESEARCH_NOTES.md`](../../research/rounds/r1-r2/RESEARCH_NOTES.md), [`../../research/rounds/r1-r2/r1-red-team-report.md`](../../research/rounds/r1-r2/r1-red-team-report.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-1`, `AD-4`, `AD-6`, `AD-8`, `FORK-5`).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.1 Deployment & Memory Budget, §1.2 Component Matrix, §2.1 9 Canonical Task States, §3.1 14 Canonical SQLite Tables, §3.3 Single `DatabaseSync` + WAL Watchdog, §3.5 Streaming 512-Byte Evidence Pipeline).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1 Runtime & TypeScript Conventions, §2 `Zod v4` Validation, §3 Vertical-Slice DAG, §4.1 SQLite Discipline, §4.3 Streaming Evidence I/O, §7 Testing).
   - M4 Blueprints (Slice 01 Matrix): [`01-database-schema.md`](../../blueprints/v1.0.0/01-database-schema.md), [`02a-shared-ports.md`](../../blueprints/v1.0.0/02a-shared-ports.md), [`03b-runtime-config-schema.md`](../../blueprints/v1.0.0/03b-runtime-config-schema.md), [`04b-evidence-and-memory-sync.md`](../../blueprints/v1.0.0/04b-evidence-and-memory-sync.md#1-streaming-512-byte-offset-0-evidence-writer--reaper-01evidence-storets).
2. **Upstream Code Dependencies:** None (foundational slice establishing `package.json`, `tsconfig.json`, `tsconfig.build.json`, `src/shared/`, and `src/slices/01-runtime-and-storage/`).
3. **Node.js 24 LTS & V8 CLI Flag Contract:**
   - Runtime floor: `node >= 24.0.0` (verified `v24.15.0`) using built-in `node:sqlite` (`DatabaseSync`), `node:test`, `node:assert/strict`, and native `.ts` type stripping.
   - Mandatory V8 flags passed directly on the `node` CLI: `--max-old-space-size=128 --optimize-for-size`.
   - **`NODE_OPTIONS` Amendment (`ARCHITECTURE.md` §1.1, `CONVENTIONS.md` §1.1):** `--optimize-for-size` is disallowed inside `NODE_OPTIONS` on Node.js `v24.15.0` (fatal exit code `9`). Never place `--optimize-for-size` inside `NODE_OPTIONS`; restrict `NODE_OPTIONS` strictly to `NODE_OPTIONS="--max-old-space-size=128"` if configured.
4. **TypeScript, ESM & DAG Rules (`CONVENTIONS.md` §1.2–§1.4, §3.2):**
   - `package.json` specifies `"type": "module"`, `"engines": { "node": ">=24.0.0" }`, `"zod": "^4.0.0"` (imported strictly via `"zod/v4"`), and `"typescript"` devDependency.
   - `tsconfig.json` enables `"target": "es2024"`, `"module": "nodenext"`, `"moduleResolution": "nodenext"`, `"rootDir": "src"`, `"outDir": "dist"`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"noImplicitOverride": true`, `"noFallthroughCasesInSwitch": true`, `"forceConsistentCasingInFileNames": true`, `"verbatimModuleSyntax": true`, `"erasableSyntaxOnly": true`, `"rewriteRelativeImportExtensions": true`, `"isolatedModules": true`, `"skipLibCheck": true`.
   - `tsconfig.build.json` extends `./tsconfig.json` with `"sourceMap": false`, `"declaration": false`, `"exclude": ["src/**/*.test.ts"]`.
   - `src/shared/` imports strictly `node:*` and `zod/v4` (zero slice/app imports, zero SQL DDL).
   - `src/slices/01-runtime-and-storage/` imports strictly `../../shared/index.ts`, `node:*`, and `zod/v4`.
   - All relative imports use explicit `.ts` extensions; `enum`, `namespace`, constructor parameter properties, decorators, `require()`, `zod@^3`, `zod-to-json-schema`, and `JSON.parse(...) as T` casts are prohibited.
   - `new DatabaseSync(...)` is permitted strictly in `src/slices/01-runtime-and-storage/db.ts` (and isolated `*.test.ts` temp fixtures).

---

## Deliverables

1. **Project Manifest & Compiler Configurations (3 files):**
   - `package.json`: `"type": "module"`, `"engines": { "node": ">=24.0.0" }`, scripts (`dev`, `start`, `test`, `typecheck`, `build`) passing `--max-old-space-size=128 --optimize-for-size` directly to `node`, dependencies (`zod@^4.0.0`), devDependencies (`typescript`).
   - `tsconfig.json` and `tsconfig.build.json` matching `CONVENTIONS.md` §1.3 verbatim.

2. **Shared Kernel (`src/shared/` — 9 modules + co-located test):**
   - `src/shared/clock.ts`: `Clock` interface (`nowMs()`, `nowIsoUtc()`), `SystemClock`, `TestClock`.
   - `src/shared/types.ts`: `TaskStatus` `as const` object and `TaskStatusSchema` covering the exact **9 canonical task states** (`QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED`), `ExecutionKind` (`local_turn | local_script | remote_antigravity | audit_recovery`), `ExecutionStatus`, `AgentTier` (`fast | medium | heavy`), `AccountStatus` (`READY | COOLDOWN | DISABLED`), `OutboxStatus` (`AWAITING_APPROVAL | PENDING | DISPATCHING | ACKED | RECOVERED_SUPPRESSED | FAILED | REJECTED`), `AuditorVerdictSeverity` (`VETO_BLOCKING | WARN_DEGRADED` — explicitly NOT a task state), and `generateUuidV7(nowMs)`.
   - `src/shared/errors.ts`: `NarinError` base class and typed subclasses (`ValidationError`, `StorageError`, `SqliteBusyError`, `EvidenceError`, `DiskSpaceError`, `PathTraversalError`, `SecurityError`, `BudgetExceededError`, `LoopBreakerError`, `GuardrailError`, `VetoError`, `ConfigError`, `RateLimitError`, `ApprovalError`, `IdempotencyError`, `StagingError`, `VerificationError`, `PrivacyPolicyError`, `ConflictError`).
   - `src/shared/config.ts`: `NarinConfigSchema` (`Zod v4` with `.meta({ id: "NarinConfig", title: "Narin Runtime Configuration" })`), covering all `03b` sections (`stateDir`, `repoDir: "/var/lib/narin/repo"`, `dbPath`, `evidenceDir`, `http`, `mcp` w/ `operator_admin`, `bridge`, `channels`, `llm.tiers` + `tierHourlyTokenLimits` + `globalHourlyTokenLimit` + `ADR-0028` optional seams, `loopBreaker`, `hostOps` `unix_socket`, `packs.{web,github,ops_deploy}`, `ui.dashboard`, `setup`) and `superRefine` invariants (loopback HTTP without TLS, `certPath`/`keyPath` when TLS enabled, POSIX env-var allowlist `^[A-Z_][A-Z0-9_]{1,63}$` on `*EnvVar`/`secretRef`, `deniedPermissions` lock, `autoPromotePatchApps ⊆ managedApps`).
   - `src/shared/logger.ts`: `Logger` interface (`debug`, `info`, `warn`, `error`, `critical`) and `createRedactingLogger` scrubbing Bearer tokens, API keys, and `.env`-formatted secrets.
   - `src/shared/sqlite.ts`: Narrow `WriteTx`, `ReadTx`, and `DbSession` (`withWriteTx<T>`, `withReadTx<T>`) port interfaces requiring strictly synchronous callbacks.
   - `src/shared/ssrf.ts`: Shared SSRF-hardened egress client (`SafeEgressClient`, `node:http`/`node:https` `request({ lookup })` IP pinning, canonical IPv4/IPv6 bitmask CIDR rejection including hex `::ffff:a9fe:a9fe` & `fe80::/10`, TLS SNI `servername`, both `options.all` lookup modes, `AbortSignal`, `redirect: "manual"`, and decompressed body cap).
   - `src/shared/ports.ts`: Complete `02a` port suite: `WorkerBridgePort` (`dispatchJob`, `abortJob`, `queryJob`, `onExecStarted`, `onHeartbeat`, `onComplete`, `onQuotaExhausted`, `onPausedSleep`, `isWorkerConnected`), `WorkstationExecutorAdapter`, `AccountCredentialProvider`, `ChannelAdapterPort`, `ChannelAdapterRegistry`, `PrecedentGovernancePort`, `LlmTransportPort` (w/ `ADR-0028` seams & `LlmTransportError`), `SafeEgressClient`, `ExecutionSlotLockPort`, `HostOpsShimPort`, `ToolPackPort` (`ToolPackDescriptor`, `ToolExecutionContext`), `SearchProviderPort`, `GitHubPort`, and `DashboardUiPort`.
   - `src/shared/index.ts`: Sole public barrel for `src/shared/`, plus `src/shared/shared.test.ts`.

3. **Slice `01` Modules (`src/slices/01-runtime-and-storage/` — 7 modules + co-located tests):**
   - **Owned SQLite Tables:** `projects`, `tasks`, `executions`, `accounts`, `daemon_meta` (and initial DDL creation for all **14 canonical tables**).
   - `db.ts` (+ `db.test.ts`): `openDbSession({ dbPath, clock, logger })` opening strictly **1** `DatabaseSync` connection, applying the mandatory startup PRAGMAs (`journal_mode = WAL`, `synchronous = FULL`, `busy_timeout = 5000`, `cache_size = -2000`, `temp_store = FILE`, `mmap_size = 0`, `journal_size_limit = 16777216`, `foreign_keys = ON`), executing `withWriteTx()` strictly via `BEGIN IMMEDIATE ... COMMIT`, rejecting `Promise`/thenable returns inside `withWriteTx`/`withReadTx` with `StorageError`, and exposing `recycleReadHandle()` / `close()`.
   - `migrations.ts` (+ `migrations.test.ts`): `runMigrations(session)` creating forward-only, idempotent DDL and indexes for all **14 canonical tables** (`projects`, `tasks`, `executions`, `outbox_effects`, `accounts`, `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts`, `council_debates`, `loop_breaker_windows`, `budget_buckets`, `schedules`, `daemon_meta`) inside `withWriteTx`, tracking schema version strictly via `PRAGMA user_version = 1` (and optional `daemon_meta` entry) with **zero 15th table** and **zero FTS5 SQL triggers**.
   - `wal-watchdog.ts` (+ `wal-watchdog.test.ts`): `createWalWatchdog({ session, dbPath, walWarnBytes, logger })` running `PRAGMA wal_checkpoint(PASSIVE)` (and `RESTART`/`TRUNCATE` when idle), inspecting `state.db-wal` file size, and recycling any auxiliary read handle plus emitting a `CRITICAL` alert when `-wal > 33_554_432` bytes (`32 MiB`) and `busy === 1`.
   - `evidence-store.ts` (+ `evidence-store.test.ts`): `createEvidenceStore({ evidenceDir, clock, statfsFn, logger })` managing `/var/lib/narin/evidence/<exec_id>.log` in `O(1)` RAM:
     - Pre-write `statfs` guard (`< 10%` free triggers emergency FIFO prune, then throws `DiskSpaceError` + emits `CRITICAL` if still `< 10%`).
     - `openWriter(execId, command)`: opens FD strictly with `O_CREAT | O_RDWR | O_TRUNC` (`0o640`; **`O_APPEND` banned**), writes exact `512`-byte offset-`0` 3-line header (`0..23` `"exit_code: PENDING     \n"`, `24..63` `"timestamp: <28B UTC>\n"`, `64..511` `"command: <sanitized single-line <= 438 UTF-8 bytes code-point-safe truncated via Buffer & space-padded>\n"`), streams body chunks starting at byte offset `512` capping raw streamed output at `2_096_594` bytes so appending the `46`-byte truncation marker (`"\n[TRUNCATED: MAX_EVIDENCE_BYTES 2MB EXCEEDED]\n"`) never exceeds `2_097_152` total bytes (`MAX_EVIDENCE_BYTES = 2 * 1024 * 1024`), and `finalize(exitCode, finishedIso)` overwrites bytes `0..63` in-place via positional `fs.writeSync(fd, patchBuf, 0, 64, 0)` + `fs.fsyncSync(fd)` + `fs.closeSync(fd)`.
     - `verifyEvidenceHeader(evidencePath)`: canonicalizes via `fs.realpathSync()`, enforces containment inside canonical `evidenceDir + path.sep`, reads bytes `0..511`, asserts non-`PENDING` integer `exit_code`, valid ISO-8601 UTC `timestamp`, and non-empty `command`.
     - `reapExpired()`: enforces **14-day TTL AND 256 MiB (`268_435_456` bytes) global FIFO cap** (oldest closed logs evicted first).
   - `cgroup-telemetry.ts` (+ `cgroup-telemetry.test.ts`): `createCgroupTelemetry({ cgroupEventsPath, stateDir, session, logger })` reading Linux cgroup v2 `memory.events` (`oom`, `oom_kill`), comparing deltas against persisted `daemon_meta` counters, inspecting `/var/lib/narin/CLEAN_SHUTDOWN`, `/var/lib/narin/heartbeat_liveness`, and `systemd` `Result=oom-kill` without ever invoking `dmesg`.
   - `repositories.ts` (+ `repositories.test.ts`): Synchronous `Zod v4`-validated repositories (`ProjectRepo`, `TaskRepo`, `ExecutionRepo`, `AccountRepo`, `DaemonMetaRepo`) operating strictly via `DbSession`.
   - `index.ts`: Public Slice `01` barrel exporting `DbSession`, `openDbSession`, `runMigrations`, `WalWatchdog`, `EvidenceStore`, `HealthTelemetry`, and core repositories.

4. **Ordered Implementation Sub-Steps:**
   1. Initialize `package.json`, `tsconfig.json`, and `tsconfig.build.json` (`zod@^4.0.0`, `typescript`).
   2. Implement `src/shared/*` (`clock`, `types`, `errors`, `config`, `logger`, `sqlite`, `ssrf`, `ports`, `index.ts`) and `shared.test.ts`.
   3. Implement `db.ts`, `migrations.ts` (14 canonical tables, `PRAGMA user_version`), and co-located tests.
   4. Implement `repositories.ts`, `wal-watchdog.ts`, and co-located tests.
   5. Implement `evidence-store.ts`, `cgroup-telemetry.ts`, `index.ts`, and co-located tests.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/shared/*.test.ts src/slices/01-runtime-and-storage/*.test.ts`
2. **Deterministic & Adversarial Test Assertions (`CONVENTIONS.md` §7.3):**
   - **PRAGMA & Transaction Discipline:** Verify all 8 startup PRAGMAs (`WAL`, `FULL`, `busy_timeout=5000`, `cache_size=-2000`, `temp_store=FILE`, `mmap_size=0`, `journal_size_limit=16777216`, `foreign_keys=ON`), verify `withWriteTx` executes `BEGIN IMMEDIATE`, and verify returning a Promise inside `withWriteTx`/`withReadTx` throws `StorageError`.
   - **14-Table & Zero-Trigger Migration:** Run `runMigrations` twice, assert `PRAGMA user_version = 1`, assert `sqlite_master` contains strictly the `14` canonical tables (zero 15th table), and assert `0` `CREATE TRIGGER` objects exist.
   - **WAL Watchdog:** Hold an external read snapshot while generating `> 32 MiB` WAL growth; assert `busy === 1` emits `CRITICAL` and recycles any auxiliary reader, and closing the snapshot allows `TRUNCATE` to zero `-wal`.
   - **512-Byte Evidence Pipeline:** Verify `pwrite` updates bytes `0..63` without corrupting body bytes starting at offset `512`; verify multi-byte UTF-8 commands (CJK/emoji) truncate cleanly at `<= 438` bytes with zero malformed UTF-8 sequences; verify `> 2 MiB` writes stop at `2_096_594` body bytes + `46`-byte truncation marker (`2_097_152` total bytes); verify `verifyEvidenceHeader` rejects `PENDING`, `0`-byte files, and symlink/path escapes; verify reaper enforces `14d` TTL and `256 MiB` FIFO cap; verify `< 10%` `statfs` triggers emergency prune and throws `DiskSpaceError`.
   - **Unprivileged OOM Telemetry:** Simulate cgroup v2 `memory.events` `oom_kill` increment + missing `CLEAN_SHUTDOWN` and confirm OOM detection without invoking `dmesg`.
   - **SSRF Guard (`src/shared/ssrf.ts`):** Verify canonical IPv4/IPv6 bitmask rejection (`169.254.0.0/16`, hex `::ffff:a9fe:a9fe`, `fe80::/10`, `0.0.0.0/8`, `::/128`, RFC1918, CGNAT, loopback), bracketed IPv6 handling, `redirect: "manual"`, IP-pinned `request({ lookup })` w/ `options.all` and TLS SNI, and decompressed size limits.
   - **Resource & Workspace Cleanliness:** Assert `process.memoryUsage().rss < 185 * 1024 * 1024`, all test temp dirs cleaned in `afterEach`/`finally`, and `git status --porcelain` free of `.db*` or untracked test artifacts.
