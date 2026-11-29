# ADR-0021: Production Promotion Gate Default (`packs.ops_deploy`)

> **Status:** `Accepted` *(User-Approved `FORK-6` Option A)*  
> **Date:** `2026-11-29`  
> **Source ID:** `FORK-6` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §2, §5, [`MCP_AND_SKILLS_CATALOG.md`](../catalogs/MCP_AND_SKILLS_CATALOG.md) §2–§3, [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#critical-r2-5--production-data-loss-from-unchecked-deploys--destructive-ddl) §R2-5, [`ADR-0016`](./ADR-0016-three-tier-vps-privilege-atomic-rollback.md)

## Context
Autonomous production deployment on a `< 1 GB RAM` VPS carries severe blast-radius risks (`R2-5`) if non-crash semantic bugs, billing defects, or migration regressions pass HTTP `200` health probes into live production without review. At the same time, low-risk staging validation and patch workflows benefit from deterministic automation.

## Decision
Adopt **Option (A): Autonomous Staging + Human `/approve deploy <id>` Gate for Production** (with optional per-app `auto_promote_patch: true` opt-in behind `HostOpsShimPort` and `ToolPackPort`):
1. Autonomous `medium`/`heavy` turns (when `packs.ops_deploy.enabled = true` and `!tainted_context`) may invoke `narin-ops stage-deploy <app_id> <sha>`, `staging_smoke`, and `verify_release` against immutable `/opt/apps/<app_id>/releases/<sha>` directories.
2. Production cutover (`narin-ops promote-prod <app_id> <sha>`) inserts an `outbox_effects` record (`effect_kind = 'narin_ops_action'`, `status = 'AWAITING_APPROVAL'`) and requires explicit human `/approve deploy <id>` unless `auto_promote_patch: true` is explicitly configured for that `<app_id>` and `tainted_context === false`.
3. `narin-ops promote-prod` performs an atomic `current`/`previous` symlink swap and enforces a deterministic `30s` health-probe auto-rollback (`ADR-0016`).
4. Destructive DB DDL, firewall/SSH edits, `.env` mutations, and autonomous `narin.service` mutations remain unconditionally `VETO_BLOCKING`.

## Consequences
- **Positive:** Prevents unreviewed production cutovers while preserving zero-friction autonomous staging, deterministic smoke verification, and `30s` auto-rollback recovery.
- **Negative / Constraints:** Default production releases require an explicit human `/approve deploy <id>` command unless an operator opts a low-risk application into `auto_promote_patch: true`.
