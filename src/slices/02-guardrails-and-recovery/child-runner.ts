import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { z } from "zod/v4";
import {
  SecurityError,
  SystemClock,
  ValidationError,
  type Clock,
  type ExecutionSlotLockPort,
  type Logger
} from "../../shared/index.ts";
import type { EvidenceStore } from "../01-runtime-and-storage/index.ts";

export const DEFAULT_CHILD_TIMEOUT_MS = 15_000;
export const DEFAULT_KILL_GRACE_MS = 2_000;
export const DEFAULT_CHILD_MAX_OLD_SPACE_MB = 128;

const NO_CONTROL_CHARS_RE = /^[^\0\r\n]*$/;
const EXEC_ID_RE = /^[A-Za-z0-9._-]+$/;
const BASELINE_POSIX_KEYS = ["PATH", "LANG", "LC_ALL", "LC_CTYPE"] as const;
const BASELINE_WIN32_KEYS = ["SystemRoot", "COMSPEC", "PATHEXT", "TEMP", "TMP"] as const;

const SECRET_ENV_PATTERNS = [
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

const SIGNAL_EXIT_CODES: Readonly<Record<string, number>> = {
  SIGINT: 130,
  SIGKILL: 137,
  SIGTERM: 143
};

/**
 * Schema for a single allowlisted local child command and its permissible argument rules.
 */
export const ChildAllowlistRuleSchema = z
  .object({
    command: z
      .string()
      .min(1)
      .refine((value) => NO_CONTROL_CHARS_RE.test(value), "Command must not contain NUL, CR, or LF")
      .describe("Exact executable binary name or path permitted to spawn"),
    exactArgs: z
      .array(z.array(z.string().refine((arg) => !arg.includes("\0"), "Arg must not contain NUL")))
      .optional()
      .describe("Explicit list of exact allowed argument sequences"),
    argPatterns: z
      .array(z.string().min(1))
      .optional()
      .describe("Regex patterns; each supplied argument must match at least one pattern"),
    positionalArgPatterns: z
      .array(z.string().min(1))
      .optional()
      .describe("Positional regex patterns; args[i] must match positionalArgPatterns[i]"),
    maxArgs: z.int().min(0).max(64).optional().describe("Maximum number of permitted arguments (default 16)"),
    allowZeroArgs: z.boolean().optional().describe("Whether invoking with zero arguments is permitted")
  })
  .superRefine((rule, ctx) => {
    if (
      rule.exactArgs === undefined &&
      rule.argPatterns === undefined &&
      rule.positionalArgPatterns === undefined &&
      !rule.allowZeroArgs
    ) {
      ctx.addIssue({
        code: "custom",
        message: "ChildAllowlistRule must define exactArgs, argPatterns, positionalArgPatterns, or allowZeroArgs: true"
      });
    }

    for (const [field, patterns] of [
      ["argPatterns", rule.argPatterns],
      ["positionalArgPatterns", rule.positionalArgPatterns]
    ] as const) {
      if (!patterns) {
        continue;
      }
      for (let i = 0; i < patterns.length; i++) {
        try {
          new RegExp(patterns[i]!);
        } catch (err) {
          ctx.addIssue({
            code: "custom",
            path: [field, i],
            message: `Invalid regex in ${field}: ${err instanceof Error ? err.message : String(err)}`
          });
        }
      }
    }
  });

export type ChildAllowlistRule = z.infer<typeof ChildAllowlistRuleSchema>;

/**
 * Schema for the full list of allowlisted local child commands.
 */
export const ChildAllowlistSchema = z
  .array(ChildAllowlistRuleSchema)
  .min(1)
  .describe("Explicit allowlist of permitted local child commands");

export type ChildAllowlist = z.infer<typeof ChildAllowlistSchema>;

const LocalChildRunInputSchema = z.object({
  execId: z
    .string()
    .min(1)
    .max(128)
    .refine(
      (id) => EXEC_ID_RE.test(id) && id !== "." && id !== "..",
      "execId must match ^[A-Za-z0-9._-]+$ and cannot be '.' or '..'"
    ),
  command: z
    .string()
    .min(1)
    .refine((value) => NO_CONTROL_CHARS_RE.test(value), "command must not contain NUL, CR, or LF"),
  args: z
    .array(z.string().refine((arg) => !arg.includes("\0"), "arg must not contain NUL byte"))
    .default([]),
  cwd: z.string().min(1).optional(),
  env: z.record(z.string(), z.string().optional()).optional(),
  timeoutMs: z.int().min(1).optional(),
  killGraceMs: z.int().min(1).optional(),
  maxOldSpaceSizeMb: z.int().min(16).max(4096).optional()
});

export type LocalChildRunnerOptions = {
  readonly allowlist: ChildAllowlist;
  readonly evidenceStore: EvidenceStore;
  readonly slotLock: ExecutionSlotLockPort;
  readonly clock?: Clock;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly maxOldSpaceSizeMb?: number;
  readonly logger?: Logger;
};

export type LocalChildRunInput = {
  readonly execId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly maxOldSpaceSizeMb?: number;
  readonly signal?: AbortSignal;
};

export type LocalChildRunResult = {
  readonly execId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly evidencePath: string;
  readonly bodyBytesWritten: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
};

export interface LocalChildRunner {
  run(input: LocalChildRunInput): Promise<LocalChildRunResult>;
  activeCount(): number;
  drain(graceMs?: number): Promise<void>;
}

type SlotOwner = "local_script" | "web_dom_parse";

type SlotWaiter = {
  readonly owner: SlotOwner;
  readonly resolve: (release: () => void) => void;
  readonly reject: (err: unknown) => void;
  cleanupAbort?: () => void;
};

function createAbortError(signal: AbortSignal, fallbackMessage: string): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const message = signal.reason !== undefined ? String(signal.reason) : fallbackMessage;
  return new DOMException(message, "AbortError");
}

/**
 * Creates a mutual-exclusion execution slot lock (concurrency = 1) with FIFO queuing,
 * AbortSignal cancellation support, and idempotent lease release.
 */
export function createExecutionSlotLock(): ExecutionSlotLockPort {
  let activeOwner: SlotOwner | null = null;
  let activeLeaseId: number | null = null;
  let nextLeaseId = 1;
  const waiters: SlotWaiter[] = [];

  const grantLease = (owner: SlotOwner): (() => void) => {
    const leaseId = nextLeaseId++;
    activeOwner = owner;
    activeLeaseId = leaseId;
    let released = false;

    return (): void => {
      if (released || activeLeaseId !== leaseId) {
        return;
      }
      released = true;
      activeOwner = null;
      activeLeaseId = null;

      if (waiters.length > 0) {
        const next = waiters.shift()!;
        next.cleanupAbort?.();
        const nextRelease = grantLease(next.owner);
        next.resolve(nextRelease);
      }
    };
  };

  return {
    acquire(owner: SlotOwner, signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) {
        return Promise.reject(createAbortError(signal, "Execution slot acquisition aborted"));
      }
      if (activeOwner === null) {
        return Promise.resolve(grantLease(owner));
      }

      return new Promise<() => void>((resolve, reject) => {
        const waiter: SlotWaiter = { owner, resolve, reject };
        if (signal) {
          const onAbort = (): void => {
            const idx = waiters.indexOf(waiter);
            if (idx !== -1) {
              waiters.splice(idx, 1);
            }
            reject(createAbortError(signal, "Execution slot acquisition aborted"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          waiter.cleanupAbort = () => {
            signal.removeEventListener("abort", onAbort);
          };
        }
        waiters.push(waiter);
      });
    },

    isLocked(): boolean {
      return activeOwner !== null;
    },

    currentOwner(): SlotOwner | null {
      return activeOwner;
    }
  };
}

const BLOCKED_CHILD_ENV_KEYS = new Set([
  "CREDENTIALS_DIRECTORY",
  "NARIN_OPS_TOKEN_FD",
  "NARIN_OPS_TOKEN_ONCE_FILE",
  "NARIN_REQUIRE_NONDUMPABLE",
  "NARIN_REQUIRE_ONESHOT_OPS_TOKEN"
]);

function isSecretEnvKey(key: string): boolean {
  return BLOCKED_CHILD_ENV_KEYS.has(key.toUpperCase()) || SECRET_ENV_PATTERNS.some((pattern) => pattern.test(key));
}

function stripOptimizeForSizeFromNodeOptions(rawValue: string): string {
  return rawValue
    .split(/\s+/)
    .filter((token) => token.length > 0 && !/^--optimize[-_]for[-_]size(?:=.*)?$/i.test(token))
    .join(" ");
}

function findEnvValueCaseInsensitive(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  targetKey: string
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(sourceEnv, targetKey)) {
    return sourceEnv[targetKey];
  }
  const upperTarget = targetKey.toUpperCase();
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (key.toUpperCase() === upperTarget && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * Builds a minimal, secret-scrubbed environment for child processes.
 * Retains baseline PATH/LANG/LC_ALL/LC_CTYPE (plus Windows system essentials on win32),
 * forces HOME="/nonexistent", and strips secret-bearing environment variable names.
 */
export function buildSanitizedChildEnv(
  extraEnv?: Readonly<Record<string, string | undefined>>,
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string> {
  const sanitized: Record<string, string> = {};

  const baselineKeys: readonly string[] =
    process.platform === "win32"
      ? [...BASELINE_POSIX_KEYS, ...BASELINE_WIN32_KEYS]
      : BASELINE_POSIX_KEYS;

  for (const key of baselineKeys) {
    if (isSecretEnvKey(key)) {
      continue;
    }
    const value =
      process.platform === "win32"
        ? findEnvValueCaseInsensitive(sourceEnv, key)
        : sourceEnv[key];
    if (value !== undefined) {
      sanitized[key] = value;
    }
  }

  if (extraEnv) {
    for (const [rawKey, rawValue] of Object.entries(extraEnv)) {
      if (rawValue === undefined || isSecretEnvKey(rawKey)) {
        continue;
      }
      if (rawKey.toUpperCase() === "HOME") {
        continue;
      }
      if (rawKey.toUpperCase() === "NODE_OPTIONS") {
        const cleaned = stripOptimizeForSizeFromNodeOptions(rawValue);
        if (cleaned.length > 0) {
          sanitized[rawKey] = cleaned;
        }
        continue;
      }
      sanitized[rawKey] = rawValue;
    }
  }

  sanitized["HOME"] = "/nonexistent";
  return sanitized;
}

function isNodeBinary(command: string): boolean {
  const base = path.basename(command).toLowerCase();
  return base === "node" || base === "node.exe";
}

function hasMaxOldSpaceSizeFlag(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === "--max-old-space-size" ||
      arg.startsWith("--max-old-space-size=") ||
      arg === "--max_old_space_size" ||
      arg.startsWith("--max_old_space_size=")
  );
}

function injectNodeHeapLimit(
  command: string,
  args: readonly string[],
  maxOldSpaceSizeMb: number
): readonly string[] {
  if (!isNodeBinary(command) || hasMaxOldSpaceSizeFlag(args)) {
    return [...args];
  }
  return [`--max-old-space-size=${maxOldSpaceSizeMb}`, ...args];
}

type CompiledRule = {
  readonly rule: ChildAllowlistRule;
  readonly argPatterns: readonly RegExp[] | null;
  readonly positionalPatterns: readonly RegExp[] | null;
};

function matchesCompiledRule(compiled: CompiledRule, args: readonly string[]): boolean {
  const { rule, argPatterns, positionalPatterns } = compiled;
  const maxArgs = rule.maxArgs ?? 16;
  if (args.length > maxArgs) {
    return false;
  }
  if (args.length === 0) {
    if (rule.allowZeroArgs === true) {
      return true;
    }
    if (rule.exactArgs?.some((seq) => seq.length === 0)) {
      return true;
    }
    return false;
  }

  if (rule.exactArgs !== undefined) {
    const exactMatch = rule.exactArgs.some(
      (seq) => seq.length === args.length && seq.every((item, idx) => item === args[idx])
    );
    if (exactMatch) {
      return true;
    }
  }

  if (positionalPatterns !== null) {
    if (
      positionalPatterns.length === args.length &&
      positionalPatterns.every((re, idx) => re.test(args[idx]!))
    ) {
      return true;
    }
  }

  if (argPatterns !== null) {
    if (args.every((arg) => argPatterns.some((re) => re.test(arg)))) {
      return true;
    }
  }

  return false;
}

function createAllowlistInvocationSchema(allowlist: ChildAllowlist): z.ZodType<{
  readonly command: string;
  readonly args: readonly string[];
}> {
  const rulesByCommand = new Map<string, CompiledRule[]>();
  for (const rule of allowlist) {
    const compiled: CompiledRule = {
      rule,
      argPatterns: rule.argPatterns ? rule.argPatterns.map((p) => new RegExp(p)) : null,
      positionalPatterns: rule.positionalArgPatterns
        ? rule.positionalArgPatterns.map((p) => new RegExp(p))
        : null
    };
    const existing = rulesByCommand.get(rule.command);
    if (existing) {
      existing.push(compiled);
    } else {
      rulesByCommand.set(rule.command, [compiled]);
    }
  }

  return z
    .object({
      command: z.string().min(1),
      args: z.array(z.string())
    })
    .superRefine((invocation, ctx) => {
      const rules = rulesByCommand.get(invocation.command);
      if (!rules || rules.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["command"],
          message: `Command "${invocation.command}" is not allowlisted`
        });
        return;
      }
      const allowed = rules.some((compiled) => matchesCompiledRule(compiled, invocation.args));
      if (!allowed) {
        ctx.addIssue({
          code: "custom",
          path: ["args"],
          message: `Arguments for command "${invocation.command}" do not match any allowlist rule`
        });
      }
    });
}

function resolveExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) {
    return code;
  }
  if (signal !== null) {
    return SIGNAL_EXIT_CODES[signal] ?? 1;
  }
  return 1;
}

type ActiveChildHandle = {
  readonly terminate: () => void;
  readonly done: Promise<void>;
};

/**
 * Creates a serialized, streaming local child process runner enforcing explicit Zod v4
 * allowlists, sanitized child environments, V8 heap flags, 2 MiB evidence caps, and
 * SIGTERM -> SIGKILL termination escalation.
 */
export function createLocalChildRunner(options: LocalChildRunnerOptions): LocalChildRunner {
  const parsedAllowlist = ChildAllowlistSchema.safeParse(options.allowlist);
  if (!parsedAllowlist.success) {
    throw new ValidationError(`Invalid ChildAllowlist: ${parsedAllowlist.error.message}`);
  }

  const invocationSchema = createAllowlistInvocationSchema(parsedAllowlist.data);
  const { evidenceStore, slotLock, logger } = options;
  const clock = options.clock ?? new SystemClock();
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_CHILD_TIMEOUT_MS;
  const defaultKillGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const defaultMaxOldSpaceSizeMb = options.maxOldSpaceSizeMb ?? DEFAULT_CHILD_MAX_OLD_SPACE_MB;

  if (!Number.isInteger(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
    throw new ValidationError(`timeoutMs must be a positive integer, got ${String(defaultTimeoutMs)}`);
  }
  if (!Number.isInteger(defaultKillGraceMs) || defaultKillGraceMs <= 0) {
    throw new ValidationError(`killGraceMs must be a positive integer, got ${String(defaultKillGraceMs)}`);
  }

  const activeChildren = new Set<ActiveChildHandle>();

  return {
    async run(rawInput: LocalChildRunInput): Promise<LocalChildRunResult> {
      const parsedInput = LocalChildRunInputSchema.safeParse(rawInput);
      if (!parsedInput.success) {
        throw new ValidationError(`Invalid LocalChildRunInput: ${parsedInput.error.message}`);
      }

      const input = parsedInput.data;
      const allowlistCheck = invocationSchema.safeParse({
        command: input.command,
        args: input.args
      });
      if (!allowlistCheck.success) {
        throw new SecurityError(
          `Command or args rejected by child allowlist: ${allowlistCheck.error.issues[0]?.message ?? allowlistCheck.error.message}`,
          {
            details: { command: input.command, argCount: input.args.length }
          }
        );
      }

      const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
      const killGraceMs = input.killGraceMs ?? defaultKillGraceMs;
      const maxOldSpaceSizeMb = input.maxOldSpaceSizeMb ?? defaultMaxOldSpaceSizeMb;
      const spawnArgs = injectNodeHeapLimit(input.command, input.args, maxOldSpaceSizeMb);
      const commandLine = spawnArgs.length > 0 ? `${input.command} ${spawnArgs.join(" ")}` : input.command;
      const childEnv = buildSanitizedChildEnv(input.env);

      const releaseSlot = await slotLock.acquire("local_script", rawInput.signal);
      let writer: ReturnType<EvidenceStore["openWriter"]> | null = null;
      let finalized = false;
      let finalExitCode = 1;

      try {
        const startedMs = clock.nowMs();
        const startedIsoUtc = clock.nowIsoUtc();
        writer = evidenceStore.openWriter(input.execId, commandLine, { startedIsoUtc });
        const activeWriter = writer;

        const result = await new Promise<LocalChildRunResult>((resolve, reject) => {
          let settled = false;
          let terminationStarted = false;
          let timedOut = false;
          let aborted = false;
          let truncationTriggered = false;
          let pendingWriteError: unknown = null;
          let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
          let killTimer: ReturnType<typeof setTimeout> | null = null;
          const useProcessGroup = process.platform !== "win32";

          let child: ChildProcess;
          try {
            child = spawn(input.command, [...spawnArgs], {
              shell: false,
              detached: useProcessGroup,
              stdio: ["ignore", "pipe", "pipe"],
              cwd: input.cwd,
              env: childEnv
            });
          } catch (spawnErr) {
            reject(spawnErr);
            return;
          }

          let resolveDone!: () => void;
          const done = new Promise<void>((r) => {
            resolveDone = r;
          });

          const signalChildProcess = (sig: NodeJS.Signals): void => {
            if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
              try {
                process.kill(-child.pid, sig);
                return;
              } catch {
                // Fallback to direct child signal if process group is already gone.
              }
            }
            try {
              child.kill(sig);
            } catch {
              // Child may have already exited
            }
          };

          const triggerTermination = (reason: "timeout" | "abort" | "truncation" | "drain"): void => {
            if (reason === "timeout") {
              timedOut = true;
            } else if (reason === "abort") {
              aborted = true;
            } else if (reason === "truncation") {
              truncationTriggered = true;
            }

            if (terminationStarted || settled) {
              return;
            }
            terminationStarted = true;

            signalChildProcess("SIGTERM");

            killTimer = setTimeout(() => {
              if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
                try {
                  process.kill(-child.pid, "SIGKILL");
                } catch {
                  // Process group already gone.
                }
              } else if (child.exitCode === null && child.signalCode === null) {
                signalChildProcess("SIGKILL");
              }
              child.stdout?.destroy();
              child.stderr?.destroy();
            }, killGraceMs);
            killTimer.unref?.();
          };

          const handle: ActiveChildHandle = {
            terminate: () => triggerTermination("drain"),
            done
          };
          activeChildren.add(handle);

          const onAbort = (): void => {
            triggerTermination("abort");
          };
          if (rawInput.signal) {
            if (rawInput.signal.aborted) {
              triggerTermination("abort");
            } else {
              rawInput.signal.addEventListener("abort", onAbort, { once: true });
            }
          }

          timeoutTimer = setTimeout(() => {
            logger?.warn("LocalChildRunner command timed out; escalating SIGTERM -> SIGKILL", {
              execId: input.execId,
              command: input.command,
              timeoutMs
            });
            triggerTermination("timeout");
          }, timeoutMs);
          timeoutTimer.unref?.();

          const cleanup = (): void => {
            if (timeoutTimer !== null) {
              clearTimeout(timeoutTimer);
              timeoutTimer = null;
            }
            if (killTimer !== null) {
              clearTimeout(killTimer);
              killTimer = null;
            }
            if (rawInput.signal) {
              rawInput.signal.removeEventListener("abort", onAbort);
            }
            activeChildren.delete(handle);
            resolveDone();
          };

          const onStreamChunk = (chunk: Buffer): void => {
            if (truncationTriggered || settled || pendingWriteError !== null) {
              return;
            }
            let ok: boolean;
            try {
              ok = activeWriter.write(chunk);
            } catch (writeErr) {
              pendingWriteError = writeErr;
              child.stdout?.pause();
              child.stderr?.pause();
              child.stdout?.destroy();
              child.stderr?.destroy();
              triggerTermination("truncation");
              return;
            }
            if (!ok) {
              child.stdout?.pause();
              child.stderr?.pause();
              child.stdout?.destroy();
              child.stderr?.destroy();
              logger?.warn("LocalChildRunner exceeded 2 MiB evidence cap; terminating child", {
                execId: input.execId,
                command: input.command,
                bodyBytesWritten: activeWriter.bodyBytesWritten
              });
              triggerTermination("truncation");
            }
          };

          child.stdout?.on("data", onStreamChunk);
          child.stderr?.on("data", onStreamChunk);

          child.once("error", (err) => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            reject(pendingWriteError ?? err);
          });

          child.once("close", (code, signal) => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();

            const exitCode = resolveExitCode(code, signal);
            finalExitCode = exitCode;
            if (pendingWriteError !== null) {
              if (!finalized) {
                try {
                  activeWriter.finalize(exitCode, clock.nowIsoUtc());
                } catch {
                  // Preserve original evidence write error
                }
                finalized = true;
              }
              reject(pendingWriteError);
              return;
            }
            if (!finalized) {
              try {
                activeWriter.finalize(exitCode, clock.nowIsoUtc());
                finalized = true;
              } catch (finalizeErr) {
                reject(finalizeErr);
                return;
              }
            }

            const durationMs = Math.max(0, clock.nowMs() - startedMs);
            resolve({
              execId: input.execId,
              command: input.command,
              args: spawnArgs,
              exitCode,
              signal,
              evidencePath: activeWriter.filePath,
              bodyBytesWritten: activeWriter.bodyBytesWritten,
              truncated: activeWriter.truncated,
              timedOut,
              aborted,
              durationMs
            });
          });
        });

        return result;
      } finally {
        if (writer !== null && !finalized) {
          try {
            writer.finalize(finalExitCode, clock.nowIsoUtc());
            finalized = true;
          } catch {
            // Preserve original exception when finalizing after failure
          }
        }
        releaseSlot();
      }
    },

    activeCount(): number {
      return activeChildren.size;
    },

    async drain(graceMs = defaultKillGraceMs): Promise<void> {
      if (activeChildren.size === 0) {
        return;
      }

      const snapshot = [...activeChildren];
      const allDone = Promise.all(snapshot.map((entry) => entry.done)).then(() => undefined);

      if (graceMs <= 0) {
        for (const entry of snapshot) {
          entry.terminate();
        }
        await allDone;
        return;
      }

      let timer: ReturnType<typeof setTimeout> | null = null;
      const graceExpired = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), graceMs);
        timer.unref?.();
      });

      const outcome = await Promise.race([allDone.then(() => "drained" as const), graceExpired]);
      if (timer !== null) {
        clearTimeout(timer);
      }

      if (outcome === "timeout") {
        for (const entry of snapshot) {
          entry.terminate();
        }
        await allDone;
      }
    }
  };
}
