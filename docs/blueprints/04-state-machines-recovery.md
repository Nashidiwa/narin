# Blueprint 04 — State Machines, Execution Recovery & Guardrail Logic

> **Provenance:** Authoritative Sub-Phase 4 TypeScript-aligned pseudo-code blueprint (`erasableSyntaxOnly: true`, zero `enum`, `Zod v4`). Synthesized from [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md) (§2.1–§2.5, §3.3, §3.5, §4.1–§4.2), [`../../CONVENTIONS.md`](../../CONVENTIONS.md) (§1.4, §4.1–§4.3), [`../roadmap/v1/01-runtime-and-storage.md`](../roadmap/v1/01-runtime-and-storage.md) .. [`../roadmap/v1/05-mcp-hub-and-quota-pool.md`](../roadmap/v1/05-mcp-hub-and-quota-pool.md), and [`./01-database-schema.md`](./01-database-schema.md).

---

## 1. Canonical Task Lifecycle & Synchronous Boot Crash Recovery Gate

Every row in `tasks` occupies one of the **9 canonical states**: `QUEUED`, `RUNNING`, `SLEEPING_QUOTA`, `RECONCILING`, `CRASHED_UNKNOWN`, `QUARANTINED_MANUAL`, `VETO_BLOCKING`, `COMPLETED`, `FAILED`. `WARN_DEGRADED` is strictly an Auditor verdict severity in `executions.verdict_severity` / `council_debates.resolution` / `memory_files.verdict_severity`, never a task state.

Boot recovery executes **synchronously** before enabling `croner`, `/mcp`, HTTP task routes, `/bridge/ws`, or Discord. OOM inspection reads cgroup v2 `memory.events` (`oom`, `oom_kill`), `systemd` `Result=oom-kill`, `/var/lib/narin/CLEAN_SHUTDOWN`, and `/var/lib/narin/heartbeat_liveness`; invoking `dmesg` is banned (`EPERM` under `ProtectKernelLogs=yes`).

```ts
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const TaskStatus = {
  QUEUED: "QUEUED",
  RUNNING: "RUNNING",
  SLEEPING_QUOTA: "SLEEPING_QUOTA",
  RECONCILING: "RECONCILING",
  CRASHED_UNKNOWN: "CRASHED_UNKNOWN",
  QUARANTINED_MANUAL: "QUARANTINED_MANUAL",
  VETO_BLOCKING: "VETO_BLOCKING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED"
} as const;

export type TaskStatusValue = (typeof TaskStatus)[keyof typeof TaskStatus];

export type OomTelemetrySummary = {
  readonly cleanShutdownPresent: boolean;
  readonly lastHeartbeatMs: number | null;
  readonly oomKillDelta: number;
  readonly systemdResult: string;
};

export type RunningExecRow = {
  readonly exec_id: string;
  readonly task_id: string;
  readonly execution_kind: "local_turn" | "local_script" | "remote_antigravity" | "audit_recovery";
  readonly idempotency_key: string;
  readonly account_id: string | null;
  readonly recovery_attempts: number;
};

export function readUnprivilegedOomTelemetry(
  db: DatabaseSync,
  stateDir: string,
  cgroupEventsPath: string,
  systemdResult: string,
  nowMs: number
): OomTelemetrySummary {
  const cleanMarker = path.join(stateDir, "CLEAN_SHUTDOWN");
  const heartbeatFile = path.join(stateDir, "heartbeat_liveness");
  const cleanShutdownPresent = fs.existsSync(cleanMarker);
  const lastHeartbeatMs = fs.existsSync(heartbeatFile)
    ? Number(fs.readFileSync(heartbeatFile, "utf8").trim()) || null
    : null;

  let currentOomKill = 0;
  if (fs.existsSync(cgroupEventsPath)) {
    const raw = fs.readFileSync(cgroupEventsPath, "utf8");
    for (const line of raw.split("\n")) {
      if (line.startsWith("oom_kill ")) {
        currentOomKill = Number(line.slice(9).trim()) || 0;
      }
    }
  }

  let oomKillDelta = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const prevRow = db.prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = 'cgroup_oom_kill_total'").get() as
      | { meta_value: string }
      | undefined;
    const prevCount = prevRow ? Number(prevRow.meta_value) || 0 : 0;
    oomKillDelta = currentOomKill >= prevCount ? currentOomKill - prevCount : currentOomKill;
    db.prepare(
      "INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES ('cgroup_oom_kill_total', ?, ?) " +
      "ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at = excluded.updated_at"
    ).run(String(currentOomKill), nowMs);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return { cleanShutdownPresent, lastHeartbeatMs, oomKillDelta, systemdResult };
}

export function runBootRecoveryGate(
  db: DatabaseSync,
  stateDir: string,
  cgroupEventsPath: string,
  systemdResult: string,
  nowMs: number,
  reconcileWindowMs: number
): { readonly recoveredCount: number; readonly oomDetected: boolean } {
  const telemetry = readUnprivilegedOomTelemetry(db, stateDir, cgroupEventsPath, systemdResult, nowMs);
  const oomDetected = telemetry.oomKillDelta > 0 || telemetry.systemdResult === "oom-kill";
  let recoveredCount = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    const inFlight = db.prepare(
      "SELECT e.exec_id, e.task_id, e.execution_kind, e.idempotency_key, e.account_id, t.recovery_attempts " +
      "FROM executions e JOIN tasks t ON t.task_id = e.task_id " +
      "WHERE e.status = 'RUNNING' ORDER BY e.started_at ASC"
    ).all() as RunningExecRow[];

    for (const row of inFlight) {
      recoveredCount++;
      if (row.execution_kind === "remote_antigravity") {
        db.prepare(
          "UPDATE executions SET status = 'RECONCILING', error_code = 'BOOT_RECONCILE' WHERE exec_id = ?"
        ).run(row.exec_id);
        db.prepare(
          "UPDATE tasks SET status = 'RECONCILING', reconcile_deadline_ms = ?, status_reason = 'BOOT_REMOTE_RECONCILE', updated_at = ? WHERE task_id = ?"
        ).run(nowMs + reconcileWindowMs, nowMs, row.task_id);
      } else {
        const nextAttempts = row.recovery_attempts + 1;
        db.prepare(
          "UPDATE executions SET status = 'CRASHED_UNKNOWN', error_code = ?, finished_at = ? WHERE exec_id = ?"
        ).run(oomDetected ? "BOOT_OOM_KILL" : "BOOT_UNCLEAN_EXIT", nowMs, row.exec_id);

        if (row.execution_kind === "audit_recovery" || nextAttempts > 1) {
          const quarantineReason =
            row.execution_kind === "audit_recovery" ? "AUDIT_RECOVERY_CRASH_QUARANTINE" : "REPEAT_CRASH_QUARANTINE";
          db.prepare(
            "UPDATE tasks SET status = 'QUARANTINED_MANUAL', recovery_attempts = ?, status_reason = ?, updated_at = ? WHERE task_id = ?"
          ).run(nextAttempts, quarantineReason, nowMs, row.task_id);
        } else {
          db.prepare(
            "UPDATE tasks SET status = 'CRASHED_UNKNOWN', recovery_attempts = ?, status_reason = 'BOOT_LOCAL_CRASH', updated_at = ? WHERE task_id = ?"
          ).run(nextAttempts, nowMs, row.task_id);
          db.prepare(
            "INSERT INTO tasks (task_id, project_id, parent_task_id, source_channel, dedup_fingerprint, task_kind, status, priority, requested_tier, payload_json, created_at, updated_at) " +
            "SELECT ?, project_id, task_id, 'recovery', 'audit_recovery:' || task_id, 'audit_recovery', 'QUEUED', 10, 'medium', json_object('crashed_exec_id', ?, 'crashed_task_id', task_id), ?, ? " +
            "FROM tasks WHERE task_id = ?"
          ).run(`audit_${row.exec_id}`, row.exec_id, nowMs, nowMs, row.task_id);
        }
      }
    }

    db.prepare(
      "UPDATE outbox_effects SET status = 'RECOVERED_SUPPRESSED', updated_at = ? " +
      "WHERE status = 'PENDING' AND external_ack_at IS NULL AND effect_kind IN ('discord_notice', 'http_callback')"
    ).run(nowMs);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const cleanMarker = path.join(stateDir, "CLEAN_SHUTDOWN");
  if (fs.existsSync(cleanMarker)) {
    fs.unlinkSync(cleanMarker);
  }
  fs.writeFileSync(path.join(stateDir, "heartbeat_liveness"), String(nowMs), "utf8");
  return { recoveredCount, oomDetected };
}

export function enforceReconcileDeadlines(db: DatabaseSync, nowMs: number): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const expired = db.prepare(
      "SELECT task_id FROM tasks WHERE status = 'RECONCILING' AND reconcile_deadline_ms IS NOT NULL AND reconcile_deadline_ms <= ?"
    ).all(nowMs) as Array<{ task_id: string }>;

    for (const row of expired) {
      db.prepare(
        "UPDATE executions SET status = 'FAILED', error_code = 'RECONCILE_DEADLINE_EXPIRED', finished_at = ? " +
        "WHERE task_id = ? AND status = 'RECONCILING'"
      ).run(nowMs, row.task_id);
      db.prepare(
        "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'RECONCILE_DEADLINE_EXPIRED', updated_at = ? WHERE task_id = ?"
      ).run(nowMs, row.task_id);
    }
    db.exec("COMMIT");
    return expired.length;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```

---

## 2. Write-Ahead Execution Journal & Transactional Outbox

Every external side effect (`discord_notice`, `http_callback`, `antigravity_dispatch`, `narin_ops_action`) persists `executions` and `outbox_effects` inside `BEGIN IMMEDIATE` before executing network/IPC I/O outside SQLite.

```ts
import type { DatabaseSync } from "node:sqlite";

export type OutboxEffectKind = "discord_notice" | "http_callback" | "antigravity_dispatch" | "narin_ops_action";

export function stageExecutionAndOutbox(
  db: DatabaseSync,
  input: {
    readonly execId: string;
    readonly outboxId: string;
    readonly taskId: string;
    readonly agentId: string | null;
    readonly accountId: string | null;
    readonly executionKind: "local_turn" | "local_script" | "remote_antigravity" | "audit_recovery";
    readonly step: number;
    readonly effectKind: OutboxEffectKind;
    readonly targetChannel: string;
    readonly payloadJson: string;
    readonly nowMs: number;
  }
): { readonly idempotencyKey: string } {
  const idempotencyKey = `${input.execId}:${input.step}`;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT INTO executions (exec_id, task_id, agent_id, account_id, execution_kind, step, idempotency_key, status, started_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?)"
    ).run(input.execId, input.taskId, input.agentId, input.accountId, input.executionKind, input.step, idempotencyKey, input.nowMs);

    db.prepare(
      "INSERT INTO outbox_effects (outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, external_ack_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, ?, ?)"
    ).run(input.outboxId, input.execId, input.taskId, input.step, idempotencyKey, input.effectKind, input.targetChannel, input.payloadJson, input.nowMs, input.nowMs);

    db.prepare("UPDATE tasks SET status = 'RUNNING', updated_at = ? WHERE task_id = ?").run(input.nowMs, input.taskId);
    db.exec("COMMIT");
    return { idempotencyKey };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function recordOutboxAck(
  db: DatabaseSync,
  idempotencyKey: string,
  remoteRef: string,
  nowMs: number
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "UPDATE outbox_effects SET status = 'ACKED', external_ack_at = ?, remote_ref = ?, updated_at = ? " +
      "WHERE idempotency_key = ? AND external_ack_at IS NULL"
    ).run(nowMs, remoteRef, nowMs, idempotencyKey);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function listUnackedRemoteOutbox(db: DatabaseSync): Array<{
  readonly outbox_id: string;
  readonly task_id: string;
  readonly idempotency_key: string;
  readonly payload_json: string;
}> {
  return db.prepare(
    "SELECT outbox_id, task_id, idempotency_key, payload_json FROM outbox_effects " +
    "WHERE status = 'PENDING' AND external_ack_at IS NULL AND effect_kind = 'antigravity_dispatch' " +
    "ORDER BY created_at ASC"
  ).all() as Array<{
    readonly outbox_id: string;
    readonly task_id: string;
    readonly idempotency_key: string;
    readonly payload_json: string;
  }>;
}
```

---

## 3. Streaming 512-Byte Offset-0 Evidence Writer & Reaper (`01/evidence-store.ts`)

Evidence files reside exclusively inside `/var/lib/narin/evidence/` (never `/tmp/evidence`). Files open strictly with `O_CREAT | O_RDWR | O_TRUNC` (`O_APPEND` is banned because POSIX `O_APPEND` overrides positional `pwrite` at byte offset `0`).

```ts
import fs from "node:fs";
import path from "node:path";

export const HEADER_BYTES = 512;
export const PATCH_BYTES = 64;
export const MAX_EVIDENCE_BYTES = 2_097_152;
export const TRUNCATION_MARKER = "\n[TRUNCATED: MAX_EVIDENCE_BYTES 2MB EXCEEDED]\n";
export const TRUNCATION_MARKER_BYTES = 46;
export const MAX_BODY_STREAM_BYTES = MAX_EVIDENCE_BYTES - HEADER_BYTES - TRUNCATION_MARKER_BYTES; // 2_096_594
export const EVIDENCE_TTL_MS = 1_209_600_000; // 14 days
export const EVIDENCE_DISK_CAP_BYTES = 268_435_456; // 256 MiB

const EXIT_CODE_LINE_RE = new RegExp("^exit_code:\\s*(-?\\d+)\\s*$");
const UTC_ISO_LINE_RE = new RegExp("^timestamp:\\s*(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z)\\s*$");

export type EvidenceWriterState = {
  readonly fd: number;
  readonly filePath: string;
  bodyOffset: number;
  bodyBytesWritten: number;
  truncated: boolean;
  closed: boolean;
};

export function truncateUtf8Safe(input: string, maxBytes: number): Buffer {
  const sanitized = input.replaceAll("\r", " ").replaceAll("\n", " ");
  const raw = Buffer.from(sanitized, "utf8");
  if (raw.length <= maxBytes) {
    return raw;
  }
  let end = maxBytes;
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) {
    end--;
  }
  return raw.subarray(0, end);
}

export function buildInitialHeader512(startedIsoUtc: string, command: string): Buffer {
  const header = Buffer.alloc(HEADER_BYTES, 0x20); // ASCII space padded
  const line1 = `exit_code: ${"PENDING".padEnd(12, " ")}\n`; // 24 bytes (0..23)
  const line2 = `timestamp: ${startedIsoUtc.slice(0, 28).padEnd(28, " ")}\n`; // 40 bytes (24..63)
  header.write(line1, 0, "ascii");
  header.write(line2, 24, "ascii");

  const cmdPrefix = Buffer.from("command: ", "ascii"); // 9 bytes
  const cmdSlice = truncateUtf8Safe(command, 438);
  cmdPrefix.copy(header, 64);
  cmdSlice.copy(header, 73);
  header[511] = 0x0a; // terminating newline at byte 511
  return header;
}

export function openEvidenceWriter(
  evidenceDir: string,
  execId: string,
  startedIsoUtc: string,
  command: string
): EvidenceWriterState {
  const stats = fs.statfsSync(evidenceDir);
  const freePercent = (Number(stats.bavail) / Math.max(1, Number(stats.blocks))) * 100;
  if (freePercent < 10) {
    reapEvidenceStore(evidenceDir, Date.now());
    const afterStats = fs.statfsSync(evidenceDir);
    const afterPercent = (Number(afterStats.bavail) / Math.max(1, Number(afterStats.blocks))) * 100;
    if (afterPercent < 10) {
      throw new Error(`DiskSpaceError: free space ${afterPercent.toFixed(2)}% below 10% threshold`);
    }
  }

  const filePath = path.join(evidenceDir, `${execId}.log`);
  const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_TRUNC;
  const fd = fs.openSync(filePath, flags, 0o640);
  const headerBuf = buildInitialHeader512(startedIsoUtc, command);
  fs.writeSync(fd, headerBuf, 0, HEADER_BYTES, 0);

  return {
    fd,
    filePath,
    bodyOffset: HEADER_BYTES,
    bodyBytesWritten: 0,
    truncated: false,
    closed: false
  };
}

export function writeEvidenceChunk(state: EvidenceWriterState, chunk: Buffer): boolean {
  if (state.closed || state.truncated || chunk.length === 0) {
    return !state.truncated;
  }
  const remaining = MAX_BODY_STREAM_BYTES - state.bodyBytesWritten;
  if (remaining <= 0) {
    if (!state.truncated) {
      const markerBuf = Buffer.from(TRUNCATION_MARKER, "utf8");
      fs.writeSync(state.fd, markerBuf, 0, markerBuf.length, state.bodyOffset);
      state.bodyOffset += markerBuf.length;
      state.truncated = true;
    }
    return false;
  }
  const writeLen = Math.min(chunk.length, remaining);
  fs.writeSync(state.fd, chunk, 0, writeLen, state.bodyOffset);
  state.bodyOffset += writeLen;
  state.bodyBytesWritten += writeLen;

  if (chunk.length > remaining) {
    const markerBuf = Buffer.from(TRUNCATION_MARKER, "utf8");
    fs.writeSync(state.fd, markerBuf, 0, markerBuf.length, state.bodyOffset);
    state.bodyOffset += markerBuf.length;
    state.truncated = true;
    return false;
  }
  return true;
}

export function finalizeEvidenceWriter(
  state: EvidenceWriterState,
  exitCode: number,
  finishedIsoUtc: string
): void {
  if (state.closed) {
    return;
  }
  const patchBuf = Buffer.alloc(PATCH_BYTES, 0x20);
  const line1 = `exit_code: ${String(exitCode).padEnd(12, " ")}\n`;
  const line2 = `timestamp: ${finishedIsoUtc.slice(0, 28).padEnd(28, " ")}\n`;
  patchBuf.write(line1, 0, "ascii");
  patchBuf.write(line2, 24, "ascii");
  fs.writeSync(state.fd, patchBuf, 0, PATCH_BYTES, 0);
  fs.fsyncSync(state.fd);
  fs.closeSync(state.fd);
  state.closed = true;
}

export function verifyEvidenceHeader(
  evidenceDir: string,
  candidatePath: string
): { readonly exitCode: number; readonly timestampIso: string; readonly command: string } {
  const allowedRoot = fs.realpathSync(evidenceDir);
  const resolved = fs.realpathSync(candidatePath);
  if (!resolved.startsWith(allowedRoot + path.sep)) {
    throw new Error(`PathTraversalError: "${candidatePath}" escapes ${allowedRoot}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.size < HEADER_BYTES) {
    throw new Error(`EvidenceError: file size ${stat.size} < 512 bytes`);
  }
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY);
  try {
    const buf = Buffer.alloc(HEADER_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, HEADER_BYTES, 0);
    if (bytesRead < HEADER_BYTES) {
      throw new Error("EvidenceError: short header read");
    }
    const lines = buf.toString("utf8").split("\n");
    const exitMatch = (lines[0] || "").match(EXIT_CODE_LINE_RE);
    const tsMatch = (lines[1] || "").match(UTC_ISO_LINE_RE);
    const cmdLine = (lines[2] || "").trim();
    if (!exitMatch || !tsMatch || !cmdLine.startsWith("command:") || cmdLine.slice(8).trim().length === 0) {
      throw new Error("EvidenceError: invalid or PENDING 3-line header");
    }
    return {
      exitCode: Number(exitMatch[1]),
      timestampIso: tsMatch[1]!,
      command: cmdLine.slice(8).trim()
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function reapEvidenceStore(evidenceDir: string, nowMs: number): number {
  const entries = fs.readdirSync(evidenceDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".log"))
    .map((d) => {
      const fullPath = path.join(evidenceDir, d.name);
      const st = fs.statSync(fullPath);
      return { fullPath, size: st.size, mtimeMs: st.mtimeMs };
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs);

  let totalBytes = entries.reduce((acc, item) => acc + item.size, 0);
  let removed = 0;

  for (const item of entries) {
    const expired = nowMs - item.mtimeMs > EVIDENCE_TTL_MS;
    const overCap = totalBytes > EVIDENCE_DISK_CAP_BYTES;
    if (expired || overCap) {
      fs.unlinkSync(item.fullPath);
      totalBytes -= item.size;
      removed++;
    }
  }
  return removed;
}
```

---

## 4. Crash-Safe `/memory` Writer & Micro-Batch FTS5 Indexer (`03/memory-store.ts`)

No SQLite FTS5 triggers exist. Single-file writes always flush the `.md` file atomically to disk **before** updating `memory_files` and `memory_fts` inside `BEGIN IMMEDIATE`. Startup reconciliation caps every transaction at **both `<= 25` files AND `<= 512 KB` (`524_288` bytes)**, yielding via `setImmediate` between batches.

```ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const FTS_BATCH_MAX_FILES = 25;
export const FTS_BATCH_MAX_BYTES = 524_288;

export type MemoryIndexEntry = {
  readonly fileId: string;
  readonly relPath: string;
  readonly title: string;
  readonly projectId: string;
  readonly source: "council" | "local_script" | "mcp_external" | "human";
  readonly tags: readonly string[];
  readonly body: string;
  readonly evidencePath: string | null;
  readonly verdictSeverity: "NONE" | "WARN_DEGRADED" | null;
  readonly nowMs: number;
};

export function writeMemoryFileAtomic(
  db: DatabaseSync,
  memoryRoot: string,
  entry: MemoryIndexEntry,
  serializedMarkdown: string
): { readonly contentHash: string; readonly byteSize: number } {
  const cleanRel = entry.relPath.startsWith("/memory/") ? entry.relPath.slice(8) : entry.relPath;
  const absTarget = path.resolve(memoryRoot, cleanRel);
  const tmpPath = `${absTarget}.tmp.${crypto.randomUUID()}`;
  const rawBuf = Buffer.from(serializedMarkdown, "utf8");
  const contentHash = crypto.createHash("sha256").update(rawBuf).digest("hex");

  const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC, 0o640);
  try {
    fs.writeSync(fd, rawBuf, 0, rawBuf.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, absTarget);

  upsertMemoryBatch(db, [{ ...entry, contentHash, byteSize: rawBuf.length }]);
  return { contentHash, byteSize: rawBuf.length };
}

export function upsertMemoryBatch(
  db: DatabaseSync,
  items: ReadonlyArray<MemoryIndexEntry & { readonly contentHash: string; readonly byteSize: number }>
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const findRowid = db.prepare("SELECT fts_rowid FROM memory_files WHERE path = ?");
    const upsertMeta = db.prepare(
      "INSERT INTO memory_files (file_id, path, title, project_id, source, tags_json, evidence_path, verdict_severity, fts_indexed_hash, byte_size, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(path) DO UPDATE SET " +
      "title = excluded.title, tags_json = excluded.tags_json, evidence_path = excluded.evidence_path, " +
      "verdict_severity = excluded.verdict_severity, fts_indexed_hash = excluded.fts_indexed_hash, " +
      "byte_size = excluded.byte_size, updated_at = excluded.updated_at"
    );
    const delFts = db.prepare("DELETE FROM memory_fts WHERE rowid = ?");
    const insFts = db.prepare("INSERT INTO memory_fts (rowid, path, title, tags, body) VALUES (?, ?, ?, ?, ?)");

    for (const item of items) {
      upsertMeta.run(
        item.fileId,
        item.relPath,
        item.title,
        item.projectId,
        item.source,
        JSON.stringify(item.tags),
        item.evidencePath,
        item.verdictSeverity,
        item.contentHash,
        item.byteSize,
        item.nowMs,
        item.nowMs
      );
      const row = findRowid.get(item.relPath) as { fts_rowid: number };
      delFts.run(row.fts_rowid);
      insFts.run(row.fts_rowid, item.relPath, item.title, item.tags.join(" "), item.body);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export async function reconcileMemoryMicroBatches(
  db: DatabaseSync,
  dirtyEntries: ReadonlyArray<MemoryIndexEntry & { readonly contentHash: string; readonly byteSize: number }>
): Promise<number> {
  let batch: Array<MemoryIndexEntry & { readonly contentHash: string; readonly byteSize: number }> = [];
  let batchBytes = 0;
  let totalIndexed = 0;

  for (const item of dirtyEntries) {
    const wouldExceedCount = batch.length >= FTS_BATCH_MAX_FILES;
    const wouldExceedBytes = batch.length > 0 && batchBytes + item.byteSize > FTS_BATCH_MAX_BYTES;
    if (wouldExceedCount || wouldExceedBytes) {
      upsertMemoryBatch(db, batch);
      totalIndexed += batch.length;
      batch = [];
      batchBytes = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    batch.push(item);
    batchBytes += item.byteSize;
  }

  if (batch.length > 0) {
    upsertMemoryBatch(db, batch);
    totalIndexed += batch.length;
  }
  return totalIndexed;
}
```

---

## 5. Hybrid Router, `escalate_turn`, Conflict Council & Exception Auditor

- **Stage 0 Deterministic Router:** Handles `/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about` with `0` LLM tokens and enforces **Project Gatekeeper** against `projects`.
- **Stage 1 Single-Turn & `escalate_turn`:** `fast` Liaison turns compile strictly read-only tools (`search_memory`, `get_status`, `propose_dispatch`). `escalate_turn` enforces both the in-memory `already_escalated` flag and persistent `tasks.escalation_count < 1` + `tasks.llm_turn_count < 4` (reaching turn `4` without terminal status transitions to `QUARANTINED_MANUAL`).
- **Stage 2 Conflict Council & Exception Auditor:** 2-round JSON-diff council runs solely when `conflict_detected === 1`. Exception-Only Auditor wakes on `probe_anomaly`, `audit_recovery`, `conflict_detected`, or `10%` silent-success sampling (`randomInt(10) === 0`), enforcing scoped `VETO_BLOCKING` vs. severity-only `WARN_DEGRADED`.

```ts
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod/v4";

export const FAST_READ_ONLY_TOOLS = ["search_memory", "get_status", "propose_dispatch"] as const;
export const MAX_ESCALATIONS = 1;
export const MAX_LLM_TURNS_PER_TASK = 4;

export const CouncilClaimSchema = z.object({
  claim_id: z.string().min(1),
  target_path: z.string().min(1),
  action: z.enum(["keep", "modify", "reject"]),
  principle_ref: z.string().min(1),
  risk_level: z.enum(["low", "medium", "high"]),
  evidence_paths: z.array(z.string().min(1))
});

export const CouncilRoundSchema = z.object({
  claims: z.array(CouncilClaimSchema).min(1).max(16),
  resolution: z.enum(["PENDING", "RESOLVED", "VETO_BLOCKING", "WARN_DEGRADED"])
});

export function routeIngress(
  db: DatabaseSync,
  ingress: {
    readonly rawText: string;
    readonly projectId: string;
    readonly onboardingConfirmed: boolean;
    readonly agentId: string;
  }
): { readonly kind: "deterministic_cmd" | "gatekeeper_confirm" | "agent_blocked" | "enqueue_turn"; readonly command?: string } {
  const trimmed = ingress.rawText.trim();
  if (trimmed.startsWith("/")) {
    const cmd = trimmed.split(new RegExp("\\s+"))[0]!.slice(1);
    if (["status", "run", "approve", "resume", "cancel", "quota", "about"].includes(cmd)) {
      return { kind: "deterministic_cmd", command: cmd };
    }
  }

  const projectRow = db.prepare("SELECT project_id, status FROM projects WHERE project_id = ?").get(ingress.projectId) as
    | { project_id: string; status: string }
    | undefined;
  if (!projectRow && !ingress.onboardingConfirmed) {
    return { kind: "gatekeeper_confirm" };
  }

  const agentRow = db.prepare("SELECT status FROM agents_registry WHERE agent_id = ?").get(ingress.agentId) as
    | { status: "active" | "disabled" }
    | undefined;
  if (!agentRow || agentRow.status !== "active") {
    return { kind: "agent_blocked" };
  }

  return { kind: "enqueue_turn" };
}

export function compileToolsForTier(
  tier: "fast" | "medium" | "heavy",
  configuredTools: readonly string[]
): readonly string[] {
  if (tier === "fast") {
    const allow = new Set<string>(FAST_READ_ONLY_TOOLS);
    return configuredTools.filter((name) => allow.has(name));
  }
  return configuredTools;
}

export type TurnEscalationState = {
  already_escalated: boolean;
};

export function handleEscalateTurn(
  db: DatabaseSync,
  taskId: string,
  turnState: TurnEscalationState,
  targetTier: "medium" | "heavy",
  reason: string,
  nowMs: number
): { readonly escalated: boolean; readonly newTier: string; readonly quarantined: boolean } {
  if (turnState.already_escalated) {
    throw new Error("GuardrailError: escalate_turn blocked by in-memory already_escalated lock");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const task = db.prepare(
      "SELECT escalation_count, llm_turn_count, requested_tier FROM tasks WHERE task_id = ?"
    ).get(taskId) as { escalation_count: number; llm_turn_count: number; requested_tier: string } | undefined;

    if (!task) {
      throw new Error(`StorageError: unknown task_id ${taskId}`);
    }
    if (task.llm_turn_count >= MAX_LLM_TURNS_PER_TASK) {
      db.prepare(
        "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'MAX_LLM_TURNS_REACHED', updated_at = ? WHERE task_id = ?"
      ).run(nowMs, taskId);
      db.exec("COMMIT");
      return { escalated: false, newTier: task.requested_tier, quarantined: true };
    }
    if (task.escalation_count >= MAX_ESCALATIONS) {
      throw new Error("GuardrailError: persistent tasks.escalation_count limit (1) reached");
    }

    db.prepare(
      "UPDATE tasks SET escalation_count = escalation_count + 1, requested_tier = ?, status_reason = ?, updated_at = ? WHERE task_id = ?"
    ).run(targetTier, `escalate_turn:${reason.slice(0, 120)}`, nowMs, taskId);
    db.exec("COMMIT");

    turnState.already_escalated = true;
    return { escalated: true, newTier: targetTier, quarantined: false };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function recordCouncilRound(
  db: DatabaseSync,
  debateId: string,
  taskId: string,
  execId: string | null,
  round: 1 | 2,
  speakerRole: "dispatcher" | "auditor",
  rawPayload: unknown,
  nowMs: number
): "PENDING" | "RESOLVED" | "VETO_BLOCKING" | "WARN_DEGRADED" {
  const taskRow = db.prepare("SELECT conflict_detected FROM tasks WHERE task_id = ?").get(taskId) as
    | { conflict_detected: number }
    | undefined;
  if (!taskRow || taskRow.conflict_detected !== 1) {
    throw new Error("GuardrailError: council_debates requires tasks.conflict_detected = 1");
  }

  const parsed = CouncilRoundSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(`ValidationError: invalid CouncilRound JSON-diff payload: ${parsed.error.message}`);
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "INSERT INTO council_debates (debate_id, task_id, exec_id, round, speaker_role, claims_json, resolution, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(debateId, taskId, execId, round, speakerRole, JSON.stringify(parsed.data.claims), parsed.data.resolution, nowMs);
    db.exec("COMMIT");
    return parsed.data.resolution;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function shouldWakeAuditor(
  trigger: {
    readonly taskKind: "standard" | "audit_recovery" | "probe_anomaly";
    readonly conflictDetected: number;
  },
  rngInt: (maxExclusive: number) => number
): boolean {
  if (trigger.taskKind === "probe_anomaly" || trigger.taskKind === "audit_recovery" || trigger.conflictDetected === 1) {
    return true;
  }
  return rngInt(10) === 0;
}

export function applyAuditorVerdict(
  db: DatabaseSync,
  taskId: string,
  execId: string,
  severity: "NONE" | "WARN_DEGRADED" | "VETO_BLOCKING",
  reason: string,
  nowMs: number
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (severity === "VETO_BLOCKING") {
      db.prepare(
        "UPDATE executions SET status = 'VETOED', verdict_severity = 'VETO_BLOCKING', error_summary = ?, finished_at = ? WHERE exec_id = ?"
      ).run(reason, nowMs, execId);
      db.prepare(
        "UPDATE tasks SET status = 'VETO_BLOCKING', status_reason = ?, updated_at = ? WHERE task_id = ?"
      ).run(reason, nowMs, taskId);
    } else {
      db.prepare(
        "UPDATE executions SET verdict_severity = ? WHERE exec_id = ?"
      ).run(severity, execId);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```

---

## 6. Hierarchical Loop Breaker & Pre-Call Budget Breaker (`02-guardrails-and-recovery`)

```ts
import type { DatabaseSync } from "node:sqlite";

export function checkAndRecordLoopBreaker(
  db: DatabaseSync,
  input: {
    readonly taskId: string;
    readonly projectId: string;
    readonly sourceChannel: "cli" | "discord" | "http" | "cron" | "mcp" | "recovery";
    readonly dedupFingerprint: string;
    readonly nowMs: number;
  }
): { readonly allowed: boolean; readonly trippedScope: "task" | "fingerprint" | "global" | null } {
  const windows = [
    { key: `task:${input.taskId}`, scope: "task" as const, durationMs: 600_000, limit: 5 },
    { key: `fp:${input.sourceChannel}:${input.dedupFingerprint}:${input.projectId}`, scope: "fingerprint" as const, durationMs: 900_000, limit: 5 },
    { key: "global:daemon", scope: "global" as const, durationMs: 60_000, limit: 20 }
  ];

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const w of windows) {
      const existing = db.prepare(
        "SELECT window_start_ms, wake_count FROM loop_breaker_windows WHERE window_key = ?"
      ).get(w.key) as { window_start_ms: number; wake_count: number } | undefined;

      const expired = !existing || input.nowMs - existing.window_start_ms >= w.durationMs;
      const nextCount = expired ? 1 : existing.wake_count + 1;
      const windowStart = expired ? input.nowMs : existing.window_start_ms;
      const tripped = nextCount > w.limit;

      db.prepare(
        "INSERT INTO loop_breaker_windows (window_key, scope_type, source_channel, dedup_fingerprint, project_id, task_id, window_start_ms, window_duration_ms, wake_count, tripped_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(window_key) DO UPDATE SET " +
        "window_start_ms = excluded.window_start_ms, wake_count = excluded.wake_count, " +
        "tripped_at = excluded.tripped_at, updated_at = excluded.updated_at"
      ).run(
        w.key,
        w.scope,
        w.scope === "fingerprint" ? input.sourceChannel : null,
        w.scope === "fingerprint" ? input.dedupFingerprint : null,
        w.scope === "global" ? null : input.projectId,
        w.scope === "task" ? input.taskId : null,
        windowStart,
        w.durationMs,
        nextCount,
        tripped ? input.nowMs : null,
        input.nowMs
      );

      if (tripped) {
        if (w.scope === "task" || w.scope === "fingerprint") {
          db.prepare(
            "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = ?, updated_at = ? WHERE task_id = ?"
          ).run(`LOOP_BREAKER_${w.scope.toUpperCase()}`, input.nowMs, input.taskId);
        }
        db.exec("COMMIT");
        return { allowed: false, trippedScope: w.scope };
      }
    }

    db.exec("COMMIT");
    return { allowed: true, trippedScope: null };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function reserveBudgetTokens(
  db: DatabaseSync,
  tier: "fast" | "medium" | "heavy",
  reqReserved: number,
  limits: { readonly tierLimit: number; readonly globalLimit: number },
  nowMs: number
): { readonly hourEpoch: number; readonly reservedTokens: number } {
  const hourEpoch = Math.floor(nowMs / 3_600_000);
  const targets = [
    { bucketId: `${tier}:${hourEpoch}`, tierName: tier, limit: limits.tierLimit },
    { bucketId: `global:${hourEpoch}`, tierName: "global", limit: limits.globalLimit }
  ] as const;

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const target of targets) {
      db.prepare(
        "INSERT INTO budget_buckets (bucket_id, tier, hour_epoch, reserved_tokens, actual_tokens, token_limit, request_count, updated_at) " +
        "VALUES (?, ?, ?, 0, 0, ?, 0, ?) ON CONFLICT(bucket_id) DO NOTHING"
      ).run(target.bucketId, target.tierName, hourEpoch, target.limit, nowMs);

      const row = db.prepare(
        "SELECT reserved_tokens, actual_tokens, token_limit FROM budget_buckets WHERE bucket_id = ?"
      ).get(target.bucketId) as { reserved_tokens: number; actual_tokens: number; token_limit: number };

      if (row.reserved_tokens + row.actual_tokens + reqReserved > row.token_limit) {
        throw new Error(`BudgetExceededError: ${target.bucketId} cap ${row.token_limit} exceeded`);
      }
    }

    for (const target of targets) {
      db.prepare(
        "UPDATE budget_buckets SET reserved_tokens = reserved_tokens + ?, request_count = request_count + 1, updated_at = ? WHERE bucket_id = ?"
      ).run(reqReserved, nowMs, target.bucketId);
    }

    db.exec("COMMIT");
    return { hourEpoch, reservedTokens: reqReserved };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function reconcileBudgetTokens(
  db: DatabaseSync,
  tier: "fast" | "medium" | "heavy",
  hourEpoch: number,
  reservedTokens: number,
  actualTokens: number | null,
  nowMs: number
): void {
  const finalCharge = actualTokens === null ? reservedTokens : Math.max(0, actualTokens);
  const bucketIds = [`${tier}:${hourEpoch}`, `global:${hourEpoch}`];

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const bucketId of bucketIds) {
      db.prepare(
        "UPDATE budget_buckets " +
        "SET reserved_tokens = MAX(0, reserved_tokens - ?), actual_tokens = actual_tokens + ?, updated_at = ? " +
        "WHERE bucket_id = ?"
      ).run(reservedTokens, finalCharge, nowMs, bucketId);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```

---

## 7. Quota Pool Rotation & Single-Slot `LIMIT 1` `SLEEPING_QUOTA` Wakeup

Account selection runs inside `BEGIN IMMEDIATE` and explicitly transitions an expired `COOLDOWN` account back to `READY` while stamping `last_used_at`. When all accounts are exhausted, tasks transition to `SLEEPING_QUOTA`, at most one coalesced `INFO` notice is emitted per episode via `daemon_meta`, and cooldown timer expiry wakes strictly `1` task (`LIMIT 1`).

```ts
import type { DatabaseSync } from "node:sqlite";

const OPAQUE_BACKOFF_STEPS_MS = [300_000, 900_000, 3_600_000, 14_400_000] as const;

export type SelectedAccount = {
  readonly account_id: string;
  readonly label: string;
  readonly profile_ref: string;
};

export function selectReadyAccount(db: DatabaseSync, nowMs: number): SelectedAccount | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    const candidate = db.prepare(
      "SELECT account_id, label, profile_ref FROM accounts " +
      "WHERE status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?) " +
      "ORDER BY priority ASC, last_used_at ASC LIMIT 1"
    ).get(nowMs) as SelectedAccount | undefined;

    if (!candidate) {
      db.exec("COMMIT");
      return null;
    }

    db.prepare(
      "UPDATE accounts SET status = 'READY', last_used_at = ?, updated_at = ? WHERE account_id = ?"
    ).run(nowMs, nowMs, candidate.account_id);

    db.exec("COMMIT");
    return candidate;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function recordQuotaExhaustion(
  db: DatabaseSync,
  input: {
    readonly accountId: string;
    readonly execId: string;
    readonly taskId: string;
    readonly retryAfterMs: number | null;
    readonly opaqueError: boolean;
    readonly errorCode: string;
    readonly vpsNowMs: number;
  }
): { readonly cooldownUntil: number; readonly taskEnteredSleep: boolean; readonly emitCoalescedInfo: boolean } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const acct = db.prepare(
      "SELECT consecutive_opaque_errors FROM accounts WHERE account_id = ?"
    ).get(input.accountId) as { consecutive_opaque_errors: number } | undefined;
    const prevOpaque = acct ? acct.consecutive_opaque_errors : 0;

    let effectiveRetryMs = input.retryAfterMs;
    let nextOpaqueCount = 0;
    if (effectiveRetryMs === null || input.opaqueError) {
      const idx = Math.min(prevOpaque, OPAQUE_BACKOFF_STEPS_MS.length - 1);
      effectiveRetryMs = OPAQUE_BACKOFF_STEPS_MS[idx]!;
      nextOpaqueCount = prevOpaque + 1;
    }

    const cooldownUntil = input.vpsNowMs + effectiveRetryMs + 5000;
    db.prepare(
      "UPDATE accounts SET status = 'COOLDOWN', cooldown_until = ?, consecutive_opaque_errors = ?, last_error_code = ?, updated_at = ? " +
      "WHERE account_id = ?"
    ).run(cooldownUntil, nextOpaqueCount, input.errorCode, input.vpsNowMs, input.accountId);

    db.prepare(
      "UPDATE executions SET status = 'QUOTA_EXHAUSTED', error_code = ?, finished_at = ? WHERE exec_id = ?"
    ).run(input.errorCode, input.vpsNowMs, input.execId);

    const readyCheck = db.prepare(
      "SELECT account_id FROM accounts WHERE status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?) LIMIT 1"
    ).get(input.vpsNowMs) as { account_id: string } | undefined;

    let taskEnteredSleep = false;
    let emitCoalescedInfo = false;

    if (!readyCheck) {
      db.prepare(
        "UPDATE tasks SET status = 'SLEEPING_QUOTA', status_reason = 'ALL_ACCOUNTS_IN_COOLDOWN', updated_at = ? WHERE task_id = ?"
      ).run(input.vpsNowMs, input.taskId);
      taskEnteredSleep = true;

      const meta = db.prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = 'quota_sleep_alert_active'").get() as
        | { meta_value: string }
        | undefined;
      if (!meta || meta.meta_value !== "1") {
        db.prepare(
          "INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES ('quota_sleep_alert_active', '1', ?) " +
          "ON CONFLICT(meta_key) DO UPDATE SET meta_value = '1', updated_at = excluded.updated_at"
        ).run(input.vpsNowMs);
        emitCoalescedInfo = true;
      }
    } else {
      db.prepare(
        "UPDATE tasks SET status = 'QUEUED', status_reason = 'QUOTA_ROTATE_NEXT_ACCOUNT', updated_at = ? WHERE task_id = ?"
      ).run(input.vpsNowMs, input.taskId);
    }

    db.exec("COMMIT");
    return { cooldownUntil, taskEnteredSleep, emitCoalescedInfo };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function wakeSingleSleepingTask(db: DatabaseSync, vpsNowMs: number): string | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    const ready = db.prepare(
      "SELECT account_id FROM accounts WHERE status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?) LIMIT 1"
    ).get(vpsNowMs) as { account_id: string } | undefined;
    if (!ready) {
      db.exec("COMMIT");
      return null;
    }

    const sleeping = db.prepare(
      "SELECT task_id FROM tasks WHERE status = 'SLEEPING_QUOTA' ORDER BY priority ASC, created_at ASC LIMIT 1"
    ).get() as { task_id: string } | undefined;
    if (!sleeping) {
      db.exec("COMMIT");
      return null;
    }

    db.prepare(
      "UPDATE tasks SET status = 'QUEUED', status_reason = 'QUOTA_SINGLE_SLOT_WAKEUP', updated_at = ? WHERE task_id = ?"
    ).run(vpsNowMs, sleeping.task_id);
    db.prepare(
      "INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES ('quota_sleep_alert_active', '0', ?) " +
      "ON CONFLICT(meta_key) DO UPDATE SET meta_value = '0', updated_at = excluded.updated_at"
    ).run(vpsNowMs);

    db.exec("COMMIT");
    return sleeping.task_id;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
```
