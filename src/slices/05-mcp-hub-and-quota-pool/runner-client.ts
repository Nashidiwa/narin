import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import WebSocket, { type ClientOptions } from "ws";
import { z } from "zod/v4";
import {
  ConflictError,
  NarinError,
  PathTraversalError,
  SecurityError,
  StorageError,
  SystemClock,
  ValidationError,
  createRedactingLogger,
  redactSecrets,
  type AccountCredentialProvider,
  type BridgeCompletionEvent,
  type BridgeDispatchRequest,
  type BridgeHeartbeatEvent,
  type BridgePausedSleepEvent,
  type BridgeQueryJobResult,
  type BridgeQuotaEvent,
  type Clock,
  type ExecutorCallbacks,
  type Logger,
  type WorkstationExecutorAdapter
} from "../../shared/index.ts";
import {
  BridgeFrameSchema,
  JobDispatchFrameSchema,
  JobResultPayloadSchema,
  PausedSleepFrameSchema,
  QuotaExhaustedFrameSchema,
  SAFE_MODEL_HINT_PATTERN,
  SAFE_REF_PATTERN,
  type AbortJobFrame,
  type BridgeFrame,
  type DeliveredFrame,
  type ExecStartedFrame,
  type HeartbeatFrame,
  type JobDispatchFrame,
  type JobResultFrame,
  type JobResultPayload,
  type PausedSleepFrame,
  type PingFrame,
  type PongFrame,
  type QueryJobFrame,
  type QueryJobResponseFrame,
  type QuotaExhaustedFrame,
  type WorkerHelloFrame
} from "./bridge-schemas.ts";

export const DEFAULT_LEDGER_TTL_MS = 86_400_000;
const MAX_PENDING_ABORTS = 256;
const TERMINAL_LEDGER_STATES = new Set<LedgerJobEntry["state"]>([
  "COMPLETED",
  "FAILED",
  "ABORTED",
  "QUOTA_EXHAUSTED",
  "PAUSED_SLEEP"
]);

function rawDataToUtf8(rawData: string | Buffer | ArrayBuffer | readonly Buffer[]): string {
  if (typeof rawData === "string") {
    return rawData;
  }
  if (Buffer.isBuffer(rawData)) {
    return rawData.toString("utf8");
  }
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString("utf8");
  }
  return Buffer.from(rawData as ArrayBuffer).toString("utf8");
}
export const MAX_EVIDENCE_CHUNK_BYTES = 786_432;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const MIN_HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_SLEEP_CHECK_INTERVAL_MS = 5_000;
export const DEFAULT_SLEEP_JUMP_THRESHOLD_MS = 15_000;
export const DEFAULT_KILL_GRACE_MS = 2_000;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;
const MAX_LINE_BUFFER_BYTES = 65_536;
const MAX_DIFF_STAT_BYTES = 16_384;

const SAFE_JOB_ID_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._-]{1,128}$/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_KEY_ENV_PATTERNS = [
  /API_KEY/i,
  /TOKEN/i,
  /SECRET/i,
  /(?:^|_)PAT(?:_|$|[0-9])/i,
  /PASSWORD/i,
  /PASSWD/i,
  /PRIVATE_KEY/i,
  /CREDENTIAL/i,
  /AUTH/i
] as const;
const BASELINE_POSIX_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"] as const;
const BASELINE_WIN32_ENV = ["SystemRoot", "COMSPEC", "PATHEXT", "TEMP", "TMP"] as const;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);

export const LedgerJobStateSchema = z.enum([
  "RECEIVED",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "ABORTED",
  "QUOTA_EXHAUSTED",
  "PAUSED_SLEEP"
]);
export type LedgerJobState = z.infer<typeof LedgerJobStateSchema>;

export const LedgerJobEntrySchema = z.object({
  job_id: z.string().min(1),
  exec_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  account_id: z.string().min(1),
  state: LedgerJobStateSchema,
  received_at_ms: z.int().min(0),
  started_at_ms: z.int().min(0).optional(),
  updated_at_ms: z.int().min(0),
  worktree_path: z.string().min(1).optional(),
  result: JobResultPayloadSchema.optional(),
  quota: QuotaExhaustedFrameSchema.omit({ type: true }).optional(),
  paused_sleep: PausedSleepFrameSchema.omit({ type: true }).optional()
});
export type LedgerJobEntry = z.infer<typeof LedgerJobEntrySchema>;

export const RunnerLedgerSchema = z.object({
  version: z.literal(1),
  session_epoch: z.int().min(0),
  updated_at_ms: z.int().min(0),
  jobs: z.record(z.string().min(1), LedgerJobEntrySchema)
});
export type RunnerLedgerData = z.infer<typeof RunnerLedgerSchema>;

export type WorkstationProfileConfig = {
  readonly accountId: string;
  readonly provider?: string;
  readonly profileRef: string;
  readonly envOverrides?: Readonly<Record<string, string>>;
};

export type LocalAccountCredentialProviderOptions = {
  readonly profiles?: readonly WorkstationProfileConfig[];
  readonly fallbackProfile?: WorkstationProfileConfig;
  readonly multiProfileSupported?: boolean;
  readonly keyringProbe?: () => boolean | Promise<boolean>;
  readonly logger?: Logger;
};

export interface ChildProcessHandle {
  readonly pid?: number | undefined;
  readonly killed: boolean;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
}

export type ChildSpawner = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcessHandle;

export interface GitWorktreeRunner {
  createWorktree(opts: {
    readonly repoDir: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly repoRef: string;
    readonly detach: boolean;
  }): Promise<void>;
  diffStat(worktreePath: string): Promise<string>;
  removeWorktree(opts: {
    readonly repoDir: string;
    readonly worktreePath: string;
    readonly branchName?: string;
  }): Promise<void>;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, data?: string): void;
  terminate(): void;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: WebSocket.RawData) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
}

export type WebSocketFactory = (url: string, options: ClientOptions) => WebSocketLike;

export type WorkstationRunnerTlsOptions = {
  readonly caPath?: string;
  readonly certPath?: string;
  readonly keyPath?: string;
  readonly rejectUnauthorized?: boolean;
  readonly servername?: string;
};

export type WorkstationRunnerOptions = {
  readonly workerId: string;
  readonly ledgerPath: string;
  readonly repoDir: string;
  readonly worktreesDir: string;
  readonly bridgeUrl?: string;
  readonly authToken?: string;
  readonly tls?: WorkstationRunnerTlsOptions;
  readonly allowInsecureWsForTest?: boolean;
  readonly agyBinary?: string;
  readonly gitBinary?: string;
  readonly detachWorktree?: boolean;
  readonly settingsRelPath?: string;
  readonly supportedHarnesses?: readonly string[];
  readonly accounts?: readonly WorkstationProfileConfig[];
  readonly fallbackProfile?: WorkstationProfileConfig;
  readonly multiProfileSupported?: boolean;
  readonly keyringProbe?: () => boolean | Promise<boolean>;
  readonly credentialProvider?: AccountCredentialProvider;
  readonly gitWorktreeRunner?: GitWorktreeRunner;
  readonly childSpawner?: ChildSpawner;
  readonly createWebSocket?: WebSocketFactory;
  readonly clock?: Clock;
  readonly monotonicNowMs?: () => number;
  readonly logger?: Logger;
  readonly ledgerTtlMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly allowFastTimersForTest?: boolean;
  readonly sleepCheckIntervalMs?: number;
  readonly sleepJumpThresholdMs?: number;
  readonly killGraceMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
};

type ActiveExecutionState = {
  readonly jobId: string;
  readonly execId: string;
  readonly idempotencyKey: string;
  readonly accountId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly abort: (reason: string, kind: "ABORT" | "SLEEP" | "IDLE_TIMEOUT" | "TIMEOUT") => void;
};

type ParsedStreamOutcome = {
  phase: "planning" | "coding" | "testing" | "finalizing";
  eventsSinceHeartbeat: number;
  lastSummary: string;
  quotaError: {
    readonly retry_after_ms: number | null;
    readonly opaque_error: boolean;
    readonly error_code: string;
    readonly error_kind?: string;
  } | null;
};

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new ValidationError(`${label}: ${formatZodIssues(result.error.issues)}`, {
      details: { issues: result.error.issues }
    });
  }
  return result.data;
}

function fsyncDirSafe(dirPath: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, "r");
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EINVAL" || code === "EISDIR" || code === "EBADF" || code === "ENOTSUP") {
      return;
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let lastRenameErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        lastRenameErr = undefined;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        lastRenameErr = err;
        if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && process.platform === "win32") {
          continue;
        }
        throw err;
      }
    }
    if (lastRenameErr !== undefined) {
      throw lastRenameErr;
    }
    fsyncDirSafe(dir);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        // Ignore best-effort temp cleanup.
      }
    }
  }
}

/**
 * Decodes a UTF-8 buffer bounded to maxBytes without splitting multi-byte UTF-8 code points.
 */
export function truncateUtf8WithoutSplitting(
  buf: Buffer,
  maxBytes: number = MAX_EVIDENCE_CHUNK_BYTES,
  alreadyTruncated: boolean = false
): { readonly text: string; readonly truncated: boolean } {
  const truncated = alreadyTruncated || buf.length > maxBytes;
  let end = Math.min(buf.length, maxBytes);
  if (end === 0) {
    return { text: "", truncated };
  }

  // Only inspect trailing sequence if we cut the buffer at maxBytes or buffer may end mid-rune.
  let idx = end - 1;
  let continuationCount = 0;
  while (idx >= 0 && continuationCount < 4 && (buf[idx]! & 0b1100_0000) === 0b1000_0000) {
    continuationCount++;
    idx--;
  }

  if (idx >= 0) {
    const leadByte = buf[idx]!;
    let expectedBytes = 1;
    if ((leadByte & 0b1000_0000) === 0) {
      expectedBytes = 1;
    } else if ((leadByte & 0b1110_0000) === 0b1100_0000) {
      expectedBytes = 2;
    } else if ((leadByte & 0b1111_0000) === 0b1110_0000) {
      expectedBytes = 3;
    } else if ((leadByte & 0b1111_1000) === 0b1111_0000) {
      expectedBytes = 4;
    }

    const actualBytes = end - idx;
    if (actualBytes < expectedBytes) {
      end = idx;
    }
  } else if (continuationCount > 0) {
    end = 0;
  }

  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated
  };
}

class BoundedEvidenceAccumulator {
  readonly #maxBytes: number;
  #buffer: Buffer;
  #written = 0;
  #overflowed = false;

  constructor(maxBytes: number = MAX_EVIDENCE_CHUNK_BYTES) {
    this.#maxBytes = maxBytes;
    this.#buffer = Buffer.alloc(0);
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    const remaining = this.#maxBytes - this.#written;
    if (remaining <= 0) {
      this.#overflowed = true;
      return;
    }
    const copyLen = Math.min(chunk.length, remaining);
    if (copyLen < chunk.length) {
      this.#overflowed = true;
    }
    const needed = this.#written + copyLen;
    if (this.#buffer.length < needed) {
      const nextCap = Math.min(this.#maxBytes, Math.max(needed, this.#buffer.length === 0 ? 4096 : this.#buffer.length * 2));
      const grown = Buffer.allocUnsafe(nextCap);
      if (this.#written > 0) {
        this.#buffer.copy(grown, 0, 0, this.#written);
      }
      this.#buffer = grown;
    }
    chunk.copy(this.#buffer, this.#written, 0, copyLen);
    this.#written += copyLen;
  }

  finalize(): { readonly text: string; readonly truncated: boolean } {
    return truncateUtf8WithoutSplitting(this.#buffer.subarray(0, this.#written), this.#maxBytes, this.#overflowed);
  }
}

/**
 * Atomic JSON file ledger persisting monotonic session_epoch and 24h-TTL job cache.
 */
export class AtomicWorkstationLedger {
  readonly #ledgerPath: string;
  readonly #clock: Clock;
  readonly #ttlMs: number;

  constructor(ledgerPath: string, clock: Clock = new SystemClock(), ttlMs: number = DEFAULT_LEDGER_TTL_MS) {
    if (ledgerPath.trim().length === 0) {
      throw new ValidationError("ledgerPath must be non-empty");
    }
    this.#ledgerPath = path.resolve(ledgerPath);
    this.#clock = clock;
    this.#ttlMs = ttlMs;
  }

  get path(): string {
    return this.#ledgerPath;
  }

  load(): RunnerLedgerData {
    if (!fs.existsSync(this.#ledgerPath)) {
      return {
        version: 1,
        session_epoch: 0,
        updated_at_ms: this.#clock.nowMs(),
        jobs: {}
      };
    }

    let rawText: string;
    try {
      rawText = fs.readFileSync(this.#ledgerPath, "utf8");
    } catch (err) {
      throw new StorageError(`Failed to read workstation ledger: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      throw new StorageError(`Invalid JSON in workstation ledger: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err
      });
    }

    const parsed = RunnerLedgerSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new StorageError(`Corrupt workstation ledger schema: ${formatZodIssues(parsed.error.issues)}`, {
        details: { issues: parsed.error.issues }
      });
    }

    return this.pruneExpired(parsed.data);
  }

  pruneExpired(data: RunnerLedgerData, activeKeys?: ReadonlySet<string>): RunnerLedgerData {
    const nowMs = this.#clock.nowMs();
    const nextJobs: Record<string, LedgerJobEntry> = {};
    for (const [key, entry] of Object.entries(data.jobs)) {
      const isInMemoryActive = activeKeys?.has(key) === true;
      if (!isInMemoryActive && nowMs - entry.updated_at_ms >= this.#ttlMs) {
        continue;
      }
      nextJobs[key] = entry;
    }
    return {
      version: 1,
      session_epoch: data.session_epoch,
      updated_at_ms: data.updated_at_ms,
      jobs: nextJobs
    };
  }

  save(data: RunnerLedgerData, activeKeys?: ReadonlySet<string>): RunnerLedgerData {
    const pruned = this.pruneExpired(
      {
        version: 1,
        session_epoch: data.session_epoch,
        updated_at_ms: this.#clock.nowMs(),
        jobs: data.jobs
      },
      activeKeys
    );
    writeFileAtomicSync(this.#ledgerPath, JSON.stringify(pruned, null, 2));
    return pruned;
  }

  initSessionEpoch(activeKeys?: ReadonlySet<string>): number {
    const data = this.load();
    const nextEpoch = Math.max(data.session_epoch + 1, this.#clock.nowMs(), 1);
    this.save(
      {
        ...data,
        session_epoch: nextEpoch
      },
      activeKeys
    );
    return nextEpoch;
  }

  advanceEpochAboveFloor(floor: number, activeKeys?: ReadonlySet<string>): number {
    const validFloor = parseOrThrow(z.int().min(0), floor, "Invalid session epoch floor");
    const data = this.load();
    const nextEpoch = Math.max(data.session_epoch, validFloor) + 1;
    this.save(
      {
        ...data,
        session_epoch: nextEpoch
      },
      activeKeys
    );
    return nextEpoch;
  }

  getJob(idempotencyKey: string): LedgerJobEntry | undefined {
    const data = this.load();
    return data.jobs[idempotencyKey];
  }

  hasTerminalJobByJobId(jobId: string): boolean {
    const data = this.load();
    for (const entry of Object.values(data.jobs)) {
      if (entry.job_id === jobId && TERMINAL_LEDGER_STATES.has(entry.state)) {
        return true;
      }
    }
    return false;
  }

  upsertJob(entry: LedgerJobEntry, activeKeys?: ReadonlySet<string>): void {
    const validated = parseOrThrow(LedgerJobEntrySchema, entry, "Invalid ledger job entry");
    const data = this.load();
    this.save(
      {
        ...data,
        jobs: {
          ...data.jobs,
          [validated.idempotency_key]: validated
        }
      },
      activeKeys
    );
  }
}

/**
 * FORK-2 AccountCredentialProvider with Option (C) single-account fallback when OS keyring
 * blocks isolated multi-profile OAuth sessions.
 */
export class LocalAccountCredentialProvider implements AccountCredentialProvider {
  readonly #profiles: readonly WorkstationProfileConfig[];
  readonly #fallbackProfile: WorkstationProfileConfig;
  readonly #keyringProbe: (() => boolean | Promise<boolean>) | undefined;
  readonly #logger: Logger;
  #multiProfileSupported: boolean;
  #activeProfile: string;

  constructor(opts: LocalAccountCredentialProviderOptions = {}) {
    this.#logger = opts.logger ?? createRedactingLogger({ component: "account-credentials" });
    this.#fallbackProfile = opts.fallbackProfile ??
      opts.profiles?.[0] ?? {
        accountId: "default",
        provider: "antigravity",
        profileRef: "default"
      };
    this.#profiles = opts.profiles && opts.profiles.length > 0 ? [...opts.profiles] : [this.#fallbackProfile];
    this.#keyringProbe = opts.keyringProbe;
    this.#multiProfileSupported = opts.multiProfileSupported ?? this.#profiles.length > 1;
    this.#activeProfile = this.#fallbackProfile.profileRef;
  }

  supportsMultiProfile(): boolean {
    return this.#multiProfileSupported;
  }

  getActiveProfile(): string {
    return this.#activeProfile;
  }

  listProfiles(provider?: string): readonly string[] {
    const filtered = provider
      ? this.#profiles.filter((p) => (p.provider ?? "antigravity") === provider)
      : this.#profiles;
    if (!this.#multiProfileSupported) {
      return [this.#fallbackProfile.accountId];
    }
    return filtered.map((p) => p.accountId);
  }

  async initialize(): Promise<void> {
    if (this.#multiProfileSupported && this.#keyringProbe) {
      try {
        const ok = await this.#keyringProbe();
        if (!ok) {
          this.#multiProfileSupported = false;
          this.#activeProfile = this.#fallbackProfile.profileRef;
          this.#logger.warn("OS keyring blocked isolated multi-profile OAuth; falling back to single-account mode");
        }
      } catch (err) {
        this.#multiProfileSupported = false;
        this.#activeProfile = this.#fallbackProfile.profileRef;
        this.#logger.warn("OS keyring probe failed; falling back to single-account mode", {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }

  async prepareProfile(
    accountId: string,
    provider: string = "antigravity"
  ): Promise<{ readonly profileRef: string; readonly envOverrides: Record<string, string> }> {
    const validAccountId = parseOrThrow(z.string().min(1), accountId, "Invalid accountId");

    await this.initialize();

    if (!this.#multiProfileSupported) {
      this.#activeProfile = this.#fallbackProfile.profileRef;
      return {
        profileRef: this.#fallbackProfile.profileRef,
        envOverrides: { ...(this.#fallbackProfile.envOverrides ?? {}) }
      };
    }

    const match = this.#profiles.find(
      (p) => p.accountId === validAccountId && (p.provider ?? "antigravity") === provider
    );
    if (!match) {
      throw new ValidationError(`Unknown credential profile for account "${validAccountId}" (${provider})`);
    }
    this.#activeProfile = match.profileRef;
    return {
      profileRef: match.profileRef,
      envOverrides: {
        ANTIGRAVITY_PROFILE: match.profileRef,
        ...(match.envOverrides ?? {})
      }
    };
  }
}

function isSensitiveEnvKey(key: string): boolean {
  return SAFE_KEY_ENV_PATTERNS.some((pattern) => pattern.test(key));
}

function findEnvCaseInsensitive(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  targetKey: string
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(sourceEnv, targetKey)) {
    return sourceEnv[targetKey];
  }
  const upper = targetKey.toUpperCase();
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (k.toUpperCase() === upper && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function buildWorkstationChildEnv(
  envOverrides: Readonly<Record<string, string>>,
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string> {
  const out: Record<string, string> = {};
  const keys =
    process.platform === "win32" ? [...BASELINE_POSIX_ENV, ...BASELINE_WIN32_ENV] : [...BASELINE_POSIX_ENV];

  for (const key of keys) {
    if (isSensitiveEnvKey(key)) {
      continue;
    }
    const val = process.platform === "win32" ? findEnvCaseInsensitive(sourceEnv, key) : sourceEnv[key];
    if (val !== undefined) {
      out[key] = val;
    }
  }

  for (const [k, v] of Object.entries(envOverrides)) {
    if (!isSensitiveEnvKey(k)) {
      out[k] = v;
    }
  }
  return out;
}

const DEFAULT_GIT_TIMEOUT_MS = 30_000;

function runBoundedProcess(
  spawner: ChildSpawner,
  command: string,
  args: readonly string[],
  cwd: string,
  maxBytes: number = MAX_DIFF_STAT_BYTES,
  timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawner(command, args, {
      cwd,
      env: buildWorkstationChildEnv({}),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const outBuf = new BoundedEvidenceAccumulator(maxBytes);
    const errBuf = new BoundedEvidenceAccumulator(8192);
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (killEscalationTimer !== null) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error on already-exited child.
      }
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore escalation kill error.
        }
      }, DEFAULT_KILL_GRACE_MS);
      killEscalationTimer.unref?.();
      reject(new StorageError(`Subprocess "${command}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      outBuf.append(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      errBuf.append(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        resolve({
          exitCode: code ?? -1,
          stdout: outBuf.finalize().text,
          stderr: errBuf.finalize().text
        });
      }
    });
  });
}

/**
 * Default git worktree runner executing git via shell:false with validated refs and contained paths.
 */
export class NodeGitWorktreeRunner implements GitWorktreeRunner {
  readonly #gitBinary: string;
  readonly #spawner: ChildSpawner;
  readonly #timeoutMs: number;

  constructor(
    gitBinary: string = "git",
    spawner: ChildSpawner = defaultChildSpawner,
    timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS
  ) {
    this.#gitBinary = gitBinary;
    this.#spawner = spawner;
    this.#timeoutMs = timeoutMs;
  }

  async createWorktree(opts: {
    readonly repoDir: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly repoRef: string;
    readonly detach: boolean;
  }): Promise<void> {
    if (!SAFE_REF_PATTERN.test(opts.repoRef)) {
      throw new ValidationError(`Unsafe repo_ref "${opts.repoRef}"`);
    }
    if (!opts.detach && !SAFE_REF_PATTERN.test(opts.branchName)) {
      throw new ValidationError(`Unsafe branchName "${opts.branchName}"`);
    }
    const args = opts.detach
      ? [
          "-c",
          "core.hooksPath=/dev/null",
          "-C",
          opts.repoDir,
          "worktree",
          "add",
          "--detach",
          "--",
          opts.worktreePath,
          opts.repoRef
        ]
      : [
          "-c",
          "core.hooksPath=/dev/null",
          "-C",
          opts.repoDir,
          "worktree",
          "add",
          "-b",
          opts.branchName,
          "--",
          opts.worktreePath,
          opts.repoRef
        ];

    const res = await runBoundedProcess(
      this.#spawner,
      this.#gitBinary,
      args,
      opts.repoDir,
      MAX_DIFF_STAT_BYTES,
      this.#timeoutMs
    );
    if (res.exitCode !== 0) {
      throw new StorageError(`git worktree add failed (${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async diffStat(worktreePath: string): Promise<string> {
    if (!fs.existsSync(worktreePath)) {
      return "";
    }
    try {
      const res = await runBoundedProcess(
        this.#spawner,
        this.#gitBinary,
        ["-c", "core.hooksPath=/dev/null", "-C", worktreePath, "diff", "--stat"],
        worktreePath,
        MAX_DIFF_STAT_BYTES,
        this.#timeoutMs
      );
      return res.exitCode === 0 ? res.stdout.trim() : "";
    } catch {
      return "";
    }
  }

  async removeWorktree(opts: {
    readonly repoDir: string;
    readonly worktreePath: string;
    readonly branchName?: string;
  }): Promise<void> {
    try {
      await runBoundedProcess(
        this.#spawner,
        this.#gitBinary,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-C",
          opts.repoDir,
          "worktree",
          "remove",
          "--force",
          "--",
          opts.worktreePath
        ],
        opts.repoDir,
        MAX_DIFF_STAT_BYTES,
        this.#timeoutMs
      );
    } catch {
      // Fall through to filesystem cleanup.
    }
    if (fs.existsSync(opts.worktreePath)) {
      fs.rmSync(opts.worktreePath, { recursive: true, force: true });
    }
    if (opts.branchName && SAFE_REF_PATTERN.test(opts.branchName)) {
      try {
        await runBoundedProcess(
          this.#spawner,
          this.#gitBinary,
          ["-c", "core.hooksPath=/dev/null", "-C", opts.repoDir, "branch", "-D", "--", opts.branchName],
          opts.repoDir,
          MAX_DIFF_STAT_BYTES,
          this.#timeoutMs
        );
      } catch {
        // Ignore missing branch on detached worktree.
      }
    }
  }
}

function defaultChildSpawner(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return spawn(command, args, options);
}

function ensureContainedPath(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PathTraversalError(`Path "${candidatePath}" escapes root "${rootDir}"`);
  }
  return resolvedCandidate;
}

const StreamJsonEventSchema = z.looseObject({
  type: z.string().optional(),
  phase: z.enum(["planning", "coding", "testing", "finalizing"]).optional(),
  summary: z.string().optional(),
  result: z.string().optional(),
  message: z.string().optional(),
  quota_exhausted: z.boolean().optional(),
  retry_after_ms: z.number().nullable().optional(),
  retry_after_seconds: z.number().nullable().optional(),
  opaque_error: z.boolean().optional(),
  error_code: z.string().nullable().optional(),
  error_kind: z.string().nullable().optional(),
  error: z
    .object({
      code: z.string().nullable().optional(),
      kind: z.string().nullable().optional(),
      message: z.string().nullable().optional(),
      status: z.number().nullable().optional(),
      retry_after_ms: z.number().nullable().optional(),
      retry_after_seconds: z.number().nullable().optional(),
      opaque_error: z.boolean().optional()
    })
    .optional()
});

function boundErrorCode(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "QUOTA_EXHAUSTED";
  }
  return trimmed.slice(0, 128);
}

function parseRetryAfterMs(rawMs: number | null | undefined, rawSec: number | null | undefined): number | null {
  if (typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs >= 0) {
    return Math.trunc(rawMs);
  }
  if (typeof rawSec === "number" && Number.isFinite(rawSec) && rawSec >= 0) {
    return Math.trunc(rawSec * 1000);
  }
  return null;
}

function detectQuotaFromText(line: string): ParsedStreamOutcome["quotaError"] {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsedJson: unknown = JSON.parse(trimmed);
      const parsed = StreamJsonEventSchema.safeParse(parsedJson);
      if (parsed.success) {
        const d = parsed.data;
        const errCodeRaw = d.error_code ?? d.error?.code ?? "";
        const errMsg = `${d.message ?? ""} ${d.error?.message ?? ""}`;
        const isQuota =
          d.quota_exhausted === true ||
          d.type === "quota_exhausted" ||
          d.error?.status === 429 ||
          /QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|RATE_LIMIT|TOO_MANY_REQUESTS|DAILY_QUOTA/i.test(errCodeRaw) ||
          /quota\s+exhausted|rate\s+limit|resource_exhausted|429/i.test(errMsg);
        if (isQuota) {
          const retryAfterMs = parseRetryAfterMs(
            d.retry_after_ms ?? d.error?.retry_after_ms,
            d.retry_after_seconds ?? d.error?.retry_after_seconds
          );
          const opaqueError = d.opaque_error ?? d.error?.opaque_error ?? retryAfterMs === null;
          const resolvedKind = d.error_kind ?? d.error?.kind ?? undefined;
          return {
            retry_after_ms: retryAfterMs,
            opaque_error: opaqueError,
            error_code: boundErrorCode(errCodeRaw || "QUOTA_EXHAUSTED"),
            ...(resolvedKind ? { error_kind: resolvedKind } : {})
          };
        }
      }
    } catch {
      // Fall back to line-pattern inspection.
    }
  }

  if (/RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|RATE_LIMIT_EXCEEDED|429 Too Many Requests/i.test(trimmed)) {
    const retryMatch = /retry[_ -]?after[_:= ]+(\d+)\s*(ms|s)?/i.exec(trimmed);
    let retryAfterMs: number | null = null;
    if (retryMatch) {
      const num = Number.parseInt(retryMatch[1]!, 10);
      if (Number.isFinite(num) && num >= 0) {
        retryAfterMs = retryMatch[2]?.toLowerCase() === "s" ? num * 1000 : num;
      }
    }
    const codeMatch = /\b([A-Z0-9_]{3,64}(?:EXHAUSTED|LIMIT|429)[A-Z0-9_]*)\b/.exec(trimmed);
    return {
      retry_after_ms: retryAfterMs,
      opaque_error: retryAfterMs === null,
      error_code: boundErrorCode(codeMatch?.[1] ?? "RESOURCE_EXHAUSTED")
    };
  }

  return null;
}

function isLoopbackWsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Workstation execution engine and /bridge/ws WebSocket client.
 * Zero imports from VPS SQLite or Slices 01-04.
 */
export class WorkstationRunnerClient implements WorkstationExecutorAdapter {
  readonly #options: WorkstationRunnerOptions;
  readonly #clock: Clock;
  readonly #monotonicNowMs: () => number;
  readonly #logger: Logger;
  readonly #ledger: AtomicWorkstationLedger;
  readonly #credentialProvider: AccountCredentialProvider;
  readonly #spawner: ChildSpawner;
  readonly #worktreeRunner: GitWorktreeRunner;
  readonly #createWebSocket: WebSocketFactory;
  readonly #heartbeatIntervalMs: number;
  readonly #sleepCheckIntervalMs: number;
  readonly #sleepJumpThresholdMs: number;
  readonly #killGraceMs: number;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #supportedHarnesses: readonly string[];
  readonly #activeExecutionsByJobId = new Map<string, ActiveExecutionState>();
  readonly #activeIdempotencyKeys = new Set<string>();
  readonly #inFlightPromises = new Map<string, Promise<BridgeCompletionEvent>>();
  readonly #pendingAborts = new Map<string, string>();
  readonly #orphanJobIdsForCleanup = new Set<string>();

  #sessionEpoch = 0;
  #ws: WebSocketLike | null = null;
  #stopped = false;
  #started = false;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempt = 0;

  constructor(options: WorkstationRunnerOptions) {
    if (!SAFE_PATH_SEGMENT_RE.test(options.workerId)) {
      throw new ValidationError(`Invalid workerId "${options.workerId}"`);
    }
    this.#options = options;
    this.#clock = options.clock ?? new SystemClock();
    this.#monotonicNowMs = options.monotonicNowMs ?? (() => Math.trunc(performance.now()));
    this.#logger = options.logger ?? createRedactingLogger({ component: "workstation-runner", clock: this.#clock });
    this.#ledger = new AtomicWorkstationLedger(
      options.ledgerPath,
      this.#clock,
      options.ledgerTtlMs ?? DEFAULT_LEDGER_TTL_MS
    );
    this.#credentialProvider =
      options.credentialProvider ??
      new LocalAccountCredentialProvider({
        ...(options.accounts ? { profiles: options.accounts } : {}),
        ...(options.fallbackProfile ? { fallbackProfile: options.fallbackProfile } : {}),
        ...(options.multiProfileSupported !== undefined ? { multiProfileSupported: options.multiProfileSupported } : {}),
        ...(options.keyringProbe ? { keyringProbe: options.keyringProbe } : {}),
        logger: this.#logger
      });
    this.#spawner = options.childSpawner ?? defaultChildSpawner;
    this.#worktreeRunner =
      options.gitWorktreeRunner ?? new NodeGitWorktreeRunner(options.gitBinary ?? "git", this.#spawner);
    this.#createWebSocket =
      options.createWebSocket ?? ((url, wsOpts) => new WebSocket(url, wsOpts) as unknown as WebSocketLike);

    const rawHeartbeat = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    if (!options.allowFastTimersForTest && (rawHeartbeat < MIN_HEARTBEAT_INTERVAL_MS || rawHeartbeat > MAX_HEARTBEAT_INTERVAL_MS)) {
      throw new ValidationError(
        `heartbeatIntervalMs must be within [${MIN_HEARTBEAT_INTERVAL_MS}, ${MAX_HEARTBEAT_INTERVAL_MS}]`
      );
    }
    this.#heartbeatIntervalMs = rawHeartbeat;
    this.#sleepCheckIntervalMs = options.sleepCheckIntervalMs ?? DEFAULT_SLEEP_CHECK_INTERVAL_MS;
    this.#sleepJumpThresholdMs = options.sleepJumpThresholdMs ?? DEFAULT_SLEEP_JUMP_THRESHOLD_MS;
    this.#killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.#supportedHarnesses = options.supportedHarnesses ? [...options.supportedHarnesses] : ["agy"];

    this.#reconcileStaleLedgerJobsOnBoot();
    this.#sessionEpoch = this.#ledger.initSessionEpoch(this.#activeIdempotencyKeys);
  }

  #reconcileStaleLedgerJobsOnBoot(): void {
    const nowMs = this.#clock.nowMs();
    const ledger = this.#ledger.load();
    const defaultCmd = truncateUtf8WithoutSplitting(
      Buffer.from(`${this.#options.agyBinary ?? "agy"} -p --output-format stream-json -- <prompt>`, "utf8"),
      1024
    ).text;
    for (const entry of Object.values(ledger.jobs)) {
      if (
        (entry.state === "RECEIVED" || entry.state === "RUNNING") &&
        !this.#activeIdempotencyKeys.has(entry.idempotency_key)
      ) {
        const crashedResult: JobResultPayload = {
          job_id: entry.job_id,
          exec_id: entry.exec_id,
          idempotency_key: entry.idempotency_key,
          account_id: entry.account_id,
          status: "FAILED",
          exit_code: 1,
          command: defaultCmd,
          summary: "RUNNER_CRASHED_BEFORE_COMPLETION",
          diff_stat: "",
          evidence_chunk_utf8: "",
          evidence_truncated: false,
          finished_at_ms: nowMs
        };
        this.#ledger.upsertJob(
          {
            job_id: entry.job_id,
            exec_id: entry.exec_id,
            idempotency_key: entry.idempotency_key,
            account_id: entry.account_id,
            state: "FAILED",
            received_at_ms: entry.received_at_ms,
            ...(entry.started_at_ms !== undefined ? { started_at_ms: entry.started_at_ms } : {}),
            updated_at_ms: nowMs,
            ...(entry.worktree_path !== undefined ? { worktree_path: entry.worktree_path } : {}),
            result: crashedResult
          },
          this.#activeIdempotencyKeys
        );
        if (entry.worktree_path && SAFE_JOB_ID_RE.test(entry.job_id)) {
          this.#orphanJobIdsForCleanup.add(entry.job_id);
        }
      }
    }
  }

  get sessionEpoch(): number {
    return this.#sessionEpoch;
  }

  get ledger(): AtomicWorkstationLedger {
    return this.#ledger;
  }

  get credentials(): AccountCredentialProvider {
    return this.#credentialProvider;
  }

  isConnected(): boolean {
    return this.#ws !== null && this.#ws.readyState === WebSocket.OPEN;
  }

  async start(): Promise<void> {
    if (this.#started) {
      return;
    }
    if (!this.#options.bridgeUrl) {
      throw new ValidationError("bridgeUrl is required to start WebSocket bridge client");
    }
    if (!this.#options.authToken || this.#options.authToken.trim().length === 0) {
      throw new SecurityError("authToken is required to connect to /bridge/ws");
    }
    const parsedUrl = new URL(this.#options.bridgeUrl);
    if (parsedUrl.protocol !== "wss:" && !(this.#options.allowInsecureWsForTest && isLoopbackWsUrl(this.#options.bridgeUrl))) {
      throw new SecurityError("Bridge WebSocket URL must use wss:// (plain ws:// is blocked outside test loopback)");
    }

    this.#stopped = false;
    this.#started = true;
    if (this.#credentialProvider instanceof LocalAccountCredentialProvider) {
      await this.#credentialProvider.initialize();
    }
    if (this.#orphanJobIdsForCleanup.size > 0) {
      for (const orphanJobId of [...this.#orphanJobIdsForCleanup]) {
        this.#orphanJobIdsForCleanup.delete(orphanJobId);
        try {
          await this.cleanupWorktree(orphanJobId);
        } catch (err) {
          this.#logger.warn("Best-effort orphaned worktree cleanup failed on boot", {
            jobId: orphanJobId,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }
    await this.#connectOnce();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    for (const active of [...this.#activeExecutionsByJobId.values()]) {
      active.abort("Runner stopping", "ABORT");
    }
    if (this.#ws !== null) {
      const socket = this.#ws;
      this.#ws = null;
      try {
        socket.close(1000, "RUNNER_SHUTDOWN");
      } catch {
        socket.terminate();
      }
    }
    if (this.#inFlightPromises.size > 0) {
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const gracePromise = new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, this.#killGraceMs + 500);
        graceTimer.unref?.();
      });
      await Promise.race([Promise.allSettled([...this.#inFlightPromises.values()]), gracePromise]);
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
      }
    }
    this.#pendingAborts.clear();
  }

  async executeJob(req: BridgeDispatchRequest, callbacks: ExecutorCallbacks): Promise<BridgeCompletionEvent> {
    const validated = parseOrThrow(
      JobDispatchFrameSchema,
      {
        type: "JOB_DISPATCH",
        dispatched_at_ms: this.#clock.nowMs(),
        ...req
      },
      "Invalid BridgeDispatchRequest"
    );

    if (!SAFE_JOB_ID_RE.test(validated.job_id)) {
      throw new ValidationError(`Unsafe job_id "${validated.job_id}"`);
    }

    const existing = this.#ledger.getJob(validated.idempotency_key);
    if (existing) {
      if (existing.result) {
        return existing.result;
      }
      if (existing.quota) {
        callbacks.onQuotaExhausted(existing.quota);
        return this.#syntheticTerminalEvent(validated, "FAILED", -1, existing.quota.error_code, "");
      }
      if (existing.paused_sleep) {
        callbacks.onPausedSleep(existing.paused_sleep);
        return this.#syntheticTerminalEvent(validated, "ABORTED", -1, "PAUSED_SLEEP", "");
      }
      const inFlight = this.#inFlightPromises.get(validated.idempotency_key);
      if (inFlight) {
        return inFlight;
      }
    }

    const receivedAtMs = existing?.received_at_ms ?? this.#clock.nowMs();
    if (!existing) {
      this.#ledger.upsertJob(
        {
          job_id: validated.job_id,
          exec_id: validated.exec_id,
          idempotency_key: validated.idempotency_key,
          account_id: validated.account_id,
          state: "RECEIVED",
          received_at_ms: receivedAtMs,
          updated_at_ms: receivedAtMs
        },
        this.#activeIdempotencyKeys
      );
    }

    const promise = this.#runJob(validated, receivedAtMs, callbacks);
    this.#inFlightPromises.set(validated.idempotency_key, promise);
    try {
      return await promise;
    } finally {
      this.#inFlightPromises.delete(validated.idempotency_key);
    }
  }

  async abortJob(jobId: string, reason: string): Promise<void> {
    const active = this.#activeExecutionsByJobId.get(jobId);
    if (!active) {
      if (this.#ledger.hasTerminalJobByJobId(jobId)) {
        return;
      }
      if (!this.#pendingAborts.has(jobId) && this.#pendingAborts.size >= MAX_PENDING_ABORTS) {
        const oldest = this.#pendingAborts.keys().next().value;
        if (oldest !== undefined) {
          this.#pendingAborts.delete(oldest);
        }
      }
      this.#pendingAborts.set(jobId, reason);
      return;
    }
    active.abort(reason, "ABORT");
  }

  async queryLocalJob(
    idempotencyKey: string,
    requestId: string = randomUUID(),
    jobIdHint: string = "unknown"
  ): Promise<BridgeQueryJobResult> {
    const validKey = parseOrThrow(z.string().min(1), idempotencyKey, "Invalid idempotencyKey");
    const entry = this.#ledger.getJob(validKey);
    const nowMs = this.#clock.nowMs();

    if (!entry) {
      return {
        request_id: requestId,
        idempotency_key: validKey,
        job_id: jobIdHint,
        state: "UNKNOWN",
        responded_at_ms: nowMs
      };
    }

    if ((entry.state === "RECEIVED" || entry.state === "RUNNING") && !this.#activeIdempotencyKeys.has(entry.idempotency_key)) {
      const defaultCmd = truncateUtf8WithoutSplitting(
        Buffer.from(`${this.#options.agyBinary ?? "agy"} -p --output-format stream-json -- <prompt>`, "utf8"),
        1024
      ).text;
      const crashedResult: JobResultPayload = entry.result ?? {
        job_id: entry.job_id,
        exec_id: entry.exec_id,
        idempotency_key: entry.idempotency_key,
        account_id: entry.account_id,
        status: "FAILED",
        exit_code: 1,
        command: defaultCmd,
        summary: "RUNNER_CRASHED_BEFORE_COMPLETION",
        diff_stat: "",
        evidence_chunk_utf8: "",
        evidence_truncated: false,
        finished_at_ms: nowMs
      };
      this.#ledger.upsertJob(
        {
          job_id: entry.job_id,
          exec_id: entry.exec_id,
          idempotency_key: entry.idempotency_key,
          account_id: entry.account_id,
          state: "FAILED",
          received_at_ms: entry.received_at_ms,
          ...(entry.started_at_ms !== undefined ? { started_at_ms: entry.started_at_ms } : {}),
          updated_at_ms: nowMs,
          ...(entry.worktree_path !== undefined ? { worktree_path: entry.worktree_path } : {}),
          result: crashedResult
        },
        this.#activeIdempotencyKeys
      );
      return {
        request_id: requestId,
        idempotency_key: entry.idempotency_key,
        job_id: entry.job_id,
        state: "FAILED",
        result: crashedResult,
        responded_at_ms: nowMs
      };
    }

    return {
      request_id: requestId,
      idempotency_key: entry.idempotency_key,
      job_id: entry.job_id,
      state: entry.state,
      ...(entry.result ? { result: entry.result } : {}),
      ...(entry.quota ? { quota: entry.quota } : {}),
      responded_at_ms: nowMs
    };
  }

  async cleanupWorktree(jobId: string): Promise<void> {
    if (!SAFE_JOB_ID_RE.test(jobId)) {
      throw new ValidationError(`Unsafe job_id "${jobId}"`);
    }
    const worktreePath = ensureContainedPath(this.#options.worktreesDir, path.join(this.#options.worktreesDir, jobId));
    const branchName = `narin/${jobId}`;
    await this.#worktreeRunner.removeWorktree({
      repoDir: this.#options.repoDir,
      worktreePath,
      branchName
    });
  }

  async #runJob(
    req: JobDispatchFrame,
    receivedAtMs: number,
    callbacks: ExecutorCallbacks
  ): Promise<BridgeCompletionEvent> {
    const worktreePath = ensureContainedPath(this.#options.worktreesDir, path.join(this.#options.worktreesDir, req.job_id));
    const branchName = `narin/${req.job_id}`;
    const detach = this.#options.detachWorktree ?? true;
    let worktreeCreated = false;
    let worktreeCleaned = false;
    let keepWorktree = false;

    this.#activeIdempotencyKeys.add(req.idempotency_key);
    try {
      const abortOnStopIfNeeded = async (reason: string): Promise<BridgeCompletionEvent | null> => {
        if (!this.#stopped) {
          return null;
        }
        const abortedAtMs = this.#clock.nowMs();
        const abortedResult = this.#syntheticTerminalEvent(req, "ABORTED", -1, reason, "");
        this.#ledger.upsertJob(
          {
            job_id: req.job_id,
            exec_id: req.exec_id,
            idempotency_key: req.idempotency_key,
            account_id: req.account_id,
            state: "ABORTED",
            received_at_ms: receivedAtMs,
            updated_at_ms: abortedAtMs,
            worktree_path: worktreePath,
            result: abortedResult
          },
          this.#activeIdempotencyKeys
        );
        if (worktreeCreated && !worktreeCleaned) {
          await this.#worktreeRunner.removeWorktree({
            repoDir: this.#options.repoDir,
            worktreePath,
            branchName
          });
          worktreeCleaned = true;
        }
        return abortedResult;
      };

      const preSetupStop = await abortOnStopIfNeeded("Runner stopping before worktree setup");
      if (preSetupStop !== null) {
        return preSetupStop;
      }

      fs.mkdirSync(this.#options.worktreesDir, { recursive: true });
      await this.#worktreeRunner.createWorktree({
        repoDir: this.#options.repoDir,
        worktreePath,
        branchName,
        repoRef: req.repo_ref,
        detach
      });
      worktreeCreated = true;

      const postWorktreeStop = await abortOnStopIfNeeded("Runner stopping after worktree setup");
      if (postWorktreeStop !== null) {
        return postWorktreeStop;
      }

      this.#injectPermissionsSettings(worktreePath, req.permissions_allow);
      const profile = await this.#credentialProvider.prepareProfile(req.account_id);

      const postProfileStop = await abortOnStopIfNeeded("Runner stopping before agy spawn");
      if (postProfileStop !== null) {
        return postProfileStop;
      }

      const pendingAbortReason = this.#pendingAborts.get(req.job_id);
      if (pendingAbortReason !== undefined) {
        this.#pendingAborts.delete(req.job_id);
        const abortedAtMs = this.#clock.nowMs();
        const abortedResult = this.#syntheticTerminalEvent(
          req,
          "ABORTED",
          -1,
          pendingAbortReason || "Aborted during worktree setup",
          ""
        );
        this.#ledger.upsertJob(
          {
            job_id: req.job_id,
            exec_id: req.exec_id,
            idempotency_key: req.idempotency_key,
            account_id: req.account_id,
            state: "ABORTED",
            received_at_ms: receivedAtMs,
            updated_at_ms: abortedAtMs,
            worktree_path: worktreePath,
            result: abortedResult
          },
          this.#activeIdempotencyKeys
        );
        await this.#worktreeRunner.removeWorktree({
          repoDir: this.#options.repoDir,
          worktreePath,
          branchName
        });
        worktreeCleaned = true;
        return abortedResult;
      }

      const startedAtMs = this.#clock.nowMs();
      this.#ledger.upsertJob(
        {
          job_id: req.job_id,
          exec_id: req.exec_id,
          idempotency_key: req.idempotency_key,
          account_id: req.account_id,
          state: "RUNNING",
          received_at_ms: receivedAtMs,
          started_at_ms: startedAtMs,
          updated_at_ms: startedAtMs,
          worktree_path: worktreePath
        },
        this.#activeIdempotencyKeys
      );

      callbacks.onStarted(worktreePath, startedAtMs);

      const outcome = await this.#spawnAndStreamAgy(req, receivedAtMs, startedAtMs, worktreePath, branchName, profile.envOverrides, callbacks);
      keepWorktree = !detach && outcome.status === "SUCCEEDED";
      return outcome;
    } catch (err) {
      const finishedAtMs = this.#clock.nowMs();
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      const failedResult: JobResultPayload = {
        job_id: req.job_id,
        exec_id: req.exec_id,
        idempotency_key: req.idempotency_key,
        account_id: req.account_id,
        status: "FAILED",
        exit_code: -1,
        command: truncateUtf8WithoutSplitting(
          Buffer.from(`${this.#options.agyBinary ?? "agy"} -p --output-format stream-json -- <prompt>`, "utf8"),
          1024
        ).text,
        summary: truncateUtf8WithoutSplitting(Buffer.from(message, "utf8"), 16_384).text,
        diff_stat: "",
        evidence_chunk_utf8: truncateUtf8WithoutSplitting(Buffer.from(message, "utf8"), MAX_EVIDENCE_CHUNK_BYTES).text,
        evidence_truncated: false,
        finished_at_ms: finishedAtMs
      };
      this.#ledger.upsertJob(
        {
          job_id: req.job_id,
          exec_id: req.exec_id,
          idempotency_key: req.idempotency_key,
          account_id: req.account_id,
          state: "FAILED",
          received_at_ms: receivedAtMs,
          updated_at_ms: finishedAtMs,
          worktree_path: worktreePath,
          result: failedResult
        },
        this.#activeIdempotencyKeys
      );
      return failedResult;
    } finally {
      if (worktreeCreated && !worktreeCleaned && !keepWorktree) {
        try {
          await this.#worktreeRunner.removeWorktree({
            repoDir: this.#options.repoDir,
            worktreePath,
            branchName
          });
          worktreeCleaned = true;
        } catch (cleanupErr) {
          this.#logger.warn("Worktree cleanup failed", {
            jobId: req.job_id,
            worktreePath,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          });
        }
      }
      this.#pendingAborts.delete(req.job_id);
      this.#activeExecutionsByJobId.delete(req.job_id);
      this.#activeIdempotencyKeys.delete(req.idempotency_key);
    }
  }

  #injectPermissionsSettings(worktreePath: string, permissionsAllow: readonly string[]): void {
    const realWorktree = fs.realpathSync(worktreePath);
    const relPath = this.#options.settingsRelPath ?? path.join(".agy", "settings.json");
    const targetPath = ensureContainedPath(realWorktree, path.join(realWorktree, relPath));

    const relSegments = path.relative(realWorktree, targetPath).split(path.sep);
    let cursor = realWorktree;
    for (let i = 0; i < relSegments.length; i += 1) {
      const seg = relSegments[i]!;
      if (seg.length === 0 || seg === "." || seg === "..") {
        throw new PathTraversalError(`Invalid worktree settings path segment "${seg}"`);
      }
      cursor = path.join(cursor, seg);
      try {
        const lstat = fs.lstatSync(cursor);
        if (lstat.isSymbolicLink()) {
          throw new PathTraversalError(`Symlink forbidden in worktree settings path: "${cursor}"`);
        }
        if (i < relSegments.length - 1 && !lstat.isDirectory()) {
          throw new PathTraversalError(`Expected directory in worktree settings path: "${cursor}"`);
        }
        if (i === relSegments.length - 1 && !lstat.isFile()) {
          throw new PathTraversalError(`Worktree settings target is not a regular file: "${cursor}"`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
    }

    const parentDir = path.dirname(targetPath);
    fs.mkdirSync(parentDir, { recursive: true });
    const realParent = fs.realpathSync(parentDir);
    const parentRel = path.relative(realWorktree, realParent);
    if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
      throw new PathTraversalError(`Worktree settings parent escapes worktree root: "${realParent}"`);
    }

    let existing: Record<string, unknown> = {};
    let targetExists = false;
    try {
      const targetStat = fs.lstatSync(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new PathTraversalError(`Worktree settings target must be a regular non-symlink file: "${targetPath}"`);
      }
      targetExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    if (targetExists) {
      try {
        const raw: unknown = JSON.parse(fs.readFileSync(targetPath, "utf8"));
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          existing = raw as Record<string, unknown>;
        }
      } catch {
        existing = {};
      }
    }
    const existingPerms =
      typeof existing["permissions"] === "object" && existing["permissions"] !== null && !Array.isArray(existing["permissions"])
        ? (existing["permissions"] as Record<string, unknown>)
        : {};
    const nextSettings = {
      ...existing,
      permissions: {
        ...existingPerms,
        allow: [...permissionsAllow]
      }
    };
    writeFileAtomicSync(targetPath, JSON.stringify(nextSettings, null, 2));
  }

  #spawnAndStreamAgy(
    req: JobDispatchFrame,
    receivedAtMs: number,
    startedAtMs: number,
    worktreePath: string,
    branchName: string,
    envOverrides: Readonly<Record<string, string>>,
    callbacks: ExecutorCallbacks
  ): Promise<BridgeCompletionEvent> {
    const agyBinary = this.#options.agyBinary ?? "agy";
    const args: string[] = ["-p"];
    if (req.model_hint !== undefined) {
      if (!SAFE_MODEL_HINT_PATTERN.test(req.model_hint)) {
        throw new ValidationError(`Unsafe model_hint "${req.model_hint}"`);
      }
      args.push("--model", req.model_hint);
    }
    args.push("--output-format", "stream-json", "--", req.prompt);

    const commandLabel = req.model_hint
      ? `${agyBinary} -p --model ${req.model_hint} --output-format stream-json -- <prompt>`
      : `${agyBinary} -p --output-format stream-json -- <prompt>`;

    const child = this.#spawner(agyBinary, args, {
      cwd: worktreePath,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildWorkstationChildEnv(envOverrides),
      detached: process.platform !== "win32",
      windowsHide: true
    });

    const evidence = new BoundedEvidenceAccumulator(MAX_EVIDENCE_CHUNK_BYTES);
    const streamOutcome: ParsedStreamOutcome = {
      phase: "coding",
      eventsSinceHeartbeat: 0,
      lastSummary: "",
      quotaError: null
    };

    const startMonoMs = this.#monotonicNowMs();
    let lastActivityMonoMs = startMonoMs;
    let lastTickWallMs = this.#clock.nowMs();
    let lastTickMonoMs = startMonoMs;
    let stdoutRemainder = "";
    let stderrRemainder = "";

    let terminationKind: "NONE" | "ABORT" | "SLEEP" | "IDLE_TIMEOUT" | "TIMEOUT" = "NONE";
    let terminationReason = "";
    let detectedSleepJumpMs = 0;
    let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const killChildOrGroup = (sig: NodeJS.Signals): void => {
      if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
        } catch {
          // Ignore ESRCH on mocked or non-group child handles.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Best-effort signal delivery.
      }
    };

    const triggerKill = (reason: string, kind: "ABORT" | "SLEEP" | "IDLE_TIMEOUT" | "TIMEOUT"): void => {
      if (terminationKind !== "NONE") {
        return;
      }
      terminationKind = kind;
      terminationReason = reason;
      killChildOrGroup("SIGTERM");
      killGraceTimer = setTimeout(() => {
        killChildOrGroup("SIGKILL");
      }, this.#killGraceMs);
      killGraceTimer.unref?.();
    };

    this.#activeExecutionsByJobId.set(req.job_id, {
      jobId: req.job_id,
      execId: req.exec_id,
      idempotencyKey: req.idempotency_key,
      accountId: req.account_id,
      worktreePath,
      branchName,
      abort: triggerKill
    });

    const processLine = (rawLine: string): void => {
      const scrubbedLine = redactSecrets(rawLine);
      if (scrubbedLine.length > 0) {
        evidence.append(Buffer.from(`${scrubbedLine}\n`, "utf8"));
      }
      const line = rawLine.trim();
      if (line.length === 0) {
        return;
      }
      streamOutcome.eventsSinceHeartbeat++;

      if (line.startsWith("{")) {
        try {
          const parsedJson: unknown = JSON.parse(line);
          const parsed = StreamJsonEventSchema.safeParse(parsedJson);
          if (parsed.success) {
            if (parsed.data.phase) {
              streamOutcome.phase = parsed.data.phase;
            }
            if (parsed.data.summary) {
              streamOutcome.lastSummary = truncateUtf8WithoutSplitting(
                Buffer.from(parsed.data.summary, "utf8"),
                16_384
              ).text;
            } else if (parsed.data.result) {
              streamOutcome.lastSummary = truncateUtf8WithoutSplitting(
                Buffer.from(parsed.data.result, "utf8"),
                16_384
              ).text;
            }
          }
        } catch {
          // Ignore non-JSON lines for phase extraction.
        }
      }

      if (!streamOutcome.quotaError) {
        const quota = detectQuotaFromText(line);
        if (quota) {
          streamOutcome.quotaError = quota;
        }
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const createStreamChunkHandler =
      (decoder: StringDecoder, getRemainder: () => string, setRemainder: (next: string) => void) =>
      (chunk: Buffer | string): void => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        const nowMono = this.#monotonicNowMs();
        lastActivityMonoMs = nowMono;

        const text = decoder.write(buf);
        const combined = getRemainder() + text;
        const lines = combined.split(/\r?\n/);
        let remainder = lines.pop() ?? "";
        for (const line of lines) {
          processLine(line);
        }
        if (remainder.length > MAX_LINE_BUFFER_BYTES) {
          processLine(remainder.slice(0, MAX_LINE_BUFFER_BYTES));
          remainder = "";
        }
        setRemainder(remainder);
      };

    child.stdout?.on(
      "data",
      createStreamChunkHandler(
        stdoutDecoder,
        () => stdoutRemainder,
        (next) => {
          stdoutRemainder = next;
        }
      )
    );
    child.stderr?.on(
      "data",
      createStreamChunkHandler(
        stderrDecoder,
        () => stderrRemainder,
        (next) => {
          stderrRemainder = next;
        }
      )
    );

    return new Promise<BridgeCompletionEvent>((resolve) => {
      const heartbeatTimer = setInterval(() => {
        if (settled || terminationKind !== "NONE") {
          return;
        }
        const nowMs = this.#clock.nowMs();
        const hb: BridgeHeartbeatEvent = {
          job_id: req.job_id,
          exec_id: req.exec_id,
          idempotency_key: req.idempotency_key,
          phase: streamOutcome.phase,
          stream_events_delta: streamOutcome.eventsSinceHeartbeat,
          elapsed_ms: Math.max(0, nowMs - startedAtMs),
          sent_at_ms: nowMs
        };
        streamOutcome.eventsSinceHeartbeat = 0;
        callbacks.onHeartbeat(hb);
      }, this.#heartbeatIntervalMs);
      heartbeatTimer.unref?.();

      const watchdogTimer = setInterval(() => {
        if (settled || terminationKind !== "NONE") {
          return;
        }
        const wallNow = this.#clock.nowMs();
        const monoNow = this.#monotonicNowMs();

        const wallOvershoot = wallNow - lastTickWallMs - this.#sleepCheckIntervalMs;
        const monoOvershoot = monoNow - lastTickMonoMs - this.#sleepCheckIntervalMs;
        const monotonicDrift = Math.abs(wallNow - lastTickWallMs - (monoNow - lastTickMonoMs));
        lastTickWallMs = wallNow;
        lastTickMonoMs = monoNow;

        const maxJump = Math.max(wallOvershoot, monoOvershoot, monotonicDrift);
        if (
          wallOvershoot > this.#sleepJumpThresholdMs ||
          monoOvershoot > this.#sleepJumpThresholdMs ||
          monotonicDrift > this.#sleepJumpThresholdMs
        ) {
          detectedSleepJumpMs = Math.max(Math.trunc(maxJump), 15_001);
          triggerKill(`Host sleep jump detected (${detectedSleepJumpMs} ms)`, "SLEEP");
          return;
        }

        if (monoNow - lastActivityMonoMs >= req.stream_idle_timeout_ms) {
          triggerKill(`Stream idle timeout exceeded (${req.stream_idle_timeout_ms} ms)`, "IDLE_TIMEOUT");
          return;
        }

        if (monoNow - startMonoMs >= req.timeout_ms) {
          triggerKill(`Job timeout exceeded (${req.timeout_ms} ms)`, "TIMEOUT");
        }
      }, this.#sleepCheckIntervalMs);
      watchdogTimer.unref?.();

      const cleanupTimers = (): void => {
        clearInterval(heartbeatTimer);
        clearInterval(watchdogTimer);
        if (killGraceTimer !== null) {
          clearTimeout(killGraceTimer);
          killGraceTimer = null;
        }
      };

      const finish = async (exitCode: number, spawnError?: Error): Promise<void> => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimers();

        stdoutRemainder += stdoutDecoder.end();
        stderrRemainder += stderrDecoder.end();
        if (stdoutRemainder.length > 0) {
          processLine(stdoutRemainder);
          stdoutRemainder = "";
        }
        if (stderrRemainder.length > 0) {
          processLine(stderrRemainder);
          stderrRemainder = "";
        }

        const finishedAtMs = this.#clock.nowMs();
        const boundedEvidence = evidence.finalize();
        const diffStat = await this.#worktreeRunner.diffStat(worktreePath);

        if (terminationKind === "SLEEP") {
          const pausedSleepPayload = {
            job_id: req.job_id,
            exec_id: req.exec_id,
            idempotency_key: req.idempotency_key,
            detected_jump_ms: detectedSleepJumpMs,
            action_taken: "ABORTED_LOCAL_CHILD" as const,
            occurred_at_ms: finishedAtMs
          };
          this.#ledger.upsertJob(
            {
              job_id: req.job_id,
              exec_id: req.exec_id,
              idempotency_key: req.idempotency_key,
              account_id: req.account_id,
              state: "PAUSED_SLEEP",
              received_at_ms: receivedAtMs,
              started_at_ms: startedAtMs,
              updated_at_ms: finishedAtMs,
              worktree_path: worktreePath,
              paused_sleep: pausedSleepPayload
            },
            this.#activeIdempotencyKeys
          );
          callbacks.onPausedSleep(pausedSleepPayload);
          resolve(
            this.#syntheticTerminalEvent(
              req,
              "ABORTED",
              exitCode,
              `PAUSED_SLEEP: ${terminationReason}`,
              diffStat,
              boundedEvidence.text,
              boundedEvidence.truncated,
              finishedAtMs,
              commandLabel
            )
          );
          return;
        }

        if (streamOutcome.quotaError && terminationKind === "NONE" && exitCode !== 0) {
          const scrubbedErrorCode = boundErrorCode(redactSecrets(streamOutcome.quotaError.error_code));
          const scrubbedErrorKind = streamOutcome.quotaError.error_kind
            ? redactSecrets(streamOutcome.quotaError.error_kind).slice(0, 128)
            : undefined;
          const quotaPayload = {
            job_id: req.job_id,
            exec_id: req.exec_id,
            idempotency_key: req.idempotency_key,
            account_id: req.account_id,
            retry_after_ms: streamOutcome.quotaError.retry_after_ms,
            opaque_error: streamOutcome.quotaError.opaque_error,
            error_code: scrubbedErrorCode,
            ...(scrubbedErrorKind ? { error_kind: scrubbedErrorKind } : {}),
            occurred_at_ms: finishedAtMs
          };
          this.#ledger.upsertJob(
            {
              job_id: req.job_id,
              exec_id: req.exec_id,
              idempotency_key: req.idempotency_key,
              account_id: req.account_id,
              state: "QUOTA_EXHAUSTED",
              received_at_ms: receivedAtMs,
              started_at_ms: startedAtMs,
              updated_at_ms: finishedAtMs,
              worktree_path: worktreePath,
              quota: quotaPayload
            },
            this.#activeIdempotencyKeys
          );
          callbacks.onQuotaExhausted(quotaPayload);
          resolve(
            this.#syntheticTerminalEvent(
              req,
              "FAILED",
              exitCode,
              quotaPayload.error_code,
              diffStat,
              boundedEvidence.text,
              boundedEvidence.truncated,
              finishedAtMs,
              commandLabel
            )
          );
          return;
        }

        let status: "SUCCEEDED" | "FAILED" | "ABORTED" = "FAILED";
        let ledgerState: "COMPLETED" | "FAILED" | "ABORTED" = "FAILED";
        let summary = streamOutcome.lastSummary;

        if (terminationKind === "ABORT") {
          status = "ABORTED";
          ledgerState = "ABORTED";
          summary = terminationReason || "Job aborted";
        } else if (terminationKind === "IDLE_TIMEOUT" || terminationKind === "TIMEOUT") {
          status = "FAILED";
          ledgerState = "FAILED";
          summary = terminationReason;
        } else if (spawnError) {
          status = "FAILED";
          ledgerState = "FAILED";
          summary = redactSecrets(spawnError.message);
        } else if (exitCode === 0) {
          status = "SUCCEEDED";
          ledgerState = "COMPLETED";
          summary = summary || "Execution completed successfully";
        } else {
          status = "FAILED";
          ledgerState = "FAILED";
          summary = summary || `agy exited with code ${exitCode}`;
        }

        const boundedCommand = truncateUtf8WithoutSplitting(Buffer.from(commandLabel, "utf8"), 1024).text;
        const boundedSummary = truncateUtf8WithoutSplitting(
          Buffer.from(redactSecrets(summary), "utf8"),
          16_384
        ).text;
        const boundedDiffStat = truncateUtf8WithoutSplitting(Buffer.from(diffStat, "utf8"), 16_384).text;

        const resultPayload: JobResultPayload = {
          job_id: req.job_id,
          exec_id: req.exec_id,
          idempotency_key: req.idempotency_key,
          account_id: req.account_id,
          status,
          exit_code: exitCode,
          command: boundedCommand,
          summary: boundedSummary,
          diff_stat: boundedDiffStat,
          evidence_chunk_utf8: boundedEvidence.text,
          evidence_truncated: boundedEvidence.truncated,
          finished_at_ms: finishedAtMs
        };

        try {
          this.#ledger.upsertJob(
            {
              job_id: req.job_id,
              exec_id: req.exec_id,
              idempotency_key: req.idempotency_key,
              account_id: req.account_id,
              state: ledgerState,
              received_at_ms: receivedAtMs,
              started_at_ms: startedAtMs,
              updated_at_ms: finishedAtMs,
              worktree_path: worktreePath,
              result: resultPayload
            },
            this.#activeIdempotencyKeys
          );
        } catch (err) {
          this.#logger?.error("Failed to persist job completion into local ledger", {
            jobId: req.job_id,
            execId: req.exec_id,
            error: redactSecrets(err instanceof Error ? err.message : String(err))
          });
        }

        resolve(resultPayload);
      };

      child.on("error", (err) => {
        void finish(-1, err).catch((finishErr) => {
          this.#logger?.error("Unhandled error finishing failed child execution", {
            jobId: req.job_id,
            error: redactSecrets(finishErr instanceof Error ? finishErr.message : String(finishErr))
          });
          resolve(this.#syntheticTerminalEvent(req, "FAILED", -1, "Child finish failed", ""));
        });
      });

      child.on("close", (code, signal) => {
        const numericCode = code ?? (signal ? 143 : -1);
        void finish(numericCode).catch((finishErr) => {
          this.#logger?.error("Unhandled error finishing closed child execution", {
            jobId: req.job_id,
            error: redactSecrets(finishErr instanceof Error ? finishErr.message : String(finishErr))
          });
          resolve(this.#syntheticTerminalEvent(req, "FAILED", numericCode, "Child finish failed", ""));
        });
      });
    });
  }

  #syntheticTerminalEvent(
    req: JobDispatchFrame,
    status: "SUCCEEDED" | "FAILED" | "ABORTED",
    exitCode: number,
    summary: string,
    diffStat: string,
    evidenceChunkUtf8: string = "",
    evidenceTruncated: boolean = false,
    finishedAtMs: number = this.#clock.nowMs(),
    command: string = `${this.#options.agyBinary ?? "agy"} -p --output-format stream-json -- <prompt>`
  ): BridgeCompletionEvent {
    return {
      job_id: req.job_id,
      exec_id: req.exec_id,
      idempotency_key: req.idempotency_key,
      account_id: req.account_id,
      status,
      exit_code: exitCode,
      command: truncateUtf8WithoutSplitting(Buffer.from(command, "utf8"), 1024).text,
      summary: truncateUtf8WithoutSplitting(Buffer.from(redactSecrets(summary), "utf8"), 16_384).text,
      diff_stat: truncateUtf8WithoutSplitting(Buffer.from(diffStat, "utf8"), 16_384).text,
      evidence_chunk_utf8: evidenceChunkUtf8,
      evidence_truncated: evidenceTruncated,
      finished_at_ms: finishedAtMs
    };
  }

  async #connectOnce(): Promise<void> {
    if (this.#stopped || !this.#options.bridgeUrl || !this.#options.authToken) {
      return;
    }

    const wsOptions: ClientOptions & { servername?: string } = {
      maxPayload: 2_621_440,
      headers: {
        Authorization: `Bearer ${this.#options.authToken}`
      }
    };
    if (this.#options.tls?.caPath) {
      wsOptions.ca = fs.readFileSync(this.#options.tls.caPath);
    }
    if (this.#options.tls?.certPath) {
      wsOptions.cert = fs.readFileSync(this.#options.tls.certPath);
    }
    if (this.#options.tls?.keyPath) {
      wsOptions.key = fs.readFileSync(this.#options.tls.keyPath);
    }
    if (this.#options.tls?.rejectUnauthorized !== undefined) {
      wsOptions.rejectUnauthorized = this.#options.tls.rejectUnauthorized;
    }
    if (this.#options.tls?.servername) {
      wsOptions.servername = this.#options.tls.servername;
    }

    if (this.#ws !== null) {
      const prior = this.#ws;
      this.#ws = null;
      try {
        prior.close(1000, "SUPERSEDED_LOCAL_CONNECT");
      } catch {
        prior.terminate();
      }
    }

    const socket = this.#createWebSocket(this.#options.bridgeUrl, wsOptions);
    this.#ws = socket;

    await new Promise<void>((resolveReady) => {
      let handshakeResolved = false;
      const doneReady = (): void => {
        if (!handshakeResolved) {
          handshakeResolved = true;
          resolveReady();
        }
      };

      socket.on("open", () => {
        if (this.#ws !== socket || this.#stopped) {
          try {
            socket.close(1000, "STALE_SOCKET_OPEN");
          } catch {
            socket.terminate();
          }
          doneReady();
          return;
        }
        this.#reconnectAttempt = 0;
        const hello: WorkerHelloFrame = {
          type: "WORKER_HELLO",
          worker_id: this.#options.workerId,
          session_epoch: this.#sessionEpoch,
          protocol_version: 1,
          available_accounts: [...this.#credentialProvider.listProfiles()],
          supported_harnesses: [...this.#supportedHarnesses],
          multi_profile_supported: this.#credentialProvider.supportsMultiProfile(),
          sent_at_ms: this.#clock.nowMs()
        };
        this.#sendFrame(socket, hello);
        doneReady();
      });

      socket.on("message", (rawData) => {
        if (this.#ws !== socket) {
          return;
        }
        const text = rawDataToUtf8(rawData as string | Buffer | ArrayBuffer | readonly Buffer[]);
        this.#handleIncomingWsMessage(socket, text);
      });

      socket.on("close", (code, reasonBuf) => {
        const wasCurrent = this.#ws === socket;
        if (wasCurrent) {
          this.#ws = null;
        }
        const reason = reasonBuf.toString("utf8");
        this.#logger.info("Bridge WebSocket closed", { code, reason, wasCurrent });

        if (!wasCurrent) {
          doneReady();
          return;
        }

        if (code === 4009 && reason.startsWith("STALE_SESSION_EPOCH:")) {
          const parsedFloor = Number.parseInt(reason.slice("STALE_SESSION_EPOCH:".length), 10);
          if (Number.isSafeInteger(parsedFloor) && parsedFloor >= 0) {
            this.#sessionEpoch = this.#ledger.advanceEpochAboveFloor(parsedFloor, this.#activeIdempotencyKeys);
            this.#logger.warn("Advanced session_epoch past VPS floor", {
              floor: parsedFloor,
              sessionEpoch: this.#sessionEpoch
            });
          }
        }

        doneReady();
        if (!this.#stopped) {
          this.#scheduleReconnect(code === 4009);
        }
      });

      socket.on("error", (err) => {
        this.#logger.warn("Bridge WebSocket error", { error: err.message });
        doneReady();
      });
    });
  }

  #scheduleReconnect(immediateEpochResync: boolean): void {
    if (this.#stopped || this.#reconnectTimer !== null) {
      return;
    }
    let delayMs: number;
    if (immediateEpochResync) {
      delayMs = Math.min(100, this.#reconnectBaseMs);
    } else {
      const expDelayMs = Math.min(
        this.#reconnectMaxMs,
        this.#reconnectBaseMs * Math.pow(2, Math.min(this.#reconnectAttempt, 6))
      );
      const minJitterMs = Math.max(1, Math.floor(expDelayMs * 0.5));
      delayMs = expDelayMs > minJitterMs ? randomInt(minJitterMs, expDelayMs + 1) : expDelayMs;
    }
    this.#reconnectAttempt++;

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#stopped) {
        try {
          if (!immediateEpochResync) {
            this.#sessionEpoch = this.#ledger.initSessionEpoch(this.#activeIdempotencyKeys);
          }
          void this.#connectOnce().catch((err) => {
            this.#logger?.warn("Bridge reconnect attempt failed; rescheduling", {
              error: redactSecrets(err instanceof Error ? err.message : String(err))
            });
            if (!this.#stopped) {
              this.#scheduleReconnect(false);
            }
          });
        } catch (err) {
          this.#logger?.warn("Bridge reconnect setup failed; rescheduling", {
            error: redactSecrets(err instanceof Error ? err.message : String(err))
          });
          if (!this.#stopped) {
            this.#scheduleReconnect(false);
          }
        }
      }
    }, delayMs);
  }

  #sendFrame(socket: WebSocketLike | null, frame: BridgeFrame): void {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const maxSerializedBytes = 2_400_000;
    let serialized = JSON.stringify(frame);
    if (Buffer.byteLength(serialized, "utf8") > maxSerializedBytes) {
      const shrinkEvidence = (
        rawChunk: string,
        rebuildFrame: (boundedChunk: string) => BridgeFrame
      ): string => {
        let chunkBuf = Buffer.from(rawChunk, "utf8");
        let nextSerialized = serialized;
        while (chunkBuf.length > 0 && Buffer.byteLength(nextSerialized, "utf8") > maxSerializedBytes) {
          const currentSerializedLen = Buffer.byteLength(nextSerialized, "utf8");
          const targetBytes = Math.min(
            chunkBuf.length - 1,
            Math.max(0, Math.floor((chunkBuf.length * (maxSerializedBytes - 32_768)) / currentSerializedLen))
          );
          chunkBuf = Buffer.from(truncateUtf8WithoutSplitting(chunkBuf, targetBytes).text, "utf8");
          nextSerialized = JSON.stringify(rebuildFrame(chunkBuf.toString("utf8")));
        }
        if (Buffer.byteLength(nextSerialized, "utf8") > maxSerializedBytes) {
          nextSerialized = JSON.stringify(rebuildFrame(""));
        }
        return nextSerialized;
      };

      if ("evidence_chunk_utf8" in frame && typeof frame.evidence_chunk_utf8 === "string") {
        serialized = shrinkEvidence(frame.evidence_chunk_utf8, (boundedChunk) => ({
          ...frame,
          evidence_chunk_utf8: boundedChunk,
          evidence_truncated: true
        }));
      } else if (
        frame.type === "QUERY_JOB_RESPONSE" &&
        frame.result !== undefined &&
        typeof frame.result.evidence_chunk_utf8 === "string"
      ) {
        const originalResult = frame.result;
        serialized = shrinkEvidence(originalResult.evidence_chunk_utf8, (boundedChunk) => ({
          ...frame,
          result: {
            ...originalResult,
            evidence_chunk_utf8: boundedChunk,
            evidence_truncated: true
          }
        }));
      }
    }
    socket.send(serialized);
  }

  #handleIncomingWsMessage(socket: WebSocketLike, rawText: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      this.#logger.warn("Ignored malformed JSON frame from bridge", {
        error: err instanceof Error ? err.message : String(err)
      });
      return;
    }

    const parsed = BridgeFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.#logger.warn("Ignored invalid bridge control frame", {
        issues: formatZodIssues(parsed.error.issues)
      });
      return;
    }

    const frame = parsed.data;
    switch (frame.type) {
      case "PING":
        this.#handlePing(socket, frame);
        break;
      case "JOB_DISPATCH":
        void this.#handleJobDispatch(socket, frame).catch((err) => {
          this.#logger.error("Unhandled error in JOB_DISPATCH handler", {
            jobId: frame.job_id,
            execId: frame.exec_id,
            error: err instanceof Error ? err.message : String(err)
          });
        });
        break;
      case "ABORT_JOB":
        void this.#handleAbortJob(frame).catch((err) => {
          this.#logger.error("Unhandled error in ABORT_JOB handler", {
            jobId: frame.job_id,
            error: err instanceof Error ? err.message : String(err)
          });
        });
        break;
      case "QUERY_JOB":
        void this.#handleQueryJob(socket, frame).catch((err) => {
          this.#logger.error("Unhandled error in QUERY_JOB handler", {
            jobId: frame.job_id,
            requestId: frame.request_id,
            error: err instanceof Error ? err.message : String(err)
          });
        });
        break;
      default:
        break;
    }
  }

  #handlePing(socket: WebSocketLike, ping: PingFrame): void {
    const pong: PongFrame = {
      type: "PONG",
      seq: ping.seq,
      sent_at_ms: this.#clock.nowMs()
    };
    this.#sendFrame(socket, pong);
  }

  async #handleAbortJob(abort: AbortJobFrame): Promise<void> {
    await this.abortJob(abort.job_id, abort.reason);
  }

  async #handleQueryJob(socket: WebSocketLike, query: QueryJobFrame): Promise<void> {
    const result = await this.queryLocalJob(query.idempotency_key, query.request_id, query.job_id);
    const response: QueryJobResponseFrame = {
      type: "QUERY_JOB_RESPONSE",
      ...result
    };
    this.#sendFrame(this.#ws ?? socket, response);
  }

  async #handleJobDispatch(socket: WebSocketLike, dispatch: JobDispatchFrame): Promise<void> {
    const existing = this.#ledger.getJob(dispatch.idempotency_key);
    if (existing) {
      const delivered: DeliveredFrame = {
        type: "DELIVERED",
        job_id: existing.job_id,
        exec_id: existing.exec_id,
        idempotency_key: existing.idempotency_key,
        received_at_ms: existing.received_at_ms
      };
      this.#sendFrame(this.#ws ?? socket, delivered);

      if (existing.result) {
        const resultFrame: JobResultFrame = {
          type: "JOB_RESULT",
          ...existing.result
        };
        this.#sendFrame(this.#ws ?? socket, resultFrame);
        return;
      }
      if (existing.quota) {
        const quotaFrame: QuotaExhaustedFrame = {
          type: "QUOTA_EXHAUSTED",
          ...existing.quota
        };
        this.#sendFrame(this.#ws ?? socket, quotaFrame);
        return;
      }
      if (existing.paused_sleep) {
        const sleepFrame: PausedSleepFrame = {
          type: "PAUSED_SLEEP",
          ...existing.paused_sleep
        };
        this.#sendFrame(this.#ws ?? socket, sleepFrame);
        return;
      }
      return;
    }

    const receivedAtMs = this.#clock.nowMs();
    this.#ledger.upsertJob(
      {
        job_id: dispatch.job_id,
        exec_id: dispatch.exec_id,
        idempotency_key: dispatch.idempotency_key,
        account_id: dispatch.account_id,
        state: "RECEIVED",
        received_at_ms: receivedAtMs,
        updated_at_ms: receivedAtMs
      },
      this.#activeIdempotencyKeys
    );

    const delivered: DeliveredFrame = {
      type: "DELIVERED",
      job_id: dispatch.job_id,
      exec_id: dispatch.exec_id,
      idempotency_key: dispatch.idempotency_key,
      received_at_ms: receivedAtMs
    };
    this.#sendFrame(this.#ws ?? socket, delivered);

    let sentSpecializedTerminal = false;
    const result = await this.executeJob(dispatch, {
      onStarted: (worktreePath, startedAtMs) => {
        const started: ExecStartedFrame = {
          type: "EXEC_STARTED",
          job_id: dispatch.job_id,
          exec_id: dispatch.exec_id,
          idempotency_key: dispatch.idempotency_key,
          account_id: dispatch.account_id,
          worktree_path: worktreePath,
          started_at_ms: startedAtMs
        };
        this.#sendFrame(this.#ws ?? socket, started);
      },
      onHeartbeat: (hb) => {
        const hbFrame: HeartbeatFrame = {
          type: "HEARTBEAT",
          ...hb
        };
        this.#sendFrame(this.#ws ?? socket, hbFrame);
      },
      onQuotaExhausted: (quota) => {
        sentSpecializedTerminal = true;
        const quotaFrame: QuotaExhaustedFrame = {
          type: "QUOTA_EXHAUSTED",
          ...quota
        };
        this.#sendFrame(this.#ws ?? socket, quotaFrame);
      },
      onPausedSleep: (pausedSleep) => {
        sentSpecializedTerminal = true;
        const sleepFrame: PausedSleepFrame = {
          type: "PAUSED_SLEEP",
          ...pausedSleep
        };
        this.#sendFrame(this.#ws ?? socket, sleepFrame);
      }
    });

    if (!sentSpecializedTerminal) {
      const resultFrame: JobResultFrame = {
        type: "JOB_RESULT",
        ...result
      };
      this.#sendFrame(this.#ws ?? socket, resultFrame);
    }
  }
}

export function createWorkstationRunnerClient(options: WorkstationRunnerOptions): WorkstationRunnerClient {
  return new WorkstationRunnerClient(options);
}

export { ConflictError, NarinError };
