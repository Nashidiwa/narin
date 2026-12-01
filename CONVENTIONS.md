# Engineering & Documentation Conventions (`narin`)

> **Status & Provenance:** Authoritative coding, validation, slice DAG, SQLite, markdown, and doc governance rules derived from [`AGENTS.md`](./AGENTS.md), [`ARCHITECTURE.md`](./ARCHITECTURE.md), [`ADR Registry`](./docs/adr/README.md) (`ADR-0001`–`ADR-0030`), [`DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md), [`RFC-0001`](./docs/rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md), [`Blueprints`](./docs/blueprints/README.md), [`Catalog`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md), [`Ops`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md), and [`Roadmaps`](./docs/roadmap/README.md).
> **Scope Note (`FORK-5`):** Rules below govern **TypeScript on Node.js 24 LTS**. If `FORK-5` triggers (`<= 384 MB` micro-VPS or Docker-on-512MB), Go preserves identical slice boundaries, SQLite PRAGMAs, 14 tables, 9 task states, trust boundaries, and shared ports.

---

## 1. Runtime & TypeScript Conventions

### 1.1 Node.js 24 LTS Execution Modes & Memory Flags
- **Runtime Floor:** `node >= 24.0.0` (verified `v24.15.0`).
- **V8 Heap Guard (Node 24 CLI Constraint):** `--optimize-for-size` is disallowed inside `NODE_OPTIONS` on Node `v24.15.0` (exit code `9`), amending [`RESEARCH_NOTES.md`](./docs/research/rounds/r1-r2/RESEARCH_NOTES.md#22-selected-runtime--deployment-architecture). Restrict `NODE_OPTIONS` to `NODE_OPTIONS="--max-old-space-size=128"` if set, and pass `--optimize-for-size` directly on the `node` CLI:
  - **Dev:** `node --max-old-space-size=128 --optimize-for-size --watch src/app/daemon.ts`
  - **Test:** `node --max-old-space-size=128 --optimize-for-size --test` (`src/**/*.test.ts` via `node:test`)
  - **Typecheck / Build:** `tsc --noEmit` (`tsconfig.json`) / `tsc -p tsconfig.build.json` (`src/` -> `dist/`)
  - **Prod:** `node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js`

### 1.2 Strict ESM & Import Path Rules
- `package.json` sets `"type": "module"` and `"engines": { "node": ">=24.0.0" }`.
- **Relative Imports in `src/`:** Always include explicit **`.ts`** (`import { openDb } from "./db.ts";`), rewritten to `.js` via `"rewriteRelativeImportExtensions": true`. Extensionless imports (`./dep`), directory imports (`../shared`), and `.js` specifiers in `.ts` files are banned.
- **Built-Ins & CommonJS Ban:** Use `node:` specifiers (`node:sqlite`, `node:http`, `node:fs`, `node:path`, `node:crypto`, `node:child_process`, `node:test`, `node:assert/strict`, `node:os`). `require()`, `module.exports`, `__dirname`, `__filename` are banned (`import.meta.dirname` / `import.meta.filename`).

### 1.3 `tsconfig.json` & `tsconfig.build.json` Standards
- **`tsconfig.json`:** `target: "es2024"`, `module: "nodenext"`, `moduleResolution: "nodenext"`, `rootDir: "src"`, `outDir: "dist"`, `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, `noFallthroughCasesInSwitch: true`, `forceConsistentCasingInFileNames: true`, `verbatimModuleSyntax: true`, `erasableSyntaxOnly: true`, `rewriteRelativeImportExtensions: true`, `isolatedModules: true`, `skipLibCheck: true`, `include: ["src/**/*.ts"]` (never `allowImportingTsExtensions`, which blocks emit under `TS5096`).
- **`tsconfig.build.json`:** `extends: "./tsconfig.json"`, `sourceMap: false`, `declaration: false`, `exclude: ["src/**/*.test.ts"]`.

### 1.4 Banned TypeScript Constructs
1. **`enum`** -> `as const` objects + union types (`TaskStatus` 9 states: `QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED`) or `z.enum([...])`.
2. **`namespace`** -> ES modules; **Constructor parameter properties** -> explicit fields.
3. **Decorators** (`@decorator`), `export =`, `import x = require(...)`, and **ambiguous type imports** (use `import type` / `export type`).

### 1.5 Dev-Time Skills vs. Project Precedence
- **Workstation-Only:** `.agents/skills/*` (`frontend-design`, `mcp-builder`, `skill-creator`, `systematic-debugging`, `test-driven-development`, `verification-before-completion`) are dev-time aids only, never deployed to VPS (`dist/`). Keep upstream files unmodified.
- **Precedence:** `CONVENTIONS.md` & [`ARCHITECTURE.md`](./ARCHITECTURE.md) always override conflicting skill defaults unless changed via RFC + ADR:
  - **Runtime/MCP (`mcp-builder`):** Node 24 LTS + `node:http` (`/mcp`) + `node:sqlite` + lazy `ToolPackPort` (`await import(...)`); bans Python/`FastMCP`, `express`, `tsx`, `stdio`/router sidecars, vendor LLM SDKs.
  - **TS/Zod (`mcp-builder`):** `es2024`, `nodenext`, `erasableSyntaxOnly`, `rewriteRelativeImportExtensions`, `zod/v4` `.safeParse()`; bans `ES2022`/`Node16` and `.parse()`.
  - **UI (`frontend-design`):** Static `<= 150 KB` vanilla HTML/CSS/JS + read-only SSE (`127.0.0.1`) + `i18n/{en,vi}.json`; bans React, Tailwind, Vite, external CDNs.
  - **Tests (`test-driven-development`, `systematic-debugging`):** `node:test` + `node:assert/strict` + `ports.ts` DI; bans Jest, Vitest (`expect`/`vi.mock`), `npm test`.

---

## 2. Validation Conventions (`Zod v4`)

### 2.1 Locked Library & Import Standard
- **Dependency:** `"zod": "^4.0.0"` (`AD-1`, [`RESEARCH_NOTES.md` §4](./docs/research/rounds/r1-r2/RESEARCH_NOTES.md#4-validation-library-evaluation-zod-vs-alternatives)); **Canonical Import:** `import { z } from "zod/v4";`
- **Explicitly Banned:**
  - `zod@^3` (`Zod v3`) — high `tsc` instantiation cost, heap churn, MCP SDK v2 `_parse` mismatch.
  - `zod-to-json-schema` — obsolete external package.
  - `zod/v4-mini` (`zod/mini`) as primary API — functional wrappers risk stripping `.describe()` / `.meta()`.

### 2.2 JSON Schema & Standard Schema Interop
Use `z.toJSONSchema(schema)` for `@modelcontextprotocol/server` v2 tool `inputSchema`/`outputSchema` and config export. Attach `.describe("...")` and `.meta({ id, title })`. Derive types exclusively via `export type X = z.infer<typeof XSchema>;`.

### 2.3 Trust Boundary Parsing Rules
Call `.safeParse()` (never `.parse()`) on all external inputs, mapping errors to `ValidationError`. `JSON.parse(...) as T` and `yaml.parse(...) as T` are banned. **7 Boundaries:** (1) Inbound `/mcp` & HTTP (`-32602`/`400`); (2) `/bridge/ws` frames; (3) YAML/`narin.yaml` via `yaml` (`ISC`) + `.safeParse()` (preserving `last_good_json`; `superRefine` bans literal API key prefixes `sk-`, `sk-ant-`, `sk-or-`, `AIza`, `gsk_`, [`ADR-0026`](./docs/adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md)); (4) LLM outputs (strip `<think>...</think>` prior to `.safeParse()`; non-mutating provider compiler per `ADR-0026`); (5) Outbound channels; (6) `ToolPackPort` (`tainted_context=true` + escaped `</untrusted_external_content>`); (7) Wizard (`0.0.0.0` ban) & `DashboardUiPort`.

---

## 3. Vertical-Slice Module Organization (`M2 -> M3` Contract)

Every slice under `src/slices/` maps **1:1** to [`./ARCHITECTURE.md`](./ARCHITECTURE.md), [`./docs/roadmap/v1.0.0/README.md`](./docs/roadmap/v1.0.0/README.md), and [`./docs/roadmap/v1.1.0/README.md`](./docs/roadmap/v1.1.0/README.md).

### 3.1 Concrete Directory & File Tree
```text
src/
├── shared/ # Pure cross-cutting primitives (0 SQL DDL, 0 domain logic)
│   ├── clock.ts # Clock, SystemClock, TestClock
│   ├── config.ts # Constants & Zod v4 NarinConfigSchema
│   ├── errors.ts # Typed NarinError hierarchy
│   ├── logger.ts # Secret-redacting JSON logger
│   ├── ports.ts # WorkerBridge, ToolPack, HostOps, Dashboard, SlotLock ports
│   ├── sqlite.ts # WriteTx / ReadTx / DbSession interfaces
│   ├── types.ts # 9 TaskStatus constants & branded IDs
│   └── index.ts # Sole public barrel for slices & app
├── slices/
│   ├── 01-runtime-and-storage/ # Slice 01: runtime & storage
│   │   ├── db.ts # Single DatabaseSync, PRAGMAs, BEGIN IMMEDIATE
│   │   ├── migrations.ts # Forward-only DDL (14 canonical tables)
│   │   ├── wal-watchdog.ts # wal_checkpoint & >32 MiB busy watchdog
│   │   ├── evidence-store.ts # /var/lib/narin/evidence 512B header, 14d/256MB, <10% statfs
│   │   ├── cgroup-telemetry.ts # cgroup v2 memory.events & 10s heartbeat_liveness
│   │   ├── repositories.ts # Core CRUD repos (projects..daemon_meta)
│   │   └── index.ts # Public Slice 01 barrel
│   ├── 02-guardrails-and-recovery/ # Slice 02: guardrails, outbox & recovery
│   │   ├── child-runner.ts # Streaming spawn(), ExecutionSlotLockPort (1x/15s, 2 MiB)
│   │   ├── loop-breaker.ts # Channel+fingerprint+project, task_id & global caps
│   │   ├── budget-breaker.ts # Pre-call token reservation & reconciliation
│   │   ├── outbox.ts # Transactional outbox idempotency_key (exec_id:step)
│   │   ├── boot-recovery.ts # Sync boot gate (CRASHED_UNKNOWN / RECONCILING)
│   │   ├── shutdown.ts # SIGTERM/SIGINT CLEAN_SHUTDOWN & drain
│   │   └── index.ts # Public Slice 02 barrel
│   ├── 03-governance-and-memory/ # Slice 03: governance & crash-safe memory
│   │   ├── frontmatter-schemas.ts # Zod v4 schemas (agents, playbooks, memory, principles)
│   │   ├── git-sync.ts # One-way Git .md -> SQLite, clean-Git gate, disabled mark
│   │   ├── principles.ts # Core Rules + proposed_precedents gate
│   │   ├── memory-store.ts # Atomic .md write + memory_files/memory_fts + micro-batch
│   │   ├── memory-search.ts # FTS5 BM25 + tag-filtered search
│   │   ├── doc-reader.ts # fs.realpathSync() root-jailed doc reader
│   │   └── index.ts # Public Slice 03 barrel
│   ├── 04-llm-gateway-and-council/ # Slice 04: router, gateway & council
│   │   ├── llm-client.ts # Abort-safe LLM client + budget reservation hook
│   │   ├── tool-registry.ts # Capability compiler (FAST_LIAISON_ALLOWED_TOOLS & taint)
│   │   ├── hybrid-router.ts # Deterministic 0-token router + Project Gatekeeper
│   │   ├── turn-runner.ts # Single-turn execution + taint + Evidence Gate
│   │   ├── escalation.ts # escalate_turn (memory + persistent count<=1)
│   │   ├── council-debate.ts # Conflict-only 2-round JSON-diff debate
│   │   ├── auditor.ts # Exception-only Auditor, 10% sample, VETO_BLOCKING
│   │   └── index.ts # Public Slice 04 barrel
│   ├── 05-mcp-hub-and-quota-pool/ # Slice 05: dual-role MCP, bridge & quota (8 files)
│   │   ├── bridge-schemas.ts # Zod v4 bridge frame schemas (zod/v4 only)
│   │   ├── auth.ts # timingSafeEqual scoped Bearer tokens & 30 rpm cap
│   │   ├── inbound-mcp.ts # Streamable HTTP /mcp + /memory/external/ 16 KB cap
│   │   ├── outbound-bridge.ts # Outbound TLS WS /bridge/ws, session_epoch, 5s/15s lease
│   │   ├── quota-pool.ts # Relative retry_after_ms, backoff, LIMIT 1 wakeup
│   │   ├── runner-client.ts # Workstation agy -p, worktree, ledger, sleep detect
│   │   ├── workstation.ts # Zero-VPS-import barrel for src/app/runner.ts
│   │   └── index.ts # Public Slice 05 VPS barrel
│   ├── 06-channels-scheduler-hardening/ # Slice 06: channels, cron & ops shim
│   │   ├── discord-adapter.ts # Cache-trimmed oceanic.js / ws + /about
│   │   ├── http-api.ts # HTTP Liaison API + GET /source + DashboardUiPort mount
│   │   ├── cli-adapter.ts # Local CLI commands (/status../about)
│   │   ├── scheduler.ts # croner + next_run_at 0-token probes & GC ticks
│   │   ├── ops-shim.ts # HostOpsShimPort client (6 cmds; narin.service ban)
│   │   └── index.ts # Public Slice 06 barrel
│   └── 07-optional-packs-setup-ui/ # Slice 07: lazy optional packs, UI & setup
│       ├── web-pack.ts # SearchProviderPort + web_fetch (512 KB HTML, SSRF)
│       ├── github-pack.ts # GitHubPort (RS256 App JWT, PAT, opt-in bot_account)
│       ├── ops-deploy-pack.ts # stage/promote/rollback, verify_release, staging_smoke
│       ├── dashboard-ui.ts # DashboardUiPort (<=150 KB static, i18n, read-only SSE)
│       ├── setup-wizard.ts # @clack/prompts + Zod v4 wizard (shared/yaml/clack only)
│       ├── setup.ts # Zero-DB barrel for src/app/cli.ts
│       └── index.ts # Lazy-load registry for daemon.ts
└── app/ # Thin composition roots
    ├── daemon.ts # systemd daemon (+ lazy await import(".../07-.../index.ts"))
    ├── cli.ts # Operator CLI (+ lazy await import(".../07-.../setup.ts"))
    └── runner.ts # Workstation CLI (shared + 05/workstation.ts ONLY)
```

### 3.2 Strict Cross-Slice Dependency DAG Rules
1. **Downward DAG:** `src/shared/` imports only `node:*` and `zod/v4`. `0N-*/` imports only `shared/index.ts` and `0M-*/index.ts` (`M < N`). `daemon.ts` lazy-loads `07/index.ts`; `cli.ts` lazy-loads `07/setup.ts`; `runner.ts` imports only `shared/index.ts` + `05/workstation.ts` (never `05/index.ts`).
2. **Zero Horizontal/Upward/Deep Imports:** Deep cross-slice imports are banned; upward calls use `src/shared/ports.ts` (including `QuotaLedgerPort` in `v1.2.0`, preventing `04 -> 05` imports per [`ADR-0027`](./docs/adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md)).
3. **Single SQLite Ownership (`M1 Invariant #5`):** Only `01/db.ts` (plus isolated workstation ledger or `*.test.ts` temp fixtures) calls `new DatabaseSync(...)`; Slices `02..07` use Slice `01` repos/`withWriteTx`/`withReadTx` (zero raw secrets in `state.db`: `secret_ref`/`profile_ref` only).
4. **Fork Port Isolation (`FORK-1`..`FORK-11`):** [`02a-shared-ports.md` §2](./docs/blueprints/v1.0.0/02a-shared-ports.md#2-srcsharedportsts-typescript-interfaces-fork-1fork-9--runtime-ports) & [`ADR-0028`](./docs/adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md)–[`ADR-0030`](./docs/adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md) isolate `WorkerBridgePort`, `WorkstationExecutorAdapter`, `AccountCredentialProvider`, `ChannelAdapterRegistry`, `PrecedentGovernancePort`, `SearchProviderPort`, `HostOpsShimPort`, `GitHubPort`, `DashboardUiPort`, `ExecutionSlotLockPort`, and `LlmTransportPort` (zero vendor LLM SDKs or VPS router sidecars per [`ADR-0025`](./docs/adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md)).

### 3.3 Optional Pack, Security & Isolation Rules (`AD-10`–`AD-14`, `ADR-0026`–`ADR-0029`)
1. **`ToolPackPort` & `fast` Lock:** Static `07/*` imports in `01`–`06`/`daemon.ts` are banned (`await import(...)` only); `04/tool-registry.ts` strips packs from `FAST_LIAISON_ALLOWED_TOOLS` ([`02d`](./docs/blueprints/v1.0.0/02d-optional-pack-contracts.md)).
2. **`tainted_context` & ZDR (`R2-1`, `FORK-10`):** Monotonic `tainted_context=true` wraps external text in `<untrusted_external_content>`, blocks `mutating && !allowedWhenTainted` tools ([`04d`](./docs/blueprints/v1.0.0/04d-taint-and-prod-deploy.md), [`04e`](./docs/blueprints/v1.0.0/04e-github-external-pr-gate.md)), and forces fail-closed ZDR (`zdr:true`, `data_collection:"deny"`; `:free` restricted to opt-in `public_ok` turns per `ADR-0029`). Fork `pull_request_target` is banned.
3. **SSRF, `ExecutionSlotLockPort` & Child Env:** `web_fetch` (`1 MB`/`512 KB` HTML, `10s`, 3 hops) and `v1.2.0` `src/shared/ssrf.ts` (`maxRedirects: 0`, IP pinning) enforce DNS CIDR rejection; `02/child-runner.ts` shares `ExecutionSlotLockPort` and passes a minimal env allowlist stripping `*API_KEY*`/`*TOKEN*`/`*SECRET*`/`*PAT*`.
4. **`narin-ops` Allowlist:** 6 commands (`status`, `logs --tail <1..200>`, `restart`, `stage-deploy`, `promote-prod`, `rollback-prod`) via `shell: false`; `narin.service` autonomous mutation is banned ([`03c` §2](./docs/blueprints/v1.0.0/03c-systemd-and-narin-ops.md#2-narin-ops-host-operations-shim-allowlist-policy-6-subcommands), [`PROD_VPS_AND_GITHUB_SECURITY.md`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md)).

---

## 4. SQLite & I/O Conventions

### 4.1 Connection & Transaction Discipline (`node:sqlite`, `M1 Invariant #5`)
- **Single Connection & 14 Canonical Tables:** 1 `DatabaseSync` in `01/db.ts` owning `projects`, `tasks`, `executions`, `outbox_effects`, `accounts`, `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts`, `council_debates`, `loop_breaker_windows`, `budget_buckets`, `schedules`, `daemon_meta` ([`01-database-schema.md`](./docs/blueprints/v1.0.0/01-database-schema.md)).
- **Mandatory Startup PRAGMAs:**
  ```sql
  PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
  PRAGMA cache_size = -2000; PRAGMA temp_store = FILE; PRAGMA mmap_size = 0;
  PRAGMA journal_size_limit = 16777216; PRAGMA foreign_keys = ON;
  ```
- **Synchronous `BEGIN IMMEDIATE` Only:** All writes use `withWriteTx()` (`BEGIN IMMEDIATE ... COMMIT`); upgrading `DEFERRED` txs, `await` inside transactions, and per-SSE-chunk commits are banned (strictly `<= 1` pre-turn + `1` post-turn commit, `ADR-0027`; `PRAGMA user_version = 1` in `v1.0.0`, `user_version = 2` deferred to `RFC-0001`). Watchdog runs `wal_checkpoint(PASSIVE)` (`RESTART`/`TRUNCATE` when idle; alerts if `-wal > 32 MiB` and `busy === 1`).

### 4.2 FTS5 & `/memory` Sync Rules (`M1 Invariant #4`)
- **Zero SQL Triggers:** `CREATE TRIGGER` on `memory_files` -> `memory_fts` is banned (`6.35x` penalty).
- **Crash-Safe Order:** Temp file + `fsyncSync` + `closeSync` + `renameSync` before single `BEGIN IMMEDIATE` commit updating `memory_files` (`fts_indexed_hash`) + `memory_fts`. Startup micro-batches cap at **both `<= 25` files AND `<= 512 KB` raw text**, yielding via `setImmediate` ([`04b` §2](./docs/blueprints/v1.0.0/04b-evidence-and-memory-sync.md#2-crash-safe-memory-writer--micro-batch-fts5-indexer-03memory-storets)).

### 4.3 Streaming Child Process & Evidence I/O (`M1 Invariants #1 & #5`)
- **Banned APIs:** `child_process.exec()`, `execSync()` on unbounded output, and `chunks.push()` RAM buffering are banned.
- **Streaming Runner (`02/child-runner.ts`):** `spawn(cmd, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] })`, `max_concurrent_local_scripts = 1` (`ExecutionSlotLockPort`), `timeout_ms = 15_000`, `MAX_EVIDENCE_BYTES = 2 * 1024 * 1024` (`2_096_594` body + `46`-byte truncation marker = `2_097_152` bytes; `SIGTERM` -> `2_000 ms` -> `SIGKILL`).
- **Disk Evidence Store (`01/evidence-store.ts`):** `/var/lib/narin/evidence` (never `/tmp/evidence`), **14-day TTL AND 256 MB FIFO cap**, `< 10%` `statfs` guard. Open FDs with `O_CREAT | O_RDWR | O_TRUNC` (`O_APPEND` banned); stream body at offset `512` and patch bytes `0..63` via `fs.writeSync(fd, patchBuf, 0, 64, 0)` + `fsyncSync`. Byte-offset layout lives in [`04b` §1](./docs/blueprints/v1.0.0/04b-evidence-and-memory-sync.md#1-streaming-512-byte-offset-0-evidence-writer--reaper-01evidence-storets).

---

## 5. Discord, Host Hardening & Memory Conventions

### 5.1 Discord Client Constraints (`FORK-3` Approved)
Unconfigured `discord.js` is banned (`80–200+ MB` bloat). Use cache-trimmed `oceanic.js` (`collectionLimits = 0`) or `ws` + `discord-api-types`; coalesce `SLEEPING_QUOTA` `INFO` alerts and expose `/about` with the AGPL-3.0 §13 source URL.

### 5.2 Heap, `systemd` & Cgroup v2 Discipline (`M1 Invariant #3`)
`ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js` (`NODE_OPTIONS` excludes `--optimize-for-size`). `narin.service` sets `User=narin`, `DynamicUser=no`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `StateDirectory=narin`, `ReadWritePaths=/var/lib/narin`, `MemoryHigh=200M`, `MemoryMax=256M` ([`03c` §1](./docs/blueprints/v1.0.0/03c-systemd-and-narin-ops.md#1-systemd-unit-narinservice--node-24-v8-flag-split)). Inspect cgroup v2 `memory.events`, `Result=oom-kill`, `heartbeat_liveness`, and `CLEAN_SHUTDOWN` (`dmesg` banned).

---

## 6. Markdown, Frontmatter & Documentation Standards

### 6.1 Repository Prose, Naming & Links
- **Language & EN/VI Boundary (`AD-15`):** Specs (`README.md`, `AGENTS.md`, `ARCHITECTURE.md`, `CONVENTIONS.md`, `TASK_BOARD.md`, `docs/**`), `src/**`, frontmatter, and `/memory/**` MUST be **100% pure technical English** (zero non-ASCII diacritics, casual filler, or ambiguous shorthand; use `CLI wizard` / `terminal wizard`). Bilingual `en`/`vi` guides and UI strings isolate under `guides/{en,vi}/` and `assets/{dashboard,setup}/i18n/{en,vi}.json`.
- **Filenames (`ADR-0024`):**
  - Root specs & grandfathered Round 1–2 single-file dossiers (`DECISION_FORKS.md`, `RESEARCH_NOTES.md`, `MCP_AND_SKILLS_CATALOG.md`, `PROD_VPS_AND_GITHUB_SECURITY.md`): `UPPER_SNAKE_CASE.md`.
  - ADRs: `ADR-NNNN-kebab-title.md`; RFCs: `RFC-XXXX-kebab-title.md`; hubs: `README.md`; memory logs: `YYYY-MM-DD-<kebab-slug>.md` (`/memory/external/<id>.md`).
  - Newly created or post-split subdirectory specs, roadmaps, blueprints, runbooks, catalogs, agents, playbooks: `kebab-case.md`.
- **Link Integrity:** Hyperlink only committed files; format uncreated paths as inline code.

### 6.2 YAML Frontmatter & Governance Rules
Parsed with `yaml` (`ISC`) + `Zod v4` ([`03a`](./docs/blueprints/v1.0.0/03a-frontmatter-and-governance.md)):
- **`/agents/<id>.md`:** `id`, `name`, `role` (`liaison | dispatcher | auditor | worker`), `default_tier`, `allowed_tools`, `triggers`, `enabled`, `version`.
- **`/playbooks/<id>.md`:** `id`, `title`, `domain`, `severity`, `triggers`, `required_evidence`, `version`.
- **`/memory/**/*.md`:** `id`, `timestamp` (ISO-8601 UTC), `tags` (`project:*`/`topic:*`/`severity:*`), `source` (`council | local_script | mcp_external | human`), `project_id`, `evidence_path` (optional).
- **`principles.md`:** `## Core Rules` (human-only) + `## Rolling Precedents` (70-line cap; staged in `proposed_precedents`, written via `/approve`). Clean-Git checks inspect `/agents`, `/playbooks`, `principles.md`, excluding `/memory/external/`, `/var/lib/narin/evidence/`, `state.db*`.

### 6.3 Evidence Pointer Contract
Reference `/var/lib/narin/evidence/<exec_id>.log` pointers (never unbounded raw logs). Completion Gate verifies `realpathSync()` containment, `bytes > 0`, and valid 512-byte offset-0 header before `COMPLETED`.

---

## 7. Testing & Verification Conventions

### 7.1 Built-In Runner & Zero-Build Execution
Use `node:test` + `node:assert/strict` with co-located `*.test.ts` (excluded in `tsconfig.build.json`) via `node --max-old-space-size=128 --optimize-for-size --test`.

### 7.2 Isolation & Zero-Leakage Discipline
Allocate per-test temp dirs via `fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"))` and remove in `afterEach`/`finally`; open test SQLite DBs in temp dirs with production PRAGMAs; keep `git status --porcelain` clean.

### 7.3 Deterministic Mocking & Slice Verification Matrix
Inject `Clock`, LLM transport, Discord, workstation bridge, and `narin-ops` via `src/shared/ports.ts` (no live network or host `systemd` mutations). Adversarial suites live in each slice's `#verification` section:

| Slice | Adversarial Verification Spec | Core Areas Covered |
|---|---|---|
| **01** | [`01-runtime-and-storage.md`](./docs/roadmap/v1.0.0/01-runtime-and-storage.md#verification) | 8 PRAGMAs, `BEGIN IMMEDIATE`, 14 tables/0 triggers, WAL watchdog, 512B `pwrite`/reaper/`statfs`, cgroup v2 OOM |
| **02** | [`02-guardrails-and-recovery.md`](./docs/roadmap/v1.0.0/02-guardrails-and-recovery.md#verification) | `child-runner` 1x/15s/`2 MiB`, Loop/Budget Breakers, Outbox ACK/suppress, Boot Gate `reconcile_deadline_ms` |
| **03** | [`03-governance-and-memory.md`](./docs/roadmap/v1.0.0/03-governance-and-memory.md#verification) | Clean-Git/`last_good_json`, `disabled` agent mark, `FORK-4` precedents, atomic `.md`+FTS5 `<=25`/`<=512 KB`, `DocReader` |
| **04** | [`04-llm-gateway-and-council.md`](./docs/roadmap/v1.0.0/04-llm-gateway-and-council.md#verification) | `fast` lock, Project Gatekeeper, `escalate_turn` (`1`/`4`), Evidence Gate, 2-rd Council, scoped Vetoes, 10% sampler |
| **05** | [`05-mcp-hub-and-quota-pool.md`](./docs/roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md#verification) | `read_docs` `realpathSync`, `append_logs` `16 KB`/`30 rpm`, `session_epoch`, backoff, `LIMIT 1` wakeup, `runner.ts` barrel |
| **06** | [`06-channels-scheduler-hardening.md`](./docs/roadmap/v1.0.0/06-channels-scheduler-hardening.md#verification) | Discord `collectionLimits=0`, `/source` & `/about`, 0-token probes, 6-cmd `narin-ops` & `narin.service` block, Daemon E2E |
| **07** | [`07-optional-packs-setup-ui.md`](./docs/roadmap/v1.0.0/07-optional-packs-setup-ui.md#verification) | Lazy import (`0 MB` idle), `tainted_context`, SSRF/`512 KB` RSS probe, `github`+`R2-9`, `FORK-6` rollback, `setup`/`ui.dashboard` |

---

## 8. Documentation Scalability, Size Budgets & Split Thresholds

Aligned 1:1 with [`ADR-0024`](./docs/adr/ADR-0024-documentation-scalability-and-lifecycle.md) and [`ADR-0020`](./docs/adr/ADR-0020-scalable-docs-and-i18n-boundary.md):

### 8.1 Hard Size & Line Budgets
- **Global `docs/**/*.md` Ceiling:** Every file under `docs/` MUST remain **`<= 46,080` bytes** (`45 KiB` single-read cap).
- **Root Documents:** `README.md` `<= 16,384` B (`<= 120` NE lines); `ARCHITECTURE.md` `<= 32,768` B (`<= 280` NE); `CONVENTIONS.md` `<= 28,672` B (`<= 280` NE); `TASK_BOARD.md` `<= 15,360` B (`<= 120` NE target, `200` NE hard cap).
- **Per-Folder Hubs (`docs/<area>/README.md`):** `<= 100` NE lines (`<= 80` NE for `roadmap/`, `roadmap/v1.0.0/`, `rfcs/`, `catalogs/`, `ops/`; `<= 60` NE for `roadmap/v1.1.0/`, `blueprints/v1.1.0/`, `research/rounds/r1-r2/`). Hubs hold navigation/indexes/Reading Matrices only—never exclusive normative invariants.
- **Versioned Blueprints (`docs/blueprints/v1.0.0/*.md`):** `<= 550` lines and `<= 28,672` B each (`01-database-schema.md` kept atomic for DDL); slice consumption routes via [`docs/blueprints/README.md` §2](./docs/blueprints/README.md#2-v100-slice-0107-reading-matrix) (`2–4` files/slice).

### 8.2 Versioned Blueprints, Research Freeze, Ledger Compaction & RFC Lifecycle
- `docs/blueprints/` separates frozen `v1.0.0/` from reserved additive/Pass-2 DDL `v1.1.0/`; opening new version dirs requires an accepted RFC + ADR.
- `docs/research/rounds/<round>/` freezes completed rounds (`r1-r2/` immutable, `< 40,960` B). [`DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) compacts resolved `AD-*`/`FORK-*` rows into 1-line ADR links (preserving fork `Rejected Alternatives`), leaving only pending `FORK-10+` expanded until ADR sign-off.
- [`TASK_BOARD.md`](./TASK_BOARD.md) retains granular slice rows strictly for the active release (`v1.0.0`) plus next-release stubs (`v1.1.0`); upon `COMPLETE` sign-off, compact the finished slice table into one `Completed Releases` row linking `docs/roadmap/<version>/README.md` and `docs/blueprints/<version>/README.md`.
- [`docs/adr/README.md`](./docs/adr/README.md) keeps `ADR-0001`–`ADR-0024` flat while `<= 45` ADRs and `<= 60` NE lines; above either threshold, split into `Active (by Domain)` vs. `Superseded & Conditional` (`<= 100` NE), archiving `> 85` active ADRs into `docs/adr/archive-0001-0050.md`.
- [`docs/rfcs/README.md`](./docs/rfcs/README.md) stages multi-slice `v1.1+` / `v2` proposals as `RFC-XXXX-kebab-title.md` (`Draft -> Red-Teamed -> Accepted [ADR-NNNN] / Rejected -> Archived`).

### 8.3 Deterministic `docs/catalogs/` & `docs/ops/` Split Thresholds & Locked Taxonomy
Keep `MCP_AND_SKILLS_CATALOG.md` (`16.3 KB`) and `PROD_VPS_AND_GITHUB_SECURITY.md` (`18.0 KB`) unified until **ANY** trigger fires:
- **Size/Line Trigger (Both):** `> 400` NE lines OR `> 28,672` bytes (`28 KB`) — post-split child files `<= 350` lines and `<= 25 KB`.
- **Catalog Breadth (`docs/catalogs/`):** `>= 25` evaluated candidates OR `>= 12` comparison rows in one category OR `>= 2` divergent review cadences.
- **Ops Breadth (`docs/ops/`):** `>= 3` distinct runbooks (`>= 120` lines each) OR `>= 2` cloud providers beyond OCI.
- **Locked Post-Split `kebab-case.md` Targets** (per §6.1):
  - `docs/catalogs/` ([`README.md`](./docs/catalogs/README.md)): `mcp-web-and-search.md`, `mcp-github-and-vcs.md`, `mcp-vps-ops-and-testing.md`, `agent-skills.md`.
  - `docs/ops/` ([`README.md`](./docs/ops/README.md)): `vps-security-baseline.md` (plus `cloud-oci.md` / `cloud-<provider>.md`), `deploy-and-rollback-runbook.md`, `github-and-taint-security.md`, `incident-and-secret-rotation.md`.
