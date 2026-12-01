# Architecture Decision Records (`narin`)

> **Scope & Indexing:** Immutable registry of resolved engineering decisions (`AD-1`–`AD-16`, including `FORK-8` resolved autonomously), user-approved architectural forks (`FORK-1`–`FORK-7`, `FORK-9`–`FORK-11`), and Round 5 `RFC-0001` autonomous ADRs (`ADR-0025`–`ADR-0028`) for `narin`. Cross-references: [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../research/README.md`](../research/README.md), [`../research/DECISION_FORKS.md`](../research/DECISION_FORKS.md), [`../research/rounds/r1-r2/RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md), [`../research/rounds/r1-r2/r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md), [`../research/rounds/r1-r2/r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md), [`../rfcs/README.md`](../rfcs/README.md), [`../catalogs/MCP_AND_SKILLS_CATALOG.md`](../catalogs/MCP_AND_SKILLS_CATALOG.md), [`../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../ops/PROD_VPS_AND_GITHUB_SECURITY.md).

---

## 1. Accepted & Conditionally Triggered ADRs (`ADR-0001`–`ADR-0030`)

| ADR ID | Decision Title | Source ID | Status | File |
|---|---|---|---|---|
| **ADR-0001** | Primary Runtime & Validation Stack (`Node.js 24 LTS` + `Zod v4`) | `AD-1` | `Accepted` | [`./ADR-0001-node24-zod4-runtime.md`](./ADR-0001-node24-zod4-runtime.md) |
| **ADR-0002** | Bare-Metal Unprivileged `systemd` Topology & `narin-ops` Host Shim | `AD-2` | `Accepted` | [`./ADR-0002-bare-metal-systemd-host-ops.md`](./ADR-0002-bare-metal-systemd-host-ops.md) |
| **ADR-0003** | Cache-Trimmed Discord Gateway Client Policy | `AD-3` | `Accepted` | [`./ADR-0003-cache-trimmed-discord-client.md`](./ADR-0003-cache-trimmed-discord-client.md) |
| **ADR-0004** | Serialized SQLite WAL, Atomic FTS5 & One-Way `.md` Sync | `AD-4` | `Accepted` | [`./ADR-0004-sqlite-wal-fts5-one-way-sync.md`](./ADR-0004-sqlite-wal-fts5-one-way-sync.md) |
| **ADR-0005** | Hybrid Deterministic Router, `fast` Tool Lock & Circuit Breakers | `AD-5` | `Accepted` | [`./ADR-0005-hybrid-router-breakers-council.md`](./ADR-0005-hybrid-router-breakers-council.md) |
| **ADR-0006** | Disk-Backed Evidence Persistence & Streaming Child I/O | `AD-6` | `Accepted` | [`./ADR-0006-disk-evidence-streaming-io.md`](./ADR-0006-disk-evidence-streaming-io.md) |
| **ADR-0007** | Inbound MCP Server Network, Path & Rate Hardening | `AD-7` | `Accepted` | [`./ADR-0007-inbound-mcp-hardening.md`](./ADR-0007-inbound-mcp-hardening.md) |
| **ADR-0008** | Quota Serialization, Outbox Idempotency & Boot Recovery | `AD-8` | `Accepted` | [`./ADR-0008-quota-serialization-boot-recovery.md`](./ADR-0008-quota-serialization-boot-recovery.md) |
| **ADR-0009** | GNU `AGPL-3.0 §13` Compliance & CI License Allowlist | `AD-9` | `Accepted` | [`./ADR-0009-agpl3-section13-compliance.md`](./ADR-0009-agpl3-section13-compliance.md) |
| **ADR-0010** | Outbound Workstation-to-VPS TLS WebSocket Bridge (`WorkerBridgePort`) | `FORK-1` | `Accepted` | [`./ADR-0010-outbound-ws-workstation-bridge.md`](./ADR-0010-outbound-ws-workstation-bridge.md) |
| **ADR-0011** | Headless `agy -p` Execution, Worktree Isolation & Quota Switching | `FORK-2` | `Accepted` | [`./ADR-0011-headless-agy-worktree-quota.md`](./ADR-0011-headless-agy-worktree-quota.md) |
| **ADR-0012** | `v1` Liaison Channel Scope (CLI, Cache-Trimmed Discord & HTTP API) | `FORK-3` | `Accepted` | [`./ADR-0012-liaison-channel-scope.md`](./ADR-0012-liaison-channel-scope.md) |
| **ADR-0013** | Staged `Rolling Precedents` SQLite Proposal & Human Approval Gate | `FORK-4` | `Accepted` | [`./ADR-0013-staged-rolling-precedents-gate.md`](./ADR-0013-staged-rolling-precedents-gate.md) |
| **ADR-0014** | Triggered Go Runtime Conditional Fallback Criterion | `FORK-5` | `Accepted (Conditional Trigger)` | [`./ADR-0014-go-runtime-conditional-fallback.md`](./ADR-0014-go-runtime-conditional-fallback.md) |
| **ADR-0015** | Zero-Sidecar `ToolPackPort` & Core/Optional Feature Modularity | `AD-10` | `Accepted` | [`./ADR-0015-core-optional-toolpack-architecture.md`](./ADR-0015-core-optional-toolpack-architecture.md) |
| **ADR-0016** | 3-Tier OS Privilege Separation & Atomic Symlink Release Rollback | `AD-11` | `Accepted` | [`./ADR-0016-three-tier-vps-privilege-atomic-rollback.md`](./ADR-0016-three-tier-vps-privilege-atomic-rollback.md) |
| **ADR-0017** | OCI IMDSv2-Only, `nftables` Egress Block & `web_fetch` SSRF Defense | `AD-12` | `Accepted` | [`./ADR-0017-oci-imdsv2-nftables-ssrf-block.md`](./ADR-0017-oci-imdsv2-nftables-ssrf-block.md) |
| **ADR-0018** | `tainted_context` Runtime Guard & Fork `pull_request_target` Ban | `AD-13` | `Accepted` | [`./ADR-0018-tainted-context-and-pr-target-guard.md`](./ADR-0018-tainted-context-and-pr-target-guard.md) |
| **ADR-0019** | Ephemeral `@clack/prompts` Setup Wizard & Static Localhost/Tailscale Micro-UI | `AD-14` | `Accepted` | [`./ADR-0019-clack-setup-wizard-and-static-dashboard.md`](./ADR-0019-clack-setup-wizard-and-static-dashboard.md) |
| **ADR-0020** | Scalable `docs/` Hierarchy & Isolated `guides/{en,vi}/` Boundary | `AD-15` | `Accepted` | [`./ADR-0020-scalable-docs-and-i18n-boundary.md`](./ADR-0020-scalable-docs-and-i18n-boundary.md) |
| **ADR-0021** | Production Promotion Gate Default (`packs.ops_deploy`) | `FORK-6` | `Accepted` | [`./ADR-0021-prod-promotion-gate.md`](./ADR-0021-prod-promotion-gate.md) |
| **ADR-0022** | GitHub Automation Identity Model & Opt-In Bot User Account Mode | `FORK-7` | `Accepted` | [`./ADR-0022-github-identity-and-bot-account.md`](./ADR-0022-github-identity-and-bot-account.md) |
| **ADR-0023** | Companion Dashboard `v1.0.0` Scope (`ui.dashboard`) | `FORK-9` | `Accepted` | [`./ADR-0023-companion-dashboard-v1-scope.md`](./ADR-0023-companion-dashboard-v1-scope.md) |
| **ADR-0024** | Documentation Scalability, Versioned Blueprints & RFC Lifecycle | `AD-16` | `Accepted` | [`./ADR-0024-documentation-scalability-and-lifecycle.md`](./ADR-0024-documentation-scalability-and-lifecycle.md) |
| **ADR-0025** | Hybrid In-Process `LlmTransportPort` Router & Workstation `/bridge/ws` Isolation | `RFC-0001` | `Accepted` | [`./ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md`](./ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md) |
| **ADR-0026** | Multi-Provider Schema Normalization, `TypedLlmError` & Shared SSRF/Env Defense | `RFC-0001` | `Accepted` | [`./ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md`](./ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md) |
| **ADR-0027** | Taint-Aware Privacy Routing, `QuotaLedgerPort` & Non-Destructive Compaction | `RFC-0001` | `Accepted` | [`./ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](./ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md) |
| **ADR-0028** | `v1.0.0` Preparatory Readiness Seams & Controlled Additive Freeze Governance | `RFC-0001` | `Accepted` | [`./ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](./ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md) |
| **ADR-0029** | OpenRouter `:free` & Non-ZDR Endpoint `public_ok`-Only Policy | `FORK-10` | `Accepted` | [`./ADR-0029-openrouter-free-tier-public-ok-policy.md`](./ADR-0029-openrouter-free-tier-public-ok-policy.md) |
| **ADR-0030** | Direct `.env` Provider Keys Primary & OpenRouter Overflow Custody | `FORK-11` | `Accepted` | [`./ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](./ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md) |

---

## 2. Scaling Threshold, Domain Grouping & Reserved Slots (`ADR-0031+`)

- **Reserved Slots:** Only accepted, conditionally triggered, or superseded decisions enter `docs/adr/`. Round 1–2 (`FORK-1`–`FORK-9`), Round 3 (`AD-16`), and Round 5 (`ADR-0025`–`ADR-0030`, `FORK-10`–`FORK-11`) are resolved (`0` pending forks); new ADRs begin at **`ADR-0031`**.
- **Threshold & Grouping Rule (`CONVENTIONS.md` §8.2):** Keep §1 as a flat chronological table while the registry has **`<= 45` ADRs AND `<= 60` NE lines**. Above **`45` ADRs OR `60` NE lines**, partition §1 into **`## 1. Active ADRs (Grouped by Domain)`** (*Runtime & Storage*, *Security & Ops*, *MCP, Bridge & Channels*, *Governance & Docs*) and **`## 2. Superseded & Conditionally Triggered ADRs`** with 1-line links so this hub stays `<= 100` NE lines. Above **`85` active ADRs**, archive `ADR-0001`–`ADR-0050` into `docs/adr/archive-0001-0050.md` and link it here.
