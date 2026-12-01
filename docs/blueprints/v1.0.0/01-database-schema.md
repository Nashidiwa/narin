# Blueprint 01 — Canonical SQLite Schema, PRAGMAs & Operational Queries

> **Provenance:** Authoritative Sub-Phase 4 DDL and persistence blueprint for `/var/lib/narin/state.db`. Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.1, §2.1, §3.1, §3.3), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§4.1, §4.2), [`../../roadmap/v1.0.0/01-runtime-and-storage.md`](../../roadmap/v1.0.0/01-runtime-and-storage.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), [`../../adr/ADR-0022-github-identity-and-bot-account.md`](../../adr/ADR-0022-github-identity-and-bot-account.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-4`, `FORK-5`, `FORK-6`, `FORK-7`, `FORK-9`). Hub: [`./README.md`](./README.md).

---

## 1. Database Connection & Startup PRAGMA Baseline

`01-runtime-and-storage/db.ts` opens strictly **one** `node:sqlite` `DatabaseSync` connection against `/var/lib/narin/state.db` on the Node.js 24 LTS event-loop thread (or one serialized writer plus at most one short-lived synchronous reader whose `withReadTx()` helper never spans an `await`). Immediately upon opening the handle—and **outside** any transaction because `PRAGMA journal_mode = WAL` cannot execute inside a transaction—execute the eight mandatory startup PRAGMAs below:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 5000;
PRAGMA cache_size = -2000;
PRAGMA temp_store = FILE;
PRAGMA mmap_size = 0;
PRAGMA journal_size_limit = 16777216;
PRAGMA foreign_keys = ON;
```

### PRAGMA Rationale & Memory Envelope

| PRAGMA | Locked Value | Operational Guarantee |
|---|---|---|
| `journal_mode` | `WAL` | Concurrent non-blocking reads alongside serialized `BEGIN IMMEDIATE` writes. |
| `synchronous` | `FULL` | `fsync` on every commit; prevents committed transaction loss on sudden VPS power loss. |
| `busy_timeout` | `5000` | Allows `5_000 ms` lock wait before surfacing `SQLITE_BUSY` (`ERR_SQLITE_ERROR`). |
| `cache_size` | `-2000` | Caps SQLite page cache to `2_000 KiB` (`~2 MB`) per handle under `< 1 GB RAM`. |
| `temp_store` | `FILE` | Forces large FTS5/sort temp tables onto disk instead of heap/tmpfs RAM. |
| `mmap_size` | `0` | Disables memory-mapped I/O so kernel page faults do not inflate container/cgroup RSS. |
| `journal_size_limit` | `16777216` | Caps truncated WAL file retention at `16 MiB` (`16_777_216` bytes); watchdog alerts at `> 32 MiB` when `busy === 1`. |
| `foreign_keys` | `ON` | Enforces referential integrity across all foreign keys on every connection. |

---

## 2. Schema Versioning & Migration Contract (`PRAGMA user_version = 1`)

- **Version Tracking:** Schema version is tracked natively via `PRAGMA user_version` (set to `1` at the end of the initial migration). No 15th `schema_migrations` table is created. Note: `sqlite_master WHERE type = 'table'` returns the `14` canonical tables plus `5` FTS5 internal shadow tables (`memory_fts_%`); verification queries filter `name NOT LIKE 'memory_fts_%' AND name != 'sqlite_sequence'`.
- **Forward-Only Execution:** `runMigrations(session)` inspects `PRAGMA user_version` inside `withWriteTx()` (`BEGIN IMMEDIATE`), applies pending `v1` DDL idempotently (`IF NOT EXISTS`), sets `PRAGMA user_version = 1`, and updates `daemon_meta` (`schema_applied_at`) without creating any SQLite `CREATE TRIGGER` objects.
- **Zero FTS5 Triggers Invariant:** `CREATE TRIGGER` statements syncing `memory_files` to `memory_fts` are prohibited (`6.35x` autocommit write penalty). FTS5 indexing is performed explicitly inside the same `BEGIN IMMEDIATE` transaction as `memory_files` metadata updates (`MemoryStore`).

---

## 3. Complete Canonical 14-Table SQLite DDL & Indexes

All 13 standard tables enforce SQLite `STRICT` typing (`INTEGER` and `TEXT` only). Table definitions are ordered strictly parent-before-child so `PRAGMA foreign_keys = ON` and `PRAGMA foreign_key_list` validate cleanly in a single pass.

```sql
-- 1. projects (parent of tasks, loop_breaker_windows, schedules)
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main',
  onboarding_confirmed INTEGER NOT NULL DEFAULT 1 CHECK (onboarding_confirmed IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'ARCHIVED')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- 2. agents_registry (one-way Git /agents/*.md -> SQLite config cache; never hard-deleted)
CREATE TABLE IF NOT EXISTS agents_registry (
  agent_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('liaison', 'dispatcher', 'auditor', 'worker')),
  default_tier TEXT NOT NULL CHECK (default_tier IN ('fast', 'medium', 'heavy')),
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  triggers_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  source_path TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  last_good_json TEXT NOT NULL,
  synced_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- 3. accounts (Antigravity workstation quota pool)
CREATE TABLE IF NOT EXISTS accounts (
  account_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'antigravity',
  profile_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'READY' CHECK (status IN ('READY', 'COOLDOWN', 'DISABLED')),
  priority INTEGER NOT NULL DEFAULT 100,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  consecutive_opaque_errors INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_opaque_errors >= 0),
  last_used_at INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_accounts_selection
  ON accounts(provider, status, priority, last_used_at, cooldown_until);

-- 4. tasks (9 canonical task states; self-referencing parent_task_id)
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE RESTRICT,
  agent_id TEXT REFERENCES agents_registry(agent_id) ON DELETE RESTRICT,
  parent_task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
  source_channel TEXT NOT NULL CHECK (source_channel IN ('cli', 'discord', 'http', 'cron', 'mcp', 'recovery')),
  dedup_fingerprint TEXT NOT NULL,
  task_kind TEXT NOT NULL DEFAULT 'standard' CHECK (task_kind IN ('standard', 'audit_recovery', 'probe_anomaly')),
  status TEXT NOT NULL CHECK (status IN (
    'QUEUED',
    'RUNNING',
    'SLEEPING_QUOTA',
    'RECONCILING',
    'CRASHED_UNKNOWN',
    'QUARANTINED_MANUAL',
    'VETO_BLOCKING',
    'COMPLETED',
    'FAILED'
  )),
  priority INTEGER NOT NULL DEFAULT 100,
  requested_tier TEXT NOT NULL DEFAULT 'fast' CHECK (requested_tier IN ('fast', 'medium', 'heavy')),
  escalation_count INTEGER NOT NULL DEFAULT 0 CHECK (escalation_count >= 0 AND escalation_count <= 1),
  llm_turn_count INTEGER NOT NULL DEFAULT 0 CHECK (llm_turn_count >= 0),
  recovery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (recovery_attempts >= 0),
  quota_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (quota_retry_count >= 0),
  reconcile_deadline_ms INTEGER,
  tainted_context INTEGER NOT NULL DEFAULT 0 CHECK (tainted_context IN (0, 1)),
  conflict_detected INTEGER NOT NULL DEFAULT 0 CHECK (conflict_detected IN (0, 1)),
  payload_json TEXT NOT NULL,
  status_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  CHECK (status != 'RECONCILING' OR reconcile_deadline_ms IS NOT NULL)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_tasks_status_priority
  ON tasks(status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_reconcile_deadline
  ON tasks(status, reconcile_deadline_ms)
  WHERE status = 'RECONCILING';
CREATE INDEX IF NOT EXISTS idx_tasks_project_fingerprint
  ON tasks(project_id, source_channel, dedup_fingerprint);

-- 5. executions (write-ahead execution journal & evidence header tracking)
CREATE TABLE IF NOT EXISTS executions (
  exec_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
  agent_id TEXT REFERENCES agents_registry(agent_id) ON DELETE RESTRICT,
  account_id TEXT REFERENCES accounts(account_id) ON DELETE RESTRICT,
  execution_kind TEXT NOT NULL CHECK (execution_kind IN ('local_turn', 'local_script', 'remote_antigravity', 'audit_recovery')),
  step INTEGER NOT NULL DEFAULT 1 CHECK (step >= 1),
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'QUOTA_EXHAUSTED', 'VETOED', 'CRASHED_UNKNOWN', 'RECONCILING')),
  verdict_severity TEXT CHECK (verdict_severity IS NULL OR verdict_severity IN ('NONE', 'WARN_DEGRADED', 'VETO_BLOCKING')),
  evidence_path TEXT,
  exit_code INTEGER,
  remote_job_id TEXT,
  worker_id TEXT,
  last_heartbeat_at INTEGER,
  heartbeat_phase TEXT CHECK (heartbeat_phase IS NULL OR heartbeat_phase IN ('planning', 'coding', 'testing', 'finalizing')),
  error_code TEXT,
  error_summary TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_executions_status
  ON executions(status, execution_kind);
CREATE INDEX IF NOT EXISTS idx_executions_task_id
  ON executions(task_id, started_at);

-- 6. outbox_effects (transactional outbox preventing duplicate side effects & gating /approve actions; nullable FKs permit daemon-level alerts)
CREATE TABLE IF NOT EXISTS outbox_effects (
  outbox_id TEXT PRIMARY KEY,
  exec_id TEXT REFERENCES executions(exec_id) ON DELETE RESTRICT,
  task_id TEXT REFERENCES tasks(task_id) ON DELETE RESTRICT,
  step INTEGER NOT NULL CHECK (step >= 1),
  idempotency_key TEXT NOT NULL UNIQUE,
  effect_kind TEXT NOT NULL CHECK (effect_kind IN ('discord_notice', 'http_callback', 'antigravity_dispatch', 'narin_ops_action', 'github_external_pr')),
  target_channel TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('AWAITING_APPROVAL', 'PENDING', 'DISPATCHING', 'ACKED', 'RECOVERED_SUPPRESSED', 'FAILED', 'REJECTED')),
  remote_ref TEXT,
  external_ack_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_effects(status, effect_kind, created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_task
  ON outbox_effects(task_id, exec_id);
CREATE INDEX IF NOT EXISTS idx_outbox_exec_status
  ON outbox_effects(exec_id, status);
CREATE INDEX IF NOT EXISTS idx_outbox_kind_updated
  ON outbox_effects(effect_kind, status, updated_at);

-- 7. proposed_precedents (FORK-4 staged Rolling Precedents pending human /approve)
CREATE TABLE IF NOT EXISTS proposed_precedents (
  proposal_id TEXT PRIMARY KEY,
  source_task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
  source_exec_id TEXT REFERENCES executions(exec_id) ON DELETE SET NULL,
  rule_text TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_proposed_precedents_status
  ON proposed_precedents(status, created_at);

-- 8. memory_files (metadata & stable fts_rowid pointer; project_id intentionally non-FK for /memory/external/)
CREATE TABLE IF NOT EXISTS memory_files (
  fts_rowid INTEGER PRIMARY KEY,
  file_id TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('council', 'local_script', 'mcp_external', 'human')),
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1)),
  tags_json TEXT NOT NULL DEFAULT '[]',
  evidence_path TEXT,
  verdict_severity TEXT CHECK (verdict_severity IS NULL OR verdict_severity IN ('NONE', 'WARN_DEGRADED')),
  fts_indexed_hash TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_memory_files_project_source
  ON memory_files(project_id, source, updated_at);
CREATE INDEX IF NOT EXISTS idx_memory_files_hash
  ON memory_files(fts_indexed_hash);

-- 9. memory_fts (standalone FTS5 virtual table; synchronized in app code with zero SQL triggers)
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  path,
  title,
  tags,
  body,
  tokenize = 'porter unicode61'
);

-- 10. council_debates (conflict-only 2-round JSON-diff arbitration records)
CREATE TABLE IF NOT EXISTS council_debates (
  debate_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE RESTRICT,
  exec_id TEXT REFERENCES executions(exec_id) ON DELETE SET NULL,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  round INTEGER NOT NULL CHECK (round IN (1, 2)),
  speaker_role TEXT NOT NULL CHECK (speaker_role IN ('dispatcher', 'auditor')),
  claims_json TEXT NOT NULL,
  resolution TEXT NOT NULL DEFAULT 'PENDING' CHECK (resolution IN ('PENDING', 'RESOLVED', 'VETO_BLOCKING', 'WARN_DEGRADED')),
  created_at INTEGER NOT NULL,
  UNIQUE (task_id, attempt, round, speaker_role)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_council_debates_task
  ON council_debates(task_id, attempt, round);

-- 11. loop_breaker_windows (hierarchical task, fingerprint, and global wake rate caps)
CREATE TABLE IF NOT EXISTS loop_breaker_windows (
  window_key TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('task', 'fingerprint', 'global')),
  source_channel TEXT,
  dedup_fingerprint TEXT,
  project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
  window_start_ms INTEGER NOT NULL,
  window_duration_ms INTEGER NOT NULL CHECK (window_duration_ms > 0),
  wake_count INTEGER NOT NULL DEFAULT 0 CHECK (wake_count >= 0),
  tripped_at INTEGER,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_loop_breaker_scope
  ON loop_breaker_windows(scope_type, window_start_ms);

-- 12. budget_buckets (pre-call worst-case token reservations and actual reconciliation)
CREATE TABLE IF NOT EXISTS budget_buckets (
  bucket_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('fast', 'medium', 'heavy', 'global')),
  hour_epoch INTEGER NOT NULL CHECK (hour_epoch >= 0),
  reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  actual_tokens INTEGER NOT NULL DEFAULT 0 CHECK (actual_tokens >= 0),
  token_limit INTEGER NOT NULL CHECK (token_limit > 0),
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at INTEGER NOT NULL,
  UNIQUE (tier, hour_epoch)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_budget_buckets_hour
  ON budget_buckets(hour_epoch, tier);

-- 13. schedules (croner persistent next_run_at tracking for 0-token probes & maintenance ticks)
CREATE TABLE IF NOT EXISTS schedules (
  schedule_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  cron_expr TEXT NOT NULL,
  job_kind TEXT NOT NULL CHECK (job_kind IN (
    'health_probe',
    'wal_checkpoint',
    'evidence_reaper',
    'quota_wakeup_tick',
    'reconcile_deadline_sweep',
    'liveness_heartbeat'
  )),
  project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
  target_config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_status TEXT CHECK (last_status IS NULL OR last_status IN ('OK', 'ANOMALY', 'ERROR')),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_schedules_due
  ON schedules(enabled, next_run_at);

-- 14. daemon_meta (cgroup oom counters, coalesced quota alert state, config fallback snapshots)
CREATE TABLE IF NOT EXISTS daemon_meta (
  meta_key TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

PRAGMA user_version = 1;
```

### Key Foreign-Key & Constraint Design Decisions

1. **`memory_files.project_id` Non-FK Boundary:** Inbound MCP `append_logs` (`05-mcp-hub-and-quota-pool`) writes logs into `/memory/external/` for arbitrary external identifiers (such as `"global"` or pre-onboarding project names). Enforcing `REFERENCES projects(project_id)` on `memory_files.project_id` would cause `FOREIGN KEY constraint failed`; keeping `project_id` as an indexed `TEXT NOT NULL` column preserves external log ingestion while supporting fast filtered search.
2. **`memory_files.fts_rowid` & `tainted` Boundary:** `memory_files.fts_rowid INTEGER PRIMARY KEY` (without `AUTOINCREMENT`, avoiding `sqlite_sequence`) passes directly to `memory_fts(rowid, ...)` and survives `VACUUM` unchanged. `tainted = 1` latches automatically on `source = 'mcp_external'`, `/memory/external/*`, or writes from tainted tasks.
3. **Tunable `tasks.llm_turn_count` & `quota_retry_count`:** `llm_turn_count >= 0` (`maxLlmTurnsPerTask` default `8` enforced in app code) and `quota_retry_count >= 0` prevent SQLite `CHECK` crashes during increment-before-quarantine transitions, while `CHECK (status != 'RECONCILING' OR reconcile_deadline_ms IS NOT NULL)` guarantees every reconciling task has a deadline. `recovery_attempts >= 0` supports `0 -> 1 -> 2` quarantine transitions.
4. **`loop_breaker_windows` Nullable Scope Columns:** `project_id` and `task_id` are nullable (`ON DELETE CASCADE`) so a single table uniformly stores `task`, `fingerprint`, and `global` windows.
5. **14-Table Optional Pack Reuse (`outbox_effects` Approval Gate):** Slice `07` optional packs (`packs.ops_deploy` and `packs.github` `bot_account`) reuse `outbox_effects` (`effect_kind` `'narin_ops_action'` and `'github_external_pr'`, `status` `'AWAITING_APPROVAL'` and `'REJECTED'`) for `/approve deploy <id>` and `/approve github_external_pr <id>` gating plus hourly/daily external PR rate-limit counting, preserving strictly **14 canonical SQLite tables**.

---

## 4. 9 Canonical Task States vs. Auditor `WARN_DEGRADED` Invariant

- **`tasks.status` (Exactly 9 Canonical States):** `QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED`.
- **Severity-Only `WARN_DEGRADED`:** `WARN_DEGRADED` is **never** a task state. It is recorded solely in `executions.verdict_severity`, `council_debates.resolution`, or `memory_files.verdict_severity` when the Exception-Only Auditor notes non-blocking drift without halting task queues.
- **`RECONCILING` Expiry Invariant:** Any task in `RECONCILING` whose `reconcile_deadline_ms <= :now` transitions unconditionally to `QUARANTINED_MANUAL`. Cross-account automatic retry is prohibited.

---

## 5. Canonical Operational Queries

Every statement below uses exact column names from the 14 canonical tables and compiles cleanly via `DatabaseSync.prepare()`.

```sql
-- Boot Crash Recovery: scan in-flight executions synchronously before enabling listeners
SELECT
  e.exec_id,
  e.task_id,
  e.execution_kind,
  e.idempotency_key,
  e.account_id,
  t.recovery_attempts
FROM executions e
JOIN tasks t ON t.task_id = e.task_id
WHERE e.status = 'RUNNING'
  AND NOT EXISTS (
    SELECT 1 FROM outbox_effects oe
    WHERE oe.exec_id = e.exec_id AND oe.status IN ('AWAITING_APPROVAL', 'REJECTED', 'PENDING', 'DISPATCHING')
  )
ORDER BY e.started_at ASC;

-- Enforce reconcile_deadline_ms expiry unconditionally to QUARANTINED_MANUAL
UPDATE tasks
SET
  status = 'QUARANTINED_MANUAL',
  status_reason = 'RECONCILE_DEADLINE_EXPIRED',
  updated_at = :now
WHERE status = 'RECONCILING'
  AND reconcile_deadline_ms IS NOT NULL
  AND reconcile_deadline_ms <= :now;

-- Quota Pool: select oldest-used READY or cooldown-expired account inside BEGIN IMMEDIATE
SELECT
  account_id,
  label,
  provider,
  profile_ref,
  status,
  priority,
  cooldown_until,
  consecutive_opaque_errors,
  last_used_at
FROM accounts
WHERE provider = :provider
  AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= :now))
ORDER BY priority ASC, last_used_at ASC
LIMIT 1;

-- Quota Pool: atomically promote selected account to READY and stamp last_used_at
UPDATE accounts
SET
  status = 'READY',
  last_used_at = :now,
  updated_at = :now
WHERE account_id = :account_id;

-- Single-slot serialized SLEEPING_QUOTA wakeup (LIMIT 1; stampede-guarded)
UPDATE tasks
SET
  status = 'QUEUED',
  status_reason = 'QUOTA_SINGLE_SLOT_WAKEUP',
  updated_at = :now
WHERE task_id = (
  SELECT task_id
  FROM tasks
  WHERE status = 'SLEEPING_QUOTA'
    AND NOT EXISTS (
      SELECT 1 FROM tasks t2
      WHERE t2.status IN ('QUEUED', 'RUNNING')
        AND t2.status_reason = 'QUOTA_SINGLE_SLOT_WAKEUP'
    )
  ORDER BY priority ASC, created_at ASC
  LIMIT 1
);

-- Transactional outbox: suppress unacknowledged Discord/HTTP notices on boot recovery
UPDATE outbox_effects
SET
  status = 'RECOVERED_SUPPRESSED',
  updated_at = :now
WHERE status = 'PENDING'
  AND external_ack_at IS NULL
  AND effect_kind IN ('discord_notice', 'http_callback');

-- Atomic FTS5 + memory_files replacement inside BEGIN IMMEDIATE (zero triggers)
DELETE FROM memory_fts
WHERE rowid = :fts_rowid;

INSERT INTO memory_fts (rowid, path, title, tags, body)
VALUES (:fts_rowid, :path, :title, :tags, :body);

-- BM25 full-text search joined with metadata filters (exact tag filter uses EXISTS json_each(mf.tags_json))
SELECT
  mf.file_id,
  mf.path,
  mf.title,
  mf.project_id,
  mf.source,
  mf.tainted,
  mf.tags_json,
  mf.evidence_path,
  mf.updated_at,
  bm25(memory_fts) AS bm25_score,
  snippet(memory_fts, 3, '[', ']', '...', 24) AS snippet
FROM memory_fts
JOIN memory_files mf ON mf.fts_rowid = memory_fts.rowid
WHERE memory_fts MATCH :sanitized_query
  AND (:include_tainted = 1 OR mf.tainted = 0)
  AND (:project_id IS NULL OR mf.project_id = :project_id)
  AND (:source IS NULL OR mf.source = :source)
ORDER BY bm25_score ASC
LIMIT :limit;

-- Pre-call Budget Breaker check across tier and global hourly buckets
SELECT
  bucket_id,
  tier,
  reserved_tokens,
  actual_tokens,
  token_limit
FROM budget_buckets
WHERE hour_epoch = :hour_epoch
  AND tier IN (:tier, 'global');

-- Due croner probe schedules
SELECT
  schedule_id,
  name,
  cron_expr,
  job_kind,
  project_id,
  target_config_json,
  next_run_at
FROM schedules
WHERE enabled = 1
  AND next_run_at <= :now
ORDER BY next_run_at ASC;

-- Promote staged production deploy or outbound external PR after human /approve
UPDATE outbox_effects
SET
  status = 'PENDING',
  payload_json = :updated_payload_json,
  updated_at = :now
WHERE outbox_id = :outbox_id
  AND status = 'AWAITING_APPROVAL'
  AND external_ack_at IS NULL
  AND effect_kind IN ('narin_ops_action', 'github_external_pr');

-- Reject staged production deploy or outbound external PR
UPDATE outbox_effects
SET
  status = 'REJECTED',
  updated_at = :now
WHERE outbox_id = :outbox_id
  AND status = 'AWAITING_APPROVAL'
  AND external_ack_at IS NULL
  AND effect_kind IN ('narin_ops_action', 'github_external_pr');

-- Count rolling hourly and daily outbound external PRs for max_external_prs_per_hour / max_external_prs_per_day enforcement
SELECT
  count(*) FILTER (WHERE updated_at >= :now - 3600000) AS hourly_pr_count,
  count(*) AS daily_pr_count
FROM outbox_effects
WHERE effect_kind = 'github_external_pr'
  AND status IN ('PENDING', 'DISPATCHING', 'ACKED')
  AND updated_at >= :now - 86400000;
```

---

## 6. Table Ownership & Vertical-Slice Mapping Matrix

| # | Canonical Table | Owning Slice | Primary Writers / Consumers | Purpose |
|---|---|---|---|---|
| 1 | `projects` | `01-runtime-and-storage` | `01` CRUD, `04` Project Gatekeeper | Registered repositories and onboarding confirmation state |
| 2 | `agents_registry` | `03-governance-and-memory` | `03` `git-sync.ts`, `04` `HybridRouter` | One-way Git `.md` agent specs, `last_good_json`, `disabled` state |
| 3 | `accounts` | `01-runtime-and-storage` | `01` CRUD, `05` `quota-pool.ts` | Antigravity account pool, relative `cooldown_until`, opaque error counter |
| 4 | `tasks` | `01-runtime-and-storage` | `01` CRUD, `02` recovery/breakers, `04`, `05` | 9-state task lifecycle, turn/escalation/recovery counters, reconcile deadline |
| 5 | `executions` | `01-runtime-and-storage` | `01` CRUD, `02` recovery, `04`, `05` | Write-ahead execution journal, `idempotency_key`, `evidence_path`, heartbeats |
| 6 | `outbox_effects` | `02-guardrails-and-recovery` | `02` `outbox.ts`, `05` bridge, `06` channels, `07` packs | Pre-effect `AWAITING_APPROVAL` / `PENDING` rows, `narin_ops_action` & `github_external_pr` `/approve` gates, `external_ack_at`, `RECOVERED_SUPPRESSED` |
| 7 | `proposed_precedents` | `03-governance-and-memory` | `03` `principles.ts`, `04`, `06` `/approve` | `FORK-4` staged `Rolling Precedents` awaiting human `/approve` |
| 8 | `memory_files` | `03-governance-and-memory` | `03` `memory-store.ts`, `05` `append_logs` | Canonical `.md` metadata, `fts_rowid`, SHA-256 `fts_indexed_hash` |
| 9 | `memory_fts` | `03-governance-and-memory` | `03` `memory-store.ts`, `memory-search.ts` | Standalone FTS5 (`porter unicode61`) BM25 index with zero triggers |
| 10 | `council_debates` | `04-llm-gateway-and-council` | `04` `council-debate.ts` | Conflict-only 2-round JSON-diff claims and scoped resolutions |
| 11 | `loop_breaker_windows` | `02-guardrails-and-recovery` | `02` `loop-breaker.ts` | Hierarchical `task`, `(source_channel, dedup_fingerprint, project_id)`, and `global` windows |
| 12 | `budget_buckets` | `02-guardrails-and-recovery` | `02` `budget-breaker.ts`, `04` `llm-client.ts` | Hourly tier/global worst-case token reservations and reconciliation |
| 13 | `schedules` | `06-channels-scheduler-hardening` | `06` `scheduler.ts` | Persistent `croner` `next_run_at` state for 0-token probes and ticks |
| 14 | `daemon_meta` | `01-runtime-and-storage` | `01` telemetry, `03` fallback, `05` alerts | Cgroup v2 OOM counters, coalesced quota alert key, global config snapshots |
