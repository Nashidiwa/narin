# Slice 06 — Channels, Scheduler, Daemon Wiring & Host Hardening (`06-channels-scheduler-hardening`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `06-channels-scheduler-hardening`, `src/app/daemon.ts`, `src/app/cli.ts`, and deployment hardening. Upstream: [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md), [`./02-guardrails-and-recovery.md`](./02-guardrails-and-recovery.md), [`./03-governance-and-memory.md`](./03-governance-and-memory.md), [`./04-llm-gateway-and-council.md`](./04-llm-gateway-and-council.md), [`./05-mcp-hub-and-quota-pool.md`](./05-mcp-hub-and-quota-pool.md). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../CONCEPT.md`](../../../CONCEPT.md), [`../../../LICENSE`](../../../LICENSE), [`../../research/rounds/r1-r2/RESEARCH_NOTES.md`](../../research/rounds/r1-r2/RESEARCH_NOTES.md), [`../../research/rounds/r1-r2/r1-red-team-report.md`](../../research/rounds/r1-r2/r1-red-team-report.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-2`, `AD-3`, `AD-9`, `FORK-3`, `FORK-5`).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.1 `systemd` & Memory Caps, §1.2 Wiring of `WorkerBridgePort`, §1.3 `FORK-3` & `FORK-5`, §2.5 Boot Crash Recovery Gate Ordering, §4.3 `narin-ops` Shim & AGPL-3.0 §13).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1.1 Node 24 CLI Flags, §5 Discord / Host Hardening / Memory Conventions, §7.3 Slice `06` Adversarial & E2E Suites).
   - M4 Blueprints (Slice 06 Matrix): [`02a-shared-ports.md`](../../blueprints/v1.0.0/02a-shared-ports.md), [`02b-inbound-mcp-and-http-api.md`](../../blueprints/v1.0.0/02b-inbound-mcp-and-http-api.md#2-minimal-http-api-06-channels-scheduler-hardeninghttp-apits), [`03b-runtime-config-schema.md`](../../blueprints/v1.0.0/03b-runtime-config-schema.md), [`03c-systemd-and-narin-ops.md`](../../blueprints/v1.0.0/03c-systemd-and-narin-ops.md).
2. **Upstream Code Dependencies:**
   - `src/shared/index.ts` and public `index.ts` barrels of Slices `01` through `05` (`01-runtime-and-storage`, `02-guardrails-and-recovery`, `03-governance-and-memory`, `04-llm-gateway-and-council`, `05-mcp-hub-and-quota-pool`).
3. **Runtime, Package & Hardening Invariants:**
   - Add AGPL-3.0-compatible runtime dependencies `croner` and cache-trimmed `oceanic.js` (or minimal `ws` + `discord-api-types`) to `package.json`. **Unconfigured `discord.js` is explicitly banned.**
   - Node 24 V8 flags `--max-old-space-size=128 --optimize-for-size` MUST be passed directly on the `node` CLI (`ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js` and `... --test`); never place `--optimize-for-size` in `NODE_OPTIONS`.
   - Both `/var/run/docker.sock` and `docker-socket-proxy` are **prohibited**; host container ops route strictly through `narin-ops`.
   - Single `DatabaseSync` ownership: `src/app/cli.ts` communicates with the running daemon via the authenticated `127.0.0.1` HTTP API rather than opening a competing writer connection against `/var/lib/narin/state.db`.

---

## Deliverables

1. **Owned SQLite Table (via Slice `01` `DbSession`):**
   - Operational owner of `schedules` (`next_run_at`, deterministic probe schedules).

2. **Slice `06` Modules (`src/slices/06-channels-scheduler-hardening/` — 6 modules + co-located tests):**
   - `discord-adapter.ts` (+ `discord-adapter.test.ts`): Implements `ChannelAdapterPort` (`FORK-3` Default) using cache-trimmed `oceanic.js` (or minimal `ws` + `discord-api-types`):
     - Minimal Gateway Intents with `collectionLimits` set to `0` across messages, members, users, presences, threads, emojis, stickers, and voice states.
     - Supports `channels.discord.enabled = false` disable toggle (`~25–40 MB` RSS savings).
     - Enforces `OutboxDispatcher` coalescing for `SLEEPING_QUOTA` `INFO` alerts and exposes `/about` returning the AGPL-3.0 §13 Corresponding Source link.
   - `http-api.ts` (+ `http-api.test.ts`): Shared `node:http` server bound strictly to `127.0.0.1` or WireGuard/mTLS (`0.0.0.0` plain HTTP rejected):
     - Mounts Slice `05` `McpHttpRouter` (`/mcp`) and WebSocket upgrade (`/bridge/ws`).
     - Exposes authenticated HTTP Liaison API (`/api/commands` including `/approve deploy <id>` and `/approve github_external_pr <id>`, `/api/status`, `/api/tasks`, `/api/precedents/:id/approve`) validated via `Zod v4` `.safeParse()` (mapping invalid inputs to HTTP `400`).
     - Mounts optional read-only `DashboardUiPort` routes when registered by `daemon.ts` (`ui.dashboard.enabled = true`, lazy-loaded from Slice `07`).
     - Exposes public `GET /source` returning the AGPL-3.0 §13 Corresponding Source URL, version/commit metadata, and license notice.
   - `cli-adapter.ts` (+ `cli-adapter.test.ts`): Structured command parser and operator dispatcher (`/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`) supporting HTTP client mode against `127.0.0.1` `http-api.ts` and deterministic routing to `HybridRouter` / `PrecedentGovernancePort`.
   - `scheduler.ts` (+ `scheduler.test.ts`): `croner` + SQLite `schedules` (`next_run_at`) coordinator:
     - Runs `0`-token deterministic health probes (HTTP checks, `ops-shim` logs, disk %, cgroup v2 `memory.events`), waking `04/AuditorService` **only** on probe failure or anomaly.
     - Schedules periodic `01/WalWatchdog` checkpoints, `01/EvidenceStore` 14-day / 256 MiB FIFO reaping, `10s` `/var/lib/narin/heartbeat_liveness` updates, `05/QuotaPoolManager` `SLEEPING_QUOTA` `LIMIT 1` wakeup ticks, and `02/enforceReconcileDeadlines()` (`RECONCILING -> QUARANTINED_MANUAL`).
   - `ops-shim.ts` (+ `ops-shim.test.ts`): Implements `HostOpsShimPort` executing the 6 allowlisted `narin-ops` subcommands (`status`, `logs --tail <1..200>`, `restart`, `stage-deploy`, `promote-prod`, `rollback-prod`) over a restricted Unix socket or `sudo -n /usr/local/bin/narin-ops` with `shell: false`, explicit arg arrays, bounded output, zero `Config.Env` exposure, and hard rejection of `narin.service` on all autonomous mutating subcommands (`restart`, `stage-deploy`, `promote-prod`, `rollback-prod`).
   - `index.ts`: Public Slice `06` barrel exporting `ChannelAdapterRegistry`, `DiscordAdapter`, `HttpApiServer`, `CliAdapter`, `CronScheduler`, and `OpsShimClient`.

3. **Composition Roots & Hardening Artifacts (`src/app/` + host/CI templates):**
   - `src/app/daemon.ts` (+ `src/app/daemon.e2e.test.ts`): VPS `systemd` entrypoint wiring:
     1. `NarinConfigSchema` validation and Slices `01`–`06` construction (plus conditional dynamic `await import(...)` of enabled Slice `07` `ToolPackPort` packs and `DashboardUiPort`).
     2. Late-bound `WorkerBridgePort` wiring (`04` <- `05`, preserving zero `04 -> 05` module import).
     3. **Synchronous Pre-Trigger Boot Crash Recovery Gate** (`02/runBootRecoveryGate` + `03/ConfigSyncService` + `03/MemoryStore.reconcileStartupMicroBatches`) **before** starting `http-api`, `outbound-bridge`, `discord-adapter`, or `scheduler`.
     4. Signal handlers for `SIGHUP` (safe config/agent reload) and `SIGTERM`/`SIGINT` (`02/ShutdownHandler` writing `/var/lib/narin/CLEAN_SHUTDOWN`).
   - `src/app/cli.ts`: Thin operator CLI composition root delegating to `06/cli-adapter.ts` and conditionally lazy-importing `07/setup.ts` (`zero-DB` barrel) for `narin init` / `narin setup`.
   - `narin.service`: Hardened `systemd` unit template (`User=narin`, `DynamicUser=no`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `StateDirectory=narin`, `ReadWritePaths=/var/lib/narin`, `MemoryHigh=200M`, `MemoryMax=256M`, `ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js`).
   - `narin-ops` policy/template and CI dependency license checker enforcing strictly `MIT`, `ISC`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0`, `GPL-3.0`, `AGPL-3.0`, and Public Domain (`Unlicense` / `CC0-1.0`).

4. **Ordered Implementation Sub-Steps:**
   1. Implement `ops-shim.ts` (`HostOpsShimPort`) and `narin-ops` allowlist policy.
   2. Implement `cli-adapter.ts` and `http-api.ts` (`GET /source`, `/api/*`, mounting `/mcp` and `/bridge/ws`).
   3. Implement `discord-adapter.ts` (cache-trimmed client, `collectionLimits = 0`, `/about`) and `ChannelAdapterRegistry`.
   4. Implement `scheduler.ts` (`croner`, `schedules`, 0-token probes, WAL/evidence/liveness/reconcile/quota ticks).
   5. Implement `src/app/daemon.ts`, `src/app/cli.ts`, `narin.service`, and CI dependency license check.
   6. Implement and run `src/app/daemon.e2e.test.ts` end-to-end verification suite.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/06-channels-scheduler-hardening/*.test.ts src/app/*.test.ts`
   - `node --max-old-space-size=128 --optimize-for-size --test` (full repository suite)
   - Automated license allowlist audit (zero `discord.js`, `SSPL`, `BSL`, `GPL-2.0-only`, or Commons Clause dependencies).
2. **Deterministic, AGPL-3.0 §13 & E2E Smoke Assertions (`CONVENTIONS.md` §7.3):**
   - **Discord Cache & Toggle:** Verify `discord.js` absent from `package.json`/lockfile, verify `collectionLimits` equals `0` across all entity caches, and verify `channels.discord.enabled = false` bypasses gateway connection cleanly.
   - **AGPL-3.0 §13 Endpoints:** `GET /source` returns HTTP `200` with Corresponding Source URL and AGPL-3.0 notice; Discord `/about`, CLI `/about`, and MCP `sourceUrl` metadata report the identical configured source URL.
   - **0-Token `croner` Probes:** Healthy HTTP/disk/cgroup probes trigger `0` LLM calls; simulated probe anomaly invokes `04/AuditorService`.
   - **`narin-ops` Allowlist:** Non-allowlisted service names, shell metacharacters, commands outside the 6 allowlisted subcommands (`status`, `logs --tail <1..200>`, `restart`, `stage-deploy`, `promote-prod`, `rollback-prod`), or any autonomous mutating call targeting `narin.service` fail pre-spawn with `SecurityError`/`ValidationError`.
   - **Full Daemon E2E Smoke (`daemon.e2e.test.ts`):** Boots `daemon.ts` in an isolated temp dir with mocked ports -> confirms Boot Recovery Gate converts pre-seeded `RUNNING` local/remote tasks to `CRASHED_UNKNOWN`/`RECONCILING` before HTTP/WS listeners accept traffic -> verifies Tier-0 `/status` (`0` LLM tokens) -> verifies single-turn LLM + 512-byte Evidence Gate `COMPLETED` -> verifies `SLEEPING_QUOTA` `LIMIT 1` wakeup -> verifies `reconcile_deadline_ms` expiry -> `QUARANTINED_MANUAL` -> verifies `GET /source` -> verifies `SIGTERM` writes `CLEAN_SHUTDOWN` -> asserts `process.memoryUsage().rss < 185 * 1024 * 1024` and clean `git status --porcelain`.
