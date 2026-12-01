# Blueprint 04b — Streaming 512-Byte Evidence Store & Atomic `/memory` FTS5 Indexer

> **Provenance:** Split from legacy `Blueprint 04` (§3, §4) into frozen `v1.0.0` baseline ([`./README.md`](./README.md)). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/01-runtime-and-storage.md`](../../roadmap/v1.0.0/01-runtime-and-storage.md), [`../../roadmap/v1.0.0/03-governance-and-memory.md`](../../roadmap/v1.0.0/03-governance-and-memory.md), and [`./01-database-schema.md`](./01-database-schema.md).

---

## 1. Streaming 512-Byte Offset-0 Evidence Writer & Reaper (`01/evidence-store.ts`)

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
const EXEC_ID_RE = new RegExp("^[A-Za-z0-9._-]+$");

export type EvidenceWriterState = {
  readonly fd: number;
  readonly filePath: string;
  bodyOffset: number;
  bodyBytesWritten: number;
  maxBodyBytes: number;
  truncated: boolean;
  closed: boolean;
};

export function writeAllSync(fd: number, buf: Buffer, pos: number): void {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written, pos + written);
  }
}

export function fsyncDirSafe(dirPath: string): void {
  if (process.platform === "win32") return; // Windows directories do not support POSIX fsync(dirFd)
  const dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(dirFd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EINVAL") throw err;
  } finally {
    fs.closeSync(dirFd);
  }
}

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
  command: string,
  opts: { readonly maxEvidenceBytes?: number; readonly activePaths?: ReadonlySet<string> } = {}
): EvidenceWriterState {
  if (!EXEC_ID_RE.test(execId) || command.trim().length === 0) {
    throw new Error(`ValidationError: invalid execId or empty command`);
  }
  const realDir = fs.realpathSync(evidenceDir);
  const stats = fs.statfsSync(realDir);
  const freePercent = (Number(stats.bavail) / Math.max(1, Number(stats.blocks))) * 100;
  if (freePercent < 10) {
    reapEvidenceStore(realDir, Date.now(), true, opts.activePaths);
    const afterStats = fs.statfsSync(realDir);
    const afterPercent = (Number(afterStats.bavail) / Math.max(1, Number(afterStats.blocks))) * 100;
    if (afterPercent < 10) {
      throw new Error(`DiskSpaceError: free space ${afterPercent.toFixed(2)}% below 10% threshold`);
    }
  }

  const filePath = path.resolve(realDir, `${execId}.log`);
  if (!filePath.startsWith(realDir + path.sep)) {
    throw new Error(`PathTraversalError: "${filePath}" escapes ${realDir}`);
  }
  const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags, 0o640);
  try {
    writeAllSync(fd, buildInitialHeader512(startedIsoUtc, command), 0);
    fsyncDirSafe(realDir);
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }

  const maxBodyBytes = Math.max(1024, (opts.maxEvidenceBytes ?? MAX_EVIDENCE_BYTES) - HEADER_BYTES - TRUNCATION_MARKER_BYTES);
  return { fd, filePath, bodyOffset: HEADER_BYTES, bodyBytesWritten: 0, maxBodyBytes, truncated: false, closed: false };
}

export function writeEvidenceChunk(state: EvidenceWriterState, chunk: Buffer): boolean {
  if (state.closed || state.truncated || chunk.length === 0) {
    return !state.truncated;
  }
  const remaining = state.maxBodyBytes - state.bodyBytesWritten;
  if (remaining <= 0) {
    const markerBuf = Buffer.from(TRUNCATION_MARKER, "utf8");
    writeAllSync(state.fd, markerBuf, state.bodyOffset);
    state.bodyOffset += markerBuf.length;
    state.truncated = true;
    return false;
  }
  let writeLen = Math.min(chunk.length, remaining);
  if (chunk.length > remaining) {
    while (writeLen > 0 && (chunk[writeLen]! & 0xc0) === 0x80) writeLen--;
  }
  if (writeLen > 0) {
    writeAllSync(state.fd, chunk.subarray(0, writeLen), state.bodyOffset);
    state.bodyOffset += writeLen;
    state.bodyBytesWritten += writeLen;
  }
  if (chunk.length > remaining) {
    const markerBuf = Buffer.from(TRUNCATION_MARKER, "utf8");
    writeAllSync(state.fd, markerBuf, state.bodyOffset);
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
  const safeCode = Number.isInteger(exitCode) ? String(exitCode).slice(0, 12) : "1";
  const patchBuf = Buffer.alloc(PATCH_BYTES, 0x20);
  const line1 = `exit_code: ${safeCode.padEnd(12, " ")}\n`;
  const line2 = `timestamp: ${finishedIsoUtc.slice(0, 28).padEnd(28, " ")}\n`;
  patchBuf.write(line1, 0, "ascii");
  patchBuf.write(line2, 24, "ascii");
  try {
    writeAllSync(state.fd, patchBuf, 0);
    fs.fsyncSync(state.fd);
  } finally {
    fs.closeSync(state.fd);
    state.closed = true;
  }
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
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < HEADER_BYTES) {
      throw new Error(`EvidenceError: invalid file or size ${stat.size} < 512 bytes`);
    }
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

export function reapEvidenceStore(
  evidenceDir: string,
  nowMs: number,
  emergencyReclaim = false,
  activePaths: ReadonlySet<string> = new Set(),
  limits: { readonly ttlMs?: number; readonly diskCapBytes?: number; readonly minFreePct?: number } = {}
): number {
  const ttlMs = limits.ttlMs ?? EVIDENCE_TTL_MS;
  const diskCapBytes = limits.diskCapBytes ?? EVIDENCE_DISK_CAP_BYTES;
  const minFreeRatio = (limits.minFreePct ?? 10) / 100;
  const entries = fs.readdirSync(evidenceDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".log"))
    .flatMap((d) => {
      const fullPath = path.join(evidenceDir, d.name);
      if (activePaths.has(fullPath)) return [];
      try {
        const st = fs.statSync(fullPath);
        return [{ fullPath, size: st.size, mtimeMs: st.mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs);

  let totalBytes = entries.reduce((acc, item) => acc + item.size, 0);
  let removed = 0;

  for (const item of entries) {
    const expired = nowMs - item.mtimeMs > ttlMs;
    const overCap = totalBytes > diskCapBytes;
    const stFs = emergencyReclaim ? fs.statfsSync(evidenceDir) : null;
    const freeLow = stFs !== null && Number(stFs.bavail) / Math.max(1, Number(stFs.blocks)) < minFreeRatio;
    if (expired || overCap || freeLow) {
      try {
        fs.unlinkSync(item.fullPath);
        totalBytes -= item.size;
        removed++;
      } catch {
        // Ignore ENOENT on concurrent unlink
      }
    }
  }
  return removed;
}
```

---

## 2. Crash-Safe `/memory` Writer & Micro-Batch FTS5 Indexer (`03/memory-store.ts`)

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
  readonly tainted?: boolean;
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
  serializedMarkdown: string,
  exclusive = false
): { readonly contentHash: string; readonly byteSize: number } {
  const realRoot = fs.realpathSync(memoryRoot);
  const cleanRel = entry.relPath.replace(/^\/+/, "").replace(/^memory\//, "");
  const canonicalRelPath = `/memory/${cleanRel}`;
  const absTarget = path.resolve(realRoot, cleanRel);
  if (!absTarget.startsWith(realRoot + path.sep)) {
    throw new Error(`PathTraversalError: "${entry.relPath}" escapes ${realRoot}`);
  }
  fs.mkdirSync(path.dirname(absTarget), { recursive: true });
  const tmpPath = `${absTarget}.tmp.${crypto.randomUUID()}`;
  const rawBuf = Buffer.from(serializedMarkdown, "utf8");
  const contentHash = crypto.createHash("sha256").update(rawBuf).digest("hex");

  const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC, 0o640);
  try {
    writeAllSync(fd, rawBuf, 0);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);
  if (exclusive) {
    // True O_EXCL publish without TOCTOU overwrite: linkSync fails atomically with EEXIST.
    try {
      fs.linkSync(tmpPath, absTarget);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`ConflictError: memory log "${canonicalRelPath}" already exists`);
      }
      throw err;
    }
    fs.unlinkSync(tmpPath);
  } else {
    fs.renameSync(tmpPath, absTarget);
  }
  fsyncDirSafe(path.dirname(absTarget));

  upsertMemoryBatch(db, [{ ...entry, relPath: canonicalRelPath, contentHash, byteSize: rawBuf.length }]);
  return { contentHash, byteSize: rawBuf.length };
}

export function upsertMemoryBatch(
  db: DatabaseSync,
  items: ReadonlyArray<MemoryIndexEntry & { readonly contentHash: string; readonly byteSize: number }>
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const findRowid = db.prepare("SELECT fts_rowid FROM memory_files WHERE path = ?");
    const deleteDuplicateFileId = db.prepare("DELETE FROM memory_files WHERE file_id = ? AND path != ?");
    const upsertMeta = db.prepare(
      "INSERT INTO memory_files (file_id, path, title, project_id, source, tainted, tags_json, evidence_path, verdict_severity, fts_indexed_hash, byte_size, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(path) DO UPDATE SET " +
      "file_id = excluded.file_id, title = excluded.title, project_id = excluded.project_id, source = excluded.source, " +
      "tainted = MAX(memory_files.tainted, excluded.tainted), tags_json = excluded.tags_json, evidence_path = excluded.evidence_path, " +
      "verdict_severity = excluded.verdict_severity, fts_indexed_hash = excluded.fts_indexed_hash, " +
      "byte_size = excluded.byte_size, updated_at = excluded.updated_at"
    );
    const delFts = db.prepare("DELETE FROM memory_fts WHERE rowid = ?");
    const insFts = db.prepare("INSERT INTO memory_fts (rowid, path, title, tags, body) VALUES (?, ?, ?, ?, ?)");

    for (const item of items) {
      const taintedFlag = item.source === "mcp_external" || item.relPath.startsWith("/memory/external/") || item.tainted ? 1 : 0;
      const stale = db.prepare("SELECT fts_rowid FROM memory_files WHERE file_id = ? AND path != ?").get(item.fileId, item.relPath) as { fts_rowid: number } | undefined;
      if (stale) {
        delFts.run(stale.fts_rowid);
        deleteDuplicateFileId.run(item.fileId, item.relPath);
      }
      upsertMeta.run(
        item.fileId, item.relPath, item.title, item.projectId, item.source, taintedFlag,
        JSON.stringify(item.tags), item.evidencePath, item.verdictSeverity, item.contentHash,
        item.byteSize, item.nowMs, item.nowMs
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

export function deleteMissingMemoryBatch(db: DatabaseSync, missingPaths: readonly string[]): number {
  if (missingPaths.length === 0) return 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const findRow = db.prepare("SELECT fts_rowid FROM memory_files WHERE path = ?");
    const delFts = db.prepare("DELETE FROM memory_fts WHERE rowid = ?");
    const delMeta = db.prepare("DELETE FROM memory_files WHERE fts_rowid = ?");
    let deleted = 0;
    for (const relPath of missingPaths) {
      const row = findRow.get(relPath) as { fts_rowid: number } | undefined;
      if (row) {
        delFts.run(row.fts_rowid);
        delMeta.run(row.fts_rowid);
        deleted++;
      }
    }
    db.exec("COMMIT");
    return deleted;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export async function reconcileMemoryMicroBatches(
  db: DatabaseSync,
  dirtyPaths: Iterable<string>,
  loadEntry: (filePath: string) => (MemoryIndexEntry & { readonly contentHash: string; readonly byteSize: number }) | null
): Promise<number> {
  let batch: Array<MemoryIndexEntry & { readonly contentHash: string; readonly byteSize: number }> = [];
  let batchBytes = 0;
  let totalIndexed = 0;

  for (const filePath of dirtyPaths) {
    const item = loadEntry(filePath);
    if (!item) continue;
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
