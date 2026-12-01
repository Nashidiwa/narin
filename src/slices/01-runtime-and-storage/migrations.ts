import {
  StorageError,
  SystemClock,
  type Clock,
  type DbSession
} from "../../shared/index.ts";

export const SCHEMA_USER_VERSION = 1;

export const CANONICAL_TABLE_NAMES = [
  "projects",
  "agents_registry",
  "accounts",
  "tasks",
  "executions",
  "outbox_effects",
  "proposed_precedents",
  "memory_files",
  "memory_fts",
  "council_debates",
  "loop_breaker_windows",
  "budget_buckets",
  "schedules",
  "daemon_meta"
] as const;

export type MigrationResult = {
  readonly previousVersion: number;
  readonly currentVersion: number;
  readonly applied: boolean;
};

const V1_SCHEMA_DDL = `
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

-- 6. outbox_effects (transactional outbox preventing duplicate side effects & gating /approve actions)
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
`;

/**
 * Applies forward-only idempotent v1 DDL for all 14 canonical tables inside BEGIN IMMEDIATE.
 */
export function runMigrations(session: DbSession, clock: Clock = new SystemClock()): MigrationResult {
  return session.withWriteTx((tx) => {
    const versionRow = tx.prepare("PRAGMA user_version").get();
    const previousVersion = Number(versionRow?.["user_version"] ?? 0);

    if (previousVersion > SCHEMA_USER_VERSION) {
      throw new StorageError(
        `Unsupported SQLite schema user_version ${previousVersion}; expected <= ${SCHEMA_USER_VERSION}`
      );
    }

    if (previousVersion === SCHEMA_USER_VERSION) {
      return {
        previousVersion,
        currentVersion: SCHEMA_USER_VERSION,
        applied: false
      };
    }

    tx.exec(V1_SCHEMA_DDL);
    tx.exec(`PRAGMA user_version = ${SCHEMA_USER_VERSION};`);

    const nowMs = clock.nowMs();
    tx.prepare(
      `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at = excluded.updated_at`
    ).run("schema_applied_at", String(nowMs), nowMs);

    return {
      previousVersion,
      currentVersion: SCHEMA_USER_VERSION,
      applied: true
    };
  });
}
