import { execFile as nodeExecFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod/v4";
import {
  PathTraversalError,
  SecurityError,
  StagingError,
  ValidationError,
  VetoError,
  createRedactingLogger,
  isNarinError,
  redactSecrets,
  type HostOpsPromoteResult,
  type HostOpsRollbackResult,
  type HostOpsStageResult,
  type HostOpsStatusResult,
  type Logger
} from "../shared/index.ts";
import {
  DEFAULT_OPS_SOCKET_PATH,
  MAX_OPS_IPC_FRAME_BYTES,
  MAX_OPS_LOG_TAIL_LINES,
  OpsIpcRequestSchema,
  SELF_PROTECTED_UNITS,
  encodeOpsIpcFrame,
  isSelfProtectedUnit,
  isStrictSemverPatchIncrement,
  normalizeServiceUnitName,
  readOpsIpcFrame,
  type OpsIpcRequest,
  type OpsIpcResponse
} from "../slices/06-channels-scheduler-hardening/ops-shim.ts";

const nodeExecFileAsync = promisify(nodeExecFile);

export const DEFAULT_ALLOWLIST_PATH = "/etc/narin-ops/allowlist.json";
export const DEFAULT_IPC_TOKEN_PATH = "/etc/narin-ops/ipc.token";
export const DEFAULT_RELEASES_ROOT = "/opt/apps";
export const DEFAULT_IDLE_EXIT_MS = 30_000;
export const DEFAULT_PROBE_SECONDS = 30;
export const DEFAULT_SYSTEMCTL_BIN = "/usr/bin/systemctl";
export const DEFAULT_JOURNALCTL_BIN = "/usr/bin/journalctl";

const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const SHA_RE = /^[a-f0-9]{64}$/;

export const AppHealthCheckSchema = z.object({
  url: z.url({ protocol: /^https?$/ }).optional(),
  tcpHost: z.string().min(1).optional(),
  tcpPort: z.int().min(1).max(65535).optional(),
  stagingPort: z.int().min(1).max(65535).optional(),
  stagingSmokeCommand: z
    .object({
      command: z.string().min(1),
      args: z.array(z.string()).default([])
    })
    .optional()
});

export const NarinOpsAllowlistSchema = z.object({
  readOnlyServices: z.array(z.string().regex(ID_RE)).min(1),
  managedApps: z.array(z.string().regex(ID_RE)).default([]),
  appHealthChecks: z.record(z.string().regex(ID_RE), AppHealthCheckSchema).optional()
});

export type AppHealthCheckConfig = z.infer<typeof AppHealthCheckSchema>;
export type NarinOpsAllowlist = z.infer<typeof NarinOpsAllowlistSchema>;

export type OpsExecResult = {
  readonly stdout: string;
  readonly stderr: string;
};

export type OpsExecFileFn = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly shell: false }
) => Promise<OpsExecResult>;

export type OpsFs = {
  existsSync(targetPath: string): boolean;
  readFileSync(targetPath: string, encoding: "utf8"): string;
  lstatSync(targetPath: string): {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    readonly uid: number;
    readonly mode: number;
  };
  statSync(targetPath: string): { isDirectory(): boolean };
  realpathSync(targetPath: string): string;
  symlinkSync(target: string, linkPath: string): void;
  renameSync(oldPath: string, newPath: string): void;
  unlinkSync(targetPath: string): void;
  chmodSync?(targetPath: string, mode: number): void;
};

export type HealthProbeContext = {
  readonly appId: string;
  readonly artifactSha256: string;
  readonly probeSeconds: number;
  readonly config?: AppHealthCheckConfig;
  readonly execFile?: OpsExecFileFn;
  readonly systemctlBin?: string;
};

export type HealthProbeResult = {
  readonly healthy: boolean;
  readonly detail: string;
};

export type HealthProbeFn = (ctx: HealthProbeContext) => Promise<HealthProbeResult>;

export type StagingSmokeFn = (ctx: {
  readonly appId: string;
  readonly artifactSha256: string;
  readonly stagedPath: string;
  readonly config?: AppHealthCheckConfig;
}) => Promise<{ readonly passed: boolean; readonly output: string }>;

export type PromoteReleaseAtomicOptions = {
  readonly probeSeconds?: number;
  readonly fsOps?: OpsFs;
  readonly execFile?: OpsExecFileFn;
  readonly healthProbe?: HealthProbeFn;
  readonly healthConfig?: AppHealthCheckConfig;
  readonly preSwapCheck?: (targetDir: string) => Promise<{ readonly ok: boolean; readonly detail: string }>;
  readonly systemctlBin?: string;
};

export type NarinOpsDaemonOptions = {
  readonly socketPath?: string;
  readonly allowlistPath?: string;
  readonly allowlist?: NarinOpsAllowlist;
  readonly requireRootOwnedAllowlist?: boolean;
  readonly releasesRoot?: string;
  readonly token?: string;
  readonly tokenFilePath?: string;
  readonly idleTimeoutMs?: number;
  readonly onIdleExit?: () => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fsOps?: OpsFs;
  readonly execFile?: OpsExecFileFn;
  readonly healthProbe?: HealthProbeFn;
  readonly stagingSmoke?: StagingSmokeFn;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly systemctlBin?: string;
  readonly journalctlBin?: string;
  readonly logger?: Logger;
};

export type NarinOpsDaemonHandle = {
  readonly socketPath: string;
  readonly listeningFd: number | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  handleRequest(request: OpsIpcRequest): Promise<OpsIpcResponse>;
};

const defaultFsOps: OpsFs = {
  existsSync: (targetPath) => fs.existsSync(targetPath),
  readFileSync: (targetPath, encoding) => fs.readFileSync(targetPath, encoding),
  lstatSync: (targetPath) => fs.lstatSync(targetPath),
  statSync: (targetPath) => fs.statSync(targetPath),
  realpathSync: (targetPath) => fs.realpathSync(targetPath),
  symlinkSync: (target, linkPath) => {
    if (process.platform === "win32") {
      fs.symlinkSync(target, linkPath, "junction");
      return;
    }
    fs.symlinkSync(target, linkPath);
  },
  renameSync: (oldPath, newPath) => fs.renameSync(oldPath, newPath),
  unlinkSync: (targetPath) => fs.unlinkSync(targetPath),
  chmodSync: (targetPath, mode) => fs.chmodSync(targetPath, mode)
};

async function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly shell: false }
): Promise<OpsExecResult> {
  const res = await nodeExecFileAsync(file, [...args], {
    timeout: options.timeout,
    shell: false,
    encoding: "utf8",
    maxBuffer: 1_048_576,
    env: {
      PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: process.env.LANG ?? "C.UTF-8",
      LC_ALL: process.env.LC_ALL ?? "C.UTF-8"
    }
  });
  return {
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? "")
  };
}

const ReleaseVersionSchema = z.object({
  version: z.string().min(1).max(64)
});

function readReleaseVersion(dirPath: string, fsOps: OpsFs): string | null {
  for (const fileName of ["release.json", "package.json"]) {
    const candidate = path.join(dirPath, fileName);
    try {
      if (!fsOps.existsSync(candidate)) {
        continue;
      }
      const stat = fsOps.lstatSync(candidate);
      if (stat.isSymbolicLink() || stat.isDirectory()) {
        continue;
      }
      const parsedJson = JSON.parse(fsOps.readFileSync(candidate, "utf8"));
      const parsed = ReleaseVersionSchema.safeParse(parsedJson);
      if (parsed.success) {
        return parsed.data.version.trim();
      }
    } catch {
      // Ignore unreadable or malformed optional version metadata.
    }
  }
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  const normalizedRoot = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  if (process.platform === "win32") {
    return candidatePath.toLowerCase().startsWith(normalizedRoot.toLowerCase());
  }
  return candidatePath.startsWith(normalizedRoot);
}

/**
 * Validates an application identifier strictly against single-line rules,
 * self-unit prohibitions, and the root-owned managedApps allowlist.
 */
export function assertSafeAppId(raw: string, managedApps: ReadonlySet<string>): string {
  if (
    typeof raw !== "string" ||
    raw.includes("\n") ||
    raw.includes("\r") ||
    raw.includes("\0") ||
    raw.startsWith("-") ||
    raw.endsWith(".service") ||
    !ID_RE.test(raw)
  ) {
    throw new ValidationError("Invalid app_id: must match ^[a-z0-9][a-z0-9_.-]{0,63}$ without .service or control chars");
  }
  if (SELF_PROTECTED_UNITS.has(raw) || SELF_PROTECTED_UNITS.has(`${raw}.service`) || isSelfProtectedUnit(raw)) {
    throw new VetoError("Mutating narin/narin-ops units is prohibited");
  }
  if (!managedApps.has(raw)) {
    throw new VetoError(`app_id "${raw}" is not in /etc/narin-ops/allowlist.json`);
  }
  return raw;
}

/**
 * Atomically replaces a symlink at linkPath via temporary symlink creation + rename(2).
 */
export function atomicSymlinkSwap(targetDir: string, linkPath: string, fsOps: OpsFs = defaultFsOps): void {
  const tmpLink = `${linkPath}.next.${crypto.randomUUID()}`;
  fsOps.symlinkSync(targetDir, tmpLink);
  try {
    fsOps.renameSync(tmpLink, linkPath);
  } catch (err) {
    try {
      if (fsOps.existsSync(tmpLink)) {
        fsOps.unlinkSync(tmpLink);
      }
    } catch {
      // Best-effort cleanup of temp symlink on failed rename.
    }
    throw err;
  }
}

function extractShaFromPath(resolvedPath: string): string | null {
  const base = path.basename(resolvedPath);
  return SHA_RE.test(base) ? base : null;
}

function probeHttpEndpoint(targetUrl: string, timeoutMs: number): Promise<HealthProbeResult> {
  return new Promise((resolve) => {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(
      parsed,
      {
        method: "GET",
        timeout: timeoutMs
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 400) {
          resolve({ healthy: true, detail: `HTTP ${status}` });
        } else {
          resolve({ healthy: false, detail: `HTTP ${status}` });
        }
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ healthy: false, detail: "HTTP timeout" });
    });
    req.on("error", (err) => {
      resolve({ healthy: false, detail: `HTTP error: ${err.message}` });
    });
    req.end();
  });
}

function probeTcpEndpoint(host: string, port: number, timeoutMs: number): Promise<HealthProbeResult> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (healthy: boolean, detail: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ healthy, detail });
    };
    const timer = setTimeout(() => {
      finish(false, `TCP timeout connecting to ${host}:${port}`);
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", () => finish(true, `TCP connected to ${host}:${port}`));
    socket.once("error", (err) => finish(false, `TCP error: ${err.message}`));
  });
}

/**
 * Runs a deterministic HTTP or TCP health check repeatedly across the probe window.
 */
export async function runDeterministicHealthProbe(
  ctx: HealthProbeContext,
  sleepFn: (ms: number) => Promise<void> = defaultSleep,
  nowFn: () => number = () => Date.now(),
  probeIntervalMs = 1_000
): Promise<HealthProbeResult> {
  const config = ctx.config;
  if (!config || (!config.url && config.tcpPort === undefined)) {
    if (ctx.execFile && ctx.systemctlBin) {
      const deadlineMs = nowFn() + Math.max(1, ctx.probeSeconds) * 1000;
      let lastResult: HealthProbeResult = { healthy: false, detail: "systemd is-active not started" };
      let everActive = false;

      while (nowFn() <= deadlineMs) {
        try {
          const res = await ctx.execFile(ctx.systemctlBin, ["is-active", "--", `${ctx.appId}.service`], {
            timeout: 5_000,
            shell: false
          });
          const state = res.stdout.trim().toLowerCase();
          if (state === "failed" || state === "degraded" || state === "deactivating") {
            return { healthy: false, detail: `systemd is-active returned ${state}` };
          }
          if (state === "inactive") {
            if (everActive) {
              return { healthy: false, detail: "systemd is-active transitioned to inactive after active" };
            }
            lastResult = { healthy: false, detail: `systemd is-active returned ${state}` };
          } else if (state === "activating") {
            lastResult = { healthy: false, detail: `systemd is-active returned ${state}` };
          } else {
            everActive = true;
            lastResult = {
              healthy: true,
              detail: state.length > 0 ? `systemd_is_active:${state}` : "systemd_is_active:ok"
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastResult = { healthy: false, detail: `systemd is-active failed: ${msg}` };
          if (everActive) {
            return lastResult;
          }
        }

        const remainingMs = deadlineMs - nowFn();
        if (remainingMs <= 0) {
          break;
        }
        await sleepFn(Math.min(probeIntervalMs, remainingMs));
      }
      return lastResult;
    }
    return { healthy: true, detail: "no_health_probe_configured" };
  }

  const deadlineMs = nowFn() + Math.max(1, ctx.probeSeconds) * 1000;
  let lastResult: HealthProbeResult = { healthy: false, detail: "probe_not_started" };

  while (nowFn() <= deadlineMs) {
    const perAttemptMs = Math.min(2_000, Math.max(250, deadlineMs - nowFn() + 100));
    if (config.url) {
      lastResult = await probeHttpEndpoint(config.url, perAttemptMs);
    } else if (config.tcpPort !== undefined) {
      lastResult = await probeTcpEndpoint(config.tcpHost ?? "127.0.0.1", config.tcpPort, perAttemptMs);
    }
    if (lastResult.healthy) {
      return lastResult;
    }
    const remaining = deadlineMs - nowFn();
    if (remaining <= 0) {
      break;
    }
    await sleepFn(Math.min(probeIntervalMs, remaining));
  }

  return lastResult;
}

/**
 * Atomically promotes a SHA-256 release under `<releasesRoot>/<appId>/releases/<sha256>`,
 * preserves `previous` only when `realpath(current) !== realpath(target)`, reloads the service,
 * executes the deterministic health probe, and performs instant auto-rollback on failure.
 */
export async function promoteReleaseAtomic(
  releasesRoot: string,
  appId: string,
  sha256: string,
  managedApps: ReadonlySet<string>,
  options: PromoteReleaseAtomicOptions = {}
): Promise<HostOpsPromoteResult> {
  const fsOps = options.fsOps ?? defaultFsOps;
  const execFileFn = options.execFile ?? defaultExecFile;
  const systemctlBin = options.systemctlBin ?? DEFAULT_SYSTEMCTL_BIN;
  const probeSeconds = options.probeSeconds ?? DEFAULT_PROBE_SECONDS;

  const safeApp = assertSafeAppId(appId, managedApps);
  if (typeof sha256 !== "string" || !SHA_RE.test(sha256)) {
    throw new ValidationError("Invalid sha256: expected 64 lowercase hexadecimal characters");
  }
  if (!Number.isInteger(probeSeconds) || probeSeconds < 1 || probeSeconds > 120) {
    throw new ValidationError("Invalid probeSeconds: expected integer 1..120");
  }

  const releasesDir = fsOps.realpathSync(path.join(releasesRoot, safeApp, "releases"));
  const target = fsOps.realpathSync(path.join(releasesDir, sha256));
  if (!isPathInsideDir(target, releasesDir) || !fsOps.statSync(target).isDirectory()) {
    throw new PathTraversalError("Release target escapes releasesRoot or is not a directory");
  }

  const appRoot = path.dirname(releasesDir);
  const currentLink = path.join(appRoot, "current");
  const previousLink = path.join(appRoot, "previous");

  let priorCurrentReal: string | null = null;
  if (fsOps.existsSync(currentLink)) {
    priorCurrentReal = fsOps.realpathSync(currentLink);
  }

  if (options.preSwapCheck) {
    const pre = await options.preSwapCheck(target);
    if (!pre.ok) {
      return {
        exitCode: 1,
        appId: safeApp,
        artifactSha256: sha256,
        swapped: false,
        outcome: "FAILED",
        activeSha256: priorCurrentReal ? extractShaFromPath(priorCurrentReal) : null,
        probeSeconds,
        output: `Pre-swap check failed: ${pre.detail}`
      };
    }
  }

  if (priorCurrentReal !== null && priorCurrentReal !== target) {
    atomicSymlinkSwap(priorCurrentReal, previousLink, fsOps);
  }

  atomicSymlinkSwap(target, currentLink, fsOps);

  const rollbackToPrior = async (reason: string): Promise<HostOpsPromoteResult> => {
    let rolledBackSha: string | null = null;
    let rollbackNotes = reason;
    let rollbackSucceeded = false;
    try {
      if (priorCurrentReal !== null && priorCurrentReal !== target) {
        atomicSymlinkSwap(priorCurrentReal, currentLink, fsOps);
        rolledBackSha = extractShaFromPath(priorCurrentReal);
        try {
          await execFileFn(systemctlBin, ["reload-or-restart", "--", `${safeApp}.service`], {
            timeout: 15_000,
            shell: false
          });
          rollbackSucceeded = true;
        } catch (reloadErr) {
          rollbackNotes += `; rollback reload error: ${reloadErr instanceof Error ? reloadErr.message : String(reloadErr)}`;
        }
      } else if (fsOps.existsSync(previousLink)) {
        const prevReal = fsOps.realpathSync(previousLink);
        if (isPathInsideDir(prevReal, releasesDir) && fsOps.statSync(prevReal).isDirectory()) {
          atomicSymlinkSwap(prevReal, currentLink, fsOps);
          rolledBackSha = extractShaFromPath(prevReal);
          try {
            await execFileFn(systemctlBin, ["reload-or-restart", "--", `${safeApp}.service`], {
              timeout: 15_000,
              shell: false
            });
            rollbackSucceeded = true;
          } catch (reloadErr) {
            rollbackNotes += `; rollback reload error: ${reloadErr instanceof Error ? reloadErr.message : String(reloadErr)}`;
          }
        }
      }
    } catch (rollbackFsErr) {
      rollbackNotes += `; rollback filesystem error: ${rollbackFsErr instanceof Error ? rollbackFsErr.message : String(rollbackFsErr)}`;
    }
    return {
      exitCode: 1,
      appId: safeApp,
      artifactSha256: sha256,
      swapped: true,
      outcome: rollbackSucceeded ? "ROLLED_BACK" : "FAILED",
      activeSha256: rolledBackSha,
      probeSeconds,
      output: rollbackNotes
    };
  };

  try {
    await execFileFn(systemctlBin, ["reload-or-restart", "--", `${safeApp}.service`], {
      timeout: 15_000,
      shell: false
    });
  } catch (err) {
    return rollbackToPrior(`systemctl reload-or-restart failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const probeFn = options.healthProbe ?? ((ctx) => runDeterministicHealthProbe(ctx));
  let probeResult: HealthProbeResult;
  try {
    probeResult = await probeFn({
      appId: safeApp,
      artifactSha256: sha256,
      probeSeconds,
      ...(options.healthConfig ? { config: options.healthConfig } : {}),
      execFile: execFileFn,
      systemctlBin
    });
  } catch (err) {
    return rollbackToPrior(`Health probe threw error: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!probeResult.healthy) {
    return rollbackToPrior(`Health probe failed after ${probeSeconds}s: ${probeResult.detail}`);
  }

  return {
    exitCode: 0,
    appId: safeApp,
    artifactSha256: sha256,
    swapped: true,
    outcome: "PROMOTED",
    activeSha256: sha256,
    probeSeconds,
    output: `Promoted ${safeApp}@${sha256} (${probeResult.detail})`
  };
}

function verifyTokenConstantTime(provided: string, expected: string): boolean {
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function loadAndVerifyAllowlist(
  allowlistPath: string,
  fsOps: OpsFs,
  requireRootOwned: boolean,
  injected?: NarinOpsAllowlist
): NarinOpsAllowlist {
  let rawObj: unknown;
  if (injected) {
    rawObj = injected;
  } else {
    if (requireRootOwned) {
      const stat = fsOps.lstatSync(allowlistPath);
      if (stat.isSymbolicLink()) {
        throw new SecurityError(`Allowlist ${allowlistPath} must not be a symlink`);
      }
      if (stat.uid !== 0) {
        throw new SecurityError(`Allowlist ${allowlistPath} must be owned by root (uid 0), got uid ${stat.uid}`);
      }
      if ((stat.mode & 0o022) !== 0) {
        throw new SecurityError(`Allowlist ${allowlistPath} must not be group- or world-writable`);
      }
    }
    const rawText = fsOps.readFileSync(allowlistPath, "utf8");
    try {
      rawObj = JSON.parse(rawText);
    } catch (err) {
      throw new ValidationError(`Invalid JSON in allowlist ${allowlistPath}`, { cause: err });
    }
  }

  const parsed = NarinOpsAllowlistSchema.safeParse(rawObj);
  if (!parsed.success) {
    throw new ValidationError(`Invalid narin-ops allowlist schema: ${parsed.error.message}`);
  }

  for (const app of parsed.data.managedApps) {
    if (isSelfProtectedUnit(app) || app.endsWith(".service")) {
      throw new VetoError(`Forbidden managedApps entry "${app}" in allowlist`);
    }
  }

  return parsed.data;
}

function resolveDaemonToken(options: NarinOpsDaemonOptions, fsOps: OpsFs): string {
  if (options.token !== undefined) {
    const trimmed = options.token.trim();
    if (trimmed.length === 0) {
      throw new SecurityError("narin-ops token must not be empty");
    }
    return trimmed;
  }

  const env = options.env ?? process.env;
  const candidates: string[] = [];
  if (options.tokenFilePath) {
    candidates.push(options.tokenFilePath);
  }
  const credDir = env.CREDENTIALS_DIRECTORY;
  if (credDir && credDir.trim().length > 0) {
    candidates.push(path.join(credDir.trim(), "ops_ipc_token"));
  }
  candidates.push(DEFAULT_IPC_TOKEN_PATH);

  for (const candidate of candidates) {
    try {
      if (fsOps.existsSync(candidate)) {
        const value = fsOps.readFileSync(candidate, "utf8").trim();
        if (value.length > 0) {
          return value;
        }
      }
    } catch {
      // Try next token source.
    }
  }

  throw new SecurityError("Missing ops_ipc_token for narin-ops daemon");
}

function errorToCode(err: unknown): { readonly errorCode: string; readonly message: string } {
  if (isNarinError(err)) {
    return { errorCode: err.code, message: redactSecrets(err.message) };
  }
  if (err instanceof Error) {
    return { errorCode: "NARIN_OPS_ERROR", message: redactSecrets(err.message) };
  }
  return { errorCode: "NARIN_OPS_ERROR", message: redactSecrets(String(err)) };
}

/**
 * Creates the Tier 2 narin-ops Unix socket / FD-3 daemon enforcing allowlisted 6-subcommand
 * execution, timingSafeEqual IPC auth, per-appId mutexes, 30s idle-exit, and atomic rollback.
 */
export function createNarinOpsDaemon(options: NarinOpsDaemonOptions = {}): NarinOpsDaemonHandle {
  const fsOps = options.fsOps ?? defaultFsOps;
  const execFileFn = options.execFile ?? defaultExecFile;
  const sleepFn = options.sleep ?? defaultSleep;
  const logger = options.logger ?? createRedactingLogger({ component: "narin-ops-daemon" });
  const env = options.env ?? process.env;
  const socketPath = options.socketPath ?? DEFAULT_OPS_SOCKET_PATH;
  const allowlistPath = options.allowlistPath ?? DEFAULT_ALLOWLIST_PATH;
  const requireRootOwned = options.requireRootOwnedAllowlist ?? process.platform !== "win32";
  const releasesRoot = options.releasesRoot ?? DEFAULT_RELEASES_ROOT;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_EXIT_MS;
  const systemctlBin = options.systemctlBin ?? DEFAULT_SYSTEMCTL_BIN;
  const journalctlBin = options.journalctlBin ?? DEFAULT_JOURNALCTL_BIN;

  const allowlist = loadAndVerifyAllowlist(allowlistPath, fsOps, requireRootOwned, options.allowlist);
  const readOnlyUnits = new Set<string>(allowlist.readOnlyServices.map((s) => normalizeServiceUnitName(s)));
  const managedApps = new Set<string>(allowlist.managedApps);
  const appMutexes = new Map<string, Promise<void>>();
  const activeSockets = new Set<net.Socket>();
  const activeRequestPromises = new Set<Promise<void>>();

  let expectedToken: string | null = null;
  let server: net.Server | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightCount = 0;
  let stopping = false;
  let listeningFd: number | null = null;

  const withAppMutex = async <T>(appId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = appMutexes.get(appId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    appMutexes.set(appId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (appMutexes.get(appId) === tail) {
        appMutexes.delete(appId);
      }
    }
  };

  const resetIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (stopping || idleTimeoutMs <= 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      if (inFlightCount > 0 || stopping) {
        resetIdleTimer();
        return;
      }
      logger.info("narin-ops idle timeout reached; exiting", { idleTimeoutMs });
      void stop().then(() => {
        options.onIdleExit?.();
      });
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const assertReadOnlyUnitAllowed = (rawService: string): string => {
    const normalized = normalizeServiceUnitName(rawService);
    if (!readOnlyUnits.has(normalized)) {
      throw new SecurityError(`Service "${normalized}" is not in readOnlyServices allowlist`);
    }
    return normalized;
  };

  const handleRequest = async (rawRequest: OpsIpcRequest): Promise<OpsIpcResponse> => {
    try {
      const parsed = OpsIpcRequestSchema.safeParse(rawRequest);
      if (!parsed.success) {
        throw new ValidationError(`Invalid IPC request: ${parsed.error.message}`);
      }
      const req = parsed.data;
      const token = expectedToken ?? resolveDaemonToken(options, fsOps);
      expectedToken = token;

      if (!verifyTokenConstantTime(req.token, token)) {
        throw new SecurityError("Invalid ops_ipc_token", { code: "UNAUTHORIZED" });
      }

      switch (req.subcommand) {
        case "status": {
          const unit = assertReadOnlyUnitAllowed(req.serviceName);
          const res = await execFileFn(
            systemctlBin,
            ["show", "--property=ActiveState,SubState,Result,MainPID", "--value", "--", unit],
            { timeout: 10_000, shell: false }
          );
          const lines = res.stdout.replace(/\r/g, "").split("\n");
          const activeState = (lines[0] ?? "unknown").trim() || "unknown";
          const subState = (lines[1] ?? "unknown").trim() || "unknown";
          const result = (lines[2] ?? "unknown").trim() || "unknown";
          const mainPidRaw = Number.parseInt((lines[3] ?? "0").trim(), 10);
          const mainPid = Number.isFinite(mainPidRaw) && mainPidRaw >= 0 ? mainPidRaw : 0;

          const baseApp = unit.endsWith(".service") ? unit.slice(0, -".service".length) : unit;
          let currentSha256: string | null = null;
          if (managedApps.has(baseApp)) {
            const currentLink = path.join(releasesRoot, baseApp, "current");
            if (fsOps.existsSync(currentLink)) {
              const resolved = fsOps.realpathSync(currentLink);
              currentSha256 = extractShaFromPath(resolved);
            }
          }

          const payload: HostOpsStatusResult = {
            exitCode: 0,
            serviceName: unit,
            activeState,
            subState,
            result,
            mainPid,
            currentSha256
          };
          return { ok: true, result: payload };
        }

        case "logs": {
          const unit = assertReadOnlyUnitAllowed(req.serviceName);
          if (!Number.isInteger(req.tailLines) || req.tailLines < 1 || req.tailLines > MAX_OPS_LOG_TAIL_LINES) {
            throw new ValidationError(`tailLines must be 1..${MAX_OPS_LOG_TAIL_LINES}`);
          }
          const res = await execFileFn(
            journalctlBin,
            ["--unit", unit, "-n", String(req.tailLines), "--no-pager", "--output=short-iso"],
            { timeout: 10_000, shell: false }
          );
          const redactedLines = res.stdout
            .replace(/\r/g, "")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => redactSecrets(line));
          return { ok: true, result: { exitCode: 0, lines: redactedLines } };
        }

        case "restart": {
          const safeApp = assertSafeAppId(req.serviceName, managedApps);
          const unit = `${safeApp}.service`;
          const res = await execFileFn(systemctlBin, ["restart", "--", unit], {
            timeout: 15_000,
            shell: false
          });
          return {
            ok: true,
            result: {
              exitCode: 0,
              output: redactSecrets(`${res.stdout}${res.stderr}`.trim() || `Restarted ${unit}`)
            }
          };
        }

        case "stage-deploy": {
          const safeApp = assertSafeAppId(req.appId, managedApps);
          if (!SHA_RE.test(req.artifactSha256)) {
            throw new ValidationError("Invalid artifactSha256");
          }
          const result = await withAppMutex(safeApp, async (): Promise<HostOpsStageResult> => {
            const releasesDir = fsOps.realpathSync(path.join(releasesRoot, safeApp, "releases"));
            const target = fsOps.realpathSync(path.join(releasesDir, req.artifactSha256));
            if (!isPathInsideDir(target, releasesDir) || !fsOps.statSync(target).isDirectory()) {
              throw new PathTraversalError("Staged release target escapes releasesRoot or is not a directory");
            }
            const appRoot = path.dirname(releasesDir);
            const stagingLink = path.join(appRoot, "staging_current");
            const currentLink = path.join(appRoot, "current");
            let activeVersion: string | null = null;
            if (fsOps.existsSync(currentLink)) {
              try {
                const currentReal = fsOps.realpathSync(currentLink);
                if (isPathInsideDir(currentReal, releasesDir) && fsOps.statSync(currentReal).isDirectory()) {
                  activeVersion = readReleaseVersion(currentReal, fsOps);
                }
              } catch {
                activeVersion = null;
              }
            }
            const candidateVersion = readReleaseVersion(target, fsOps);
            const verifiedPatchRelease =
              activeVersion !== null &&
              candidateVersion !== null &&
              isStrictSemverPatchIncrement(activeVersion, candidateVersion);

            atomicSymlinkSwap(target, stagingLink, fsOps);

            const healthConfig = allowlist.appHealthChecks?.[safeApp];
            let smokePassed = true;
            let smokeOutput = "staging_smoke passed";

            if (options.stagingSmoke) {
              const smoke = await options.stagingSmoke({
                appId: safeApp,
                artifactSha256: req.artifactSha256,
                stagedPath: target,
                ...(healthConfig ? { config: healthConfig } : {})
              });
              smokePassed = smoke.passed;
              smokeOutput = smoke.output;
            } else if (healthConfig?.stagingSmokeCommand) {
              const cmd = healthConfig.stagingSmokeCommand.command;
              if (cmd.includes("\n") || cmd.includes("\r") || cmd.includes("\0")) {
                throw new ValidationError("Invalid stagingSmokeCommand");
              }
              try {
                const smokeRes = await execFileFn(cmd, healthConfig.stagingSmokeCommand.args, {
                  timeout: 15_000,
                  shell: false
                });
                smokeOutput = redactSecrets(`${smokeRes.stdout}${smokeRes.stderr}`.trim() || "staging_smoke passed");
              } catch (err) {
                smokePassed = false;
                smokeOutput = redactSecrets(err instanceof Error ? err.message : String(err));
              }
            } else if (healthConfig?.stagingPort !== undefined) {
              const tcpRes = await probeTcpEndpoint("127.0.0.1", healthConfig.stagingPort, 5_000);
              smokePassed = tcpRes.healthy;
              smokeOutput = tcpRes.detail;
            }

            if (!smokePassed) {
              try {
                if (fsOps.existsSync(stagingLink)) {
                  fsOps.unlinkSync(stagingLink);
                }
              } catch {
                // Best-effort cleanup of failed staging_current symlink.
              }
              return {
                exitCode: 1,
                appId: safeApp,
                artifactSha256: req.artifactSha256,
                stagedPath: target,
                smokePassed: false,
                output: smokeOutput
              };
            }

            return {
              exitCode: 0,
              appId: safeApp,
              artifactSha256: req.artifactSha256,
              stagedPath: target,
              smokePassed: true,
              output: smokeOutput,
              activeVersion,
              candidateVersion,
              verifiedPatchRelease
            };
          });
          return { ok: true, result };
        }

        case "promote-prod": {
          const safeApp = assertSafeAppId(req.appId, managedApps);
          const healthConfig = allowlist.appHealthChecks?.[safeApp];
          const result = await withAppMutex(safeApp, () =>
            promoteReleaseAtomic(releasesRoot, safeApp, req.artifactSha256, managedApps, {
              probeSeconds: req.probeSeconds ?? DEFAULT_PROBE_SECONDS,
              fsOps,
              execFile: execFileFn,
              systemctlBin,
              ...(healthConfig ? { healthConfig } : {}),
              healthProbe:
                options.healthProbe ??
                ((ctx) =>
                  runDeterministicHealthProbe(
                    {
                      ...ctx,
                      ...(healthConfig ? { config: healthConfig } : {})
                    },
                    sleepFn
                  ))
            })
          );
          return { ok: true, result };
        }

        case "rollback-prod": {
          const safeApp = assertSafeAppId(req.appId, managedApps);
          const result = await withAppMutex(safeApp, async (): Promise<HostOpsRollbackResult> => {
            const releasesDir = fsOps.realpathSync(path.join(releasesRoot, safeApp, "releases"));
            const appRoot = path.dirname(releasesDir);
            const previousLink = path.join(appRoot, "previous");
            const currentLink = path.join(appRoot, "current");

            if (!fsOps.existsSync(previousLink)) {
              throw new StagingError(`No previous release exists for "${safeApp}"`);
            }
            const previousReal = fsOps.realpathSync(previousLink);
            if (!isPathInsideDir(previousReal, releasesDir) || !fsOps.statSync(previousReal).isDirectory()) {
              throw new PathTraversalError("Previous release symlink escapes releasesRoot or is not a directory");
            }

            atomicSymlinkSwap(previousReal, currentLink, fsOps);
            await execFileFn(systemctlBin, ["reload-or-restart", "--", `${safeApp}.service`], {
              timeout: 15_000,
              shell: false
            });
            const activeSha256 = extractShaFromPath(previousReal);
            return {
              exitCode: 0,
              appId: safeApp,
              activeSha256,
              output: `Rolled back ${safeApp} to ${activeSha256 ?? previousReal}`
            };
          });
          return { ok: true, result };
        }
      }
    } catch (err) {
      const mapped = errorToCode(err);
      return {
        ok: false,
        errorCode: mapped.errorCode,
        message: mapped.message
      };
    }
  };

  const start = async (): Promise<void> => {
    if (server !== null) {
      return;
    }
    stopping = false;
    expectedToken = resolveDaemonToken(options, fsOps);
    if (options.env === undefined) {
      delete process.env["CREDENTIALS_DIRECTORY"];
    }

    const netServer = net.createServer((socket) => {
      if (stopping) {
        socket.destroy();
        return;
      }
      activeSockets.add(socket);
      socket.on("error", (err) => {
        logger?.warn("narin-ops client socket error", { error: err.message });
        activeSockets.delete(socket);
      });
      socket.on("close", () => {
        activeSockets.delete(socket);
      });

      inFlightCount += 1;
      resetIdleTimer();

      const requestPromise = readOpsIpcFrame(socket, 10_000, MAX_OPS_IPC_FRAME_BYTES)
        .then(async (raw) => {
          const parsed = OpsIpcRequestSchema.safeParse(raw);
          if (!parsed.success) {
            return {
              ok: false,
              errorCode: "VALIDATION_ERROR",
              message: `Invalid IPC request: ${parsed.error.message}`
            } satisfies OpsIpcResponse;
          }
          return handleRequest(parsed.data);
        })
        .catch((err) => {
          const mapped = errorToCode(err);
          return {
            ok: false,
            errorCode: mapped.errorCode,
            message: mapped.message
          } satisfies OpsIpcResponse;
        })
        .then((response) => {
          if (socket.destroyed) {
            return;
          }
          let frame: Buffer;
          try {
            frame = encodeOpsIpcFrame(response, MAX_OPS_IPC_FRAME_BYTES);
          } catch (encodeErr) {
            logger?.error("narin-ops response exceeded IPC frame cap", {
              error: encodeErr instanceof Error ? encodeErr.message : String(encodeErr)
            });
            frame = encodeOpsIpcFrame(
              {
                ok: false,
                errorCode: "RESPONSE_TOO_LARGE",
                message: "IPC response exceeded 1 MiB frame limit"
              },
              MAX_OPS_IPC_FRAME_BYTES
            );
          }
          socket.end(frame);
        })
        .catch((writeErr) => {
          logger?.warn("narin-ops failed writing IPC response", {
            error: writeErr instanceof Error ? writeErr.message : String(writeErr)
          });
          if (!socket.destroyed) {
            socket.destroy();
          }
        })
        .finally(() => {
          activeRequestPromises.delete(requestPromise);
          inFlightCount = Math.max(0, inFlightCount - 1);
          resetIdleTimer();
        });
      activeRequestPromises.add(requestPromise);
    });

    server = netServer;

    const useSystemdFd =
      env.LISTEN_FDS === "1" && (env.LISTEN_PID === undefined || env.LISTEN_PID === String(process.pid));
    await new Promise<void>((resolve, reject) => {
      netServer.once("error", reject);
      if (useSystemdFd) {
        listeningFd = 3;
        netServer.listen({ fd: 3 }, () => {
          netServer.off("error", reject);
          resolve();
        });
        return;
      }

      if (process.platform !== "win32" && !socketPath.startsWith("\\\\.\\pipe\\")) {
        try {
          if (fsOps.existsSync(socketPath)) {
            fsOps.unlinkSync(socketPath);
          }
        } catch {
          // Ignore stale socket cleanup failure before listen.
        }
      }

      netServer.listen(socketPath, () => {
        netServer.off("error", reject);
        if (process.platform !== "win32" && !socketPath.startsWith("\\\\.\\pipe\\")) {
          try {
            fsOps.chmodSync?.(socketPath, 0o660);
          } catch {
            // Ignore chmod errors in virtualized filesystems.
          }
        }
        resolve();
      });
    });

    resetIdleTimer();
  };

  const stop = async (drainTimeoutMs = 40_000): Promise<void> => {
    stopping = true;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const activeServer = server;
    server = null;
    listeningFd = null;
    const serverClosedPromise = activeServer
      ? new Promise<void>((resolve) => {
          activeServer.close(() => resolve());
        })
      : Promise.resolve();

    if (activeRequestPromises.size > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled([...activeRequestPromises]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, Math.max(0, drainTimeoutMs));
          drainTimer.unref?.();
        })
      ]);
      if (drainTimer !== null) {
        clearTimeout(drainTimer);
      }
    }

    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();
    await serverClosedPromise;
  };

  return {
    socketPath,
    get listeningFd() {
      return listeningFd;
    },
    start,
    stop,
    handleRequest
  };
}

let activeOpsDaemonStop: (() => Promise<void>) | null = null;

async function main(): Promise<void> {
  const logger = createRedactingLogger({ component: "narin-ops-daemon" });
  const daemon = createNarinOpsDaemon({
    logger,
    onIdleExit: () => {
      process.exitCode = 0;
    }
  });
  await daemon.start();

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    logger.info("Shutting down narin-ops daemon", { signal });
    shutdownPromise = daemon.stop().catch((err) => {
      logger.error("Failed draining narin-ops daemon during shutdown", {
        error: err instanceof Error ? err.message : String(err)
      });
      process.exitCode = 1;
    });
    return shutdownPromise;
  };
  activeOpsDaemonStop = () => shutdown("UNHANDLED_REJECTION");

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

function isDirectEntrypoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (typeof argv1 !== "string" || argv1.length === 0) {
    return false;
  }
  const modulePath = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(argv1) === path.resolve(modulePath);
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  let unhandledExitScheduled = false;
  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`Fatal unhandledRejection in narin-ops: ${redactSecrets(message)}\n`);
    process.exitCode = 1;
    if (!unhandledExitScheduled) {
      unhandledExitScheduled = true;
      const forceExit = setTimeout(() => process.exit(1), 5_000);
      forceExit.unref?.();
      if (activeOpsDaemonStop) {
        void activeOpsDaemonStop()
          .catch(() => {})
          .finally(() => {
            process.exit(1);
          });
      } else {
        process.exit(1);
      }
    }
  });
  process.on("uncaughtException", (err) => {
    process.stderr.write(`Fatal uncaughtException in narin-ops: ${redactSecrets(err.message)}\n`);
    process.exit(1);
  });
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${redactSecrets(message)}\n`);
    process.exitCode = 1;
  });
}
