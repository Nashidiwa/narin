# `narin` MCP & Skills Catalogs Hub

> **Scope & Status:** Entry point for third-party MCP server, search provider, and agent skill evaluations (`< 1 GB RAM`, `AGPL-3.0 §13` allowlist, SSRF/blast-radius checks). Governed by [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md), [`../adr/ADR-0015-core-optional-toolpack-architecture.md`](../adr/ADR-0015-core-optional-toolpack-architecture.md), [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md), and [`../ops/README.md`](../ops/README.md).

---

## 1. Current Catalog Inventory

| File | Status | Current Size | Action |
|---|---|---|---|
| [`./MCP_AND_SKILLS_CATALOG.md`](./MCP_AND_SKILLS_CATALOG.md) | `BELOW THRESHOLD` | `21,455 B` (`77` lines / `60` NE) | Keep intact as single consolidated catalog until a split trigger trips. |

---

## 2. Deterministic Category-Split Thresholds & Locked Taxonomy

Split [`./MCP_AND_SKILLS_CATALOG.md`](./MCP_AND_SKILLS_CATALOG.md) into category files (reducing the root catalog to an index or retiring it) when **ANY** of the following triggers holds:

1. **Size / Line Budget:** `> 400` non-empty lines OR `> 28,672` bytes (`28 KB`).
2. **Volume / Density:** `>= 25` evaluated candidates total, OR `>= 12` comparison rows within a single category.
3. **Review Cadence:** `>= 2` distinct operational review cadences across catalog sections.

**Locked Post-Split `kebab-case.md` Target Taxonomy (`docs/catalogs/`):**
- `mcp-web-and-search.md` — Web search providers (`SearchProviderPort`) and `web_fetch` SSRF/DOM parsing libraries.
- `mcp-github-and-vcs.md` — GitHub App / `bot_account` / workstation VCS tooling and `AGPL-3.0 §13` license checks.
- `mcp-vps-ops-and-testing.md` — Host ops probes, `verify_release` smoke testing, and workstation `@playwright/mcp` offloads.
- `agent-skills.md` — Reusable agent skill definitions, `tainted_context` bindings, and capability locks.
