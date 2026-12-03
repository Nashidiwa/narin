# Operator Commands & Deploys

> In `v1.0.0`, the companion dashboard is strictly **read-only**. All state mutations happen through deterministic slash commands on CLI, Discord, or `POST /api/commands`.

## 1. Deterministic Slash Commands (0 LLM Tokens)

- `/status [task_id|project_id]` — Summarize the 9 canonical task states.
- `/quota` — Inspect workstation account pool readiness, cooldowns, and hourly token buckets.
- `/resume <task_id>` — Re-queue a halted task and reset its task-scoped loop breaker window.
- `/cancel <task_id>` — Cancel an active task cleanly.
- `/approve deploy <outbox_id>` — Approve a staged `narin_ops_action` production promotion (`AWAITING_APPROVAL -> PENDING`).
- `/approve github_external_pr <outbox_id> <sha_prefix> [--ack-tainted]` — Approve a staged external PR (`R2-9`).
- `/approve precedent <proposal_id>` — Promote a proposed rolling precedent into `principles.md`.

## 2. Staging-to-Prod Gate (`FORK-6` Option A)

1. Untainted turns run `staging_smoke` and `ops_stage_deploy` against `/opt/apps/<app_id>/releases/<sha>`.
2. `verify_release` checks the 512-byte offset-0 evidence header (`exit_code: 0`).
3. Production cutover waits in `AWAITING_APPROVAL` until `/approve deploy <outbox_id>` (unless `autoPromotePatchApps` applies on an untainted patch).
4. `narin-ops promote-prod` runs a `30s` health probe and automatically rolls back `current -> previous` on post-swap probe failure.
