import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import {
  ConflictError,
  PathTraversalError,
  SystemClock,
  ValidationError,
  generateUuidV7,
  type Clock,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import { fsyncDirSafe } from "../01-runtime-and-storage/index.ts";
import {
  MemoryFrontmatterSchema,
  isEvidencePathUnderDir,
  isValidEvidencePathFormat,
  parseMarkdownWithFrontmatter,
  serializeMarkdownWithFrontmatter,
  type MemoryFrontmatter
} from "./frontmatter-schemas.ts";

export const FTS_BATCH_MAX_FILES = 25;
export const FTS_BATCH_MAX_BYTES = 524_288;
export const APPEND_LOGS_MAX_BYTES = 16_384;

const LOG_ID_PATTERN = new RegExp("^[a-z0-9][a-z0-9_-]{2,63}$");
const TOPIC_PATTERN = new RegExp("^[a-z0-9_-]{1,54}$");
const PROJECT_ID_PATTERN = new RegExp("^[a-z0-9_-]{1,54}$");
const SINGLE_LINE_TITLE_PATTERN = new RegExp("^[^\\r\\n]{1,120}$");
const MEMORY_TAG_PATTERN = new RegExp("^(project|topic|severity):[a-z0-9_-]{1,54}$");
const DEFAULT_EVIDENCE_DIR = "/var/lib/narin/evidence";
const MARKDOWN_HEADING_RE = /^#{1,6}\s+(.+)$/m;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

export const AppendLogsInputSchema = z.object({
  id: z.string().regex(LOG_ID_PATTERN).optional().describe("Optional deterministic log identifier"),
  project_id: z.string().regex(PROJECT_ID_PATTERN).describe("Project scope identifier or global"),
  topic: z.string().regex(TOPIC_PATTERN).describe("Topic slug for topic:<slug> tag"),
  severity: z.enum(["info", "warn", "error", "critical"]).describe("Log severity for severity:<level> tag"),
  title: z.string().regex(SINGLE_LINE_TITLE_PATTERN).describe("Concise single-line log title"),
  body: z.string().min(1).max(15360).describe("Markdown body; total file serialization must not exceed 16384 bytes"),
  evidence_path: z
    .string()
    .refine(isValidEvidencePathFormat, "Invalid evidence_path: must be an absolute .log path without traversal")
    .optional()
    .describe("Optional evidence log pointer under configured evidenceDir"),
  extra_tags: z.array(z.string().regex(MEMORY_TAG_PATTERN)).max(8).optional().describe("Optional additional structured tags")
}).meta({ id: "AppendLogsInput", title: "append_logs Input" });

export type AppendLogsInput = z.input<typeof AppendLogsInputSchema>;

export type AppendExternalLogResult = {
  readonly id: string;
  readonly path: string;
  readonly fts_indexed_hash: string;
  readonly bytes_written: number;
};

export type WriteMemoryFileInput = {
  readonly relPath: string;
  readonly frontmatter: MemoryFrontmatter;
  readonly body: string;
  readonly title?: string;
  readonly tainted?: boolean;
  readonly verdictSeverity?: "NONE" | "WARN_DEGRADED" | null;
};

export type WriteMemoryFileResult = {
  readonly fileId: string;
  readonly path: string;
  readonly contentHash: string;
  readonly byteSize: number;
  readonly tainted: boolean;
};

export type ReconcileMemoryResult = {
  readonly scanned: number;
  readonly indexed: number;
  readonly deleted: number;
  readonly skippedInvalid: number;
  readonly batches: number;
};

export type MemoryStoreOptions = {
  readonly memoryRoot: string;
  readonly evidenceDir?: string;
  readonly session: DbSession;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

export interface MemoryStore {
  readonly memoryRoot: string;
  writeMemoryFile(input: WriteMemoryFileInput): WriteMemoryFileResult;
  appendExternalLog(input: unknown): AppendExternalLogResult;
  reconcileStartupMicroBatches(): Promise<ReconcileMemoryResult>;
}

type MemoryIndexBatchItem = {
  readonly fileId: string;
  readonly relPath: string;
  readonly title: string;
  readonly projectId: string;
  readonly source: "council" | "local_script" | "mcp_external" | "human";
  readonly tainted: boolean;
  readonly tags: readonly string[];
  readonly body: string;
  readonly evidencePath: string | null;
  readonly verdictSeverity: "NONE" | "WARN_DEGRADED" | null;
  readonly contentHash: string;
  readonly byteSize: number;
  readonly nowMs: number;
};

function writeAllSync(fd: number, buf: Buffer, pos: number): void {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written, pos + written);
  }
}

function yieldImmediate(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function isContainedInRoot(candidateReal: string, realRoot: string): boolean {
  return candidateReal === realRoot || candidateReal.startsWith(realRoot + path.sep);
}

function isStrictChildOfRoot(candidateAbs: string, realRoot: string): boolean {
  return candidateAbs.startsWith(realRoot + path.sep);
}

function extractTitleFromBody(body: string, fallbackId: string): string {
  const match = body.match(MARKDOWN_HEADING_RE);
  if (match && match[1]) {
    const trimmed = match[1].trim();
    if (trimmed.length > 0) {
      return trimmed.slice(0, 200);
    }
  }
  return fallbackId;
}

function normalizeAndValidateRelPath(rawRelPath: string): {
  readonly cleanRelPosix: string;
  readonly canonicalRelPath: string;
  readonly segments: readonly string[];
} {
  if (rawRelPath.includes("\0") || WINDOWS_DRIVE_PREFIX_RE.test(rawRelPath)) {
    throw new PathTraversalError(`Invalid memory path: "${rawRelPath}"`);
  }

  const slashNormalized = rawRelPath.replaceAll("\\", "/");
  const strippedLeading = slashNormalized.replace(/^\/+/, "");
  const cleanRelPosix = strippedLeading.startsWith("memory/")
    ? strippedLeading.slice("memory/".length)
    : strippedLeading;

  if (cleanRelPosix.length === 0) {
    throw new PathTraversalError(`Empty memory relative path: "${rawRelPath}"`);
  }

  const segments = cleanRelPosix.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.includes(".tmp.") ||
      segment.toLowerCase() === ".git"
    ) {
      throw new PathTraversalError(`Path traversal or forbidden segment in memory path: "${rawRelPath}"`);
    }
  }

  const fileName = segments[segments.length - 1] ?? "";
  if (!fileName.endsWith(".md")) {
    throw new ValidationError(`Memory files must use .md extension: "${rawRelPath}"`);
  }

  return {
    cleanRelPosix,
    canonicalRelPath: `/memory/${cleanRelPosix}`,
    segments
  };
}

function verifyExistingAncestorsNoSymlinkEscape(absTarget: string, realRoot: string): void {
  if (fs.existsSync(absTarget)) {
    const lstat = fs.lstatSync(absTarget);
    if (lstat.isSymbolicLink()) {
      throw new PathTraversalError(`Symlink memory target is not allowed: "${absTarget}"`);
    }
  }

  let cursor = path.dirname(absTarget);
  while (cursor !== realRoot && isStrictChildOfRoot(cursor, realRoot)) {
    if (fs.existsSync(cursor)) {
      const lstat = fs.lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        throw new PathTraversalError(`Symlink ancestor in memory path is not allowed: "${cursor}"`);
      }
      const realCursor = fs.realpathSync(cursor);
      if (!isContainedInRoot(realCursor, realRoot)) {
        throw new PathTraversalError(`Memory directory escapes root: "${cursor}"`);
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
}

function resolveMemoryTarget(memoryRoot: string, rawRelPath: string): {
  readonly realRoot: string;
  readonly absTarget: string;
  readonly canonicalRelPath: string;
} {
  fs.mkdirSync(memoryRoot, { recursive: true });
  const realRoot = fs.realpathSync(memoryRoot);
  const { cleanRelPosix, canonicalRelPath } = normalizeAndValidateRelPath(rawRelPath);
  const absTarget = path.resolve(realRoot, cleanRelPosix);
  if (!isStrictChildOfRoot(absTarget, realRoot)) {
    throw new PathTraversalError(`Memory path escapes root: "${rawRelPath}"`);
  }
  verifyExistingAncestorsNoSymlinkEscape(absTarget, realRoot);
  return { realRoot, absTarget, canonicalRelPath };
}

function buildFrontmatterRecord(fm: MemoryFrontmatter, tainted?: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: fm.id,
    timestamp: fm.timestamp,
    tags: [...fm.tags],
    source: fm.source,
    project_id: fm.project_id
  };
  if (fm.evidence_path !== undefined) {
    out.evidence_path = fm.evidence_path;
  }
  if (tainted === true || fm.tainted === true) {
    out.tainted = true;
  }
  return out;
}

function writeTempFileAndFsync(absTarget: string, rawBuf: Buffer): string {
  fs.mkdirSync(path.dirname(absTarget), { recursive: true });
  const tmpPath = `${absTarget}.tmp.${crypto.randomUUID()}`;
  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC,
    0o640
  );
  try {
    writeAllSync(fd, rawBuf, 0);
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error on cleanup
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore unlink error on cleanup
    }
    throw err;
  }
  fs.closeSync(fd);
  return tmpPath;
}

function publishFileExclusive(
  tmpPath: string,
  absTarget: string,
  rawBuf: Buffer,
  canonicalRelPath: string
): void {
  try {
    fs.linkSync(tmpPath, absTarget);
    fs.unlinkSync(tmpPath);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    if (code === "EEXIST") {
      throw new ConflictError(`Memory log "${canonicalRelPath}" already exists`, { cause: err });
    }
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") {
      throw err;
    }
  }

  // Fallback for filesystems/sandboxes (e.g. win32) that forbid hardlinks while preserving O_EXCL atomicity.
  let exclFd: number;
  try {
    exclFd = fs.openSync(
      absTarget,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o640
    );
  } catch (openErr) {
    if ((openErr as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ConflictError(`Memory log "${canonicalRelPath}" already exists`, { cause: openErr });
    }
    throw openErr;
  }

  try {
    writeAllSync(exclFd, rawBuf, 0);
    fs.fsyncSync(exclFd);
  } catch (writeErr) {
    try {
      fs.closeSync(exclFd);
    } catch {
      // Ignore close failure
    }
    try {
      fs.unlinkSync(absTarget);
    } catch {
      // Ignore cleanup failure
    }
    throw writeErr;
  }
  fs.closeSync(exclFd);
}

function upsertMemoryBatch(session: DbSession, items: readonly MemoryIndexBatchItem[]): void {
  if (items.length === 0) {
    return;
  }

  session.withWriteTx((tx) => {
    const findRowid = tx.prepare("SELECT fts_rowid FROM memory_files WHERE path = ?");
    const findStaleByFileId = tx.prepare(
      "SELECT fts_rowid, path, source, tainted FROM memory_files WHERE file_id = ? AND path != ?"
    );
    const deleteDuplicateFileId = tx.prepare("DELETE FROM memory_files WHERE file_id = ? AND path != ?");
    const upsertMeta = tx.prepare(
      "INSERT INTO memory_files (file_id, path, title, project_id, source, tainted, tags_json, evidence_path, verdict_severity, fts_indexed_hash, byte_size, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(path) DO UPDATE SET " +
        "file_id = excluded.file_id, " +
        "title = excluded.title, " +
        "project_id = excluded.project_id, " +
        "source = excluded.source, " +
        "tainted = MAX(memory_files.tainted, excluded.tainted), " +
        "tags_json = excluded.tags_json, " +
        "evidence_path = excluded.evidence_path, " +
        "verdict_severity = excluded.verdict_severity, " +
        "fts_indexed_hash = excluded.fts_indexed_hash, " +
        "byte_size = excluded.byte_size, " +
        "updated_at = excluded.updated_at"
    );
    const delFts = tx.prepare("DELETE FROM memory_fts WHERE rowid = ?");
    const insFts = tx.prepare("INSERT INTO memory_fts (rowid, path, title, tags, body) VALUES (?, ?, ?, ?, ?)");

    for (const item of items) {
      const isIncomingExternal =
        item.source === "mcp_external" || item.relPath.startsWith("/memory/external/");
      let taintedFlag = isIncomingExternal || item.tainted ? 1 : 0;

      const stale = findStaleByFileId.get(item.fileId, item.relPath) as
        | { readonly fts_rowid: number; readonly path: string; readonly source: string; readonly tainted: number }
        | undefined;
      if (stale) {
        const isStaleExternal =
          stale.source === "mcp_external" || stale.path.startsWith("/memory/external/");
        if (isIncomingExternal && !isStaleExternal) {
          throw new ConflictError(
            `External memory entry "${item.relPath}" conflicts with existing file_id "${item.fileId}"`
          );
        }
        if (isIncomingExternal === isStaleExternal && Number(stale.tainted) === 1) {
          taintedFlag = 1;
        }
        delFts.run(Number(stale.fts_rowid));
        deleteDuplicateFileId.run(item.fileId, item.relPath);
      }

      upsertMeta.run(
        item.fileId,
        item.relPath,
        item.title,
        item.projectId,
        item.source,
        taintedFlag,
        JSON.stringify(item.tags),
        item.evidencePath,
        item.verdictSeverity,
        item.contentHash,
        item.byteSize,
        item.nowMs,
        item.nowMs
      );

      const row = findRowid.get(item.relPath) as { readonly fts_rowid: number };
      const ftsRowid = Number(row.fts_rowid);
      delFts.run(ftsRowid);
      insFts.run(ftsRowid, item.relPath, item.title, item.tags.join(" "), item.body);
    }
  });
}

/**
 * Deletes missing memory_files and memory_fts rows inside a single write transaction.
 */
export function deleteMissingMemoryBatch(session: DbSession, missingPaths: readonly string[]): number {
  if (missingPaths.length === 0) {
    return 0;
  }

  return session.withWriteTx((tx) => {
    const findRow = tx.prepare("SELECT fts_rowid FROM memory_files WHERE path = ?");
    const delFts = tx.prepare("DELETE FROM memory_fts WHERE rowid = ?");
    const delMeta = tx.prepare("DELETE FROM memory_files WHERE fts_rowid = ?");
    let deleted = 0;

    for (const relPath of missingPaths) {
      const row = findRow.get(relPath) as { readonly fts_rowid: number } | undefined;
      if (row) {
        const ftsRowid = Number(row.fts_rowid);
        delFts.run(ftsRowid);
        delMeta.run(ftsRowid);
        deleted += 1;
      }
    }

    return deleted;
  });
}

function* walkMemoryMarkdownFiles(
  realRoot: string,
  logger?: Logger
): Generator<{ readonly absPath: string; readonly relPath: string }> {
  const stack: Array<{ readonly dirAbs: string; readonly dirRelPosix: string }> = [
    { dirAbs: realRoot, dirRelPosix: "" }
  ];
  const visitedRealDirs = new Set<string>([realRoot]);

  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs
      .readdirSync(current.dirAbs, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    const subDirs: Array<{ readonly dirAbs: string; readonly dirRelPosix: string }> = [];

    for (const entry of entries) {
      if (entry.name.includes(".tmp.") || entry.name === ".git") {
        continue;
      }

      const entryAbs = path.join(current.dirAbs, entry.name);
      const entryRelPosix =
        current.dirRelPosix.length > 0 ? `${current.dirRelPosix}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = fs.realpathSync(entryAbs);
        } catch (err) {
          let linkTarget: string;
          try {
            linkTarget = fs.readlinkSync(entryAbs);
          } catch {
            throw new PathTraversalError(`Unreadable symlink inside memory root: "${entryAbs}"`, {
              cause: err
            });
          }
          const resolved = path.resolve(path.dirname(entryAbs), linkTarget);
          if (!isContainedInRoot(resolved, realRoot)) {
            throw new PathTraversalError(`Out-of-root symlink rejected in memory store: "${entryAbs}"`, {
              cause: err
            });
          }
          logger?.warn("Skipping dangling in-root symlink in memory store", { path: entryAbs });
          continue;
        }

        if (!isContainedInRoot(targetReal, realRoot)) {
          throw new PathTraversalError(`Out-of-root symlink rejected in memory store: "${entryAbs}"`);
        }

        const st = fs.statSync(targetReal);
        if (st.isDirectory()) {
          if (!visitedRealDirs.has(targetReal)) {
            visitedRealDirs.add(targetReal);
            subDirs.push({ dirAbs: entryAbs, dirRelPosix: entryRelPosix });
          }
        } else if (st.isFile() && entry.name.endsWith(".md")) {
          yield { absPath: entryAbs, relPath: `/memory/${entryRelPosix}` };
        }
        continue;
      }

      if (entry.isDirectory()) {
        const dirReal = fs.realpathSync(entryAbs);
        if (!isContainedInRoot(dirReal, realRoot)) {
          throw new PathTraversalError(`Directory escapes memory root: "${entryAbs}"`);
        }
        if (!visitedRealDirs.has(dirReal)) {
          visitedRealDirs.add(dirReal);
          subDirs.push({ dirAbs: entryAbs, dirRelPosix: entryRelPosix });
        }
        continue;
      }

      if (entry.isFile() && entry.name.endsWith(".md")) {
        yield { absPath: entryAbs, relPath: `/memory/${entryRelPosix}` };
      }
    }

    for (let i = subDirs.length - 1; i >= 0; i -= 1) {
      stack.push(subDirs[i]!);
    }
  }
}

/**
 * Creates a crash-safe /memory markdown writer and micro-batch FTS5 indexer.
 */
export function createMemoryStore(options: MemoryStoreOptions): MemoryStore {
  const { memoryRoot, evidenceDir = DEFAULT_EVIDENCE_DIR, session, clock = new SystemClock(), logger } = options;

  function assertEvidencePathAllowed(evidencePath: string | undefined): void {
    if (evidencePath !== undefined && !isEvidencePathUnderDir(evidencePath, evidenceDir)) {
      throw new ValidationError(`Invalid evidence_path "${evidencePath}": must reside directly under "${evidenceDir}"`);
    }
  }

  function writeMemoryFile(input: WriteMemoryFileInput): WriteMemoryFileResult {
    if (typeof input.relPath !== "string" || typeof input.body !== "string") {
      throw new ValidationError("writeMemoryFile requires string relPath and body");
    }
    if (
      input.verdictSeverity !== undefined &&
      input.verdictSeverity !== null &&
      input.verdictSeverity !== "NONE" &&
      input.verdictSeverity !== "WARN_DEGRADED"
    ) {
      throw new ValidationError(`Invalid verdictSeverity: ${String(input.verdictSeverity)}`);
    }

    const fmResult = MemoryFrontmatterSchema.safeParse(input.frontmatter);
    if (!fmResult.success) {
      throw new ValidationError(`Invalid memory frontmatter: ${fmResult.error.message}`, {
        details: { issues: fmResult.error.issues }
      });
    }
    const fm = fmResult.data;
    assertEvidencePathAllowed(fm.evidence_path);

    const { absTarget, canonicalRelPath } = resolveMemoryTarget(memoryRoot, input.relPath);
    const tainted =
      fm.source === "mcp_external" ||
      canonicalRelPath.startsWith("/memory/external/") ||
      fm.tainted === true ||
      input.tainted === true;
    const serialized = serializeMarkdownWithFrontmatter(buildFrontmatterRecord(fm, tainted), input.body);
    const rawBuf = Buffer.from(serialized, "utf8");
    const contentHash = crypto.createHash("sha256").update(rawBuf).digest("hex");

    const tmpPath = writeTempFileAndFsync(absTarget, rawBuf);
    try {
      fs.renameSync(tmpPath, absTarget);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
    fsyncDirSafe(path.dirname(absTarget));

    const nowMs = clock.nowMs();
    const title =
      input.title !== undefined && input.title.trim().length > 0
        ? input.title.trim()
        : extractTitleFromBody(input.body, fm.id);

    upsertMemoryBatch(session, [
      {
        fileId: fm.id,
        relPath: canonicalRelPath,
        title,
        projectId: fm.project_id,
        source: fm.source,
        tainted,
        tags: fm.tags,
        body: input.body,
        evidencePath: fm.evidence_path ?? null,
        verdictSeverity: input.verdictSeverity ?? null,
        contentHash,
        byteSize: rawBuf.length,
        nowMs
      }
    ]);

    return {
      fileId: fm.id,
      path: canonicalRelPath,
      contentHash,
      byteSize: rawBuf.length,
      tainted
    };
  }

  function appendExternalLog(input: unknown): AppendExternalLogResult {
    const parsed = AppendLogsInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ValidationError(`Invalid append_logs input: ${parsed.error.message}`, {
        details: { issues: parsed.error.issues }
      });
    }
    const data = parsed.data;
    const nowMs = clock.nowMs();
    const id = data.id ?? `ext-${generateUuidV7(nowMs)}`;
    const tagSet = new Set<string>([
      `project:${data.project_id}`,
      `topic:${data.topic}`,
      `severity:${data.severity}`,
      ...(data.extra_tags ?? [])
    ]);

    const frontmatterCandidate: Record<string, unknown> = {
      id,
      timestamp: clock.nowIsoUtc(),
      tags: Array.from(tagSet),
      source: "mcp_external",
      project_id: data.project_id
    };
    if (data.evidence_path !== undefined) {
      frontmatterCandidate.evidence_path = data.evidence_path;
    }

    const fmResult = MemoryFrontmatterSchema.safeParse(frontmatterCandidate);
    if (!fmResult.success) {
      throw new ValidationError(`Invalid external log frontmatter: ${fmResult.error.message}`, {
        details: { issues: fmResult.error.issues }
      });
    }
    const fm = fmResult.data;
    assertEvidencePathAllowed(fm.evidence_path);

    const markdownBody = `\n# ${data.title}\n\n${data.body}\n`;
    const serialized = serializeMarkdownWithFrontmatter(buildFrontmatterRecord(fm), markdownBody);
    const rawBuf = Buffer.from(serialized, "utf8");
    if (rawBuf.length > APPEND_LOGS_MAX_BYTES) {
      throw new ValidationError(
        `Serialized external log size ${rawBuf.length} exceeds ${APPEND_LOGS_MAX_BYTES} UTF-8 byte limit`
      );
    }

    const existingCollision = session.withReadTx((rtx) =>
      rtx.prepare("SELECT path FROM memory_files WHERE file_id = ?").get(fm.id) as
        | { readonly path?: string }
        | undefined
    );
    if (existingCollision) {
      throw new ConflictError(`External memory entry id "${fm.id}" already exists at "${existingCollision.path}"`);
    }

    const { absTarget, canonicalRelPath } = resolveMemoryTarget(memoryRoot, `/memory/external/${id}.md`);
    const contentHash = crypto.createHash("sha256").update(rawBuf).digest("hex");
    const tmpPath = writeTempFileAndFsync(absTarget, rawBuf);
    publishFileExclusive(tmpPath, absTarget, rawBuf, canonicalRelPath);
    fsyncDirSafe(path.dirname(absTarget));

    upsertMemoryBatch(session, [
      {
        fileId: fm.id,
        relPath: canonicalRelPath,
        title: data.title,
        projectId: fm.project_id,
        source: "mcp_external",
        tainted: true,
        tags: fm.tags,
        body: markdownBody,
        evidencePath: fm.evidence_path ?? null,
        verdictSeverity: null,
        contentHash,
        byteSize: rawBuf.length,
        nowMs
      }
    ]);

    return {
      id: fm.id,
      path: canonicalRelPath,
      fts_indexed_hash: contentHash,
      bytes_written: rawBuf.length
    };
  }

  async function reconcileStartupMicroBatches(): Promise<ReconcileMemoryResult> {
    fs.mkdirSync(memoryRoot, { recursive: true });
    const realRoot = fs.realpathSync(memoryRoot);

    const existingRows = session.withReadTx((tx) =>
      tx.prepare("SELECT path, fts_indexed_hash FROM memory_files").all()
    );
    const existingHashes = new Map<string, string>();
    for (const row of existingRows) {
      if (typeof row.path === "string" && typeof row.fts_indexed_hash === "string") {
        existingHashes.set(row.path, row.fts_indexed_hash);
      }
    }

    const seenPaths = new Set<string>();
    let batch: MemoryIndexBatchItem[] = [];
    let batchBytes = 0;
    let scanned = 0;
    let indexed = 0;
    let skippedInvalid = 0;
    let batches = 0;

    for (const fileEntry of walkMemoryMarkdownFiles(realRoot, logger)) {
      scanned += 1;
      seenPaths.add(fileEntry.relPath);

      let rawBuf: Buffer;
      try {
        rawBuf = fs.readFileSync(fileEntry.absPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          seenPaths.delete(fileEntry.relPath);
          continue;
        }
        throw err;
      }

      const contentHash = crypto.createHash("sha256").update(rawBuf).digest("hex");
      if (existingHashes.get(fileEntry.relPath) === contentHash) {
        continue;
      }

      let parsedDoc: { readonly frontmatter: MemoryFrontmatter; readonly body: string };
      try {
        parsedDoc = parseMarkdownWithFrontmatter(rawBuf.toString("utf8"), MemoryFrontmatterSchema);
        assertEvidencePathAllowed(parsedDoc.frontmatter.evidence_path);
      } catch (err) {
        skippedInvalid += 1;
        logger?.warn("Skipping invalid memory markdown file during startup reconciliation", {
          path: fileEntry.relPath,
          error: err instanceof Error ? err.message : String(err)
        });
        continue;
      }

      const fm = parsedDoc.frontmatter;
      const item: MemoryIndexBatchItem = {
        fileId: fm.id,
        relPath: fileEntry.relPath,
        title: extractTitleFromBody(parsedDoc.body, fm.id),
        projectId: fm.project_id,
        source: fm.source,
        tainted:
          fm.source === "mcp_external" ||
          fileEntry.relPath.startsWith("/memory/external/") ||
          fm.tainted === true,
        tags: fm.tags,
        body: parsedDoc.body,
        evidencePath: fm.evidence_path ?? null,
        verdictSeverity: null,
        contentHash,
        byteSize: rawBuf.length,
        nowMs: clock.nowMs()
      };

      const wouldExceedCount = batch.length >= FTS_BATCH_MAX_FILES;
      const wouldExceedBytes = batch.length > 0 && batchBytes + item.byteSize > FTS_BATCH_MAX_BYTES;
      if (wouldExceedCount || wouldExceedBytes) {
        upsertMemoryBatch(session, batch);
        batches += 1;
        indexed += batch.length;
        batch = [];
        batchBytes = 0;
        await yieldImmediate();
      }

      batch.push(item);
      batchBytes += item.byteSize;
    }

    if (batch.length > 0) {
      upsertMemoryBatch(session, batch);
      batches += 1;
      indexed += batch.length;
    }

    const missingPaths: string[] = [];
    for (const existingPath of existingHashes.keys()) {
      if (!seenPaths.has(existingPath)) {
        missingPaths.push(existingPath);
      }
    }

    let deleted = 0;
    for (let offset = 0; offset < missingPaths.length; offset += FTS_BATCH_MAX_FILES) {
      if (offset > 0) {
        await yieldImmediate();
      }
      const chunk = missingPaths.slice(offset, offset + FTS_BATCH_MAX_FILES);
      deleted += deleteMissingMemoryBatch(session, chunk);
    }

    return {
      scanned,
      indexed,
      deleted,
      skippedInvalid,
      batches
    };
  }

  return {
    memoryRoot,
    writeMemoryFile,
    appendExternalLog,
    reconcileStartupMicroBatches
  };
}
