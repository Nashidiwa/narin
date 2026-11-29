# ADR-0015: Zero-Sidecar `ToolPackPort` & Core/Optional Feature Modularity

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-10` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#7-round-2-core-vs-optional-feature-decomposition--1-gb-ram) §7–§8, [`MCP_AND_SKILLS_CATALOG.md`](../catalogs/MCP_AND_SKILLS_CATALOG.md), [`r2-red-team-report.md`](../research/rounds/r1-r2/r2-red-team-report.md#critical-r2-7--stdio-mcp-sidecars-self-hosted-searxng--vps-playwright-oom-exhaustion) §R2-7

## Context
Spawning persistent third-party `stdio` MCP servers (`20–70 MB` each plus Python/`uv`), self-hosted SearXNG (`150–600+ MB`), or VPS Playwright (`300 MB–2+ GB`) would push `narin` far beyond `MemoryMax=256M` on `< 1 GB RAM` VPSes.

## Decision
Separate `narin` into a **Mandatory Core Baseline** (`~45–65 MB` steady RSS) and **lazy-loaded, in-process TypeScript `ToolPackPort` modules** (`packs.web`, `packs.github`, `packs.ops_deploy`, `ui.dashboard`) controlled by `narin.yaml` flags (`OFF` by default, `0 MB` idle RSS) sharing the single Node 24 heap and `Zod v4` registry. Ban persistent `stdio` MCP sidecars, self-hosted SearXNG, Python `mcp-server-fetch`, and archived MCP servers on the VPS; bound host binary runs to `LocalChildRunner` (`1` slot, `<= 40 MB`) and offload heavy testing/Playwright E2E to workstation `runner-client` over `/bridge/ws`. Select Tavily + Exa (behind `SearchProviderPort`, with Brave and remote SearXNG adapters) and in-process `fetch` + `linkedom` (`ISC`) + `@mozilla/readability` (`Apache-2.0`) + `turndown` (`MIT`).

## Consequences
- **Positive:** Saves `~100–200 MB` RSS vs. sidecar MCP topologies, honors `AGPL-3.0 §13` licensing, and keeps worst-case VPS burst under `MemoryMax=256M`.
- **Negative / Constraints:** `linkedom` + `@mozilla/readability` + `turndown` burst RSS on `500 KB` HTML fixtures requires empirical verification via `node:test` smoke probes during Slice implementation.
