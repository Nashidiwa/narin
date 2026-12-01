# ADR-0016: 3-Tier OS Privilege Separation & Atomic Symlink Release Rollback

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-11` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §1–§2, §5, [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#domain-7-round-2-adversarial-audit--prod-vps-github-ops-mcp-packs--companion-ui) §R2-3–§R2-5, [`03c-systemd-and-narin-ops.md`](../blueprints/v1.0.0/03c-systemd-and-narin-ops.md) §1–§2

## Context
Granting `narin` autonomous production VPS deployment and monitoring access creates severe risks: leaking application `.env` secrets, corrupting `narin.service` or SSH/firewall configs (`R2-4`), and performing destructive in-place production updates (`R2-5`).

## Decision
Enforce **3-Tier OS Privilege Separation**: **Tier 1 `narin`** (`ProtectSystem=strict`, `NoNewPrivileges=yes`, `LoadCredential=ops_ipc_token` + `PR_SET_DUMPABLE=0`, `shell: false`, zero access to app `.env` or `/etc/{systemd,ssh,nftables}`), **Tier 2 `narin-ops`** allowlisted host shim (`/run/narin-ops/ops.sock` `0o660`, regex-validated `status`, `logs`, `restart`, `stage-deploy`, `promote-prod`, `rollback-prod` via `outbox_effects` `narin_ops_action`), and **Tier 3 `app-<name>`** per-app users owning `0600` `/etc/<app>/.env`. Deploy immutable SHA-256 releases under `/opt/apps/<app_id>/releases/<sha>` with atomic `current`/`previous` symlinks and a deterministic `30s` HTTP/health-probe auto-rollback; hard-deny `narin*`/`narin-ops*` self-upgrade, firewall/SSH edits, and destructive DB DDL (`VETO_BLOCKING`).

## Consequences
- **Positive:** Eliminates daemon self-lockout, protects per-app `.env` secrets, and guarantees deterministic rollback without Docker daemon memory overhead.
- **Negative / Constraints:** Target workloads must follow the `/opt/apps/<app_id>/releases/<sha>` symlink convention and expose a deterministic health endpoint.
