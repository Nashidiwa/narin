# `narin` Production Operations & Security Runbooks Hub

> **Scope & Status:** Entry point for bare-metal VPS hardening, OCI IMDSv2/`nftables` SSRF blocking, atomic symlink deploy/rollback, GitHub identity/`tainted_context` security, and incident response. Governed by [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md), [`../adr/ADR-0016-three-tier-vps-privilege-atomic-rollback.md`](../adr/ADR-0016-three-tier-vps-privilege-atomic-rollback.md), [`../adr/ADR-0017-oci-imdsv2-nftables-ssrf-block.md`](../adr/ADR-0017-oci-imdsv2-nftables-ssrf-block.md), [`../adr/ADR-0018-tainted-context-and-pr-target-guard.md`](../adr/ADR-0018-tainted-context-and-pr-target-guard.md), [`../adr/ADR-0021-prod-promotion-gate.md`](../adr/ADR-0021-prod-promotion-gate.md), [`../adr/ADR-0022-github-identity-and-bot-account.md`](../adr/ADR-0022-github-identity-and-bot-account.md), [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md), and [`../catalogs/README.md`](../catalogs/README.md).

---

## 1. Current Runbook Inventory

| File | Status | Current Size | Action |
|---|---|---|---|
| [`./PROD_VPS_AND_GITHUB_SECURITY.md`](./PROD_VPS_AND_GITHUB_SECURITY.md) | `BELOW THRESHOLD` | `22,698 B` (`134` lines / `105` NE) | Keep intact as single consolidated security/ops manual until a split trigger trips. |

---

## 2. Deterministic Category-Split Thresholds & Locked Taxonomy

Split [`./PROD_VPS_AND_GITHUB_SECURITY.md`](./PROD_VPS_AND_GITHUB_SECURITY.md) into domain runbooks when **ANY** of the following triggers holds:

1. **Size / Line Budget:** `> 400` non-empty lines OR `> 28,672` bytes (`28 KB`).
2. **Runbook Modularity:** `>= 3` distinct operational runbooks of `>= 120` lines each.
3. **Cloud Multi-Homing:** `>= 2` distinct cloud providers require provider-specific metadata/firewall baselines.

**Locked Post-Split `kebab-case.md` Target Taxonomy (`docs/ops/`):**
- `vps-security-baseline.md` — 3-tier OS privilege separation (`narin`, `narin-ops`, `app-*`), `systemd` hardening, and `nftables` SSRF baseline *(plus `cloud-oci.md` / `cloud-<provider>.md` when `>= 2` cloud providers are supported)*.
- `deploy-and-rollback-runbook.md` — `/opt/apps/<app_id>/releases/<sha>` atomic symlink workflow, `/approve deploy` gate, and `30s` auto-rollback recovery.
- `github-and-taint-security.md` — GitHub App RS256 / `bot_account` (`R2-9`), `tainted_context` isolation, and fork `pull_request_target` bans.
- `incident-and-secret-rotation.md` — Credential rotation, quarantine recovery, backup/restore, and compromise containment drills.
