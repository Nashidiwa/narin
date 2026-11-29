# ADR-0007: Inbound MCP Server Network, Path & Rate Hardening

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-7` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#high-rt-33--inbound-mcp-server-security-token-replay-path-traversal--log-flood-dos) §RT-3.3, [`02b-inbound-mcp-and-http-api.md`](../blueprints/v1.0.0/02b-inbound-mcp-and-http-api.md#1-inbound-streamable-http-mcp-05-mcp-hub-and-quota-poolinbound-mcpts) §1, [`03b-runtime-config-schema.md`](../blueprints/v1.0.0/03b-runtime-config-schema.md#11-srcsharedconfigts-zod-v4) §1.1

## Context
An authenticated Inbound `/mcp` HTTP listener without network isolation, canonical path checks, or write bounds is vulnerable to Bearer token replay, symlink traversal into `.env` or `state.db`, and RAG/disk flood DoS.

## Decision
Bind Streamable HTTP `/mcp` strictly to `127.0.0.1` (default) or WireGuard/mTLS (enforced by `NarinConfigSchema.http.superRefine`, banning unencrypted `0.0.0.0`). Verify SHA-256 hashed scoped tokens (`read_only`, `append_only`, `bridge_worker`) with `crypto.timingSafeEqual`, enforce `fs.realpathSync()` root allowlisting on `read_docs` (`/agents`, `/playbooks`, `/memory`, `principles.md`; blocking `.env*`, `*.db*`, `*.local.md`, `.git/`), and restrict `append_logs` to `<= 16_384` bytes, `<= 30 rpm`, under `/memory/external/` with `source: "mcp_external"`.

## Consequences
- **Positive:** Blocks symlink/traversal secret exfiltration, timing side-channels, and external RAG poisoning floods.
- **Negative / Constraints:** Remote clients outside loopback must connect over WireGuard, Tailscale, SSH tunnel, or TLS reverse proxy.
