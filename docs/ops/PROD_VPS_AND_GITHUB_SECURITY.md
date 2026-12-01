# Production VPS Operations, Privilege Separation & GitHub Security (`narin`)

> **Scope & Cross-References:** Operational security architecture for autonomous production VPS deployment, host monitoring, cloud SSRF containment, GitHub identity governance, bounded autonomy, and Setup Wizard / Companion Dashboard hardening. Aligned with [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md), [`../blueprints/README.md`](../blueprints/README.md), [`../blueprints/v1.0.0/02a-shared-ports.md`](../blueprints/v1.0.0/02a-shared-ports.md), [`../blueprints/v1.0.0/02d-optional-pack-contracts.md`](../blueprints/v1.0.0/02d-optional-pack-contracts.md), [`../blueprints/v1.0.0/03b-runtime-config-schema.md`](../blueprints/v1.0.0/03b-runtime-config-schema.md), [`../blueprints/v1.0.0/03c-systemd-and-narin-ops.md`](../blueprints/v1.0.0/03c-systemd-and-narin-ops.md), [`../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md`](../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md), [`../blueprints/v1.0.0/04d-taint-and-prod-deploy.md`](../blueprints/v1.0.0/04d-taint-and-prod-deploy.md), [`../blueprints/v1.0.0/04e-github-external-pr-gate.md`](../blueprints/v1.0.0/04e-github-external-pr-gate.md), [`../research/rounds/r1-r2/r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md), [`../research/DECISION_FORKS.md`](../research/DECISION_FORKS.md), [`../catalogs/MCP_AND_SKILLS_CATALOG.md`](../catalogs/MCP_AND_SKILLS_CATALOG.md), and [`../adr/README.md`](../adr/README.md).

---

## 1. 3-Tier OS Privilege Separation (`AD-11`)

Granting `narin` autonomous deployment and production monitoring capability on a single `< 1 GB RAM` VPS requires strict OS-level blast-radius containment so a compromised LLM turn or buggy deployment script cannot read production application secrets, hijack SSH/firewall rules, or brick `narin` itself.

| OS Tier | System Account | Filesystem & Unit Permissions | Allowed Responsibilities | Hard Denials |
|---|---|---|---|---|
| **Tier 1: Control Plane** | `narin` (`DynamicUser=no`, `SupplementaryGroups=narin-ops`) | `WorkingDirectory=/opt/narin`, `EnvironmentFile=/etc/narin/.env`, `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `ProtectKernelTunables=yes`, `ProtectKernelModules=yes`, `PrivateTmp=yes`, `StateDirectory=narin`, `ReadWritePaths=/var/lib/narin /run/narin-ops`, `MemoryHigh=200M`, `MemoryMax=256M` | SQLite WAL state (`state.db`), `/var/lib/narin/evidence/`, `/var/lib/narin/repo` (`/memory`, `principles.md`), `/proc` + cgroup v2 `memory.events` telemetry, outbound `/bridge/ws` & LLM calls, calling `narin-ops` socket | Zero read access to `/etc/<app>/.env` or `/etc/narin/.env` on disk; zero write access to `/opt/narin/dist/`, `/etc/systemd/`, `/etc/ssh/`, `/etc/nftables*`; `shell: false`; zero `sudo -n` |
| **Tier 2: Host Control Shim** | `narin-ops` (root-delegated minimal socket daemon `narin-ops.socket` / `narin-ops.service`) | Owns `/run/narin-ops/ops.sock` (`0o660`, group `narin-ops`) and root-owned `/etc/narin-ops/allowlist.json` (`0644 root:root`); runs outside `narin`'s V8 heap (`shell: false`, strict single-line arg validation + `--`) | Executes allowlisted atomic release/service transitions (`restart`, `logs --tail`, `status`, `stage-deploy`, `promote-prod` w/ `30s` health probe, `rollback-prod`) via `HostOpsShimPort` and `outbox_effects` (`narin_ops_action`) | Prohibited: `sudo -n`, arbitrary shell commands, `/var/run/docker.sock`, `docker-socket-proxy`, `Config.Env` inspect, self-modifying `narin.service` or `narin-ops.service`, firewall/SSH edits |
| **Tier 3: Target Workloads** | `app-<name>` (dedicated per-app unprivileged user, group `narin-workloads`) | Owns `/etc/<app>/.env` (`0600`) and app runtime state directory; unit runs `/opt/apps/<app_id>/current` | Serves staging and production application traffic; isolated per-service `systemd` resource limits | Zero read access to `/var/lib/narin/state.db` or sibling `/etc/<other-app>/.env`; zero `sudo` privileges |

**Alignment with `docs/blueprints/v1.0.0/03c-systemd-and-narin-ops.md` §1–§2:**
- `NarinConfigSchema.hostOps` (`transport: "unix_socket"`, `socketPath: "/run/narin-ops/ops.sock"`, `allowlistedServices` & `managedApps` validated by `^[a-z0-9][a-z0-9_.-]{0,63}$`, cross-checked against `/etc/narin-ops/allowlist.json`) removes `sudo_cli` because `NoNewPrivileges=yes` disables `setuid` binaries. `HostOpsShimPort` exposes the 6 allowlisted subcommands (`status`, `logs --tail`, `restart`, `stage-deploy`, `promote-prod`, and `rollback-prod`).
- `narin.service` stays on `allowlistedServices` strictly for read-only inspection (`status`, `logs --tail`) or explicit human operator maintenance—never autonomous mutating subcommands (`restart`, `stage-deploy`, `promote-prod`, `rollback-prod`), unit rewriting, or self-upgrade (`VETO_BLOCKING`).
- Every mutating `narin-ops` call passes through `outbox_effects` (`OutboxEffectKind = "narin_ops_action"`) with an atomic `PENDING -> DISPATCHING` claim and deterministic `idempotency_key` (`exec_id:step`) before socket dispatch ([`../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md`](../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md#2-write-ahead-execution-journal--transactional-outbox)).

---

## 2. Immutable Release Layout & `narin-ops` Atomic Rollback Contract

### 2.1 Content-Addressed Release Directory Layout
Target applications deployed by `narin` never overwrite live binaries or `.env` files in place. Every release uses immutable SHA-256 content addressing:
- **Release Root:** `/opt/apps/<app_id>/releases/<artifact_sha256>/` (read-only after extraction)
- **Active Symlink:** `/opt/apps/<app_id>/current` -> atomic `rename(2)` symlink swap to target release
- **Rollback Symlink:** `/opt/apps/<app_id>/previous` -> prior release target preserved for instant revert
- **Application Secrets:** `/etc/<app_id>/.env` (`0600`, owned by `app-<name>`, never touched by `stage-deploy` or `promote-prod`)

### 2.2 Strict Regex Input Validation & Subcommand Contract
`narin-ops` rejects any request failing `Zod v4` / POSIX regex checks before touching the filesystem or `systemd`:
- `<app_id>`: `^[a-z0-9][a-z0-9_.-]{0,63}$` (must exist in configured `allowlistedServices`)
- `<artifact_sha256>`: `^[a-f0-9]{64}$`
- `<release_id>`: `^[a-zA-Z0-9._-]{1,64}$`
- `<tail_lines>`: integer clamped to `1..200` (`--follow` / `-f` banned)

The `v1` baseline `HostOpsShimPort` subcommands (`restart`, `logs --tail`) in [`../blueprints/v1.0.0/03c-systemd-and-narin-ops.md`](../blueprints/v1.0.0/03c-systemd-and-narin-ops.md#2-narin-ops-unix-socket-daemon--allowlist-policy-6-subcommands) §2 cover 6 allowlisted subcommands (`status`, `logs --tail`, `restart`, `stage-deploy`, `promote-prod`, and `rollback-prod`; `narin.service` remains excluded from all autonomous mutating subcommands):

| `narin-ops` Subcommand | Arguments | Behavior & Determinism | Auto-Rollback / Failure Handling |
|---|---|---|---|
| `status <app_id>` | Validated `<app_id>` | Returns `systemd` `ActiveState`, `SubState`, `Result`, `MainPID`, and current symlink SHA | Read-only; returns structured non-zero error on unknown service |
| `logs --tail <N> <app_id>` | `1 <= N <= 200`, `<app_id>` | Emits bounded `journalctl -u <app_id> -n <N> --no-pager` output (flag-before-unit syntax aligned with `03c-systemd-and-narin-ops.md` §2; secrets redacted) | Rejects `--follow`, negative counts, or non-allowlisted units |
| `restart <allowlisted-service>` | Validated target `app-*` unit in `allowlistedServices` (`narin.service` excluded from autonomous calls) | Executes `systemctl restart <allowlisted-service>` via `shell: false` | Preserved `v1` baseline `HostOpsShimPort` subcommand; returns structured non-zero error on unit failure or denied service |
| `stage-deploy <app_id> <sha>` | `<app_id>`, verified `<artifact_sha256>` | Stages immutable release directory, updates staging unit/port symlink, runs `staging_smoke` health check | Cleans failed staging directory; never alters production `current` symlink |
| `promote-prod <app_id> <sha>` | `<app_id>`, staged `<artifact_sha256>` | Saves `current` -> `previous`, atomically swaps `current` -> `releases/<sha>`, executes `systemctl reload-or-restart <app_id>.service`, runs **`30s` deterministic HTTP/TCP health probe** | **Automatic Rollback:** If health probe fails or process crashes within `30s`, `narin-ops` immediately swaps `current` -> `previous`, reloads `<app_id>.service`, and returns `ROLLED_BACK` with evidence pointer |
| `rollback-prod <app_id>` | `<app_id>` | Atomically points `current` -> `previous` (idempotent) and executes `systemctl reload-or-restart <app_id>.service` | Verifies target `previous` directory exists prior to swap |

### 2.3 Explicit `narin-ops` Denylist
The following operations are **hard-denied** in both `narin-ops` command parsing and `NarinConfigSchema`:
- Modifying `/opt/narin/dist/`, `/etc/systemd/system/narin.service`, `/etc/ssh/sshd_config`, or `/etc/nftables*` (`R2-4` self-lockout prevention).
- Autonomous `apt upgrade`, `yum update`, kernel updates, or arbitrary package installation.
- Printing, copying, or mutating `/etc/<app>/.env` secrets or `/var/lib/narin/.env`.
- Prohibited: exposing `/var/run/docker.sock`, `docker-socket-proxy`, `Config.Env` container inspection, arbitrary `exec`, SQLite/volume mutations, or shell metacharacters (`;`, `&&`, `|`, `` ` ``, `$()`).

---

## 3. OCI IMDSv2, `nftables` Egress & `web_fetch` SSRF Defense (`AD-12`)

Cloud VPS instances (such as Oracle Cloud Infrastructure Always Free / standard VMs) expose instance metadata and Instance Principal credentials at `169.254.169.254`. Autonomous `web_fetch` tools (`packs.web`) and `LocalChildRunner` scripts must be blocked at cloud, kernel, and application layers (`R2-2`):

1. **Layer 1 — Cloud Metadata Plane (OCI IMDSv2-Only):**
   - Configure OCI instance metadata options to enforce **IMDSv2 only** (requires `Authorization: Bearer Oracle` header on `/opc/v2/`; explicitly disable legacy `/opc/v1/` and `/openstack/` endpoints).
2. **Layer 2 — Kernel Network Plane (`nftables` Egress Policy):**
   - Apply `nftables` `output` hook rules matching `meta skuid narin` and `meta skgid narin-workloads` (shared group for `app-*` users; never illegal wildcards):
     - **Preserve established inbound/reply traffic first:** `ct state established,related accept` so inbound `/mcp`, `/bridge/ws`, `ssh -L`, Tailscale, and WireGuard replies are never dropped.
     - **Permit DNS explicitly, drop IMDS & link-local:** Allow UDP/TCP port `53` strictly to configured host resolvers (`127.0.0.53` and OCI VCN DNS `169.254.169.254` port `53`), then unconditionally drop `ip daddr 169.254.0.0/16` (blocking TCP port `80` IMDS), `ip6 daddr fe80::/10`, `0.0.0.0/8`, `::/128`, and `::ffff:0:0/96`.
     - **Protect control-plane & private ranges (`ct state new`):** Drop `narin` and `narin-workloads` new connections to `127.0.0.1:<narin_http_port>` / `::1:<narin_http_port>` (isolating `LocalChildRunner` and `app-*` from `narin`'s own listener) and drop non-allowlisted RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), loopback (`127.0.0.0/8`, `::1/128`), and IPv6 ULA (`fc00::/7`), permitting only explicit staging health-probe loopback ports.
3. **Layer 3 — Application Plane (`src/shared/ssrf.ts`, `v1.0.0` Slice `01` & Slice `07` `web_fetch`):**
   - Validate target URL scheme (`https:` or `http:` only; reject `file:`, `ftp:`, `gopher:`, `data:`).
   - Perform **DNS pre-resolution** via `node:dns` (`lookup({ all: true, verbatim: true })`), reject any resolved address inside private/loopback/link-local/CGNAT/ULA CIDR blocks (canonical IPv4/IPv6 bitmask parsing including hex/dotted IPv4-mapped `::ffff:0:0/96`, `0.0.0.0/8`, `::/128`, `fe80::/10`), and **pin the validated IP address** via `node:http`/`node:https` `request({ lookup })` (with explicit TLS `servername` SNI and both `options.all` modes) to defeat DNS-rebinding TOCTOU attacks.
   - Force `redirect: "manual"` (`maxRedirects: 0` on LLM APIs; re-validated `<= 3` hops on `web_fetch`) so an attacker cannot bounce a clean public URL `302` redirect onto `169.254.169.254`.
   - For `RFC-0001` (`ADR-0026`), custom LLM `baseUrl` values MUST originate from static `narin.yaml` only (default `egressPolicy: "public_https"`); local Ollama/vLLM endpoints require explicit `loopback_allowlisted` or `private_lan_allowlisted` opt-in + matching `nftables` permit rule while unconditionally blocking `169.254.0.0/16`, `fe80::/10`, `0.0.0.0/8`, `::/128`, and loopback/LAN hits to `narin`'s own `cfg.http.port`.
   - Enforce streaming `1 MB` raw body cap, decompressed `gzip`/`br` cap (`<= 512 KB` HTML) to defeat compression bombs, and `10s` timeout on `web_fetch`; tag all fetched output with `tainted_context = true` (`AD-13`).

### 3.1 Multi-Provider Secret Hygiene & Consumer OAuth Isolation (`ADR-0025`–`ADR-0027`, `ADR-0029`–`ADR-0030`)
- **Direct `.env` Primary & Zero Secrets in SQLite (`FORK-11` / `ADR-0030`):** Direct provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, etc.) and overflow `OPENROUTER_API_KEY` reside strictly in `0600` `/etc/narin/.env` and are referenced by env-var name (`secret_ref`). `state.db` stores zero raw keys or OAuth tokens, and `NarinConfigSchema.superRefine` rejects literal key prefixes (`sk-`, `sk-ant-`, `sk-or-`, `AIza`, `gsk_`) in `narin.yaml`.
- **`LocalChildRunner` Minimal Env Allowlist (`ADR-0026`):** `02/child-runner.ts` spawns allowlisted scripts (`shell: false`) with a minimal env (`PATH`, `LANG`, `HOME=/nonexistent`), stripping all `*API_KEY*`, `*TOKEN*`, `*SECRET*`, and `*PAT*` vars from child processes.
- **Workstation Consumer OAuth Isolation & Scrubbing (`ADR-0025`):** Consumer subscription CLIs (`agy`, `claude_code`, `codex`, `gemini_cli`) run strictly on the workstation over `/bridge/ws`; VPS OAuth scraping/proxying is banned, and `runner-client.ts` performs line-buffered stdout/stderr + `error_code` secret scrubbing before chunking `JOB_RESULT` / `QUOTA_EXHAUSTED` frames.
- **ZDR Fail-Closed & `FORK-10` `:free` Gate (`ADR-0027`, `ADR-0029`):** Non-`public_ok` turns (`tainted_context === true`, `mcp`, or private repo/`/memory` context) force ZDR (`zdr: true`, `data_collection: "deny"`, `allow_fallbacks: false`, zero `plugins[]`); opt-in `:free` (`allowFreeTier: false` default) serves strictly `public_ok` turns.

---

## 4. GitHub Identity & Prompt-Injection Containment (`AD-13`)

### 4.1 Identity Model (`FORK-7` Approved — `ADR-0022`)
Details of the identity decision are recorded under [`FORK-7`](../research/DECISION_FORKS.md) and [`ADR-0022`](../adr/ADR-0022-github-identity-and-bot-account.md):
- **Primary (Owned Repositories) — Dedicated GitHub App:**
  - `narin` signs a short-lived RS256 JWT using `node:crypto` (zero heavy SDK dependencies) and exchanges it for a **1-hour ephemeral installation access token** scoped strictly to explicitly installed repositories.
  - **Granted Permissions:** `contents: write` (non-protected feature branches only), `pull_requests: write`, `checks: read`, `actions: read`, `issues: write` (if explicitly enabled).
  - **Hard-Denied Permissions:** `workflows: write`, `administration: write`, `secrets: write`, `organization_administration: write`. Branch protection rules on `main` prohibit direct pushes and require passing CI checks + maintainer review.
- **Fallback (Owned / Scoped Ops) — Optional Scoped PAT Fallback:**
  - Optional fine-grained fallback when a GitHub App cannot be registered for a given repo; stored as a `0600` host environment secret and excluded from `fast` turns.
- **Opt-In Dedicated Bot User Account Mode (`packs.github.bot_account.enabled: false` default — `R2-9` Guardrails):**
  - When explicitly enabled for user-requested open-source research and third-party fork/PR contributions, operates behind `GitHubPort` under strict `R2-9` containment:
    1. **Isolated Credential Boundary:** Uses a dedicated fine-grained PAT (`GITHUB_BOT_PAT` in `0600` env, scoped strictly to `public_repo` fork/PR operations, zero `workflow` scope, zero org admin rights), never sharing owned-repo GitHub App private keys.
    2. **Explicit User-Intent Provenance + `/approve github_external_pr <id>` Gate:** External fork creation, fork branch pushes, and upstream PR submission require verified user-originated provenance (`cli`/`discord`/`http` verified sender) AND explicit human `/approve github_external_pr <id>` prior to outbound push/PR creation.
    3. **`cron`/Background Hard Block & Tainted Staging Boundary:** Scheduled/`croner`/background turns (`cron`/`recovery`/`mcp`) are code-blocked (`SecurityError`) from staging or executing external fork/push/PR operations. User-initiated tainted research turns MAY stage an `AWAITING_APPROVAL` proposal flagged `staged_while_tainted: true` in `outbox_effects`, while outbound fork push and PR creation remain strictly blocked until explicit human `/approve github_external_pr <id>` executes in a clean post-approval turn.
    4. **Rate Limits, Pre-Push Scan & Outbox Idempotency:** Enforces rolling `max_external_prs_per_hour: 2`, `max_external_prs_per_day: 5` (re-verified atomically inside `BEGIN IMMEDIATE` at approval time), `max_diff_bytes: 65536`, deterministic pre-push secret/diff/workflow validation (scanning `title`, `body`, and normalized diff paths; rejecting `.env*`, keys, symlinks, and `.github/{workflows,actions}/`), and `outbox_effects` persistence (`effect_kind = 'github_external_pr'`, `status = 'AWAITING_APPROVAL' -> 'PENDING' -> 'DISPATCHING' -> 'ACKED'`).

### 4.2 `pull_request_target` Ban & `tainted_context` Runtime Guard
- **CI Trigger Rule (`R2-6`):** Autonomous agent runs and workflow triggers **MUST NOT** subscribe to `pull_request_target` on untrusted forks. Repository workflows must use read-only `pull_request` for fork PR validation and restrict privileged deployment workflows strictly to protected `main` commits or explicit maintainer approval.
- **Structural Untrusted Delimiters & Taint Propagation (`R2-1`):**
  - Any turn ingesting external text (`web_fetch`, GitHub Issues/PR titles/bodies/comments, or `/memory/external/` logs) wraps that content in `<untrusted_external_content source="...">...</untrusted_external_content>` and persists monotonic **`tasks.tainted_context = 1`** (`tainted_context = true`) across all turns of the task.
  - While `tainted_context === true`, the tool compiler/dispatcher **code-blocks** all state-mutating and governance tools (`ops_deploy.promote_prod`, `github.merge`, `github.fork_and_open_pr`, `github.push_branch`, `propose_precedent`, config writes, and `narin-ops` production mutations) unless cleared by explicit human `/approve` (`verify_release` never globally clears `tainted_context` for unrelated mutating tools).

---

## 5. Bounded Autonomy Matrix

All operational actions are partitioned into four deterministic authority levels aligned with [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md) §2.1 and §4.1:

| Authority Tier | Representative Actions | Agent / Code Gate | Human Intervention |
|---|---|---|---|
| **Tier 0: Read-Only Telemetry** | `GET /health`, `/proc` + cgroup v2 `memory.events` checks, `narin-ops status` / `logs --tail`, `search_memory`, `get_status` | Deterministic 0-token probes + `fast` Liaison (`FAST_LIAISON_ALLOWED_TOOLS`) | None |
| **Tier 1: Autonomous w/ Breakers** | Creating feature branches/PRs on owned repos, running `LocalChildRunner` tests (`<= 40 MB`), `narin-ops stage-deploy`, `staging_smoke`, `30s` health-probe auto-rollback | `medium`/`heavy` turns with Loop/Budget Breakers, `tainted_context` guard, and `verify_release` 3-line evidence check | Alerted on failure or `QUARANTINED_MANUAL` |
| **Tier 2: Production Promotion & External PR Gates** | `narin-ops promote-prod <app_id> <sha>` (swapping prod `current` symlink) and `bot_account` external fork/PR submission (`github_external_pr`) | `FORK-6` `APPROVED` ([`ADR-0021`](../adr/ADR-0021-prod-promotion-gate.md): human `/approve deploy <id>`, optional per-app `auto_promote_patch: true`); `FORK-7` `ADR-0022` (`/approve github_external_pr <id>`) | `/approve` required under default Option (A) |
| **Tier 3: `VETO_BLOCKING` (Never Autonomous)** | Destructive DB DDL (`DROP`/`ALTER`), firewall (`nftables`/`ufw`) or `sshd_config` edits, IAM/cloud secret rotation, `.env` edits, `narin` self-upgrade or `narin.service` edits | Hard-denied in `narin-ops` and tool schemas; Auditor triggers `VETO_BLOCKING` and emits incident brief | Mandatory human SSH/CLI intervention |

---

## 6. Setup Wizard & Companion Dashboard Hardening (`AD-14`, `AD-15`, `FORK-9`)

1. **Ephemeral CLI Setup Wizard (`narin init` / `narin setup`):**
   - Implemented with **`@clack/prompts` (`MIT`, `~15–20 kB`)** + **`Zod v4`** schema validation; exits immediately after generating validated `narin.yaml`, `0600` `.env` secrets (cryptographically hashed scoped Bearer tokens), and `systemd` / `narin-ops` unit templates (`0 MB` ongoing daemon RSS).
   - Supports headless automation (`--non-interactive --config <file>`) and `--lang en|vi` operator prompt localization without running a pre-auth temporary HTTP server.
2. **Companion Micro-UI Network & Auth Hardening (`FORK-9` Approved — `ADR-0023`):**
   - When `ui.dashboard.enabled = true`, `narin` serves static vanilla HTML/CSS/JS (`<= 150 KB`, zero React/Next build pipeline, `0 MB` idle RSS, `< 2 MB` active SSE) through the existing `node:http` listener.
   - **Network Binding:** Bound strictly to **`127.0.0.1`** (accessed via `ssh -L` tunnel at `0 MB` VPS RSS or Tailscale Serve). Consistent with `NarinConfigSchema.http.superRefine` ([`../blueprints/v1.0.0/03b-runtime-config-schema.md`](../blueprints/v1.0.0/03b-runtime-config-schema.md#11-srcsharedconfigts-zod-v4)), `http.host === "0.0.0.0"` without TLS is rejected at startup; `v1.1.0` Interactive Web Liaison (`docs/roadmap/v1.1.0/02-interactive-web-liaison.md`) requires reverse-proxy TLS (Caddy), strong password hashing (`scrypt`/`Argon2` / `basic_auth`), anti-CSRF tokens on every mutating route, and `AGPL-3.0 §13` `/source` footer links.
3. **Localization Isolation Boundary (`AD-15`):**
   - All engineering specifications (`ARCHITECTURE.md`, `CONVENTIONS.md`, `TASK_BOARD.md`, `docs/**`) and source code remain **100% pure technical English** (`AGENTS.md` §1).
   - Bilingual `en`/`vi` operator guides and dashboard localization dictionaries are strictly isolated under `guides/en/`, `guides/vi/`, and `assets/dashboard/i18n/en.json` / `assets/dashboard/i18n/vi.json`.
