# ADR-0022: GitHub Automation Identity Model & Opt-In Bot User Account Mode

> **Status:** `Accepted` *(User-Approved `FORK-7` Option A + Opt-In Dedicated Bot User Account Mode)*  
> **Date:** `2026-11-29`  
> **Source ID:** `FORK-7` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §4, [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#high-r2-9--external-fork--pr-bot-abuse-packsgithubbotaccount) §R2-9 ([`§R2-1`](../research/rounds/r1-r2/r2-red-team-report.md#critical-r2-1--prompt-injection-to-production-rce-via-untrusted-web--github-payloads), [`§R2-3`](../research/rounds/r1-r2/r2-red-team-report.md#critical-r2-3--static-ssh-key-long-lived-pat--env-secret-exfiltration), [`§R2-6`](../research/rounds/r1-r2/r2-red-team-report.md#high-r2-6--ci-supply-chain-poisoning-via-pullrequesttarget)), [`ADR-0018`](./ADR-0018-tainted-context-and-pr-target-guard.md)

## Context
Automating owned repositories requires short-lived, least-privilege credentials (`R2-3`) that prevent CI workflow poisoning (`R2-6`). Additionally, user-directed open-source research and contribution workflows require an optional, tightly bounded ability to fork and open pull requests on arbitrary external/third-party repositories without manual human fork/PR setup, while blocking unsolicited spam PRs, prompt-injected outbound pushes, and secret exfiltration (`R2-9`).

## Decision
Adopt **Option (A): Dedicated GitHub App** as the primary identity for owned repositories, **PLUS an Opt-In Dedicated Bot User Account Mode** behind `GitHubPort` (`src/shared/ports.ts` / `07/github-pack.ts`):
1. **Primary Identity (Owned Repositories — Dedicated GitHub App):** `narin` signs a short-lived RS256 JWT via `node:crypto` to mint 1-hour ephemeral installation tokens scoped to installed repositories, hard-denying `workflows: write`, `administration: write`, `secrets: write`, and `organization_administration: write`, with an optional scoped PAT fallback.
2. **Opt-In Dedicated Bot User Account Mode (`packs.github.bot_account.enabled: false` by default):** When explicitly enabled (`GITHUB_BOT_PAT` in `0600` env, `require_human_approval: true`, `max_external_prs_per_hour: 2`, `max_external_prs_per_day: 5`, `max_diff_bytes: 65536`), `narin` may search open-source repositories and stage external fork & PR proposals strictly under mandatory `R2-9` guardrails:
   - **Explicit User-Intent Provenance + `/approve github_external_pr <id>` Gate:** External fork creation, fork branch pushes, and upstream PR submission require verified user-originated provenance (`cli`/`discord`/`http` verified sender) AND explicit human `/approve github_external_pr <id>` before pushing to external forks or opening upstream PRs.
   - **`cron`/Background & `tainted_context` Hard Block:** Scheduled/`croner`/background turns (`cron`/`recovery`/`mcp`) and any `tainted_context === true` turn are code-blocked (`SecurityError`) from invoking external fork/push/PR submission tools. External repository research writes only a staged PR proposal; outbound push/PR executes in a clean post-approval turn.
   - **Isolated Credential Boundary:** `GITHUB_BOT_PAT` is a fine-grained bot user PAT scoped strictly to `public_repo` fork/PR operations (zero `workflow` scope, zero org admin rights), completely isolated from owned-repo GitHub App private keys.
   - **Pre-Push Secret/Diff Scan + Outbox Idempotency:** Every external diff passes deterministic secret/path/workflow validation before push and persists in `outbox_effects` (`effect_kind = 'github_external_pr'`, `status = 'AWAITING_APPROVAL' -> 'PENDING' -> 'ACKED'`, adding `0` new SQLite tables).

## Consequences
- **Positive:** Bounds credential blast radius via 1-hour App tokens on owned repositories while supporting zero-touch approved open-source fork/PR contributions without adding SQLite tables.
- **Negative / Constraints:** External third-party PR contributions remain disabled unless `packs.github.bot_account.enabled: true` is configured with `GITHUB_BOT_PAT`, and each outbound external fork push/PR requires explicit human `/approve github_external_pr <id>`.
