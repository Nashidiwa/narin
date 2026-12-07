import fs from "node:fs";
import path from "node:path";
import {
  ConflictError,
  DiskSpaceError,
  EvidenceError,
  PathTraversalError,
  SystemClock,
  ValidationError,
  type Clock,
  type Logger
} from "../../shared/index.ts";

export const HEADER_BYTES = 512;
export const PATCH_BYTES = 64;
export const MAX_EVIDENCE_BYTES = 2_097_152; // 2 MiB
export const TRUNCATION_MARKER = "\n[TRUNCATED: MAX_EVIDENCE_BYTES 2MB EXCEEDED]\n";
export const TRUNCATION_MARKER_BYTES = 46;
export const MAX_BODY_STREAM_BYTES = MAX_EVIDENCE_BYTES - HEADER_BYTES - TRUNCATION_MARKER_BYTES; // 2_096_594
export const EVIDENCE_TTL_MS = 1_209_600_000; // 14 days
export const EVIDENCE_DISK_CAP_BYTES = 268_435_456; // 256 MiB
export const MIN_FREE_DISK_PERCENT = 10;

const EXIT_CODE_LINE_RE = /^exit_code:\s*(-?\d+)\s*$/;
const UTC_ISO_LINE_RE = /^timestamp:\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)\s*$/;
const EXEC_ID_RE = /^[A-Za-z0-9._-]+$/;
const COMMAND_MAX_UTF8_BYTES = 438; // 512 - 64 - 9 ("command: ") - 1 ("\n")

export type StatfsResult = {
  readonly bavail: number | bigint;
  readonly blocks: number | bigint;
};

export type EvidenceStoreOptions = {
  readonly evidenceDir: string;
  readonly clock?: Clock;
  readonly statfsFn?: (targetPath: string) => StatfsResult;
  readonly logger?: Logger;
};

export type OpenEvidenceWriterOptions = {
  readonly startedIsoUtc?: string;
  readonly maxEvidenceBytes?: number;
};

export type ReapEvidenceOptions = {
  readonly nowMs?: number;
  readonly emergencyReclaim?: boolean;
  readonly ttlMs?: number;
  readonly diskCapBytes?: number;
  readonly minFreePct?: number;
};

export type VerifiedEvidenceHeader = {
  readonly exitCode: number;
  readonly timestampIso: string;
  readonly command: string;
  readonly byteSize: number;
};

export interface EvidenceWriter {
  readonly execId: string;
  readonly filePath: string;
  readonly truncated: boolean;
  readonly bodyBytesWritten: number;
  write(chunk: Buffer | Uint8Array | string): boolean;
  finalize(exitCode: number, finishedIsoUtc?: string): void;
}

export interface EvidenceStore {
  readonly evidenceDir: string;
  openWriter(execId: string, command: string, opts?: OpenEvidenceWriterOptions): EvidenceWriter;
  verifyEvidenceHeader(evidencePath: string): VerifiedEvidenceHeader;
  reapExpired(opts?: ReapEvidenceOptions): number;
}

function writeAllSync(fd: number, buf: Buffer, pos: number): void {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written, pos + written);
  }
}

function readAllSync(fd: number, buf: Buffer, pos: number): number {
  let totalRead = 0;
  while (totalRead < buf.length) {
    const chunk = fs.readSync(fd, buf, totalRead, buf.length - totalRead, pos + totalRead);
    if (chunk === 0) {
      break;
    }
    totalRead += chunk;
  }
  return totalRead;
}

/**
 * Flushes directory entries on POSIX filesystems and safely no-ops on win32 or EPERM/EINVAL.
 */
export function fsyncDirSafe(dirPath: string): void {
  if (process.platform === "win32") {
    return;
  }
  const dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(dirFd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EINVAL") {
      throw err;
    }
  } finally {
    fs.closeSync(dirFd);
  }
}

/**
 * Strips CR/LF and truncates UTF-8 text to at most maxBytes without splitting multi-byte code points.
 */
export function truncateUtf8Safe(input: string, maxBytes: number): Buffer {
  const sanitized = input.replaceAll("\r", " ").replaceAll("\n", " ");
  const raw = Buffer.from(sanitized, "utf8");
  if (raw.length <= maxBytes) {
    return raw;
  }
  let end = Math.max(0, maxBytes);
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) {
    end--;
  }
  return raw.subarray(0, end);
}

function buildInitialHeader512(startedIsoUtc: string, command: string): Buffer {
  const header = Buffer.alloc(HEADER_BYTES, 0x20);
  const line1 = `exit_code: ${"PENDING".padEnd(12, " ")}\n`; // 24 bytes (0..23)
  const line2 = `timestamp: ${startedIsoUtc.slice(0, 28).padEnd(28, " ")}\n`; // 40 bytes (24..63)
  header.write(line1, 0, "ascii");
  header.write(line2, 24, "ascii");

  const cmdPrefix = Buffer.from("command: ", "ascii"); // 9 bytes (64..72)
  const cmdSlice = truncateUtf8Safe(command.trim(), COMMAND_MAX_UTF8_BYTES);
  cmdPrefix.copy(header, 64);
  cmdSlice.copy(header, 73);
  header[511] = 0x0a;
  return header;
}

function toBuffer(chunk: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (typeof chunk === "string") {
    return Buffer.from(chunk, "utf8");
  }
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

function computeFreePercent(stats: StatfsResult): number {
  const blocks = Math.max(1, Number(stats.blocks));
  return (Number(stats.bavail) / blocks) * 100;
}

/**
 * Creates a constant-memory streaming 512-byte offset-0 evidence writer, verifier, and FIFO reaper.
 */
export function createEvidenceStore(options: EvidenceStoreOptions): EvidenceStore {
  const clock = options.clock ?? new SystemClock();
  const statfsFn = options.statfsFn ?? ((targetPath: string) => fs.statfsSync(targetPath));
  const logger = options.logger;

  fs.mkdirSync(options.evidenceDir, { recursive: true });
  const canonicalRoot = fs.realpathSync(options.evidenceDir);
  const activePaths = new Set<string>();

  const reapExpired = (opts: ReapEvidenceOptions = {}): number => {
    const nowMs = opts.nowMs ?? clock.nowMs();
    const emergencyReclaim = opts.emergencyReclaim ?? false;
    const ttlMs = opts.ttlMs ?? EVIDENCE_TTL_MS;
    const diskCapBytes = opts.diskCapBytes ?? EVIDENCE_DISK_CAP_BYTES;
    const minFreeRatio = (opts.minFreePct ?? MIN_FREE_DISK_PERCENT) / 100;

    const entries = fs
      .readdirSync(canonicalRoot, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
      .flatMap((entry) => {
        const fullPath = path.join(canonicalRoot, entry.name);
        if (activePaths.has(fullPath)) {
          return [];
        }
        try {
          const st = fs.statSync(fullPath);
          return [{ fullPath, size: st.size, mtimeMs: st.mtimeMs }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    let totalBytes = entries.reduce((sum, item) => sum + item.size, 0);
    let removed = 0;

    for (const item of entries) {
      const expired = nowMs - item.mtimeMs > ttlMs;
      const overCap = totalBytes > diskCapBytes;
      const stFs = emergencyReclaim ? statfsFn(canonicalRoot) : null;
      const freeLow = stFs !== null && Number(stFs.bavail) / Math.max(1, Number(stFs.blocks)) < minFreeRatio;

      if (expired || overCap || freeLow) {
        try {
          fs.unlinkSync(item.fullPath);
          totalBytes -= item.size;
          removed++;
        } catch {
          // Ignore concurrent unlink races
        }
      }
    }

    return removed;
  };

  return {
    evidenceDir: canonicalRoot,

    openWriter(execId: string, command: string, opts: OpenEvidenceWriterOptions = {}): EvidenceWriter {
      if (!EXEC_ID_RE.test(execId) || execId === "." || execId === ".." || command.trim().length === 0) {
        throw new ValidationError(`Invalid execId or empty command for evidence writer`);
      }

      const preStats = statfsFn(canonicalRoot);
      const freePercent = computeFreePercent(preStats);
      if (freePercent < MIN_FREE_DISK_PERCENT) {
        reapExpired({ nowMs: clock.nowMs(), emergencyReclaim: true });
        const afterStats = statfsFn(canonicalRoot);
        const afterPercent = computeFreePercent(afterStats);
        if (afterPercent < MIN_FREE_DISK_PERCENT) {
          logger?.critical("Evidence store free disk space remains below 10% after emergency prune", {
            evidenceDir: canonicalRoot,
            freePercent: Number(afterPercent.toFixed(2))
          });
          throw new DiskSpaceError(
            `Free disk space ${afterPercent.toFixed(2)}% is below the ${MIN_FREE_DISK_PERCENT}% threshold`
          );
        }
      }

      const filePath = path.resolve(canonicalRoot, `${execId}.log`);
      if (!filePath.startsWith(canonicalRoot + path.sep)) {
        throw new PathTraversalError(`Evidence path "${filePath}" escapes "${canonicalRoot}"`);
      }

      if (activePaths.has(filePath)) {
        throw new ConflictError(`Evidence file "${filePath}" is already open for writing`, {
          code: "EVIDENCE_WRITER_CONFLICT",
          details: { filePath }
        });
      }

      const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(filePath, flags, 0o640);
      activePaths.add(filePath);

      const startedIsoUtc = opts.startedIsoUtc ?? clock.nowIsoUtc();
      try {
        writeAllSync(fd, buildInitialHeader512(startedIsoUtc, command), 0);
        fsyncDirSafe(canonicalRoot);
      } catch (err) {
        activePaths.delete(filePath);
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore secondary close error
        }
        throw err;
      }

      const configuredMaxBytes = opts.maxEvidenceBytes ?? MAX_EVIDENCE_BYTES;
      const maxBodyBytes = Math.max(0, configuredMaxBytes - HEADER_BYTES - TRUNCATION_MARKER_BYTES);

      let bodyOffset = HEADER_BYTES;
      let bodyBytesWritten = 0;
      let truncated = false;
      let closed = false;

      return {
        execId,
        filePath,
        get truncated(): boolean {
          return truncated;
        },
        get bodyBytesWritten(): number {
          return bodyBytesWritten;
        },

        write(chunkInput: Buffer | Uint8Array | string): boolean {
          if (closed || truncated) {
            return !truncated;
          }
          const chunk = toBuffer(chunkInput);
          if (chunk.length === 0) {
            return true;
          }

          const remaining = maxBodyBytes - bodyBytesWritten;
          if (remaining <= 0) {
            const markerBuf = Buffer.from(TRUNCATION_MARKER, "utf8");
            writeAllSync(fd, markerBuf, bodyOffset);
            bodyOffset += markerBuf.length;
            truncated = true;
            return false;
          }

          let writeLen = Math.min(chunk.length, remaining);
          if (chunk.length > remaining) {
            while (writeLen > 0 && (chunk[writeLen]! & 0xc0) === 0x80) {
              writeLen--;
            }
          }

          if (writeLen > 0) {
            writeAllSync(fd, chunk.subarray(0, writeLen), bodyOffset);
            bodyOffset += writeLen;
            bodyBytesWritten += writeLen;
          }

          if (chunk.length > remaining) {
            const markerBuf = Buffer.from(TRUNCATION_MARKER, "utf8");
            writeAllSync(fd, markerBuf, bodyOffset);
            bodyOffset += markerBuf.length;
            truncated = true;
            return false;
          }

          return true;
        },

        finalize(exitCode: number, finishedIsoUtc: string = clock.nowIsoUtc()): void {
          if (closed) {
            return;
          }
          const safeCode = Number.isInteger(exitCode) ? String(exitCode).slice(0, 12) : "1";
          const patchBuf = Buffer.alloc(PATCH_BYTES, 0x20);
          const line1 = `exit_code: ${safeCode.padEnd(12, " ")}\n`;
          const line2 = `timestamp: ${finishedIsoUtc.slice(0, 28).padEnd(28, " ")}\n`;
          patchBuf.write(line1, 0, "ascii");
          patchBuf.write(line2, 24, "ascii");

          try {
            writeAllSync(fd, patchBuf, 0);
            fs.fsyncSync(fd);
          } finally {
            try {
              fs.closeSync(fd);
            } finally {
              closed = true;
              activePaths.delete(filePath);
            }
          }
        }
      };
    },

    verifyEvidenceHeader(candidatePath: string): VerifiedEvidenceHeader {
      let resolved: string;
      try {
        resolved = fs.realpathSync(candidatePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new EvidenceError(`Evidence file does not exist: "${candidatePath}"`, { cause: err });
        }
        throw err;
      }

      if (!resolved.startsWith(canonicalRoot + path.sep)) {
        throw new PathTraversalError(`Evidence path "${candidatePath}" escapes "${canonicalRoot}"`);
      }

      const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size < HEADER_BYTES) {
          throw new EvidenceError(`Invalid evidence file or size ${stat.size} < ${HEADER_BYTES} bytes`);
        }

        const buf = Buffer.alloc(HEADER_BYTES);
        const bytesRead = readAllSync(fd, buf, 0);
        if (bytesRead < HEADER_BYTES) {
          throw new EvidenceError(`Short evidence header read (${bytesRead} < ${HEADER_BYTES})`);
        }
        if (buf[23] !== 0x0a || buf[63] !== 0x0a || buf[HEADER_BYTES - 1] !== 0x0a) {
          throw new EvidenceError("Invalid 512-byte offset-0 3-line evidence header framing");
        }

        const lines = buf.toString("utf8").split("\n");
        if (lines.length !== 4 || lines[3] !== "") {
          throw new EvidenceError("Invalid 512-byte offset-0 3-line evidence header line count");
        }
        const exitMatch = (lines[0] ?? "").match(EXIT_CODE_LINE_RE);
        const tsMatch = (lines[1] ?? "").match(UTC_ISO_LINE_RE);
        const cmdLine = (lines[2] ?? "").trim();

        if (!exitMatch || !tsMatch || !cmdLine.startsWith("command:") || cmdLine.slice(8).trim().length === 0) {
          throw new EvidenceError("Invalid or unfinalized PENDING 3-line evidence header");
        }

        return {
          exitCode: Number(exitMatch[1]),
          timestampIso: tsMatch[1]!,
          command: cmdLine.slice(8).trim(),
          byteSize: stat.size
        };
      } finally {
        fs.closeSync(fd);
      }
    },

    reapExpired
  };
}
