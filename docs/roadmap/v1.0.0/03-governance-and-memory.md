# Slice 03 — Governance, Precedents & Crash-Safe Memory (`03-governance-and-memory`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `03-governance-and-memory`. Upstream: [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md), [`./02-guardrails-and-recovery.md`](./02-guardrails-and-recovery.md). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../LICENSE`](../../../LICENSE), [`../../research/rounds/r1-r2/RESEARCH_NOTES.md`](../../research/rounds/r1-r2/RESEARCH_NOTES.md), [`../../research/rounds/r1-r2/r1-red-team-report.md`](../../research/rounds/r1-r2/r1-red-team-report.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-4`, `AD-7`, `FORK-4`). Blueprinted in [`01-database-schema.md`](../../blueprints/v1.0.0/01-database-schema.md), [`03a-frontmatter-and-governance.md`](../../blueprints/v1.0.0/03a-frontmatter-and-governance.md), and [`04b-evidence-and-memory-sync.md`](../../blueprints/v1.0.0/04b-evidence-and-memory-sync.md#2-crash-safe-memory-writer--micro-batch-fts5-indexer-03memory-storets).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.3 `FORK-4`, §3.1 Storage Ownership Split, §3.2 Unidirectional Git `.md` -> SQLite Sync, §3.3 Crash-Safe `/memory` + Micro-Batch FTS5, §3.4 Staged `Rolling Precedents`, §4.2 `read_docs` Canonicalization).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1–§3, §4.2 FTS5 & `/memory` Sync Rules, §6.2 YAML Frontmatter & Governance Rules, §7.3 Slice `03` Adversarial Suites).
2. **Upstream Code Dependencies:**
   - `src/shared/index.ts`, `src/slices/01-runtime-and-storage/index.ts`, and `src/slices/02-guardrails-and-recovery/index.ts` (Slices `01`–`02` verified passing).
3. **Package, Runtime & DAG Rules:**
   - Add runtime dependency `"yaml"` (`ISC` license, AGPL-3.0 compatible) to `package.json`. Parse frontmatter via `yaml` + `Zod v4` `.safeParse()`; `yaml.parse(...) as T` casts are prohibited.
   - Execute tests and runtime checks with `--max-old-space-size=128 --optimize-for-size` directly on the `node` CLI (`NODE_OPTIONS` excludes `--optimize-for-size`).
   - Strict downward DAG: Slice `03` imports strictly `../../shared/index.ts`, `../01-runtime-and-storage/index.ts`, `../02-guardrails-and-recovery/index.ts`, `node:*`, `zod/v4`, and `yaml` (zero imports from Slices `04`–`07`, zero `new DatabaseSync(...)`, zero FTS5 `CREATE TRIGGER` statements).

---

## Deliverables

1. **Owned SQLite Tables (via Slice `01` `DbSession` & Repositories):**
   - Operational owner of `agents_registry`, `proposed_precedents`, `memory_files`, and `memory_fts` (plus `daemon_meta` global config fallback snapshots).

2. **Slice `03` Modules (`src/slices/03-governance-and-memory/` — 7 modules + co-located tests):**
   - `frontmatter-schemas.ts` (+ `frontmatter-schemas.test.ts`):
     - `parseMarkdownWithFrontmatter(rawText, schema)` extracting YAML frontmatter and Markdown body, validated with `Zod v4` `.safeParse()`.
     - `AgentFrontmatterSchema`: `id`, `name`, `role` (`liaison | dispatcher | auditor | worker`), `default_tier` (`fast | medium | heavy`), `allowed_tools` (`string[]`), `triggers` (`string[]`), `enabled` (`boolean`), `version` (`number`).
     - `PlaybookFrontmatterSchema`: `id`, `title`, `domain`, `severity`, `triggers` (`string[]`), `required_evidence` (`boolean`), `version` (`number`).
     - `MemoryFrontmatterSchema`: `id`, `timestamp` (ISO-8601 UTC), `tags` (`string[]` matching `project:*` / `topic:*` / `severity:*`), `source` (`council | local_script | mcp_external | human`), `project_id`, `evidence_path` (optional).
     - `PrinciplesDocSchema`: validates `## Core Rules` and `## Rolling Precedents` (`<= 70`-line section cap).
   - `git-sync.ts` (+ `git-sync.test.ts`): `createConfigSyncService({ repoRoot, session, outbox, clock, logger })`:
     - **Clean-Git Gate:** Verifies `.git/index.lock` (resolving worktree `gitdir:` `.git` files) is absent and scans `/agents/*.md`, `/playbooks/*.md`, and `principles.md` for line-anchored Git conflict markers (`^<{7} `, `^={7}$`, `^>{7} `). Explicitly **excludes** `/memory/external/`, `/var/lib/narin/evidence/`, and `state.db*`.
     - **Snapshot Fallback:** On parse/schema failure for any file, retains prior `agents_registry.last_good_json` (or `daemon_meta` snapshot) without marking `disabled` and emits a `CRITICAL` alert.
     - **Deletion Safety:** Requires `/agents/<id>.md` stem === `id`; missing `/agents/*.md` files update `agents_registry.status = 'disabled'` inside `withWriteTx` instead of `DELETE`, preserving foreign keys on `tasks` and `executions`.
   - `principles.ts` (+ `principles.test.ts`): `createPrecedentGovernance({ principlesPath, session, clock, logger })` implementing `PrecedentGovernancePort` (`FORK-4` Default):
     - `readCoreRules()`, `readRollingPrecedents()`.
     - `submitPrecedent({ rule_text, rationale, source_task_id, source_exec_id })`: inserts `PENDING` row into `proposed_precedents` (zero runtime mutation to `principles.md`).
     - `approvePrecedent(proposalId, decidedBy)`: validates `status === 'PENDING'`, deduplicates existing bullets, appends single-line rule under `## Rolling Precedents`, prunes oldest lines beyond the `70`-line section cap while preserving `## Core Rules` verbatim, writes via sibling temp-file + `fs.fsyncSync` + `fs.renameSync`, updates `proposed_precedents.status = 'APPROVED'`, and logs an audit entry.
     - `rejectPrecedent(proposalId, decidedBy)`, `listPendingPrecedents()`.
   - `memory-store.ts` (+ `memory-store.test.ts`): `createMemoryStore({ memoryRoot, session, clock, logger })`:
     - **Crash-Safe Single-File Write (`M1 Invariant #4`):** Validates via `MemoryFrontmatterSchema`, writes sibling temp file (`/memory/<subdir>/<file>.md.tmp.<uuid>`), calls `fs.fsyncSync(fd)` + `fs.closeSync(fd)` + atomic `fs.renameSync(tmpPath, targetPath)` + `fsyncDirSafe` (skipping `EPERM`/`EINVAL` on `win32`), computes SHA-256 `contentHash`, and inside a single `withWriteTx` (`BEGIN IMMEDIATE`) upserts `memory_files` (`file_id`, canonical `path`, `tainted`, `tags_json`, `source`, `project_id`, `evidence_path`, `fts_indexed_hash = contentHash`, `byte_size`, `updated_at`) and replaces the corresponding `memory_fts` row.
     - `appendExternalLog(...)`: serializes frontmatter via `yaml.stringify()`, publishes atomically without overwrite via `fs.linkSync(tmpPath, absTarget)` (`EEXIST` -> `ConflictError` / `409` `O_EXCL`) + `fs.unlinkSync(tmpPath)`, writes strictly under `/memory/external/<id>.md` with `source = 'mcp_external'`, `tainted = 1`, and `<= 16_384`-byte limit.
     - `reconcileStartupMicroBatches()`: streams `/memory/**/*.md` lazily by path, reconciles deleted files (`deleteMissingMemoryBatch`), compares SHA-256 against `memory_files.fts_indexed_hash`, and indexes dirty/missing entries in micro-batches capped at **both `<= 25` files AND `<= 512 KB` (`524_288` bytes) raw text per `BEGIN IMMEDIATE` transaction**, yielding via `setImmediate` between batches.
   - `memory-search.ts` (+ `memory-search.test.ts`): `createMemorySearch({ session })`: sanitizes FTS5 query tokens, executes `bm25(memory_fts)` joined with `memory_files` inside strictly synchronous `withReadTx`, excludes `tainted = 1` by default unless `include_tainted = true`, and supports exact `json_each` `tags`, `project_id`, `source`, and `limit` filters.
   - `doc-reader.ts` (+ `doc-reader.test.ts`): `createDocReader({ repoRoot })`: lexically rejects `.env*`, `*.db*`, `*.local.md`, `.git`, `*.tmp.*`, and `..` segments case-insensitively before `fs.realpathSync()`, verifies `stat.isFile()` + bounded read cap, and checks `realPath.startsWith(allowedRootReal + path.sep)` (or exact `principles.md` match) for existing `/agents`, `/playbooks`, `/memory` dirs (`PathTraversalError`).
   - `index.ts`: Public Slice `03` barrel exporting `ConfigSyncService`, `PrecedentGovernancePort` implementation, `MemoryStore`, `MemorySearch`, `DocReader`, and frontmatter schemas.

3. **Ordered Implementation Sub-Steps:**
   1. Add `"yaml"` to `package.json` and implement `frontmatter-schemas.ts` + tests.
   2. Implement `doc-reader.ts` and `principles.ts` + tests.
   3. Implement `git-sync.ts` + tests.
   4. Implement `memory-store.ts`, `memory-search.ts`, `index.ts`, and tests.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/03-governance-and-memory/*.test.ts`
2. **Deterministic & Adversarial Test Assertions (`CONVENTIONS.md` §7.3):**
   - **Clean-Git Gate & Snapshot Fallback:** Presence of `.git/index.lock` or `<<<<<<<` conflict markers in `/agents/*.md` aborts sync, retains `agents_registry.last_good_json`, and emits `CRITICAL`; dirty/untracked files inside `/memory/external/`, `/var/lib/narin/evidence/`, or `state.db*` do NOT abort sync.
   - **Agent Deletion Safety:** Removing `/agents/worker.md` marks `agents_registry.status = 'disabled'` while keeping existing `tasks` rows referencing that agent intact.
   - **Precedent Governance (`FORK-4`):** `submitPrecedent` leaves `principles.md` byte-identical; `approvePrecedent` appends under `## Rolling Precedents`, prunes oldest lines past the `70`-line cap, and leaves `## Core Rules` unaltered.
   - **Crash-Safe `/memory` & Zero Triggers:** Assert `sqlite_master` contains `0` `CREATE TRIGGER` objects; assert `.md` temp-file + `fsyncSync` + `renameSync` completes before `memory_files` + `memory_fts` commit; verify startup reconciler indexes unindexed on-disk `.md` files.
   - **Micro-Batch Bounding:** Seed `60` dirty `.md` files (`> 1.2 MB` total) and verify each `BEGIN IMMEDIATE` transaction processes `<= 25` files and `<= 512 KB` raw text with `setImmediate` yields between batches.
   - **Root-Jailed `DocReader`:** Rejects `../../.env`, `state.db`, `secrets.local.md`, `.git/HEAD`, and symlinks inside `/memory/` pointing outside allowed roots (`PathTraversalError`).
   - **Adversarial FTS5 Search:** Malformed query strings (`"foo:bar-baz (AND)"`, empty string) never throw `ERR_SQLITE_ERROR`; valid tag + BM25 queries return ranked results.
