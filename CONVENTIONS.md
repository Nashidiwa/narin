# Engineering & Documentation Conventions (`narin`)

> **Status & Provenance:** Authoritative Sub-Phase 2 conventions specification derived from [`./AGENTS.md`](./AGENTS.md), [`./CONCEPT.md`](./CONCEPT.md), [`./LICENSE`](./LICENSE), [`./ARCHITECTURE.md`](./ARCHITECTURE.md), [`./docs/research/RESEARCH_NOTES.md`](./docs/research/RESEARCH_NOTES.md), [`./docs/research/RED_TEAM_REPORT.md`](./docs/research/RED_TEAM_REPORT.md), and [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) (`AD-1`..`AD-9`, `FORK-1`..`FORK-5` Recommended Defaults).
> **Scope Note (`FORK-5`):** All conventions below govern the primary **TypeScript on Node.js 24 LTS** stack. If `FORK-5` triggers (`<= 384 MB` micro-VPS or Docker-on-512MB), the Go fallback preserves identical vertical-slice boundaries, SQLite PRAGMAs, 14 canonical tables, 9 task states, trust boundaries, and `FORK-1`..`FORK-4` port contracts using Go idioms.

---

## 1. Runtime & TypeScript Conventions

### 1.1 Node.js 24 LTS Execution Modes & Memory Flags

- **Runtime Floor:** `node >= 24.0.0` (verified on `node v24.15.0`).
- **Mandatory V8 Heap Guard (Node 24 CLI Constraint):**
  - On Node.js `v24.15.0`, `--optimize-for-size` is disallowed inside `NODE_OPTIONS` (fatal startup exit code `9`). This explicitly amends M1's initial `NODE_OPTIONS` string in [`./docs/research/RESEARCH_NOTES.md`](./docs/research/RESEARCH_NOTES.md) so `package.json` scripts and `systemd` `ExecStart` never place `--optimize-for-size` inside `NODE_OPTIONS`.
  - When `NODE_OPTIONS` is set, restrict it strictly to `NODE_OPTIONS="--max-old-space-size=128"`, and pass `--optimize-for-size` exclusively as a direct `node` CLI flag alongside `--max-old-space-size=128`:
    ```text
    node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js
    ```
- **Execution Modes:**

  | Mode | Command | Mechanism | Output |
  |---|---|---|---|
  | **Development** | `node --max-old-space-size=128 --optimize-for-size --watch src/app/daemon.ts` (or `node --max-old-space-size=128 --optimize-for-size src/app/daemon.ts`) | Node 24 native `.ts` type stripping | Zero transpile daemon overhead |
  | **Test Suite** | `node --max-old-space-size=128 --optimize-for-size --test` | Node 24 native `.ts` type stripping + `node:test` | Runs `src/**/*.test.ts` directly |
  | **CI Typecheck** | `tsc --noEmit` | Full TypeScript compiler check (`tsconfig.json`) | Zero emit; enforces strict flags |
  | **Production Build** | `tsc -p tsconfig.build.json` | Clean ESM JavaScript emit (`src/` -> `dist/`) | Compiled `dist/**/*.js` |
  | **Production Daemon** | `node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js` | Native ESM execution under `systemd` | Zero runtime type-stripping cost |

### 1.2 Strict ESM & Import Path Rules

- `package.json` MUST specify `"type": "module"` and `"engines": { "node": ">=24.0.0" }`.
- **Relative Imports in `src/`:** Every relative import MUST include the explicit **`.ts`** extension (e.g., `import { openDb } from "./db.ts";`, `import type { Clock } from "../../shared/index.ts";`).
  - Native Node 24 `.ts` execution resolves `./dep.ts` directly, and TypeScript's `"rewriteRelativeImportExtensions": true` rewrites `./dep.ts` to `./dep.js` in `dist/` during `tsc -p tsconfig.build.json`.
  - **Banned:** Extensionless relative imports (`./dep`), implicit directory imports (`../shared` instead of `../shared/index.ts`), and `.js` relative specifiers inside `.ts` source files (`./dep.js`).
- **Node Built-Ins:** Always import built-in modules via the explicit `node:` specifier (`node:sqlite`, `node:http`, `node:fs`, `node:path`, `node:crypto`, `node:child_process`, `node:test`, `node:assert/strict`, `node:events`, `node:stream`, `node:os`).
- **CommonJS Ban:** `require()`, `module.exports`, `__dirname`, and `__filename` are prohibited in `src/` (use `import.meta.dirname` and `import.meta.filename`).

### 1.3 `tsconfig.json` & `tsconfig.build.json` Standards

- **`tsconfig.json` (Base & CI Typecheck):**
  ```json
  {
    "compilerOptions": {
      "target": "es2024",
      "module": "nodenext",
      "moduleResolution": "nodenext",
      "rootDir": "src",
      "outDir": "dist",
      "strict": true,
      "noUncheckedIndexedAccess": true,
      "noImplicitOverride": true,
      "noFallthroughCasesInSwitch": true,
      "forceConsistentCasingInFileNames": true,
      "verbatimModuleSyntax": true,
      "erasableSyntaxOnly": true,
      "rewriteRelativeImportExtensions": true,
      "isolatedModules": true,
      "skipLibCheck": true
    },
    "include": ["src/**/*.ts"]
  }
  ```
  - Use `"rewriteRelativeImportExtensions": true` rather than `"allowImportingTsExtensions": true` (`TS5096` blocks emit under `allowImportingTsExtensions`).
- **`tsconfig.build.json` (Production Emit):**
  ```json
  {
    "extends": "./tsconfig.json",
    "compilerOptions": {
      "sourceMap": false,
      "declaration": false
    },
    "exclude": ["src/**/*.test.ts"]
  }
  ```

### 1.4 Banned TypeScript Constructs

Enforced by `"erasableSyntaxOnly": true` and `"verbatimModuleSyntax": true`:

1. **`enum`** -> Use `as const` objects with derived union types (e.g., `TaskStatus` covering the 9 canonical states: `QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED`) or `z.enum([...])`.
2. **`namespace`** (runtime or declaration-merged) -> Use ES modules.
3. **Constructor parameter properties** (`constructor(private readonly db: DatabaseSync) {}`) -> Declare fields explicitly on the class and assign in the constructor body.
4. **Experimental / legacy decorators** (`@decorator`) and `export =` / `import x = require(...)`.
5. **Ambiguous type imports** -> All type-only imports/exports MUST use `import type` / `export type` or inline `type` modifiers (`import { DbSession, type WriteTx } from "./db.ts";`).

---

## 2. Validation Conventions (`Zod v4`)

### 2.1 Locked Library & Import Standard

- **Dependency:** `"zod": "^4.0.0"` (`AD-1`, [`./docs/research/RESEARCH_NOTES.md` §4](./docs/research/RESEARCH_NOTES.md)).
- **Canonical Import:**
  ```ts
  import { z } from "zod/v4";
  ```
- **Explicitly Banned:**
  - `zod@^3` (`Zod v3`) — high `tsc` type-instantiation overhead, heap churn, and `_parse` peer incompatibility with MCP SDK v2.
  - `zod-to-json-schema` — obsolete external package.
  - `zod/v4-mini` (`zod/mini`) as primary schema API — functional wrappers risk tree-shaking stripping `.describe()` / `.meta()` metadata.

### 2.2 JSON Schema & Standard Schema Interop

- **Native JSON Schema Generation:** Use `z.toJSONSchema(schema)` for `@modelcontextprotocol/server` v2 tool `inputSchema` / `outputSchema` registration and config/frontmatter schema export.
- **Metadata Discipline:** Attach `.describe("...")` on MCP tool fields and `.meta({ id, title })` on top-level exported contract schemas.
- **Single Source of Truth:** Derive static TypeScript types exclusively via `export type X = z.infer<typeof XSchema>;`. Duplicate manual interfaces that can drift from Zod schemas are prohibited.

### 2.3 Trust Boundary Parsing Rules

- **No Unchecked `.parse()` on Untrusted Input:** Call `.safeParse()` (or `.decode()` for encoded inputs) at every external boundary and map failures to typed `ValidationError` responses without crashing the daemon.
- **No Blind Casts:** `JSON.parse(...) as T` and `yaml.parse(...) as T` are prohibited across `src/`.
- **Mandatory Trust Boundaries:**
  1. **Inbound MCP (`/mcp`) & HTTP Liaison API:** Validate request bodies/params with `.safeParse()`, rejecting invalid payloads with JSON-RPC `-32602` or HTTP `400`.
  2. **Outbound Workstation Bridge (`/bridge/ws`):** Validate every incoming and outgoing WebSocket control frame (`JOB_DISPATCH`, `DELIVERED`, `EXEC_STARTED`, `HEARTBEAT`, `JOB_RESULT`, `QUOTA_EXHAUSTED`, `PAUSED_SLEEP`, `QUERY_JOB`).
  3. **YAML Frontmatter & Config Files (`agents/*.md`, `playbooks/*.md`, `memory/**/*.md`, `principles.md`, `narin.config.yaml`):** Parse with `yaml` (`ISC`), validate with `Zod v4` `.safeParse()`. On failure, retain `agents_registry.last_good_json` (or last-known-good `daemon_meta` snapshot) and emit a `CRITICAL` alert.
  4. **LLM Structured Outputs (Router, `escalate_turn`, Council JSON-diff, Auditor):** Parse JSON and validate via `.safeParse()`. On failure, consume `llm_turn_count` budget, log `WARN_DEGRADED` or deterministic fallback, never coerce `any`.
  5. **Outbound Channel Payloads (Discord / HTTP / CLI):** Enforce payload caps, `idempotency_key` format, and secret redaction prior to dispatch.

---

## 3. Vertical-Slice Module Organization (`M2 -> M3` Contract)

Every slice directory under `src/slices/` maps **1:1** to [`./ARCHITECTURE.md`](./ARCHITECTURE.md) and `docs/roadmap/v1/01..06-*.md`.

### 3.1 Concrete Directory & File Tree

```text
src/
├── shared/                              # Pure cross-cutting primitives (0 SQL DDL, 0 domain logic)
│   ├── clock.ts                         # Clock interface, SystemClock, TestClock contract
│   ├── config.ts                        # Env/runtime constants & Zod v4 config schema
│   ├── errors.ts                        # Typed NarinError hierarchy
│   ├── logger.ts                        # Structured JSON logger w/ secret redaction
│   ├── ports.ts                         # FORK-1..FORK-4 ports (WorkerBridgePort, WorkstationExecutorAdapter, etc.)
│   ├── sqlite.ts                        # Narrow WriteTx / ReadTx / DbSession port types
│   ├── types.ts                         # Canonical 9 TaskStatus constants & branded IDs
│   └── index.ts                         # ONLY public barrel imported by slices & app
│
├── slices/
│   ├── 01-runtime-and-storage/          # Roadmap: 01-runtime-and-storage.md
│   │   ├── db.ts                        # Single DatabaseSync connection, PRAGMAs, BEGIN IMMEDIATE serializer
│   │   ├── migrations.ts                # Forward-only DDL for the 14 canonical SQLite tables
│   │   ├── wal-watchdog.ts              # wal_checkpoint(PASSIVE/RESTART) & >32 MiB busy watchdog
│   │   ├── evidence-store.ts            # /var/lib/narin/evidence 512B 3-line header, 14d+256MB FIFO, <10% statfs
│   │   ├── cgroup-telemetry.ts          # cgroup v2 memory.events & 10s heartbeat_liveness
│   │   ├── repositories.ts              # Core CRUD repos (projects, tasks, executions, accounts, daemon_meta)
│   │   └── index.ts                     # Public Slice 01 contract
│   │
│   ├── 02-guardrails-and-recovery/      # Roadmap: 02-guardrails-and-recovery.md
│   │   ├── child-runner.ts              # Streaming spawn(), max_concurrent_local_scripts=1, 15s timeout, 2 MiB cap
│   │   ├── loop-breaker.ts              # (source_channel, dedup_fingerprint, project_id) + task_id + global cap
│   │   ├── budget-breaker.ts            # Pre-call worst-case token reservation & reconciliation
│   │   ├── outbox.ts                    # Transactional outbox idempotency_key (exec_id:step)
│   │   ├── boot-recovery.ts             # Sync boot gate: CRASHED_UNKNOWN / RECONCILING -> QUARANTINED_MANUAL
│   │   ├── shutdown.ts                  # SIGTERM/SIGINT CLEAN_SHUTDOWN marker & graceful drain
│   │   └── index.ts                     # Public Slice 02 contract
│   │
│   ├── 03-governance-and-memory/        # Roadmap: 03-governance-and-memory.md
│   │   ├── frontmatter-schemas.ts       # Zod v4 schemas for agents, playbooks, memory, principles
│   │   ├── git-sync.ts                  # One-way Git .md -> SQLite sync, clean-Git gate, disabled marking
│   │   ├── principles.ts                # Core Rules reader + proposed_precedents staging/approval
│   │   ├── memory-store.ts              # Temp-file+rename .md write + atomic memory_files/memory_fts + micro-batch
│   │   ├── memory-search.ts             # FTS5 BM25 + tag-filtered search service
│   │   ├── doc-reader.ts                # fs.realpathSync() root-jailed doc reader
│   │   └── index.ts                     # Public Slice 03 contract
│   │
│   ├── 04-llm-gateway-and-council/      # Roadmap: 04-llm-gateway-and-council.md
│   │   ├── llm-client.ts                # Abort-safe external LLM HTTP client + pre-reserved budget hook
│   │   ├── tool-registry.ts             # Capability compiler (read-only lock on fast Liaison turns)
│   │   ├── hybrid-router.ts             # Deterministic 0-token router + Project Gatekeeper
│   │   ├── turn-runner.ts               # Single-turn agent execution + Evidence Gate
│   │   ├── escalation.ts                # escalate_turn (already_escalated + persistent escalation_count<=1)
│   │   ├── council-debate.ts            # Conflict-only 2-round JSON-diff debate (council_debates)
│   │   ├── auditor.ts                   # Exception-only Auditor + 10% sampling + VETO_BLOCKING/WARN_DEGRADED
│   │   └── index.ts                     # Public Slice 04 contract
│   │
│   ├── 05-mcp-hub-and-quota-pool/       # Roadmap: 05-mcp-hub-and-quota-pool.md
│   │   ├── auth.ts                      # timingSafeEqual scoped Bearer tokens (read_only / append_only / bridge)
│   │   ├── inbound-mcp.ts               # @modelcontextprotocol/server /mcp Streamable HTTP + /memory/external/ cap
│   │   ├── outbound-bridge.ts           # Outbound TLS WS / Pull-Queue, 15s ping/pong, session_epoch, 5s/15s lease
│   │   ├── quota-pool.ts                # relative retry_after_ms, backoff, LIMIT 1 SLEEPING_QUOTA wakeup
│   │   ├── runner-client.ts             # Workstation runner logic (agy -p, worktree, idempotency, sleep detect)
│   │   └── index.ts                     # Public Slice 05 contract
│   │
│   └── 06-channels-scheduler-hardening/ # Roadmap: 06-channels-scheduler-hardening.md
│       ├── discord-adapter.ts           # Cache-trimmed oceanic.js or ws + discord-api-types + /about
│       ├── http-api.ts                  # Minimal authenticated HTTP Liaison API + GET /source
│       ├── cli-adapter.ts               # Local CLI command handler (/status, /run, /approve, /quota)
│       ├── scheduler.ts                 # croner + schedules next_run_at 0-token probes, WAL & evidence GC ticks
│       ├── ops-shim.ts                  # narin-ops allowlisted host control shim client
│       └── index.ts                     # Public Slice 06 contract
│
└── app/                                 # Thin composition roots (process wiring & signals only)
    ├── daemon.ts                        # VPS Control Plane systemd entrypoint
    ├── cli.ts                           # Operator CLI entrypoint
    └── runner.ts                        # Workstation local-runner entrypoint
```

### 3.2 Strict Cross-Slice Dependency DAG Rules

1. **Acyclic Downward-Only DAG:**
   - `src/shared/` -> imports ONLY `node:*` and `zod/v4`. Zero imports from `src/slices/*` or `src/app/*`.
   - `src/slices/0N-*/` -> imports ONLY `src/shared/index.ts` and the public `index.ts` of strictly lower-numbered slices (`0M-*/index.ts` where `M < N`).
   - `src/app/*.ts` -> imports `src/shared/index.ts` and `src/slices/01..06/index.ts`.
   - `src/app/runner.ts` runs on the developer workstation (never opening VPS `state.db`), importing ONLY `src/shared/index.ts` and bridge/runner exports from `src/slices/05-mcp-hub-and-quota-pool/index.ts`.
2. **Zero Horizontal or Upward Imports:** No slice may import from a higher-numbered slice (`M > N`). Lower slices communicate upward solely via injected callbacks/port interfaces wired in `src/app/daemon.ts` or SQLite polling.
3. **Zero Deep Internal Imports:** Importing `../01-runtime-and-storage/db.ts` from outside `01-runtime-and-storage` is strictly prohibited. Only `../01-runtime-and-storage/index.ts` is public API.
4. **Zero Circular Dependencies:** Both inter-slice and intra-slice module graphs MUST remain strictly acyclic.
5. **Single SQLite Ownership Rule (`M1 Invariant #5`):**
   - `src/slices/01-runtime-and-storage/` exclusively owns `new DatabaseSync(...)`, PRAGMA setup, `migrations.ts`, the `BEGIN IMMEDIATE` write serializer, and `wal-watchdog.ts`.
   - Instantiating `new DatabaseSync(...)` elsewhere in `src/` (outside `01-runtime-and-storage/db.ts`, an isolated workstation `runner-client` ledger if configured, or `*.test.ts` temp fixtures) is prohibited.
   - Slices `02..06` perform all VPS database operations exclusively via Slice `01` repositories and `DbSession.withWriteTx()` / `DbSession.withReadTx()`.
6. **Configurable Fork Port Isolation (`FORK-1`..`FORK-5`):**
   - `src/shared/ports.ts` isolates unresolved architectural forks behind typed interfaces so downstream M3/M4 specs proceed on Recommended Defaults without coupling core logic: `WorkerBridgePort` (`FORK-1`), `WorkstationExecutorAdapter` and `AccountCredentialProvider` (`FORK-2`), `ChannelAdapterRegistry` (`FORK-3`), and `PrecedentGovernancePort` (`FORK-4`), while keeping DDL, JSON schemas, and state transitions runtime-neutral (`FORK-5`).

---

## 4. SQLite & I/O Conventions

### 4.1 Connection & Transaction Discipline (`node:sqlite`, `M1 Invariant #5`)

- **Single Serialized Connection:** Open **1** `DatabaseSync` handle in `01-runtime-and-storage/db.ts` on the single Node.js event-loop thread (or 1 serialized writer + max 1 short-lived synchronous reader whose `withReadTx()` helper **never** spans an `await`).
- **Canonical 14 Tables:** `projects`, `tasks`, `executions`, `outbox_effects`, `accounts`, `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts`, `council_debates`, `loop_breaker_windows`, `budget_buckets`, `schedules`, `daemon_meta`.
- **Mandatory PRAGMA Baseline (executed immediately on open):**
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA busy_timeout = 5000;
  PRAGMA cache_size = -2000;
  PRAGMA temp_store = FILE;
  PRAGMA mmap_size = 0;
  PRAGMA journal_size_limit = 16777216;
  PRAGMA foreign_keys = ON;
  ```
- **Write Transactions (`BEGIN IMMEDIATE` Only):**
  - Every mutating transaction MUST run inside `withWriteTx()` using `BEGIN IMMEDIATE ... COMMIT`.
  - Multi-statement `DEFERRED` (`BEGIN`) transactions that read and subsequently upgrade to writes are prohibited (they bypass `busy_timeout` and raise immediate `SQLITE_BUSY` / `ERR_SQLITE_ERROR`).
  - All callbacks passed to `withWriteTx()` and `withReadTx()` MUST be 100% synchronous (`await` inside a transaction callback is banned).
- **WAL Checkpoint Watchdog:**
  - Periodic `PRAGMA wal_checkpoint(PASSIVE)` (and `RESTART` / `TRUNCATE` when idle).
  - If `state.db-wal` exceeds `32 MiB` (`33_554_432` bytes) and `busy === 1`, force-recycle any auxiliary read handle and emit a `CRITICAL` alert to Auditor/Liaison.

### 4.2 FTS5 & `/memory` Sync Rules (`M1 Invariant #4`)

- **Zero SQL Triggers on FTS5:** `CREATE TRIGGER` statements syncing `memory_files` -> `memory_fts` are prohibited (`6.35x` autocommit write penalty).
- **Crash-Safe Write Order:**
  1. Write `/memory/<subdir>/<file>.md` to a sibling temp file (`<file>.md.tmp.<uuid>`), call `fs.fsyncSync(fd)` and `fs.closeSync(fd)`, and atomically `fs.renameSync(tmpPath, targetPath)`.
  2. Immediately update `memory_files` (with SHA-256 `fts_indexed_hash`) and `memory_fts` inside a **single `BEGIN IMMEDIATE` transaction**.
- **Startup / Re-Sync Micro-Batches:** Batch FTS5 reconciliation ONLY on startup or manual re-sync, bounded by **both `<= 25` files AND `<= 512 KB` raw text per `BEGIN IMMEDIATE` transaction**, yielding via `setImmediate` between batches.

### 4.3 Streaming Child Process & Evidence I/O (`M1 Invariants #1 & #5`)

- **Banned APIs:** `child_process.exec()`, `child_process.execSync()` on unbounded output, and `chunks.push(chunk)` in-memory stdout/stderr accumulation arrays are **strictly banned**.
- **Mandatory Streaming Runner (`02-guardrails-and-recovery/child-runner.ts`):**
  - Spawn strictly with `child_process.spawn(cmd, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] })` against allowlisted commands.
  - Serialize execution via **`max_concurrent_local_scripts = 1`** async mutex so worst-case burst stays below `MemoryMax=256M` (`185 + 8 + 40 = 233 MB`).
  - Enforce wall-clock **`timeout_ms = 15_000`** and strict total file cap **`MAX_EVIDENCE_BYTES = 2 * 1024 * 1024`** (`2_097_152` bytes). Reserve the `46`-byte truncation marker (`"\n[TRUNCATED: MAX_EVIDENCE_BYTES 2MB EXCEEDED]\n"`) inside the `2_096_640`-byte body budget (`2_096_594` max streamed body bytes + `46`-byte marker = `2_097_152` total file bytes). On cap breach, write only up to `2_096_594` body bytes, append the `46`-byte marker, and terminate (`SIGTERM` -> `2_000 ms` -> `SIGKILL`).
- **Disk Evidence Store (`01-runtime-and-storage/evidence-store.ts`):**
  - Root directory: **`/var/lib/narin/evidence`** (never `/tmp/evidence`).
  - Global retention: **14-day TTL AND 256 MB global FIFO cap**, plus `< 10%` free disk `statfs` emergency guard halting non-critical writes and emitting `CRITICAL`.
- **Unified Fixed 512-Byte Offset-0 3-Line Evidence Header Strategy:**
  - Zero `2 MB` RAM buffering; body streams sequentially starting at byte offset **`512`**.
  - Open FD strictly with `O_CREAT | O_RDWR | O_TRUNC` (mode `0o640`); **`O_APPEND` is strictly banned** because POSIX/Linux `O_APPEND` overrides positional `pwrite` at offset `0`. Write an exact **`512`-byte** header block at offset `0`:
    - **Bytes `0..23` (`24` bytes):** `"exit_code: PENDING     \n"` (`"exit_code: "` [11B] + `"PENDING".padEnd(12, " ")` [7B + 5 spaces = 12B] + `"\n"` [1B]).
    - **Bytes `24..63` (`40` bytes):** `"timestamp: <ISO-8601 UTC padded>\n"` (`"timestamp: "` [11B] + 28-char space-padded ISO-8601 UTC timestamp + `"\n"` [1B]).
    - **Bytes `64..511` (`448` bytes):** `"command: <sanitized single-line>\n"` (`"command: "` [9B] + `\r`/`\n`-stripped command truncated to `<= 438` UTF-8 bytes at a valid UTF-8 code-point boundary via `Buffer`-based byte slicing—never naive `String.prototype.slice(0, 438)`—and padded with ASCII spaces to exact `438` bytes + `"\n"` [1B]).
  - Stream child `stdout`/`stderr` starting at byte offset `512` (`2_096_640` maximum body budget within `MAX_EVIDENCE_BYTES = 2 * 1024 * 1024`, capping raw streamed output at `2_096_594` bytes so the `46`-byte truncation marker never exceeds `2_097_152` total bytes).
  - On child exit, format exact `64`-byte `patchBuf` (24-byte final `exit_code` line + 40-byte completion `timestamp` line) and overwrite bytes `0..63` in-place via positional `fs.writeSync(fd, patchBuf, 0, 64, 0)`, followed by `fs.fsyncSync(fd)` and `fs.closeSync(fd)`.

---

## 5. Discord, Host Hardening & Memory Conventions

### 5.1 Discord Client Constraints (`FORK-3` Default)

- **Explicitly Banned:** Unconfigured `discord.js` (unbounded guild/member/channel/message Map caches expand 80–200+ MB over 24/7 operation).
- **Allowed Clients:**
  - **Primary:** Cache-trimmed `oceanic.js` with minimal Gateway Intents and `collectionLimits` set to `0` across messages, members, users, presences, threads, emojis, stickers, and voice states.
  - **Alternative:** Minimal `ws` + `discord-api-types` Gateway v10 + REST client with zero entity cache.
- **Channel Discipline:** Coalesce `SLEEPING_QUOTA` `INFO` alerts (max 1 per exhaustion episode) and expose `/about` with the AGPL-3.0 §13 Corresponding Source link.

### 5.2 Heap, `systemd` & Cgroup v2 Discipline (`M1 Invariant #3`)

- **Process Flags:** Pass `--max-old-space-size=128 --optimize-for-size` directly on the `node` CLI (`ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js`). When `NODE_OPTIONS` is configured, restrict it strictly to `NODE_OPTIONS="--max-old-space-size=128"` (never include `--optimize-for-size`, which causes Node 24 exit code `9`).
- **`systemd` Unit Limits (`narin.service`):**
  - `User=narin`, `DynamicUser=no`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, **`StateDirectory=narin`**, **`ReadWritePaths=/var/lib/narin`**, `MemoryHigh=200M`, `MemoryMax=256M`.
- **Unprivileged OOM Telemetry (No `dmesg`):**
  - Inspect Linux cgroup v2 `memory.events` (`oom`, `oom_kill`), `systemd` `Result=oom-kill`, 10s `/var/lib/narin/heartbeat_liveness`, and `/var/lib/narin/CLEAN_SHUTDOWN` (`SIGTERM`/`SIGINT` marker).
  - Invoking `dmesg` from the daemon is banned (`EPERM` under `ProtectKernelLogs=yes` / `dmesg_restrict=1`).

---

## 6. Markdown, Frontmatter & Documentation Standards

### 6.1 Repository Prose, Naming & Links

- **Language:** **100% pure technical English** across all repository files, specs, frontmatter, and memory logs. Zero conversational filler, zero casual pronouns, zero non-English prose.
- **Filenames:**
  - Root governance/spec documents: `UPPER_SNAKE_CASE.md` (`AGENTS.md`, `CONCEPT.md`, `ARCHITECTURE.md`, `CONVENTIONS.md`, `TASK_BOARD.md`).
  - Subdirectory specs, roadmaps, blueprints, agents, playbooks: `kebab-case.md` (e.g., `01-runtime-and-storage.md`).
  - Memory logs: `YYYY-MM-DD-<kebab-slug>.md` (and `/memory/external/<id>.md` for inbound MCP appends).
- **Link Integrity:** Use relative Markdown links (`./file.md`, `../folder/file.md`) **only** for files currently committed/existing in the repository. Uncreated future deliverables (roadmap/blueprint/source paths prior to creation) MUST be formatted as inline code rather than unresolved Markdown hyperlinks.

### 6.2 YAML Frontmatter & Governance Rules

All frontmatter is parsed with `yaml` (`ISC`) and validated with `Zod v4`:

- **`/agents/<id>.md`:** `id`, `name`, `role` (`liaison | dispatcher | auditor | worker`), `default_tier` (`fast | medium | heavy`), `allowed_tools` (`string[]`), `triggers` (`string[]`), `enabled` (`boolean`), `version` (`number`).
- **`/playbooks/<id>.md`:** `id`, `title`, `domain`, `severity`, `triggers` (`string[]`), `required_evidence` (`boolean`), `version` (`number`).
- **`/memory/**/*.md`:** `id`, `timestamp` (ISO-8601 UTC), `tags` (`project:*`, `topic:*`, `severity:*`), `source` (`council | local_script | mcp_external | human`), `project_id` (`string`), `evidence_path` (`string`, optional).
- **`principles.md` & `Rolling Precedents` (`FORK-4` Default):**
  - Partitioned strictly into `## Core Rules` (~20–30 lines, human-only) and `## Rolling Precedents` (~70-line cap).
  - Autonomous runtime writes to `principles.md` are banned. Candidate precedents stage in SQLite `proposed_precedents` and apply to `principles.md` solely via human `/approve`.
- **Static Clean-Git Check Scope (`M1 Invariant #4`):** Pre-sync clean-Git checks inspect tracked `/agents`, `/playbooks`, and `principles.md` (aborting on `.git/index.lock` or `<<<<<<<`/`=======`/`>>>>>>>` markers) while explicitly excluding runtime `/memory/external/`, `/var/lib/narin/evidence/`, and `state.db*`.

### 6.3 Evidence Pointer Contract

- Task results and incident reports MUST reference disk `evidence_path` (e.g., `/var/lib/narin/evidence/exec_01J...log`), never embedding unbounded raw logs in Markdown or SQLite.
- Runtime Completion Gate verifies canonical path containment, `bytes > 0`, and a valid 512-byte offset-0 3-line header (integer `exit_code`, valid ISO-8601 `timestamp`, non-empty `command`) before transitioning any task to `COMPLETED`.

---

## 7. Testing & Verification Conventions

### 7.1 Built-In Runner & Zero-Build Execution

- **Runner & Assertions:** Use `node:test` (`describe`, `it`, `test`, `beforeEach`, `afterEach`) and `node:assert/strict`.
- **Command:** `node --max-old-space-size=128 --optimize-for-size --test` (executes `src/**/*.test.ts` directly via Node 24 native `.ts` type stripping under the production V8 memory guard).
- **Placement:** Co-locate unit tests alongside source files (`src/slices/01-runtime-and-storage/db.test.ts`), excluded from production JS emit via `tsconfig.build.json`.

### 7.2 Isolation & Zero-Leakage Discipline

- **Temp Directories:** Allocate an isolated directory per test via `fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"))` and remove it unconditionally in `afterEach` / `finally` (`fs.rmSync(dir, { recursive: true, force: true })`).
- **Database Isolation:** Open test SQLite instances inside the isolated temp directory using the identical production PRAGMA baseline. Tests MUST NEVER touch `/var/lib/narin/state.db` or write `.db*` artifacts into the repository workspace.
- **Zero Leftovers:** Local and CI verification fail if `git status --porcelain` shows untracked test artifacts or temporary directories persist after test completion.

### 7.3 Deterministic Mocking & Required Adversarial Test Cases

- **Port Injection:** Inject `Clock`, LLM HTTP client, Discord gateway/REST adapter, workstation WebSocket bridge, and `narin-ops` shim via explicit interfaces (`src/shared/ports.ts`). Live external network calls and live host `systemd` mutations are prohibited inside `node --test` suites.
- **Mandatory Concurrency & Failure-Mode Suites per Slice:**
  - **Slice 01 (`01-runtime-and-storage`):** `BEGIN IMMEDIATE` serialization, `WAL` + `synchronous = FULL`, `wal_checkpoint` watchdog under a simulated stalled reader, 512-byte offset-0 3-line header `pwrite` (`fs.writeSync(fd, patchBuf, 0, 64, 0)`) + `fsyncSync`, 14d/256 MB FIFO reaper, and `< 10%` `statfs` guard.
  - **Slice 02 (`02-guardrails-and-recovery`):** Streaming `child-runner.ts` (`max_concurrent_local_scripts = 1`, `15_000 ms` timeout, `2 MiB` truncation in `O(1)` RAM), `(source_channel, dedup_fingerprint, project_id)` Loop Breaker evasion resistance, pre-call Budget reservation + abort reconciliation, boot recovery `RUNNING` -> `CRASHED_UNKNOWN` / `RECONCILING` -> `reconcile_deadline_ms` expiry -> `QUARANTINED_MANUAL` (`recovery_attempts <= 1`).
  - **Slice 03 (`03-governance-and-memory`):** Dirty-Git `.git/index.lock` / `<<<<<<<` rejection with `/memory/external/` excluded + `last_good_json` retention, `disabled` agent marking on deleted `.md`, atomic `.md` temp-file+`renameSync` before `memory_files` + `memory_fts` commit, startup micro-batch cap (`<= 25` files, `<= 512 KB`).
  - **Slice 04 (`04-llm-gateway-and-council`):** `fast` Liaison read-only tool lock enforcement, `escalation_count` (`max_escalations = 1`, `max_llm_turns_per_task = 4`), conflict-only 2-round JSON-diff debate, `VETO_BLOCKING` vs `WARN_DEGRADED` scoping, 10% Auditor sampling.
  - **Slice 05 (`05-mcp-hub-and-quota-pool`):** `fs.realpathSync()` traversal rejection (`../../.env`, symlinks), `append_logs` `16 KB` / `30 rpm` cap, `session_epoch` bridge fencing, relative `retry_after_ms` + `5m->15m->60m->4h` backoff, `LIMIT 1` `SLEEPING_QUOTA` wakeup serialization.
  - **Slice 06 (`06-channels-scheduler-hardening`):** Cache-trimmed Discord intent/cache-limit assertions, `GET /source` & `/about` AGPL-3.0 §13 compliance, `croner` 0-token probe scheduling, `narin-ops` allowlist enforcement.
