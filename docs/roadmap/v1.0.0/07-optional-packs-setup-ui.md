# Slice 07 — Optional Packs, Companion Micro-UI & Setup Wizard (`07-optional-packs-setup-ui`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `07-optional-packs-setup-ui`. Upstream: [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md) through [`./06-channels-scheduler-hardening.md`](./06-channels-scheduler-hardening.md). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../LICENSE`](../../../LICENSE), [`../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../catalogs/MCP_AND_SKILLS_CATALOG.md), [`../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../ops/PROD_VPS_AND_GITHUB_SECURITY.md), [`../../adr/ADR-0015-core-optional-toolpack-architecture.md`](../../adr/ADR-0015-core-optional-toolpack-architecture.md) through [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md), [`02d-optional-pack-contracts.md`](../../blueprints/v1.0.0/02d-optional-pack-contracts.md), [`03b-runtime-config-schema.md`](../../blueprints/v1.0.0/03b-runtime-config-schema.md), [`04d-taint-and-prod-deploy.md`](../../blueprints/v1.0.0/04d-taint-and-prod-deploy.md), [`04e-github-external-pr-gate.md`](../../blueprints/v1.0.0/04e-github-external-pr-gate.md), and [`../../research/rounds/r1-r2/r2-red-team-report.md`](../../research/rounds/r1-r2/r2-red-team-report.md).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.2 DAG & Lazy `await import(...)` Boundary, §1.3 `FORK-6`..`FORK-9`, §1.4 Core vs. Optional Feature Architecture & Round 2 Ports, §4.4 SSRF, `tainted_context` & Companion UI Guards).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§2.3 Trust Boundary Parsing, §3.1–§3.3 Slice `07` Layout & Isolation Rules, §6.1 EN/VI Localization Boundary, §7.3 Slice `07` Adversarial Suites).
   - [`../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../catalogs/MCP_AND_SKILLS_CATALOG.md), [`../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../ops/PROD_VPS_AND_GITHUB_SECURITY.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), [`../../adr/ADR-0022-github-identity-and-bot-account.md`](../../adr/ADR-0022-github-identity-and-bot-account.md), [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md); M4 Blueprints (Slice 07 Matrix): [`02d-optional-pack-contracts.md`](../../blueprints/v1.0.0/02d-optional-pack-contracts.md), [`03b-runtime-config-schema.md`](../../blueprints/v1.0.0/03b-runtime-config-schema.md), [`04d-taint-and-prod-deploy.md`](../../blueprints/v1.0.0/04d-taint-and-prod-deploy.md), [`04e-github-external-pr-gate.md`](../../blueprints/v1.0.0/04e-github-external-pr-gate.md).
2. **Upstream Code Dependencies (Slices `01`–`06` ONLY):**
   - `src/shared/index.ts` (`ToolPackPort`, `SearchProviderPort`, `GitHubPort`, `HostOpsShimPort`, `DashboardUiPort`, `ExecutionSlotLockPort`, `Clock`, `Logger`, `NarinError`).
   - Public `index.ts` barrels of [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md), [`./02-guardrails-and-recovery.md`](./02-guardrails-and-recovery.md), [`./03-governance-and-memory.md`](./03-governance-and-memory.md), [`./04-llm-gateway-and-council.md`](./04-llm-gateway-and-council.md), [`./05-mcp-hub-and-quota-pool.md`](./05-mcp-hub-and-quota-pool.md), and [`./06-channels-scheduler-hardening.md`](./06-channels-scheduler-hardening.md).
3. **Package, Memory & DAG Invariants:**
   - Add AGPL-3.0-compatible dependencies `linkedom` (`ISC`, non-cached short-lived DOM scopes to prevent memory leaks), `@mozilla/readability` (`Apache-2.0`), and `@clack/prompts` (`MIT`) to `package.json` (plus a minimal built-in `linkedom` DOM-to-Markdown serializer, eliminating `turndown` and its `export =` TypeScript incompatibility under `verbatimModuleSyntax: true`); **zero** persistent third-party `stdio` MCP sidecars on the `< 1 GB` VPS (`AD-10`).
   - Top-level static imports of `07-optional-packs-setup-ui/*` inside Slices `01`–`06` or `src/app/daemon.ts` are banned; `daemon.ts` loads enabled modules solely via conditional dynamic `await import(...)` (`0 MB` idle RSS when `OFF`).
   - `07/setup.ts` (for `src/app/cli.ts`) MUST remain a zero-DB barrel importing ONLY `src/shared/index.ts`, `node:*`, `yaml`, and `@clack/prompts` (zero imports from Slices `01`–`06` or `node:sqlite`).
   - `packs.web` DOM parsing MUST acquire `ExecutionSlotLockPort` from Slice `02` (`max_concurrent_local_scripts = 1` mutex) so peak bursts stay `< MemoryMax=256M`.
   - Keep `src/**` and `docs/**` 100% pure technical English; isolate bilingual EN/VI operator guides and UI strings strictly in `guides/{en,vi}/`, `assets/dashboard/i18n/{en,vi}.json`, and `assets/setup/i18n/{en,vi}.json`.

---

## Deliverables

1. **SQLite Footprint:**
   - **0 new SQLite tables** (reuses `outbox_effects` [`narin_ops_action`, `github_external_pr`], `executions`, `daemon_meta`, and `schedules` via Slices `01`/`02` ports).

2. **Slice `07` Modules (`src/slices/07-optional-packs-setup-ui/` — 7 modules + co-located tests + i18n/guide assets):**
   - `web-pack.ts` (+ `web-pack.test.ts`): Implements `SearchProviderPort` (`Tavily` and `Exa` co-defaults, `Brave`, remote `SearXNG`) and `web_fetch` (`ToolPackPort` under `packs.web.enabled: false`):
     - Uses `src/shared/ssrf.ts` (`SafeEgressClient`: `node:http`/`node:https` `request({ lookup })` IP pinning, canonical IPv4/IPv6 CIDR rejection, TLS SNI, `1 MB` raw body cap, `512 KB` decompressed HTML cap, `10s` timeout, `redirect: "manual"` <= 3 hops), non-cached `linkedom` + `@mozilla/readability` + built-in DOM-to-Markdown serializer, and `ExecutionSlotLockPort` mutual exclusion.
     - Latches `tasks.tainted_context = 1` and wraps/escapes `<untrusted_external_content>` delimiters on all search/fetch outputs; excluded from `FAST_LIAISON_ALLOWED_TOOLS`.
   - `github-pack.ts` (+ `github-pack.test.ts`): Implements `GitHubPort` + `ToolPackPort` (`packs.github.enabled: false` default, `ADR-0022`):
     - **Primary Owned-Repo Dedicated GitHub App:** Signs 1-hour RS256 installation JWT via `node:crypto`, denying `workflows: write`, `administration: write`, `secrets: write`, and `organization_administration: write`, banning `pull_request_target` on forks, and tagging read issue/PR/comment text `tainted_context = true`. Optional scoped PAT fallback supported behind `GitHubPort`.
     - **Opt-In Dedicated Bot User Account Mode (`packs.github.bot_account.enabled: false` default, `R2-9` guardrails):** Supports open-source research and user-requested external/third-party fork & PR contributions behind `GitHubPort` with: (a) explicit user-intent provenance check (`cli`/`discord`/`http` verified sender) + mandatory `/approve github_external_pr <id>` gate before fork push/PR submission, (b) code-level `SecurityError` block on `cron`/background turns (`cron`/`recovery`/`mcp`) while allowing user-initiated tainted research turns to stage `AWAITING_APPROVAL` flagged `staged_while_tainted: true` (outbound push/PR runs strictly in a clean post-approval turn), (c) rolling `max_external_prs_per_hour: 2` and `max_external_prs_per_day: 5` caps re-verified inside `BEGIN IMMEDIATE` at approval time, (d) isolated `GITHUB_BOT_PAT` (`0600`, `public_repo` fork/PR only, zero App key sharing or org admin rights), (e) hardened diff/secret/symlink/workflow validation across `title`/`body`/`unifiedDiff` (`max_diff_bytes: 65536`), and (f) atomic `outbox_effects` persistence (`status = 'AWAITING_APPROVAL' -> 'PENDING' -> 'DISPATCHING' -> 'ACKED'`).
   - `ops-deploy-pack.ts` (+ `ops-deploy-pack.test.ts`): Implements `ToolPackPort` over `HostOpsShimPort` (`packs.ops_deploy.enabled: false` default, `ADR-0021`):
     - Exposes `ops_status`, `ops_logs`, `ops_stage_deploy`, `ops_promote_prod`, `ops_rollback_prod`, `staging_smoke`, and `verify_release` (with all `02d` schemas including `StagingSmokeInputSchema`/`OutputSchema`).
     - Enforces `FORK-6` Option A: autonomous staging + `verify_release` 3-line evidence check, staging `outbox_effects` (`narin_ops_action`, `AWAITING_APPROVAL`) requiring `/approve deploy <id>` unless per-app `autoPromotePatchApps` applies on an untainted patch, atomic `PENDING -> DISPATCHING` claim, Tier 2 `30s` health-probe auto-rollback, `tainted_context` blocking (`verify_release` never globally clears taint), and `narin.service` autonomous mutation exclusion.
   - `dashboard-ui.ts` (+ `dashboard-ui.test.ts`): Implements `DashboardUiPort` (`ui.dashboard.enabled: false` default, `FORK-9` Option A / `ADR-0023`):
     - Serves static vanilla HTML/CSS/JS (`<= 150 KB` total bundle), `assets/dashboard/i18n/{en,vi}.json`, `guides/{en,vi}/`, and read-only SSE telemetry (`< 2 MB` active RSS) on Slice `06`'s `node:http` server bound strictly to `127.0.0.1` (`ssh -L` / Tailscale Serve; plain `0.0.0.0` rejected), including `AGPL-3.0 §13` `/source` footer links.
   - `setup-wizard.ts` (+ `setup-wizard.test.ts`): Ephemeral `@clack/prompts` + `Zod v4` CLI wizard (`narin init` / `narin setup`, `--non-interactive --config <file>`, `--lang en|vi`, `assets/setup/i18n/{en,vi}.json`), generating validated `narin.yaml`, `0600` `.env`, and `systemd`/`narin-ops` templates before exiting (`0 MB` daemon RSS).
   - `setup.ts`: Isolated zero-DB barrel exporting `runSetupWizard` for `src/app/cli.ts`.
   - `index.ts`: Lazy-load registry exports (`createWebPack`, `createGitHubPack`, `createOpsDeployPack`, `createDashboardUi`) for conditional dynamic `await import(...)` in `src/app/daemon.ts`.

3. **Ordered Implementation Sub-Steps:**
   1. Implement `setup-wizard.ts`, `setup.ts`, `assets/setup/i18n/{en,vi}.json`, and wire conditional `await import(...)` in `src/app/cli.ts`.
   2. Implement `web-pack.ts` (`SearchProviderPort`, `web_fetch` SSRF/IP-pinning, `512 KB` HTML cap, `ExecutionSlotLockPort` mutex, `tainted_context`) + tests.
   3. Implement `github-pack.ts` (`GitHubPort`, RS256 App JWT, `pull_request_target` ban, opt-in `bot_account` `R2-9` gates, `outbox_effects` `github_external_pr`) + tests.
   4. Implement `ops-deploy-pack.ts` (`HostOpsShimPort` tools, `/approve deploy <id>` vs `auto_promote_patch`, `30s` rollback, `verify_release`) + tests.
   5. Implement `dashboard-ui.ts`, `assets/dashboard/i18n/{en,vi}.json`, `guides/{en,vi}/`, `index.ts`, and wire lazy `await import(...)` into `src/app/daemon.ts`.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/07-optional-packs-setup-ui/*.test.ts`
   - Transitive dependency license audit across `linkedom`, `@mozilla/readability`, and `@clack/prompts` (`MIT` / `ISC` / `Apache-2.0` / `AGPL-3.0`-compatible allowlist only).
2. **Deterministic & Adversarial Test Assertions (`CONVENTIONS.md` §7.3):**
   - **Lazy-Load & `fast` Isolation:** Disabled packs add `0` module loads / `0 MB` idle RSS in `daemon.ts`; `compileToolsForTier("fast")` strips all Slice `07` tools.
   - **SSRF, `512 KB` HTML Cap & RSS Probe:** `web_fetch` rejects `169.254.169.254`, hex `::ffff:a9fe:a9fe`, private/loopback/CGNAT/ULA IPs, `302 -> 169.254.169.254` redirects, and `> 512 KB` raw or decompressed HTML bodies; acquires `ExecutionSlotLockPort` mutex with `LocalChildRunner`; passes empirical `500 KB` HTML RSS burst probe under `MemoryMax=256M`.
   - **GitHub App & `bot_account` (`R2-9`) Negative Tests:** App denies `workflows: write` / `pull_request_target`; `bot_account.enabled` defaults to `false`; rejects `cron`/background external fork/PR attempts with `SecurityError`; allows tainted research to stage `AWAITING_APPROVAL` (`staged_while_tainted: true`) while blocking unapproved outbound push/PR without `/approve github_external_pr <id>`; enforces rolling hourly/daily limits (`2`/hr, `5`/day) at approval time; rejects `.env*`/key/symlink/quoted/workflow diffs and `GITHUB_BOT_PAT` key sharing.
   - **Prod Gate (`FORK-6`) & Dashboard (`FORK-9`):** `promote-prod` parks in `AWAITING_APPROVAL` until `/approve deploy <id>` unless `autoPromotePatchApps` applies and `!tainted_context`; `DISPATCHING` atomic claim blocks double-dispatch; `30s` probe failure triggers `rollback-prod`; `ui.dashboard` rejects plain non-loopback hosts, caps static bundle `<= 150 KB`, and serves read-only SSE + EN/VI locales cleanly; `07/setup.ts` passes `--non-interactive` `narin.yaml` validation with zero `01`–`06` or `node:sqlite` imports.
