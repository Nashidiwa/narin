import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { z } from "zod/v4";
import {
  NarinError,
  PathTraversalError,
  SecurityError,
  StagingError,
  ValidationError,
  VerificationError,
  VetoError,
  createRedactingLogger,
  type HostOpsPromoteResult,
  type HostOpsRollbackResult,
  type HostOpsShimPort,
  type HostOpsStageResult,
  type HostOpsStatusResult,
  type Logger
} from "../../shared/index.ts";

export const DEFAULT_OPS_SOCKET_PATH = "/run/narin-ops/ops.sock";
export const DEFAULT_OPS_TIMEOUT_MS = 45_000;
export const MAX_OPS_IPC_FRAME_BYTES = 1_048_576;
export const MAX_OPS_LOG_TAIL_LINES = 200;

export const OPS_ALLOWLISTED_SUBCOMMANDS = [
  "status",
  "logs",
  "restart",
  "stage-deploy",
  "promote-prod",
  "rollback-prod"
] as const;

export type OpsSubcommand = (typeof OPS_ALLOWLISTED_SUBCOMMANDS)[number];

export const SELF_PROTECTED_UNITS: ReadonlySet<string> = new Set([
  "narin",
  "narin.service",
  "narin-ops",
  "narin-ops.service",
  "narin-ops.socket"
]);

const SAFE_IDENTIFIER_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ALLOWLISTED_SUBCOMMAND_SET = new Set<string>(OPS_ALLOWLISTED_SUBCOMMANDS);

export const OpsIpcRequestSchema = z.discriminatedUnion("subcommand", [
  z.object({
    token: z.string().min(1).max(1024),
    subcommand: z.literal("status"),
    serviceName: z.string().min(1).max(64)
  }),
  z.object({
    token: z.string().min(1).max(1024),
    subcommand: z.literal("logs"),
    serviceName: z.string().min(1).max(64),
    tailLines: z.int().min(1).max(MAX_OPS_LOG_TAIL_LINES)
  }),
  z.object({
    token: z.string().min(1).max(1024),
    subcommand: z.literal("restart"),
    serviceName: z.string().min(1).max(64)
  }),
  z.object({
    token: z.string().min(1).max(1024),
    subcommand: z.literal("stage-deploy"),
    appId: z.string().min(1).max(64),
    artifactSha256: z.string().regex(SHA256_HEX_RE)
  }),
  z.object({
    token: z.string().min(1).max(1024),
    subcommand: z.literal("promote-prod"),
    appId: z.string().min(1).max(64),
    artifactSha256: z.string().regex(SHA256_HEX_RE),
    probeSeconds: z.int().min(1).max(120).optional()
  }),
  z.object({
    token: z.string().min(1).max(1024),
    subcommand: z.literal("rollback-prod"),
    appId: z.string().min(1).max(64)
  })
]);

export type OpsIpcRequest = z.infer<typeof OpsIpcRequestSchema>;

export const OpsIpcResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    result: z.unknown()
  }),
  z.object({
    ok: z.literal(false),
    errorCode: z.string().min(1),
    message: z.string()
  })
]);

export type OpsIpcResponse = z.infer<typeof OpsIpcResponseSchema>;

export type OpsShimTransport = (request: OpsIpcRequest, timeoutMs: number) => Promise<OpsIpcResponse>;

export type OpsShimClientOptions = {
  readonly socketPath?: string;
  readonly token?: string;
  readonly tokenFilePath?: string;
  readonly allowlistedServices?: readonly string[];
  readonly managedApps?: readonly string[];
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly transport?: OpsShimTransport;
  readonly connectSocket?: (socketPath: string) => net.Socket;
};

const HostOpsStatusResultSchema = z.object({
  exitCode: z.int(),
  serviceName: z.string().min(1),
  activeState: z.string(),
  subState: z.string(),
  result: z.string(),
  mainPid: z.int().min(0),
  currentSha256: z.string().nullable()
});

const HostOpsLogsResultSchema = z.object({
  exitCode: z.int(),
  lines: z.array(z.string())
});

const HostOpsRestartResultSchema = z.object({
  exitCode: z.int(),
  output: z.string()
});

const HostOpsStageResultSchema = z.object({
  exitCode: z.int(),
  appId: z.string().min(1),
  artifactSha256: z.string().regex(SHA256_HEX_RE),
  stagedPath: z.string().min(1),
  smokePassed: z.boolean(),
  output: z.string(),
  activeVersion: z.string().nullable().optional(),
  candidateVersion: z.string().nullable().optional(),
  verifiedPatchRelease: z.boolean().optional()
});

const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Verifies that candidateVersion is a strict X.Y.Z semver patch increment over currentVersion
 * (same major and minor, strictly higher patch, no prerelease or build metadata).
 */
export function isStrictSemverPatchIncrement(currentVersion: string, candidateVersion: string): boolean {
  const curMatch = STRICT_SEMVER_RE.exec(currentVersion.trim());
  const candMatch = STRICT_SEMVER_RE.exec(candidateVersion.trim());
  if (!curMatch || !candMatch) {
    return false;
  }
  const curMajor = Number.parseInt(curMatch[1]!, 10);
  const curMinor = Number.parseInt(curMatch[2]!, 10);
  const curPatch = Number.parseInt(curMatch[3]!, 10);
  const candMajor = Number.parseInt(candMatch[1]!, 10);
  const candMinor = Number.parseInt(candMatch[2]!, 10);
  const candPatch = Number.parseInt(candMatch[3]!, 10);
  return candMajor === curMajor && candMinor === curMinor && candPatch > curPatch;
}

const HostOpsPromoteResultSchema = z.object({
  exitCode: z.int(),
  appId: z.string().min(1),
  artifactSha256: z.string().regex(SHA256_HEX_RE),
  swapped: z.boolean(),
  outcome: z.enum(["PROMOTED", "ROLLED_BACK", "FAILED"]),
  activeSha256: z.string().nullable(),
  probeSeconds: z.int().min(0),
  output: z.string()
});

const HostOpsRollbackResultSchema = z.object({
  exitCode: z.int(),
  appId: z.string().min(1),
  activeSha256: z.string().nullable(),
  output: z.string()
});

function hasInjectionCharacters(raw: string): boolean {
  return (
    raw.length === 0 ||
    raw.includes("\r") ||
    raw.includes("\n") ||
    raw.includes("\0") ||
    raw.startsWith("-") ||
    raw.includes("..")
  );
}

/**
 * Validates that a subcommand is one of the 6 allowlisted host ops subcommands.
 */
export function assertValidOpsSubcommand(subcommand: string): OpsSubcommand {
  if (typeof subcommand !== "string" || hasInjectionCharacters(subcommand) || !ALLOWLISTED_SUBCOMMAND_SET.has(subcommand)) {
    throw new SecurityError(`Disallowed narin-ops subcommand "${String(subcommand)}"`);
  }
  return subcommand as OpsSubcommand;
}

/**
 * Validates a single-line service or app identifier without multiline/dash/NUL injection.
 */
export function assertSafeServiceIdentifier(raw: string, label = "serviceName"): string {
  if (typeof raw !== "string" || hasInjectionCharacters(raw) || !SAFE_IDENTIFIER_RE.test(raw)) {
    throw new ValidationError(`Invalid ${label}: must match ^[a-z0-9][a-z0-9_.-]{0,63}$ without control chars or leading '-'`);
  }
  if (raw.endsWith(".service.service")) {
    throw new ValidationError(`Invalid ${label}: duplicate .service suffix`);
  }
  return raw;
}

/**
 * Normalizes a systemd unit name to `<unit>.service` without double-suffixing,
 * preserving explicit `.socket` units.
 */
export function normalizeServiceUnitName(raw: string): string {
  const safe = assertSafeServiceIdentifier(raw, "serviceName");
  if (safe.endsWith(".service") || safe.endsWith(".socket")) {
    return safe;
  }
  return `${safe}.service`;
}

/**
 * Checks whether a service or app identifier refers to narin or narin-ops self units.
 */
export function isSelfProtectedUnit(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  const normalized = trimmed.endsWith(".service") || trimmed.endsWith(".socket") ? trimmed : `${trimmed}.service`;
  const bare = trimmed.replace(/\.(?:service|socket|timer|target|slice|path)$/, "");
  return (
    SELF_PROTECTED_UNITS.has(raw) ||
    SELF_PROTECTED_UNITS.has(trimmed) ||
    SELF_PROTECTED_UNITS.has(normalized) ||
    SELF_PROTECTED_UNITS.has(bare) ||
    bare === "narin" ||
    bare.startsWith("narin-") ||
    bare.startsWith("narin.") ||
    bare.startsWith("narin_") ||
    bare.startsWith("narin@")
  );
}

/**
 * Validates a 64-char lowercase hexadecimal SHA-256 artifact digest.
 */
export function assertSafeSha256(raw: string): string {
  if (typeof raw !== "string" || hasInjectionCharacters(raw) || !SHA256_HEX_RE.test(raw)) {
    throw new ValidationError("Invalid artifactSha256: expected 64 lowercase hexadecimal characters");
  }
  return raw;
}

/**
 * Encodes a JSON IPC payload with a 4-byte big-endian length prefix bounded by maxBytes.
 */
export function encodeOpsIpcFrame(payload: unknown, maxBytes = MAX_OPS_IPC_FRAME_BYTES): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.byteLength === 0 || body.byteLength > maxBytes) {
    throw new ValidationError(`IPC frame size ${body.byteLength} exceeds 1..${maxBytes} bytes`);
  }
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32BE(body.byteLength, 0);
  body.copy(frame, 4);
  return frame;
}

/**
 * Reads a single length-prefixed JSON IPC frame from a Node stream socket.
 */
export async function readOpsIpcFrame(
  socket: net.Socket,
  timeoutMs: number,
  maxBytes = MAX_OPS_IPC_FRAME_BYTES
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let expectedLength: number | null = null;
    const headerBuf = Buffer.allocUnsafe(4);
    let headerBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onClose);
    };

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      socket.destroy();
      fail(new NarinError(`narin-ops IPC timed out after ${timeoutMs}ms`, { code: "OPS_IPC_TIMEOUT" }));
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes + 4) {
        socket.destroy();
        fail(new ValidationError(`narin-ops IPC frame exceeded ${maxBytes} bytes`));
        return;
      }
      if (headerBytes < 4) {
        const toCopy = Math.min(4 - headerBytes, buf.byteLength);
        buf.copy(headerBuf, headerBytes, 0, toCopy);
        headerBytes += toCopy;
        if (headerBytes === 4) {
          expectedLength = headerBuf.readUInt32BE(0);
          if (expectedLength === 0 || expectedLength > maxBytes) {
            socket.destroy();
            fail(new ValidationError(`Invalid narin-ops IPC frame length ${expectedLength}`));
            return;
          }
        }
      }
      if (expectedLength !== null && totalBytes > 4 + expectedLength) {
        socket.destroy();
        fail(new ValidationError(`narin-ops IPC frame exceeded declared length ${expectedLength}`));
        return;
      }
      chunks.push(buf);
      if (expectedLength !== null && totalBytes >= 4 + expectedLength) {
        settled = true;
        cleanup();
        const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
        const jsonSlice = combined.subarray(4, 4 + expectedLength).toString("utf8");
        try {
          resolve(JSON.parse(jsonSlice));
        } catch (err) {
          reject(new ValidationError("Malformed JSON in narin-ops IPC response", { cause: err }));
        }
      }
    };

    const onError = (err: Error): void => {
      fail(new NarinError(`narin-ops IPC socket error: ${err.message}`, { code: "OPS_IPC_ERROR", cause: err }));
    };

    const onEnd = (): void => {
      fail(new NarinError("narin-ops IPC connection closed before response frame completed", { code: "OPS_IPC_EOF" }));
    };

    const onClose = (): void => {
      fail(new NarinError("narin-ops IPC socket closed unexpectedly", { code: "OPS_IPC_CLOSED" }));
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", onEnd);
    socket.on("close", onClose);
  });
}

function mapRemoteError(errorCode: string, message: string): NarinError {
  switch (errorCode) {
    case "VALIDATION_ERROR":
      return new ValidationError(message);
    case "SECURITY_ERROR":
    case "UNAUTHORIZED":
      return new SecurityError(message, { code: errorCode });
    case "VETO_BLOCKING":
      return new VetoError(message);
    case "PATH_TRAVERSAL_ERROR":
      return new PathTraversalError(message);
    case "STAGING_ERROR":
      return new StagingError(message);
    case "VERIFICATION_ERROR":
      return new VerificationError(message);
    default:
      return new NarinError(message, { code: errorCode });
  }
}

function resolveOpsIpcToken(options: OpsShimClientOptions): string {
  if (options.token !== undefined) {
    const trimmed = options.token.trim();
    if (trimmed.length === 0) {
      throw new SecurityError("ops_ipc_token must not be empty");
    }
    return trimmed;
  }

  const env = options.env ?? process.env;
  const tokenFdRaw = env.NARIN_OPS_TOKEN_FD?.trim();
  if (tokenFdRaw && /^\d+$/.test(tokenFdRaw)) {
    const fd = Number.parseInt(tokenFdRaw, 10);
    if (Number.isInteger(fd) && fd >= 3) {
      let fdRead = "";
      try {
        fdRead = fs.readFileSync(fd, "utf8").trim();
      } catch {
        fdRead = "";
      } finally {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error if FD was already closed by caller.
        }
      }
      if (fdRead.length > 0) {
        return fdRead;
      }
    }
  }

  const onceFileRaw = env.NARIN_OPS_TOKEN_ONCE_FILE?.trim();
  if (onceFileRaw && onceFileRaw.length > 0) {
    let onceStat: fs.Stats;
    try {
      onceStat = fs.lstatSync(onceFileRaw);
    } catch (err) {
      throw new SecurityError(`Failed to inspect one-shot ops_ipc_token file "${onceFileRaw}"`, { cause: err });
    }
    if (onceStat.isSymbolicLink() || !onceStat.isFile()) {
      throw new SecurityError(`One-shot ops_ipc_token path "${onceFileRaw}" must be a regular non-symlink file`);
    }
    let onceValue = "";
    try {
      onceValue = fs.readFileSync(onceFileRaw, "utf8").trim();
    } finally {
      try {
        fs.unlinkSync(onceFileRaw);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw new SecurityError(
            `Failed to unlink one-shot ops_ipc_token file "${onceFileRaw}"; refusing to leave credential on disk`,
            { cause: unlinkErr }
          );
        }
      }
    }
    if (onceValue.length > 0) {
      return onceValue;
    }
    throw new SecurityError("One-shot ops_ipc_token file was empty");
  }

  if (env.NARIN_REQUIRE_ONESHOT_OPS_TOKEN === "1") {
    throw new SecurityError(
      "NARIN_REQUIRE_ONESHOT_OPS_TOKEN=1 forbids persistent ops_ipc_token file fallback; provide NARIN_OPS_TOKEN_FD or NARIN_OPS_TOKEN_ONCE_FILE"
    );
  }

  const candidateFiles: string[] = [];
  if (options.tokenFilePath) {
    candidateFiles.push(options.tokenFilePath);
  }
  const credDir = env.CREDENTIALS_DIRECTORY;
  if (credDir && credDir.trim().length > 0) {
    candidateFiles.push(path.join(credDir.trim(), "ops_ipc_token"));
  }

  for (const filePath of candidateFiles) {
    try {
      const value = fs.readFileSync(filePath, "utf8").trim();
      if (value.length > 0) {
        return value;
      }
    } catch {
      // Continue checking remaining credential sources before failing closed.
    }
  }

  throw new SecurityError("Missing ops_ipc_token credential for narin-ops IPC");
}

/**
 * Tier 1 HostOpsShimPort client communicating over /run/narin-ops/ops.sock (or Win32 named pipes)
 * with pre-dispatch injection, allowlist, and self-unit Veto protections.
 */
export class OpsShimClient implements HostOpsShimPort {
  readonly socketPath: string;
  readonly #allowlistedServices: ReadonlySet<string>;
  readonly #managedApps: ReadonlySet<string>;
  readonly #timeoutMs: number;
  readonly #logger: Logger;
  readonly #options: OpsShimClientOptions;
  readonly #requireOneshotToken: boolean;
  #cachedToken: string | null = null;

  constructor(options: OpsShimClientOptions = {}) {
    this.socketPath = options.socketPath ?? DEFAULT_OPS_SOCKET_PATH;
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_OPS_TIMEOUT_MS;
    this.#logger = options.logger ?? createRedactingLogger({ component: "ops-shim" });
    const env = options.env ?? process.env;
    this.#requireOneshotToken = env.NARIN_REQUIRE_ONESHOT_OPS_TOKEN === "1";
    const hasExplicitOneshotSource =
      options.token === undefined &&
      (Boolean(env.NARIN_OPS_TOKEN_ONCE_FILE?.trim()) || Boolean(env.NARIN_OPS_TOKEN_FD?.trim()));
    try {
      this.#cachedToken = resolveOpsIpcToken(options);
    } catch (err) {
      if (hasExplicitOneshotSource) {
        throw err;
      }
      this.#cachedToken = null;
    }

    const services = new Set<string>();
    for (const entry of options.allowlistedServices ?? ["narin.service"]) {
      services.add(normalizeServiceUnitName(entry));
    }
    this.#allowlistedServices = services;

    const apps = new Set<string>();
    for (const app of options.managedApps ?? []) {
      const safe = assertSafeServiceIdentifier(app, "managedApp");
      if (isSelfProtectedUnit(safe)) {
        throw new VetoError(`Self-unit "${app}" cannot be configured in managedApps`);
      }
      if (safe.endsWith(".service")) {
        throw new ValidationError(`managedApps entry "${app}" must be an appId without .service suffix`);
      }
      apps.add(safe);
    }
    this.#managedApps = apps;
  }

  async status(serviceName: string): Promise<HostOpsStatusResult> {
    assertValidOpsSubcommand("status");
    const normalized = this.#assertReadOnlyServiceAllowed(serviceName);
    const rawResult = await this.#dispatch(
      {
        token: this.#readToken(),
        subcommand: "status",
        serviceName: normalized
      },
      this.#timeoutMs
    );
    const parsed = HostOpsStatusResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new ValidationError(`Invalid status response from narin-ops: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  async readLogs(
    serviceName: string,
    tailLines: number
  ): Promise<{ readonly exitCode: number; readonly lines: readonly string[] }> {
    assertValidOpsSubcommand("logs");
    const normalized = this.#assertReadOnlyServiceAllowed(serviceName);
    if (!Number.isInteger(tailLines) || tailLines < 1 || tailLines > MAX_OPS_LOG_TAIL_LINES) {
      throw new ValidationError(`tailLines must be an integer between 1 and ${MAX_OPS_LOG_TAIL_LINES}`);
    }
    const rawResult = await this.#dispatch(
      {
        token: this.#readToken(),
        subcommand: "logs",
        serviceName: normalized,
        tailLines
      },
      this.#timeoutMs
    );
    const parsed = HostOpsLogsResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new ValidationError(`Invalid logs response from narin-ops: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  async restartService(serviceName: string): Promise<{ readonly exitCode: number; readonly output: string }> {
    assertValidOpsSubcommand("restart");
    const safeService = assertSafeServiceIdentifier(serviceName, "serviceName");
    if (isSelfProtectedUnit(safeService)) {
      throw new VetoError(`Mutating narin/narin-ops unit "${safeService}" is strictly prohibited`);
    }
    const appId = safeService.endsWith(".service") ? safeService.slice(0, -".service".length) : safeService;
    if (!this.#managedApps.has(appId)) {
      throw new SecurityError(`Service "${safeService}" is not in managedApps allowlist`);
    }
    const rawResult = await this.#dispatch(
      {
        token: this.#readToken(),
        subcommand: "restart",
        serviceName: appId
      },
      this.#timeoutMs
    );
    const parsed = HostOpsRestartResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new ValidationError(`Invalid restart response from narin-ops: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  async stageDeploy(appId: string, artifactSha256: string): Promise<HostOpsStageResult> {
    assertValidOpsSubcommand("stage-deploy");
    const safeAppId = this.#assertManagedAppId(appId);
    const safeSha = assertSafeSha256(artifactSha256);
    const rawResult = await this.#dispatch(
      {
        token: this.#readToken(),
        subcommand: "stage-deploy",
        appId: safeAppId,
        artifactSha256: safeSha
      },
      this.#timeoutMs
    );
    const parsed = HostOpsStageResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new ValidationError(`Invalid stage-deploy response from narin-ops: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  async promoteProd(appId: string, artifactSha256: string, probeSeconds?: number): Promise<HostOpsPromoteResult> {
    assertValidOpsSubcommand("promote-prod");
    const safeAppId = this.#assertManagedAppId(appId);
    const safeSha = assertSafeSha256(artifactSha256);
    if (probeSeconds !== undefined && (!Number.isInteger(probeSeconds) || probeSeconds < 1 || probeSeconds > 120)) {
      throw new ValidationError("probeSeconds must be an integer between 1 and 120");
    }
    const effectiveTimeoutMs =
      probeSeconds !== undefined ? Math.max(this.#timeoutMs, (probeSeconds + 15) * 1000) : this.#timeoutMs;
    const rawResult = await this.#dispatch(
      {
        token: this.#readToken(),
        subcommand: "promote-prod",
        appId: safeAppId,
        artifactSha256: safeSha,
        ...(probeSeconds !== undefined ? { probeSeconds } : {})
      },
      effectiveTimeoutMs
    );
    const parsed = HostOpsPromoteResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new ValidationError(`Invalid promote-prod response from narin-ops: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  async rollbackProd(appId: string): Promise<HostOpsRollbackResult> {
    assertValidOpsSubcommand("rollback-prod");
    const safeAppId = this.#assertManagedAppId(appId);
    const rawResult = await this.#dispatch(
      {
        token: this.#readToken(),
        subcommand: "rollback-prod",
        appId: safeAppId
      },
      this.#timeoutMs
    );
    const parsed = HostOpsRollbackResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new ValidationError(`Invalid rollback-prod response from narin-ops: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  /**
   * Dispatches one of the 6 allowlisted subcommands from raw positional args,
   * rejecting any unknown subcommand or unsafe argument pre-dispatch.
   */
  async executeSubcommand(subcommand: string, args: readonly string[]): Promise<unknown> {
    const valid = assertValidOpsSubcommand(subcommand);
    switch (valid) {
      case "status": {
        if (args.length !== 1) {
          throw new ValidationError("status requires exactly 1 argument: <service>");
        }
        return this.status(args[0]!);
      }
      case "logs": {
        if (args.length !== 3 || args[0] !== "--tail") {
          throw new ValidationError("logs requires arguments: --tail <1..200> <service>");
        }
        const tailNum = Number(args[1]);
        return this.readLogs(args[2]!, tailNum);
      }
      case "restart": {
        if (args.length !== 1) {
          throw new ValidationError("restart requires exactly 1 argument: <app_id>");
        }
        return this.restartService(args[0]!);
      }
      case "stage-deploy": {
        if (args.length !== 2) {
          throw new ValidationError("stage-deploy requires 2 arguments: <app_id> <artifact_sha256>");
        }
        return this.stageDeploy(args[0]!, args[1]!);
      }
      case "promote-prod": {
        if (args.length !== 2 && args.length !== 3) {
          throw new ValidationError("promote-prod requires 2 or 3 arguments: <app_id> <artifact_sha256> [probeSeconds]");
        }
        const probeSeconds = args[2] !== undefined ? Number(args[2]) : undefined;
        return this.promoteProd(args[0]!, args[1]!, probeSeconds);
      }
      case "rollback-prod": {
        if (args.length !== 1) {
          throw new ValidationError("rollback-prod requires exactly 1 argument: <app_id>");
        }
        return this.rollbackProd(args[0]!);
      }
    }
  }

  #readToken(): string {
    if (this.#cachedToken !== null) {
      return this.#cachedToken;
    }
    const effectiveOptions = this.#requireOneshotToken
      ? {
          ...this.#options,
          env: {
            ...(this.#options.env ?? process.env),
            NARIN_REQUIRE_ONESHOT_OPS_TOKEN: "1"
          }
        }
      : this.#options;
    this.#cachedToken = resolveOpsIpcToken(effectiveOptions);
    return this.#cachedToken;
  }

  #assertReadOnlyServiceAllowed(serviceName: string): string {
    const normalized = normalizeServiceUnitName(serviceName);
    if (!this.#allowlistedServices.has(normalized)) {
      throw new SecurityError(`Service "${normalized}" is not in hostOps.allowlistedServices`);
    }
    return normalized;
  }

  #assertManagedAppId(appId: string): string {
    const safe = assertSafeServiceIdentifier(appId, "appId");
    if (safe.endsWith(".service")) {
      throw new ValidationError(`Invalid appId "${safe}": .service suffix is not permitted`);
    }
    if (isSelfProtectedUnit(safe)) {
      throw new VetoError(`Mutating narin/narin-ops unit "${safe}" is strictly prohibited`);
    }
    if (!this.#managedApps.has(safe)) {
      throw new VetoError(`appId "${safe}" is not in hostOps.managedApps allowlist`);
    }
    return safe;
  }

  async #dispatch(request: OpsIpcRequest, timeoutMs: number): Promise<unknown> {
    const checkedReq = OpsIpcRequestSchema.safeParse(request);
    if (!checkedReq.success) {
      throw new ValidationError(`Invalid narin-ops IPC request: ${checkedReq.error.message}`);
    }

    let responseRaw: unknown;
    if (this.#options.transport) {
      responseRaw = await this.#options.transport(checkedReq.data, timeoutMs);
    } else {
      responseRaw = await this.#sendOverSocket(checkedReq.data, timeoutMs);
    }

    const parsedResp = OpsIpcResponseSchema.safeParse(responseRaw);
    if (!parsedResp.success) {
      throw new ValidationError(`Malformed narin-ops IPC response: ${parsedResp.error.message}`);
    }
    if (!parsedResp.data.ok) {
      this.#logger.warn("narin-ops rejected IPC request", {
        subcommand: checkedReq.data.subcommand,
        errorCode: parsedResp.data.errorCode
      });
      throw mapRemoteError(parsedResp.data.errorCode, parsedResp.data.message);
    }
    return parsedResp.data.result;
  }

  async #sendOverSocket(request: OpsIpcRequest, timeoutMs: number): Promise<unknown> {
    const frame = encodeOpsIpcFrame(request);
    const socket = this.#options.connectSocket
      ? this.#options.connectSocket(this.socketPath)
      : net.createConnection({ path: this.socketPath });

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, value?: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        if (err) {
          reject(err);
        } else {
          resolve(value);
        }
      };

      const connectTimer = setTimeout(() => {
        done(new NarinError(`Timed out connecting to narin-ops socket ${this.socketPath}`, { code: "OPS_IPC_TIMEOUT" }));
      }, timeoutMs);
      connectTimer.unref?.();

      socket.once("error", (err) => {
        clearTimeout(connectTimer);
        done(new NarinError(`Failed to connect to narin-ops socket: ${err.message}`, { code: "OPS_IPC_ERROR", cause: err }));
      });

      const sendAndRead = (): void => {
        clearTimeout(connectTimer);
        socket.write(frame, (writeErr) => {
          if (writeErr) {
            done(new NarinError(`Failed writing to narin-ops socket: ${writeErr.message}`, { code: "OPS_IPC_ERROR", cause: writeErr }));
            return;
          }
          readOpsIpcFrame(socket, timeoutMs)
            .then((res) => done(null, res))
            .catch((readErr) => done(readErr instanceof Error ? readErr : new NarinError(String(readErr))));
        });
      };

      if (socket.connecting) {
        socket.once("connect", sendAndRead);
      } else {
        sendAndRead();
      }
    });
  }
}

/**
 * Creates a HostOpsShimPort client targeting /run/narin-ops/ops.sock (or Win32 named pipes).
 */
export function createOpsShimClient(options: OpsShimClientOptions = {}): OpsShimClient {
  return new OpsShimClient(options);
}
