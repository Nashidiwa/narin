# Slice 06 — Channels, Scheduler, Daemon Wiring & Host Hardening (`06-channels-scheduler-hardening`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `06-channels-scheduler-hardening`, `src/app/daemon.ts`, `src/app/cli.ts`, and deployment hardening. Upstream: [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md), [`./02-guardrails-and-recovery.md`](./02-guardrails-and-recovery.md), [`./03-governance-and-memory.md`](./03-governance-and-memory.md), [`./04-llm-gateway-and-council.md`](./04-llm-gateway-and-council.md), [`./05-mcp-hub-and-quota-pool.md`](./05-mcp-hub-and-quota-pool.md). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../LICENSE`](../../../LICENSE), [`../../research/rounds/r1-r2/RESEARCH_NOTES.md`](../../research/rounds/r1-r2/RESEARCH_NOTES.md), [`../../research/rounds/r1-r2/r1-red-team-report.md`](../../research/rounds/r1-r2/r1-red-team-report.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-2`, `AD-3`, `AD-9`, `FORK-3`, `FORK-5`).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.1 `systemd` & Memory Caps, §1.2 Wiring of `WorkerBridgePort`, §1.3 `FORK-3` & `FORK-5`, §2.5 Boot Crash Recovery Gate Ordering, §4.3 `narin-ops` Shim & AGPL-3.0 §13).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1.1 Node 24 CLI Flags, §5 Discord / Host Hardening / Memory Conventions, §7.3 Slice `06` Adversarial & E2E Suites).
   - M4 Blueprints (Slice 06 Matrix): [`02a-shared-ports.md`](../../blueprints/v1.0.0/02a-shared-ports.md), [`02b-inbound-mcp-and-http-api.md`](../../blueprints/v1.0.0/02b-inbound-mcp-and-http-api.md#2-minimal-http-api-06-channels-scheduler-hardeninghttp-apits), [`03b-runtime-config-schema.md`](../../blueprints/v1.0.0/03b-runtime-config-schema.md), [`03c-systemd-and-narin-ops.md`](../../blueprints/v1.0.0/03c-systemd-and-narin-ops.md).
2. **Upstream Code Dependencies:**
   - `src/shared/index.ts` and public `index.ts` barrels of Slices `01` through `05` (`01-runtime-and-storage`, `02-guardrails-and-recovery`, `03-governance-and-memory`, `04-llm-gateway-and-council`, `05-mcp-hub-and-quota-pool`).
3. **Runtime, Package & Hardening Invariants:**
   - Add AGPL-3.0-compatible runtime dependencies `croner` and cache-trimmed `oceanic.js` (`MIT`, `tslib` `0BSD`, installed via `.npmrc` `omit=optional`) to `package.json`. **Unconfigured `discord.js` is explicitly banned.**
   - Node 24 V8 flags `--max-old-space-size=128 --optimize-for-size` MUST be passed directly on the `node` CLI (`ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size dist/app/daemon.js` and `... --test`); never place `--optimize-for-size` in `NODE_OPTIONS`.
   - Both `/var/run/docker.sock` and `docker-socket-proxy` are **prohibited**, and `sudo -n` is **prohibited** under `NoNewPrivileges=yes`; host ops route strictly over `/run/narin-ops/ops.sock` (`narin-ops.socket` / `narin-ops.service`).
   - Single `DatabaseSync` ownership: `src/app/cli.ts` communicates with the running daemon strictly via the authenticated `127.0.0.1` HTTP API (zero direct `01`–`05` or `node:sqlite` imports, preserving `07/setup.ts` zero-DB isolation).

---

## Deliverables

1. **Owned SQLite Table (via Slice `01` `DbSession`):**
   - Operational owner of `schedules` (`next_run_at`, deterministic probe schedules).

2. **Slice `06` Modules (`src/slices/06-channels-scheduler-hardening/` — 6 modules + co-located tests):**
   - `discord-adapter.ts` (+ `discord-adapter.test.ts`): Implements `ChannelAdapterPort` (`FORK-3` Default) using cache-trimmed `oceanic.js` (`--omit=optional`):
     - Minimal Gateway Intents with `collectionLimits` set to `0` across messages, members, users, presences, threads, emojis, stickers, and voice states (Application Slash Commands avoid `MESSAGE_CONTENT`).
     - Enforces `channels.discord.allowedUserIds` (`>= 1` required when enabled) / `allowedGuildIds` authorization across ALL inbound Discord events (`@mention`, `/run`, `/status`, `/approve`, `/resume`, `/cancel`).
     - Supports `channels.discord.enabled = false` disable toggle (`~25–40 MB` RSS savings).
     - Enforces `OutboxDispatcher` coalescing for `SLEEPING_QUOTA` `INFO` alerts and exposes `/about` returning the AGPL-3.0 §13 Corresponding Source link.
   - `http-api.ts` (+ `http-api.test.ts`): Shared `node:http` server bound strictly to loopback (`127.0.0.1`, `::1`, `localhost`) when `!tls.enabled`, with `headersTimeout`/`requestTimeout` Slowloris caps:
     - Mounts Slice `05` `McpHttpRouter` (`/mcp`) and WebSocket upgrade (`/bridge/ws`, destroying rejected upgrades cleanly).
     - Exposes authenticated HTTP Liaison API requiring **`operator_admin`** Bearer scope on mutating `POST /api/commands` (`run`, `approve`, `resume`, `cancel`) and `POST /api/precedents/:id/approve` (stamping actor from `token.id`) and `read_only`+ on `GET /api/status`, `/api/tasks`, and read-only commands (`status`, `quota`, `about`), validated via `Zod v4` `.safeParse()` (HTTP `400`).
     - Mounts optional read-only `DashboardUiPort` routes (`ui.dashboard.enabled = true`), enforcing `Host` header + `Sec-Fetch-Site` + `CSP` + loopback/`allowedTailscalePeerIps` checks on `/dashboard/*` and `/health` (`maxSseClients <= 8`), and closing SSE/WS connections + calling `server.closeAllConnections()` on shutdown.
     - Exposes public `GET /source` + `GET /license` + `Link: <sourceUrl>; rel="source"` headers on `/api/*` and `/mcp`.
   - `cli-adapter.ts` (+ `cli-adapter.test.ts`): Pure HTTP-client command dispatcher (`/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`, reading raw Bearer token from `NARIN_CLI_TOKEN` / `tokenFilePath`, supporting configured `http.host`/`tls.caPath`, stamping `source_channel_hint: "cli"`) talking to `http-api.ts` (never importing Slices `01`–`05` or `node:sqlite`).
   - `scheduler.ts` (+ `scheduler.test.ts`): `croner` (`timezone: "UTC"`, `protect: true`) + SQLite `schedules` (`next_run_at`) coordinator:
     - Runs `0`-token deterministic health probes (HTTP checks, `ops-shim` logs, disk %, cgroup v2 `memory.events`), waking `04/AuditorService` **only** on probe failure or anomaly.
     - Schedules periodic `01/WalWatchdog` checkpoints, `01/EvidenceStore` 14-day / 256 MiB FIFO reaping, `10s` `/var/lib/narin/heartbeat_liveness` updates, `05/QuotaPoolManager` `SLEEPING_QUOTA` `LIMIT 1` wakeup ticks, and `02/enforceReconcileDeadlines()` (`RECONCILING -> QUARANTINED_MANUAL`).
   - `ops-shim.ts` (+ `ops-shim.test.ts`): Implements `HostOpsShimPort` executing the 6 allowlisted `narin-ops` subcommands (`status`, `logs --tail <1..200>`, `restart`, `stage-deploy`, `promote-prod`, `rollback-prod`) strictly over `/run/narin-ops/ops.sock` (`shell: false`, zero `sudo -n`, zero `Config.Env` exposure, single-line validation + `--` markers, hard rejection of `narin.service` / `narin-ops.service` on all autonomous mutating subcommands).
   - `index.ts`: Public Slice `06` barrel exporting `ChannelAdapterRegistry`, `DiscordAdapter`, `HttpApiServer`, `CliAdapter`, `CronScheduler`, and `OpsShimClient`.

3. **Composition Roots & Hardening Artifacts (`src/app/`, `deploy/`, `scripts/`):**
   - `src/app/daemon.ts` (+ `src/app/daemon.e2e.test.ts`): VPS `systemd` entrypoint accepting optional injected loader hooks (`loadOptionalPacks?`, `loadSetupWizard?` defaulting to no-ops in Slice `06` so `tsc` passes with zero Slice `07` module specifiers until Slice `07` wires literal `await import(...)`):
     1. `NarinConfigSchema` validation and Slices `01`–`06` construction (plus invoking injected optional pack / `DashboardUiPort` loaders).
     2. Late-bound `WorkerBridgePort` wiring (`04` <- `05`, preserving zero `04 -> 05` module import).
     3. **Synchronous Pre-Trigger Boot Crash Recovery Gate** (`02/runBootRecoveryGate` + `03/ConfigSyncService` + `03/MemoryStore.reconcileStartupMicroBatches`) **before** starting `http-api`, `outbound-bridge`, `discord-adapter`, or `scheduler`.
     4. Signal handlers for `SIGHUP` (safe config/agent reload) and `SIGTERM`/`SIGINT` (closing SSE/WS sockets + `server.closeAllConnections()` before `02/ShutdownHandler` writes `/var/lib/narin/CLEAN_SHUTDOWN` inside `TimeoutStopSec=25s`).
   - `src/app/cli.ts`: Thin zero-DB operator CLI composition root delegating to `06/cli-adapter.ts` and accepting an optional `loadSetupWizard?` hook (wired to `await import("../slices/07-optional-packs-setup-ui/setup.ts")` in Slice `07`).
   - `deploy/narin.service`, `deploy/narin-ops.socket`, `deploy/narin-ops.service`, `deploy/narin-ops-allowlist.example.json`, `deploy/nftables.conf`, `.npmrc`: Hardened `systemd` units (`SupplementaryGroups=narin-ops`, `LoadCredential=ops_ipc_token`, `ReadWritePaths=/var/lib/narin -/run/narin-ops/ops.sock`, `MemoryMax=256M`), Tier 2 Unix socket daemon (`src/app/narin-ops-daemon.ts` -> `dist/app/narin-ops-daemon.js`, `MemoryMax=64M`, `30s` idle-exit, FD-3), `cgroupv2` `nftables` egress policy, and `.npmrc` (`omit=optional`).
   - `scripts/check-licenses.mjs`: CI dependency license checker enforcing strictly `MIT`, `ISC`, `0BSD`, `Apache-2.0` (preserving `NOTICE`), `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0` (rejecting `MPL-2.0-no-copyleft-exception`), `GPL-3.0-only`, `GPL-3.0-or-later`, `AGPL-3.0-only`, `AGPL-3.0-or-later`, and Public Domain (`Unlicense` / `CC0-1.0`).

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
   - **`narin-ops` Allowlist & HTTP Guards:** Non-allowlisted service names, newline/multichar injection, commands outside the 6 allowlisted subcommands, or any autonomous mutating call targeting `narin.service` / `narin-ops.service` fail pre-dispatch (`SecurityError`/`ValidationError`); `append_only` tokens fail `POST /api/commands` (`403`), `/dashboard/*` rejects non-loopback/non-Tailscale peers even under TLS, and `src/app/cli.ts` imports zero `01`–`05` or `node:sqlite` modules.
   - **Full Daemon E2E Smoke (`daemon.e2e.test.ts`):** Boots `daemon.ts` in an isolated temp dir with mocked ports -> confirms Boot Recovery Gate converts pre-seeded `RUNNING` local/remote tasks to `CRASHED_UNKNOWN`/`RECONCILING` before HTTP/WS listeners accept traffic -> verifies Tier-0 `/status` (`0` LLM tokens) -> verifies single-turn LLM + 512-byte Evidence Gate `COMPLETED` -> verifies `SLEEPING_QUOTA` `LIMIT 1` wakeup -> verifies `reconcile_deadline_ms` expiry -> `QUARANTINED_MANUAL` -> verifies `GET /source` -> verifies `SIGTERM` writes `CLEAN_SHUTDOWN` -> asserts `process.memoryUsage().rss < 185 * 1024 * 1024` and clean `git status --porcelain`.
