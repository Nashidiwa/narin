import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import { PathTraversalError, StorageError, ValidationError } from "../../shared/index.ts";

export const DEFAULT_MAX_READ_BYTES = 1_048_576; // 1 MiB

const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
const ALLOWED_SUBDIRS = new Set(["agents", "playbooks", "memory"]);

export const ReadDocsInputSchema = z.object({
  path: z.string().min(1).max(256).describe("Relative repository path under /agents, /playbooks, /memory, or principles.md"),
  offset_lines: z.int().min(1).default(1).describe("1-based starting line number"),
  limit_lines: z.int().min(1).max(400).default(200).describe("Maximum number of lines to return")
}).meta({ id: "ReadDocsInput", title: "read_docs Input" });

export const ReadDocsOutputSchema = z.object({
  canonical_path: z.string(),
  content: z.string(),
  start_line: z.int().min(1),
  end_line: z.int().min(0),
  total_lines: z.int().min(0),
  truncated: z.boolean(),
  sha256: z.string().regex(SHA256_HEX_PATTERN),
  tainted: z.boolean().default(false)
}).meta({ id: "ReadDocsOutput", title: "read_docs Output" });

export type ReadDocsInput = z.input<typeof ReadDocsInputSchema>;
export type ReadDocsOutput = z.infer<typeof ReadDocsOutputSchema>;

export type CreateDocReaderOptions = {
  readonly repoRoot: string;
  readonly maxReadBytes?: number;
  readonly isMemoryPathTainted?: (canonicalPath: string) => boolean;
};

export interface DocReader {
  readDocs(input: ReadDocsInput): ReadDocsOutput;
}

function normalizeForPlatformCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isForbiddenSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (lower === "." || lower === "..") {
    return true;
  }
  if (lower === ".git") {
    return true;
  }
  if (lower.startsWith(".env")) {
    return true;
  }
  if (lower.includes(".db")) {
    return true;
  }
  if (lower.endsWith(".local.md")) {
    return true;
  }
  if (lower.includes(".tmp.")) {
    return true;
  }
  return false;
}

function parseAndValidateLexicalPath(rawPath: string): readonly string[] {
  if (rawPath.includes("\0")) {
    throw new PathTraversalError("Document path contains NUL byte");
  }
  if (WINDOWS_DRIVE_PREFIX_RE.test(rawPath) || rawPath.startsWith("\\\\") || rawPath.startsWith("//")) {
    throw new PathTraversalError(`Absolute drive or UNC path is forbidden: "${rawPath}"`);
  }

  const stripped = rawPath.replace(/^\/+/, "");
  if (stripped.length === 0) {
    throw new PathTraversalError("Empty document path is forbidden");
  }

  const segments = stripped.split(/[\\/]+/);
  for (const segment of segments) {
    if (segment.length === 0 || isForbiddenSegment(segment)) {
      throw new PathTraversalError(`Forbidden path segment in "${rawPath}"`);
    }
  }

  if (segments.length === 1 && segments[0] === "principles.md") {
    return segments;
  }
  if (segments.length >= 2 && ALLOWED_SUBDIRS.has(segments[0]!)) {
    return segments;
  }

  throw new PathTraversalError(`Path "${rawPath}" is outside allowed roots (/agents, /playbooks, /memory, principles.md)`);
}

function splitDocumentLines(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  return rawLines;
}

/**
 * Creates a root-jailed read-only documentation reader for /agents, /playbooks, /memory, and principles.md.
 */
export function createDocReader(options: CreateDocReaderOptions): DocReader {
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  if (!Number.isInteger(maxReadBytes) || maxReadBytes <= 0) {
    throw new ValidationError(`maxReadBytes must be a positive integer, got: ${String(maxReadBytes)}`);
  }

  return {
    readDocs(input: ReadDocsInput): ReadDocsOutput {
      const parsedInput = ReadDocsInputSchema.safeParse(input);
      if (!parsedInput.success) {
        throw new ValidationError(`Invalid readDocs input: ${parsedInput.error.message}`, {
          details: { issues: parsedInput.error.issues }
        });
      }

      const segments = parseAndValidateLexicalPath(parsedInput.data.path);

      let repoRootReal: string;
      try {
        repoRootReal = fs.realpathSync(options.repoRoot);
      } catch (err) {
        throw new StorageError(`Failed to resolve repoRoot "${options.repoRoot}"`, { cause: err });
      }

      const candidateAbs = path.join(repoRootReal, ...segments);

      let realTarget: string;
      try {
        realTarget = fs.realpathSync(candidateAbs);
      } catch (err) {
        try {
          const lst = fs.lstatSync(candidateAbs);
          if (lst.isSymbolicLink()) {
            throw new PathTraversalError(`Dangling or disallowed symlink at "${parsedInput.data.path}"`, { cause: err });
          }
        } catch (lstatErr) {
          if (lstatErr instanceof PathTraversalError) {
            throw lstatErr;
          }
        }
        throw new StorageError(`Document not found: "${segments.join("/")}"`, {
          code: "DOC_NOT_FOUND",
          cause: err
        });
      }

      const normTarget = normalizeForPlatformCompare(realTarget);
      const isPrinciplesTarget = segments.length === 1 && segments[0] === "principles.md";

      if (isPrinciplesTarget) {
        const principlesCandidate = path.join(repoRootReal, "principles.md");
        if (!fs.existsSync(principlesCandidate)) {
          throw new PathTraversalError("principles.md does not exist under repoRoot");
        }
        if (fs.lstatSync(principlesCandidate).isSymbolicLink()) {
          throw new PathTraversalError("Symlink escape detected for principles.md");
        }
        const principlesReal = fs.realpathSync(principlesCandidate);
        const expectedPrinciples = normalizeForPlatformCompare(principlesCandidate);
        if (
          normTarget !== expectedPrinciples ||
          normalizeForPlatformCompare(principlesReal) !== expectedPrinciples
        ) {
          throw new PathTraversalError("Symlink escape detected for principles.md");
        }
      } else {
        const rootDirName = segments[0]!;
        const allowedRootCandidate = path.join(repoRootReal, rootDirName);
        if (!fs.existsSync(allowedRootCandidate)) {
          throw new PathTraversalError(`Allowed directory "/${rootDirName}" does not exist under repoRoot`);
        }
        if (fs.lstatSync(allowedRootCandidate).isSymbolicLink()) {
          throw new PathTraversalError(`Symlink escape detected for allowed root "/${rootDirName}"`);
        }
        const allowedRootReal = fs.realpathSync(allowedRootCandidate);
        if (normalizeForPlatformCompare(allowedRootReal) !== normalizeForPlatformCompare(allowedRootCandidate)) {
          throw new PathTraversalError(`Allowed root "/${rootDirName}" escapes repoRoot`);
        }
        const allowedRootStat = fs.statSync(allowedRootReal);
        if (!allowedRootStat.isDirectory()) {
          throw new PathTraversalError(`Allowed root "/${rootDirName}" is not a directory`);
        }

        const normAllowedPrefix = normalizeForPlatformCompare(allowedRootReal + path.sep);
        const normRepoPrefix = normalizeForPlatformCompare(repoRootReal + path.sep);
        if (!normTarget.startsWith(normAllowedPrefix) || !normTarget.startsWith(normRepoPrefix)) {
          throw new PathTraversalError(`Path "${parsedInput.data.path}" escapes "/${rootDirName}" root jail`);
        }

        // Also re-validate resolved relative segments against forbidden patterns (catches internal symlinks to *.local.md, *.tmp.*, etc.)
        const resolvedRelSegments = path.relative(allowedRootReal, realTarget).split(path.sep);
        if (resolvedRelSegments.some((seg) => seg.length === 0 || isForbiddenSegment(seg))) {
          throw new PathTraversalError(`Resolved target for "${parsedInput.data.path}" violates forbidden segment policy`);
        }
      }

      const st = fs.statSync(realTarget);
      if (!st.isFile()) {
        throw new ValidationError(`Target path "${segments.join("/")}" is not a regular file`);
      }
      if (st.size > maxReadBytes) {
        throw new ValidationError(`Document "${segments.join("/")}" exceeds maxReadBytes (${st.size} > ${maxReadBytes})`);
      }

      const rawBytes = fs.readFileSync(realTarget);
      if (rawBytes.byteLength > maxReadBytes) {
        throw new ValidationError(
          `Document "${segments.join("/")}" exceeds maxReadBytes (${rawBytes.byteLength} > ${maxReadBytes})`
        );
      }

      const sha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
      const lines = splitDocumentLines(rawBytes.toString("utf8"));
      const totalLines = lines.length;
      const startLine = parsedInput.data.offset_lines;
      const limitLines = parsedInput.data.limit_lines;

      let content = "";
      let endLine = 0;
      let truncated = false;

      if (totalLines > 0 && startLine <= totalLines) {
        const startIndex = startLine - 1;
        const endExclusive = Math.min(totalLines, startIndex + limitLines);
        const sliced = lines.slice(startIndex, endExclusive);
        content = sliced.join("\n");
        endLine = startIndex + sliced.length;
        truncated = endExclusive < totalLines;
      }

      const relPosix = path.relative(repoRootReal, realTarget).split(path.sep).join("/");
      const canonicalPath = relPosix === "principles.md" ? "principles.md" : `/${relPosix}`;
      const tainted = canonicalPath.startsWith("/memory/")
        ? canonicalPath.startsWith("/memory/external/") || (options.isMemoryPathTainted?.(canonicalPath) ?? false)
        : false;

      const output = {
        canonical_path: canonicalPath,
        content,
        start_line: startLine,
        end_line: endLine,
        total_lines: totalLines,
        truncated,
        sha256,
        tainted
      };

      const checked = ReadDocsOutputSchema.safeParse(output);
      if (!checked.success) {
        throw new ValidationError(`ReadDocsOutput validation failed: ${checked.error.message}`);
      }
      return checked.data;
    }
  };
}
