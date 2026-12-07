import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import {
  ConfigError,
  SecurityError,
  SystemClock,
  ValidationError,
  createRedactingLogger,
  redactSecrets,
  type Clock,
  type Logger
} from "../shared/index.ts";
import {
  WorkstationRunnerClient,
  createWorkstationRunnerClient,
  type WebSocketFactory,
  type WorkstationRunnerOptions
} from "../slices/05-mcp-hub-and-quota-pool/workstation.ts";

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]{1,63}$/;
const WORKER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const RunnerCliFileConfigSchema = z.object({
  workerId: z.string().regex(WORKER_ID_RE).optional(),
  bridgeUrl: z.url({ protocol: /^wss?$/ }).optional(),
  tokenEnvVar: z.string().regex(ENV_VAR_NAME_RE).optional(),
  ledgerPath: z.string().min(1).optional(),
  repoDir: z.string().min(1).optional(),
  worktreesDir: z.string().min(1).optional(),
  agyBinary: z.string().min(1).optional(),
  gitBinary: z.string().min(1).optional(),
  multiProfileSupported: z.boolean().optional(),
  accounts: z
    .array(
      z.object({
        accountId: z.string().min(1),
        provider: z.string().min(1).optional(),
        profileRef: z.string().min(1),
        envOverrides: z.record(z.string(), z.string()).optional()
      })
    )
    .optional(),
  tls: z
    .object({
      caPath: z.string().min(1).optional(),
      certPath: z.string().min(1).optional(),
      keyPath: z.string().min(1).optional(),
      rejectUnauthorized: z.boolean().optional(),
      servername: z.string().min(1).optional()
    })
    .optional()
});
export type RunnerCliFileConfig = z.infer<typeof RunnerCliFileConfigSchema>;

export type ParsedRunnerCliArgs = {
  readonly help: boolean;
  readonly configPath?: string;
  readonly workerId?: string;
  readonly bridgeUrl?: string;
  readonly tokenEnvVar?: string;
  readonly ledgerPath?: string;
  readonly repoDir?: string;
  readonly worktreesDir?: string;
  readonly caPath?: string;
  readonly certPath?: string;
  readonly keyPath?: string;
  readonly servername?: string;
};

export type RunnerCliDependencies = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly createWebSocket?: WebSocketFactory;
  readonly allowInsecureWsForTest?: boolean;
  readonly writeStdout?: (text: string) => void;
};

export type RunningWorkstationHandle = {
  readonly client: WorkstationRunnerClient;
  readonly options: WorkstationRunnerOptions;
  stop(): Promise<void>;
};

const USAGE_TEXT = [
  "Usage: narin-runner [options]",
  "",
  "Options:",
  "  --config <path>         Path to workstation runner JSON config",
  "  --url <wss://...>       VPS /bridge/ws TLS WebSocket endpoint",
  "  --worker-id <id>        Workstation worker ID matching Bearer token ID",
  "  --token-env <ENV_VAR>   Env var holding bridge_worker Bearer token (default: NARIN_BRIDGE_TOKEN)",
  "  --ledger <path>         Atomic JSON ledger file path",
  "  --repo-dir <path>       Local Git repository directory",
  "  --worktrees-dir <path>  Root directory for per-job Git worktrees",
  "  --ca <path>             TLS CA certificate path",
  "  --cert <path>           mTLS client certificate path",
  "  --key <path>            mTLS client private key path",
  "  --servername <host>     TLS SNI servername override",
  "  --help                  Show help and exit"
].join("\n");

function readFlagValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new ValidationError(`Missing value for CLI flag ${flag}`);
  }
  return val;
}

/**
 * Parses workstation runner CLI flags deterministically without reading raw tokens from argv.
 */
export function parseRunnerCliArgs(argv: readonly string[]): ParsedRunnerCliArgs {
  let help = false;
  let configPath: string | undefined;
  let workerId: string | undefined;
  let bridgeUrl: string | undefined;
  let tokenEnvVar: string | undefined;
  let ledgerPath: string | undefined;
  let repoDir: string | undefined;
  let worktreesDir: string | undefined;
  let caPath: string | undefined;
  let certPath: string | undefined;
  let keyPath: string | undefined;
  let servername: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--config":
        configPath = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--url":
        bridgeUrl = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--worker-id":
        workerId = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--token-env":
        tokenEnvVar = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--ledger":
        ledgerPath = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--repo-dir":
        repoDir = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--worktrees-dir":
        worktreesDir = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--ca":
        caPath = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--cert":
        certPath = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--key":
        keyPath = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--servername":
        servername = readFlagValue(argv, i, arg);
        i++;
        break;
      case "--token":
        throw new SecurityError("Passing raw --token on CLI argv is forbidden; use --token-env <ENV_VAR>");
      default:
        if (arg === "--token" || arg.startsWith("--token=")) {
          throw new SecurityError("Passing raw --token on CLI argv is forbidden; use --token-env <ENV_VAR>");
        }
        throw new ValidationError(`Unknown CLI flag: ${arg}`);
    }
  }

  return {
    help,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(workerId !== undefined ? { workerId } : {}),
    ...(bridgeUrl !== undefined ? { bridgeUrl } : {}),
    ...(tokenEnvVar !== undefined ? { tokenEnvVar } : {}),
    ...(ledgerPath !== undefined ? { ledgerPath } : {}),
    ...(repoDir !== undefined ? { repoDir } : {}),
    ...(worktreesDir !== undefined ? { worktreesDir } : {}),
    ...(caPath !== undefined ? { caPath } : {}),
    ...(certPath !== undefined ? { certPath } : {}),
    ...(keyPath !== undefined ? { keyPath } : {}),
    ...(servername !== undefined ? { servername } : {})
  };
}

/**
 * Loads and validates runner options from CLI arguments, optional JSON config, and environment.
 */
export function resolveRunnerOptions(
  args: ParsedRunnerCliArgs,
  deps: RunnerCliDependencies = {}
): WorkstationRunnerOptions {
  const env = deps.env ?? process.env;
  let fileCfg: RunnerCliFileConfig = {};

  if (args.configPath) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(fs.readFileSync(path.resolve(args.configPath), "utf8"));
    } catch (err) {
      throw new ConfigError(`Failed to read runner config "${args.configPath}": ${err instanceof Error ? err.message : String(err)}`, {
        cause: err
      });
    }
    const parsedFile = RunnerCliFileConfigSchema.safeParse(rawJson);
    if (!parsedFile.success) {
      throw new ValidationError(
        `Invalid runner config: ${parsedFile.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
      );
    }
    fileCfg = parsedFile.data;
  }

  const workerId = args.workerId ?? fileCfg.workerId ?? env["NARIN_WORKER_ID"];
  if (!workerId || !WORKER_ID_RE.test(workerId)) {
    throw new ConfigError("Valid workerId (--worker-id or NARIN_WORKER_ID) is required");
  }

  const bridgeUrl = args.bridgeUrl ?? fileCfg.bridgeUrl ?? env["NARIN_BRIDGE_URL"];
  if (!bridgeUrl) {
    throw new ConfigError("bridgeUrl (--url or NARIN_BRIDGE_URL) is required");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(bridgeUrl);
  } catch (err) {
    throw new ValidationError(`Invalid bridgeUrl "${bridgeUrl}"`, { cause: err });
  }
  if (parsedUrl.protocol !== "wss:" && !(deps.allowInsecureWsForTest && parsedUrl.protocol === "ws:")) {
    throw new SecurityError(`Bridge URL must use wss:// (got "${parsedUrl.protocol}")`);
  }

  const tokenEnvVar = args.tokenEnvVar ?? fileCfg.tokenEnvVar ?? "NARIN_BRIDGE_TOKEN";
  if (!ENV_VAR_NAME_RE.test(tokenEnvVar)) {
    throw new ValidationError(`Invalid tokenEnvVar "${tokenEnvVar}"`);
  }
  const authToken = env[tokenEnvVar];
  if (!authToken || authToken.trim().length === 0) {
    throw new SecurityError(`Bridge worker Bearer token is missing in environment variable ${tokenEnvVar}`);
  }

  const repoDir = path.resolve(args.repoDir ?? fileCfg.repoDir ?? env["NARIN_REPO_DIR"] ?? process.cwd());
  const worktreesDir = path.resolve(
    args.worktreesDir ?? fileCfg.worktreesDir ?? env["NARIN_WORKTREES_DIR"] ?? path.join(os.tmpdir(), "narin-worktrees")
  );
  const ledgerPath = path.resolve(
    args.ledgerPath ?? fileCfg.ledgerPath ?? env["NARIN_RUNNER_LEDGER"] ?? path.join(os.homedir(), ".narin", "runner-ledger.json")
  );

  const tls = {
    ...(fileCfg.tls ?? {}),
    ...(args.caPath !== undefined ? { caPath: args.caPath } : {}),
    ...(args.certPath !== undefined ? { certPath: args.certPath } : {}),
    ...(args.keyPath !== undefined ? { keyPath: args.keyPath } : {}),
    ...(args.servername !== undefined ? { servername: args.servername } : {})
  };

  return {
    workerId,
    bridgeUrl,
    authToken,
    ledgerPath,
    repoDir,
    worktreesDir,
    ...(Object.keys(tls).length > 0 ? { tls } : {}),
    ...(fileCfg.agyBinary !== undefined ? { agyBinary: fileCfg.agyBinary } : {}),
    ...(fileCfg.gitBinary !== undefined ? { gitBinary: fileCfg.gitBinary } : {}),
    ...(fileCfg.multiProfileSupported !== undefined ? { multiProfileSupported: fileCfg.multiProfileSupported } : {}),
    ...(fileCfg.accounts !== undefined ? { accounts: fileCfg.accounts } : {}),
    ...(deps.allowInsecureWsForTest !== undefined ? { allowInsecureWsForTest: deps.allowInsecureWsForTest } : {}),
    ...(deps.createWebSocket !== undefined ? { createWebSocket: deps.createWebSocket } : {}),
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {})
  };
}

/**
 * Starts the workstation bridge runner client and returns a stoppable handle.
 */
export async function runWorkstationCli(
  argv: readonly string[],
  deps: RunnerCliDependencies = {}
): Promise<RunningWorkstationHandle | null> {
  const parsed = parseRunnerCliArgs(argv);
  if (parsed.help) {
    const write = deps.writeStdout ?? ((text: string) => process.stdout.write(`${text}\n`));
    write(USAGE_TEXT);
    return null;
  }

  const clock = deps.clock ?? new SystemClock();
  const logger = deps.logger ?? createRedactingLogger({ component: "runner-cli", clock });
  const options = resolveRunnerOptions(parsed, { ...deps, clock, logger });
  const client = createWorkstationRunnerClient(options);

  await client.start();
  return {
    client,
    options,
    async stop(): Promise<void> {
      await client.stop();
    }
  };
}

let activeRunnerStop: (() => Promise<void>) | null = null;

async function main(): Promise<void> {
  const clock = new SystemClock();
  const logger = createRedactingLogger({ component: "runner-cli", clock });
  const handle = await runWorkstationCli(process.argv.slice(2), { clock, logger });
  if (!handle) {
    return;
  }

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }
    logger.info("Shutting down workstation runner", { signal });
    shutdownPromise = handle.stop().catch((err) => {
      logger.error("Failed stopping workstation runner", {
        error: err instanceof Error ? err.message : String(err)
      });
      process.exitCode = 1;
    });
    return shutdownPromise;
  };
  activeRunnerStop = () => shutdown("UNHANDLED_REJECTION");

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
    process.stderr.write(`Fatal unhandledRejection in runner: ${redactSecrets(message)}\n`);
    process.exitCode = 1;
    if (!unhandledExitScheduled) {
      unhandledExitScheduled = true;
      const forceExit = setTimeout(() => process.exit(1), 5_000);
      forceExit.unref?.();
      if (activeRunnerStop) {
        void activeRunnerStop()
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
    process.stderr.write(`Fatal uncaughtException in runner: ${redactSecrets(err.message)}\n`);
    process.exit(1);
  });
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${redactSecrets(message)}\n`);
    process.exitCode = 1;
  });
}
