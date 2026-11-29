# ADR-0001: Primary Runtime & Validation Stack (`Node.js 24 LTS` + `Zod v4`)

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-1` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#2-runtime--deployment-evaluation) §2–§4, [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#high-rt-13--node-24-v8-gc-cliff--multi-connection-sqlite-memory-multiplication) §RT-1.3, [`03b-runtime-config-schema.md`](../blueprints/v1.0.0/03b-runtime-config-schema.md), [`03c-systemd-and-narin-ops.md`](../blueprints/v1.0.0/03c-systemd-and-narin-ops.md#1-systemd-unit-narinservice--node-24-v8-flag-split) §1

## Context
The `narin` Control Plane must operate 24/7 inside a `< 1 GB RAM` VPS (`MemoryHigh=200M`, `MemoryMax=256M`) while supporting native SQLite WAL/FTS5, Streamable HTTP MCP (`/mcp`), YAML frontmatter parsing, and strict schema validation without native C++ build fragility (`better-sqlite3`).

## Decision
Standardize on **TypeScript on Node.js 24 LTS** (`node >= 24.0.0`, strict ESM `"type": "module"`, native `.ts` type stripping with `"erasableSyntaxOnly": true` in dev, clean JS emit into `dist/` in production, `--max-old-space-size=128 --optimize-for-size` passed directly on the `node` CLI) and **`Zod v4` (`zod@^4`, canonical `import { z } from "zod/v4"`)** using native `z.toJSONSchema()` and `.safeParse()`. `zod@^3`, `zod-to-json-schema`, and `zod/v4-mini` are banned.

## Consequences
- **Positive:** Empirically measured baseline RSS of `34.92 MB` bare idle and `44.83–46.64 MB` with `node:sqlite` + FTS5 + `node:http`; eliminates `node-gyp` build issues; provides `3x–14x` faster parsing and `100x` fewer `tsc` instantiations than `Zod v3`.
- **Negative / Constraints:** `--optimize-for-size` must be passed as a CLI flag (not inside `NODE_OPTIONS`, where Node v24.15.0 rejects it with exit code `9`). Covered by conditional Go fallback (`ADR-0014`) on `<= 384 MB` hosts.
