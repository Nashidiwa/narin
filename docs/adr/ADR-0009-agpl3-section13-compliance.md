# ADR-0009: GNU `AGPL-3.0 §13` Compliance & CI License Allowlist

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-9` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`LICENSE`](../../LICENSE), [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#5-agpl-30-13--dependency-license-compliance) §5, [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#medium-rt-63--agpl-30-13-remote-network-interaction--dependency-license-edges) §RT-6.3, [`MCP_AND_SKILLS_CATALOG.md`](../catalogs/MCP_AND_SKILLS_CATALOG.md)

## Context
`narin` is licensed under GNU AGPL-3.0. Under §13, any modified deployment interacting remotely over a network (Inbound `/mcp`, HTTP API, Discord Gateway, Companion Micro-UI) must offer remote users access to the Corresponding Source, and transitive dependencies must be AGPL-3.0-compatible.

## Decision
Enforce an automated CI dependency license allowlist permitting only `MIT`, `ISC`, `0BSD`, `Apache-2.0` (preserving `NOTICE` attribution files), `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0` (explicitly rejecting `MPL-2.0-no-copyleft-exception`), `GPL-3.0-only`, `GPL-3.0-or-later`, `AGPL-3.0-only`, `AGPL-3.0-or-later`, and Public Domain (`Unlicense`, `CC0-1.0`), rejecting `GPL-2.0-only`, `SSPL`, `BSL`, Commons Clause, and proprietary packages. Expose Corresponding Source links on HTTP `GET /source` + `GET /license`, `Link: <sourceUrl>; rel="source"` HTTP headers, AGPL-3.0 §5(d) Appropriate Legal Notices on `/dashboard`, MCP `initialize` `capabilities.experimental.agplSourceOffer.sourceUrl` (`NarinConfig.mcp.sourceUrl`), and Discord/CLI `/about`.

## Consequences
- **Positive:** Maintains continuous AGPL-3.0 §13 legal compliance across core modules and optional `ToolPackPort` additions.
- **Negative / Constraints:** Every newly proposed package or MCP adapter must undergo SPDX license verification prior to integration.
