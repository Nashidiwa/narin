# ADR-0017: OCI IMDSv2-Only, `nftables` Egress Block & `web_fetch` SSRF Defense

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-12` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md) §3, [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#critical-r2-2--oci-imds-169254169254-ssrf--dns-rebinding-credential-theft) §R2-2

## Context
Enabling `packs.web` (`web_fetch`) or local scripts on an Oracle Cloud Infrastructure (OCI) or cloud VPS creates an SSRF path to `169.254.169.254` instance metadata / Instance Principal credentials via direct requests, `302` redirects, or DNS rebinding (`R2-2`).

## Decision
Enforce a 3-layer SSRF defense: (1) **OCI IMDSv2-only** (disable `/opc/v1/` and `/openstack/` metadata endpoints), (2) **kernel `nftables` egress deny rules** blocking `narin` and `app-*` UIDs from `169.254.169.254/32` and non-allowlisted private/loopback/CGNAT/ULA/link-local CIDRs, and (3) **in-app `web_fetch` guards** performing DNS pre-resolution IP validation, IP pinning, `redirect: "manual"` per-hop re-validation, and a `1 MB` body cap.

## Consequences
- **Positive:** Prevents cloud credential theft even if an application-layer URL parser is bypassed via `302` redirects or DNS rebinding.
- **Negative / Constraints:** Local staging health checks on `127.0.0.1` require explicit port allowlisting in `nftables` and separate non-`web_fetch` probe paths.
