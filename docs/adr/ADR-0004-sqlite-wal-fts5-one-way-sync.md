# ADR-0004: Serialized SQLite WAL, Atomic FTS5 & One-Way `.md` Sync

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-4` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#3-empirical-nodejs-v24150--sqlite-walfts5-probe-results) §3, [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#domain-2-sqlite-wal-concurrency-fts5-amplification--md-split-brain) §RT-2.1–§RT-2.3, [`01-database-schema.md`](../blueprints/v1.0.0/01-database-schema.md), [`04b-evidence-and-memory-sync.md`](../blueprints/v1.0.0/04b-evidence-and-memory-sync.md#2-crash-safe-memory-writer--micro-batch-fts5-indexer-03memory-storets) §2

## Context
Empirical probes on `node v24.15.0` demonstrated that uncoordinated writers fail immediately with `SQLITE_BUSY`, open read snapshots cause `15.5x` WAL checkpoint starvation (`54.76 MB` `-wal`), SQL FTS5 triggers amplify write latency by `6.35x`, and partial `git pull` syncs risk orphaned foreign keys.

## Decision
Enforce a **single serialized `node:sqlite` `DatabaseSync` writer** (`BEGIN IMMEDIATE` only; max 1 short sync reader never spanning `await`), `journal_mode = WAL`, `PRAGMA synchronous = FULL`, `busy_timeout = 5000`, `cache_size = -2000`, `temp_store = FILE`, `mmap_size = 0`, `journal_size_limit = 16777216`, and a periodic `wal_checkpoint` watchdog. Replace SQL FTS5 triggers with atomic single-file `memory_files` + `memory_fts` writes inside `BEGIN IMMEDIATE` (and startup micro-batches of `<= 25` files and `<= 512 KB` via SHA-256 `fts_indexed_hash`), plus strict one-way Git `.md` -> SQLite sync with clean-Git checks, last-known-good snapshot fallback, and `disabled` agent state on missing files.

## Consequences
- **Positive:** Guarantees crash durability (`synchronous = FULL`), prevents WAL disk bloat and `SQLITE_BUSY` deadlocks, and bounds SQLite RAM overhead to `4–8 MB`.
- **Negative / Constraints:** All runtime mutations must pass through the serialized database queue without holding read snapshots across asynchronous boundaries.
