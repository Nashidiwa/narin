# Adversarial Red-Team Dossier — Round 2 (Frozen Archive)

> **Freeze Notice & Cross-References:** Frozen Round 2 historical archive (adversarial audit `R2-1`–`R2-9` covering autonomous production VPS operations, OCI IMDSv2 SSRF, GitHub identity, external fork/PR bot abuse, CI poisoning, `stdio` MCP RSS exhaustion, and Setup Wizard / Companion Dashboard exposure). For Round 1 (`RT-1.1`–`RT-6.3`), see [`./r1-red-team-report.md`](./r1-red-team-report.md); for active governance, see [`../../DECISION_FORKS.md`](../../DECISION_FORKS.md) and [`./README.md`](./README.md). Related: [`./RESEARCH_NOTES.md`](./RESEARCH_NOTES.md), [`../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md), [`../../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../../catalogs/MCP_AND_SKILLS_CATALOG.md), [`../../../adr/README.md`](../../../adr/README.md).

---

## Round 2 Risk Matrix (Prod VPS Ops, GitHub, MCP Packs & Companion UI)

| ID | Domain | Target | Severity | Core Failure Mode & Reconciled Control |
|---|---|---|---|---|
| **R2-1** | Prompt Injection & RCE | `packs.web`, `packs.github`, `packs.ops_deploy` | **CRITICAL** | Untrusted PR, issue, or webpage content hijacks LLM into editing `.github/workflows/`, SSH keys, or invoking `promote-prod` -> **Structural delimiters + `tainted_context` tool lock (`AD-13`), 3-tier OS separation (`AD-11`), GitHub App denying `workflows: write`** |
| **R2-2** | Cloud SSRF | OCI IMDS (`169.254.169.254`) via `web_fetch` / scripts | **CRITICAL** | SSRF or `302`/DNS-rebinding steals OCI Instance Principal / metadata tokens -> **OCI IMDSv2-only + `nftables` egress deny for `narin`/`app-*` + `web_fetch` IP pinning & redirect guard (`AD-12`)** |
| **R2-3** | Secret Exfiltration | Static SSH keys, GitHub PATs, `.env` files | **CRITICAL** | Static SSH keys or long-lived PATs leak via dumps, logs, or tools for persistent repo or VPS takeover -> **GitHub App 1-hr ephemeral tokens (`FORK-7` / `ADR-0022`), isolated `GITHUB_BOT_PAT` for opt-in `bot_account`, zero static root SSH keys, Tier 3 `0600` per-app `.env` isolation (`AD-11`)** |
| **R2-4** | Daemon Self-Lockout | `narin.service`, `/opt/narin/dist/`, `sshd_config`, `nftables` | **CRITICAL** | Self-healing turn corrupts `narin` unit, SSH, or firewall, bricking headless VPS -> **`ProtectSystem=strict`, `narin-ops` explicitly forbids self-edit, SSH, firewall, and autonomous `apt upgrade` (`AD-11`)** |
| **R2-5** | Prod Data Loss | Direct prod deploys & DB migrations | **CRITICAL** | Destructive `DROP`/`ALTER` migration or live `.env`/proxy overwrite without rollback -> **Immutable `/opt/apps/<app>/releases/<sha>` + atomic `current`/`previous` symlink + `30s` health-probe rollback (`AD-11`); human `/approve deploy <id>` gate (`FORK-6` / `ADR-0021`)** |
| **R2-6** | CI Supply Chain | `pull_request_target` & fork PR workflows | **HIGH** | Untrusted fork PR executes with repo secrets or write tokens inside GitHub Actions -> **Ban `pull_request_target` agent triggers on forks; restrict to read-only `pull_request` or maintainer-labeled runs (`AD-13`)** |
| **R2-7** | RAM Exhaustion | `stdio` MCP sidecars, SearXNG, VPS Playwright | **CRITICAL** | Persistent `stdio` MCP servers (`30–70 MB` each), SearXNG (`150–600 MB`), or Chromium (`300 MB–2+ GB`) OOM `< 1 GB` VPS -> **Zero-sidecar in-process `ToolPackPort` (`AD-10`), `LocalChildRunner` `1`-slot/`<= 40 MB` cap, workstation offload** |
| **R2-8** | UI / Setup Exposure | Setup Wizard & Companion Dashboard | **HIGH** | Unauthenticated `0.0.0.0` web bootstrap or dashboard leaks status, logs, or CSRF controls -> **Ephemeral SSH `@clack/prompts` wizard; static read-only micro-UI bound to `127.0.0.1`/Tailscale w/ Bearer auth & strict CSP (`AD-14`, `FORK-9` / `ADR-0023`)** |
| **R2-9** | External Fork & PR Bot Abuse | `packs.github.bot_account` (`enabled: false` default) | **HIGH** | Unsolicited spam PRs, prompt-injected external fork/PR creation during `tainted_context` research, PAT scope bleed, or secret leaks in diffs -> **Explicit user-intent provenance + `/approve github_external_pr <id>` gate, `cron`/`tainted_context` ban, `max_external_prs_per_hour`/`day` caps, isolated `GITHUB_BOT_PAT`, pre-push secret/diff scan, `outbox_effects` idempotency (`ADR-0022`)** |

---

## Domain 7: Round 2 Adversarial Audit — Prod VPS, GitHub Ops, MCP Packs & Companion UI

All nine Round 2 vectors below stress-test autonomous production VPS deployment, cloud metadata egress, GitHub repository automation, external bot fork/PR abuse, third-party MCP packaging, and onboarding interfaces under `< 1 GB RAM` constraints. Concrete implementation contracts and runbooks reside in [`../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md) and [`../../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../../catalogs/MCP_AND_SKILLS_CATALOG.md).

### 7.1 Concrete Failure Chains

#### [CRITICAL] R2-1 — Prompt Injection to Production RCE via Untrusted Web & GitHub Payloads
- **Target:** `packs.web`, `packs.github`, `packs.ops_deploy`, and `principles.md`.
- **Failure Chain:** An external webpage fetched via `web_fetch` or an untrusted GitHub issue/PR comment embeds adversarial instructions directing the active LLM turn to modify `.github/workflows/`, alter authorized SSH keys, or invoke `narin-ops promote-prod` on an unverified artifact.
- **Blast Radius:** Unreviewed remote code execution in production, unauthorized repository workflow takeover, and persistent rule compromise.
- **Deterministic Mitigation:**
  1. Enforce runtime **`tainted_context = true`** tracking (`AD-13`) on every turn ingesting `web_fetch`, GitHub Issue/PR/comment text, or `/memory/external/` logs, wrapping external inputs inside `<untrusted_external_content>` delimiters.
  2. Code-block state-mutating tools (`ops_deploy.promote_prod`, `github.merge`, `propose_precedent`, config writes) during tainted turns unless cleared by an independent deterministic gate or human `/approve`; enforce `FAST_LIAISON_ALLOWED_TOOLS` isolation (`AD-5`).
  3. Enforce 3-tier OS privilege separation (`AD-11`) and deny `workflows: write` / `administration: write` / `secrets: write` on the GitHub App token (`FORK-7`).

#### [CRITICAL] R2-2 — OCI IMDS (`169.254.169.254`) SSRF & DNS-Rebinding Credential Theft
- **Target:** `packs.web` (`web_fetch`) and `LocalChildRunner` scripts on cloud VPS hosts.
- **Failure Chain:** Prompt injection or malicious repository URL triggers `web_fetch` against `http://169.254.169.254/opc/v1/instance/`, a public URL returning `302 Found -> http://169.254.169.254/opc/v2/`, or a short-TTL DNS domain that resolves first to a public IP during validation and rebinds to `169.254.169.254` or `127.0.0.1` on connection.
- **Blast Radius:** Exfiltration of OCI Instance Principal / metadata credentials and pivot to cloud control plane APIs.
- **Deterministic Mitigation:**
  1. Configure OCI instance metadata strictly to **IMDSv2-only** (disabling legacy `/opc/v1/` and `/openstack/` endpoints; [`../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §3).
  2. Enforce kernel **`nftables` egress deny rules** blocking `narin` and `app-*` UIDs from `169.254.169.254/32` and non-allowlisted RFC1918/loopback/CGNAT/ULA/link-local CIDRs (`AD-12`).
  3. Enforce DNS pre-resolution IP validation with **IP pinning**, `redirect: "manual"` per-hop re-validation, and a `1 MB` body cap in `web_fetch`.

#### [CRITICAL] R2-3 — Static SSH Key, Long-Lived PAT & `.env` Secret Exfiltration
- **Target:** GitHub credentials, SSH deployment keys, and production `/etc/<app>/.env` files.
- **Failure Chain:** Placing static root SSH private keys, broad classic PATs, or shared `.env` read permissions inside the `narin` service directory allows a single debug log dump, path-traversal defect, or compromised child script to exfiltrate long-lived credentials.
- **Blast Radius:** Persistent repository compromise and cross-application production database/API credential theft.
- **Deterministic Mitigation:**
  1. Use a **dedicated GitHub App** emitting 1-hour ephemeral RS256 installation tokens scoped per repository (`FORK-7` / [`../../../adr/ADR-0022-github-identity-and-bot-account.md`](../../../adr/ADR-0022-github-identity-and-bot-account.md)), avoiding static root SSH keys on the VPS; isolate optional `bot_account` external fork/PR tokens in a separate `0600` `GITHUB_BOT_PAT`.
  2. Enforce Tier 3 `app-<name>` ownership (`0600`) on `/etc/<app>/.env` so Tier 1 `narin` (`User=narin`) has zero filesystem read access to production app secrets (`AD-11`).

#### [CRITICAL] R2-4 — Autonomous Daemon Self-Lockout & Brick Risk
- **Target:** `/opt/narin/dist/`, `/etc/systemd/system/narin.service`, `/etc/ssh/sshd_config`, and `/etc/nftables*`.
- **Failure Chain:** During an autonomous self-repair or package upgrade turn, `narin` edits its own `systemd` unit, overwrites `/opt/narin/dist/`, applies a broken `nftables` drop rule, or runs `apt upgrade` mid-turn—locking out SSH and breaking `narin` boot recovery on a headless VPS.
- **Blast Radius:** Unrecoverable remote VPS lockout requiring cloud console recovery.
- **Deterministic Mitigation:**
  1. Run `narin.service` with `ProtectSystem=strict` and `NoNewPrivileges=yes` so Tier 1 has zero write access to `/opt/narin/dist/`, `/etc/systemd/`, `/etc/ssh/`, or `/etc/nftables*`.
  2. Place `narin` self-modification, SSH/firewall changes, and autonomous `apt upgrade` on the explicit `narin-ops` denylist and `VETO_BLOCKING` gate (`AD-11`).

#### [CRITICAL] R2-5 — Production Data Loss from Unchecked Deploys & Destructive DDL
- **Target:** Live production application binaries, reverse proxy configs, and production databases (`app-*`).
- **Failure Chain:** An autonomous release overwrites `/opt/apps/<app>` in place or executes destructive `DROP TABLE` / `ALTER` migrations before health checks pass, leaving production half-updated with corrupted schema state and no instant rollback path.
- **Blast Radius:** Prolonged production downtime and irreversible data loss.
- **Deterministic Mitigation:**
  1. Deploy exclusively to content-addressed `/opt/apps/<app_id>/releases/<sha>` directories with atomic `current`/`previous` symlinks and a **`30s` deterministic health-probe auto-rollback** inside `narin-ops promote-prod` (`AD-11`).
  2. Gate production promotion behind human `/approve deploy <id>` (`FORK-6` / [`../../../adr/ADR-0021-prod-promotion-gate.md`](../../../adr/ADR-0021-prod-promotion-gate.md), with optional per-app `auto_promote_patch: true`) and hard-block destructive DB DDL, IAM changes, and secret mutations behind `VETO_BLOCKING`.

#### [HIGH] R2-6 — CI Supply Chain Poisoning via `pull_request_target`
- **Target:** GitHub Actions CI workflows and repository secrets (`packs.github`).
- **Failure Chain:** A workflow subscribed to `pull_request_target` checks out untrusted fork PR code or reacts to fork PR comments while running with repository write tokens and secrets (`Comment and Control`), allowing external attackers to steal CI secrets or trigger poisoned builds.
- **Blast Radius:** Repository secret leakage and unauthorized package/release tampering.
- **Deterministic Mitigation:** Explicitly ban autonomous agent triggers on fork `pull_request_target` workflows (`AD-13`); restrict fork validation to read-only `pull_request` workflows and keep branch protection enabled on `main` ([`../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §4).

#### [CRITICAL] R2-7 — `stdio` MCP Sidecars, Self-Hosted SearXNG & VPS Playwright OOM Exhaustion
- **Target:** `< 1 GB RAM` VPS budget (`MemoryHigh=200M`, `MemoryMax=256M`).
- **Failure Chain:** Installing 3–4 persistent `stdio` MCP servers (`mcp-server-fetch`, `linux-mcp-server`, `server-github` at `20–70 MB` each + Python/`uv`), self-hosted SearXNG (`150–600+ MB`), or VPS Playwright Chromium (`300 MB–2+ GB`) consumes `150–2,000+ MB` RSS alongside Node 24 (`~65–105 MB`), triggering immediate kernel OOM kills.
- **Blast Radius:** Continuous `narin.service` OOM crash loops and corrupted turn execution.
- **Deterministic Mitigation:**
  1. Enforce the **zero-sidecar `ToolPackPort` rule** (`AD-10`): lazy-load optional capabilities in-process (`packs.web`, `packs.github`, `packs.ops_deploy`, `0 MB` idle), cap `LocalChildRunner` at `1` concurrent slot / `<= 40 MB`, and reject self-hosted SearXNG, Python sidecars, archived MCP servers, and Prometheus/Grafana/Datadog agents.
  2. Offload full test suites (`v1.0.0`) and `@playwright/mcp` browser E2E (`v1.1.0`) to workstation `runner-client` over `/bridge/ws` ([`../../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../../catalogs/MCP_AND_SKILLS_CATALOG.md) §1–§2).

#### [HIGH] R2-8 — Unauthenticated Setup Bootstrap & Exposed Companion Dashboard
- **Target:** Onboarding Setup Wizard and Companion Micro-UI (`ui.dashboard`).
- **Failure Chain:** Launching a temporary web-based setup wizard on `0.0.0.0` before credentials or TLS exist lets external scanners claim initial admin setup; exposing an unauthenticated dashboard leaks `/api/status`, operational logs, or CSRF-triggered approvals.
- **Blast Radius:** Pre-authentication instance hijack, telemetry/log disclosure, and unauthorized command execution.
- **Deterministic Mitigation:**
  1. Implement setup exclusively as an ephemeral SSH CLI wizard (`@clack/prompts` + `Zod v4`, `0 MB` daemon RSS; `AD-14`).
  2. Bind any enabled static EN/VI Companion Micro-UI (`<= 150 KB`, read-only SSE) strictly to **`127.0.0.1`** (`ssh -L` or Tailscale Serve; `FORK-9` / [`../../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../../adr/ADR-0023-companion-dashboard-v1-scope.md)), enforcing `NarinConfigSchema.http.superRefine` bans on unencrypted `0.0.0.0` and requiring Caddy TLS + strong auth + CSRF if ever reverse-proxied in `v1.1.0` ([`../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §6).

#### [HIGH] R2-9 — External Fork & PR Bot Abuse (`packs.github.bot_account`)
- **Target:** Opt-In Dedicated Bot User Account mode (`packs.github.bot_account`, disabled by default).
- **Failure Chain:** Enabling an autonomous bot account that can fork and open PRs on arbitrary third-party repositories creates four attack/abuse vectors: (a) background `croner` tasks spamming unsolicited PRs, (b) prompt injection inside external repo issues/READMEs (`tainted_context`) hijacking a research turn into pushing malicious code or opening spam PRs, (c) credential bleed if `GITHUB_BOT_PAT` shares owned-repo GitHub App private keys or org admin rights, and (d) leaking `.env`/secrets or tampering with `.github/workflows/` inside pushed fork diffs.
- **Blast Radius:** GitHub bot account suspension, cross-repository secret exfiltration, and unsolicited open-source spam.
- **Deterministic Mitigation:**
  1. Keep `packs.github.bot_account.enabled: false` by default and require explicit user-originated provenance (`cli`/`discord`/`http` verified `sender_id`) plus human `/approve github_external_pr <id>` before any external fork push or upstream PR creation (`ADR-0022`).
  2. Hard-block (`SecurityError`) scheduled/`croner`/background turns (`cron`/`recovery`/`mcp`) and any `tainted_context === true` turn from invoking external fork/push/PR submission tools; tainted research writes only a staged proposal, and approved outbound push/PR executes in a clean turn.
  3. Enforce `max_external_prs_per_hour` (`2`) and `max_external_prs_per_day` (`5`), isolate `GITHUB_BOT_PAT` (`0600`, `public_repo` fork/PR only, zero `workflow` scope or org admin rights), run pre-push secret/diff/workflow validation (`max_diff_bytes: 65536`), and track idempotency in `outbox_effects` (`effect_kind = 'github_external_pr'`, `0` new SQLite tables).
