import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "yaml";
import { z } from "zod/v4";
import {
  ConfigError,
  SecurityError,
  ValidationError,
  isNarinError,
  redactSecrets,
  type Clock,
  type Logger
} from "../shared/index.ts";
import {
  createCliAdapter,
  type CliAdapter,
  type CliAdapterOptions,
  type CliExecutionResult,
  type CliHttpTransportFn
} from "../slices/06-channels-scheduler-hardening/cli-adapter.ts";

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]{1,63}$/;

export const CliFileConfigSchema = z.object({
  http: z
    .object({
      host: z.string().min(1).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      tls: z
        .object({
          enabled: z.boolean().optional(),
          caPath: z.string().min(1).optional(),
          certPath: z.string().min(1).optional(),
          keyPath: z.string().min(1).optional(),
          rejectUnauthorized: z.boolean().optional(),
          servername: z.string().min(1).optional()
        })
        .optional()
    })
    .optional(),
  channels: z
    .object({
      cli: z
        .object({
          enabled: z.boolean().optional(),
          tokenEnvVar: z.string().regex(ENV_VAR_NAME_RE).optional(),
          tokenFilePath: z.string().min(1).optional()
        })
        .optional()
    })
    .optional()
});
export type CliFileConfig = z.infer<typeof CliFileConfigSchema>;

export type SetupWizardRunner = (
  argv: readonly string[],
  deps?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly writeStdout?: (text: string) => void;
    readonly writeStderr?: (text: string) => void;
  }
) => Promise<number | void> | number | void;

export type SetupWizardModule = {
  readonly runSetupWizard: SetupWizardRunner;
};

export type LoadSetupWizardFn = () => Promise<SetupWizardModule>;

export type NarinCliDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly requestFn?: CliHttpTransportFn;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
  readonly loadSetupWizard?: LoadSetupWizardFn;
};

export type ParsedNarinCliInvocation =
  | {
      readonly kind: "setup";
      readonly subcommand: "init" | "setup";
      readonly setupArgv: readonly string[];
    }
  | {
      readonly kind: "help";
    }
  | {
      readonly kind: "command";
      readonly configPath?: string;
      readonly host?: string;
      readonly port?: number;
      readonly tlsEnabled?: boolean;
      readonly caPath?: string;
      readonly tokenEnvVar?: string;
      readonly tokenFilePath?: string;
      readonly commandArgv: readonly string[];
    };

export type NarinCliRunResult =
  | {
      readonly kind: "help";
      readonly exitCode: 0;
    }
  | {
      readonly kind: "setup";
      readonly exitCode: number;
    }
  | {
      readonly kind: "command";
      readonly exitCode: 0;
      readonly result: CliExecutionResult;
    };

const TOP_LEVEL_USAGE = [
  "Usage: narin [options] <command> [args...]",
  "",
  "Subcommands:",
  "  init | setup               Launch ephemeral setup wizard",
  "  status [id]                Query daemon and task status",
  "  run <prompt-or-target>     Submit a task to Narin",
  "  approve <target...>        Approve a precedent, deploy, or external PR",
  "  resume <taskId>            Resume a paused or quarantined task",
  "  cancel <taskId>            Cancel an active task",
  "  quota                      Inspect quota pool and token budgets",
  "  about                      Print version and AGPL-3.0 Section 13 source URL",
  "",
  "Global Options:",
  "  --config <path>            Path to narin.yaml or JSON config",
  "  --host <host>              Daemon HTTP host (default: 127.0.0.1)",
  "  --port <port>              Daemon HTTP port (default: 8443)",
  "  --tls                      Enable HTTPS transport",
  "  --ca, --tls-ca <path>      TLS CA certificate path (implies --tls)",
  "  --token-env <ENV_VAR>      Env var holding Bearer token (default: NARIN_CLI_TOKEN)",
  "  --token-file <path>        File path holding Bearer token",
  "  --project, --project-id    Target project ID",
  "  --json                     Print raw JSON response",
  "  -h, --help                 Show this help message"
].join("\n");

function readFlagValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new ValidationError(`Missing value for CLI flag ${flag}`);
  }
  return val;
}

/**
 * Parses top-level narin CLI arguments without ever reading raw --token from argv.
 */
export function parseNarinCliArgs(argv: readonly string[]): ParsedNarinCliInvocation {
  if (argv.length === 0) {
    return { kind: "help" };
  }

  for (const raw of argv) {
    if (raw === "--token" || raw.startsWith("--token=")) {
      throw new SecurityError("Passing raw --token on CLI argv is forbidden; use --token-env or --token-file", {
        code: "RAW_TOKEN_ARGV_FORBIDDEN"
      });
    }
  }

  const first = argv[0];
  if (first === "init" || first === "setup") {
    return {
      kind: "setup",
      subcommand: first,
      setupArgv: argv.slice(1)
    };
  }

  let configPath: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let tlsEnabled: boolean | undefined;
  let caPath: string | undefined;
  let tokenEnvVar: string | undefined;
  let tokenFilePath: string | undefined;
  let helpRequested = false;
  const commandArgv: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--config") {
      configPath = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--host") {
      host = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--port") {
      const rawPort = readFlagValue(argv, i, arg);
      const parsedPort = Number(rawPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new ValidationError(`Invalid --port value "${rawPort}"`);
      }
      port = parsedPort;
      i += 1;
      continue;
    }
    if (arg === "--tls") {
      tlsEnabled = true;
      continue;
    }
    if (arg === "--ca" || arg === "--tls-ca") {
      caPath = readFlagValue(argv, i, arg);
      tlsEnabled = true;
      i += 1;
      continue;
    }
    if (arg === "--token-env") {
      tokenEnvVar = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--token-file") {
      tokenFilePath = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      helpRequested = true;
      commandArgv.push(arg);
      continue;
    }
    if ((arg === "init" || arg === "setup") && commandArgv.filter((t) => !t.startsWith("-")).length === 0) {
      return {
        kind: "setup",
        subcommand: arg,
        setupArgv: argv.slice(i + 1)
      };
    }
    commandArgv.push(arg);
  }

  const hasPositional = commandArgv.some((t) => !t.startsWith("-"));
  if (helpRequested && !hasPositional) {
    return { kind: "help" };
  }

  return {
    kind: "command",
    ...(configPath !== undefined ? { configPath } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(tlsEnabled !== undefined ? { tlsEnabled } : {}),
    ...(caPath !== undefined ? { caPath } : {}),
    ...(tokenEnvVar !== undefined ? { tokenEnvVar } : {}),
    ...(tokenFilePath !== undefined ? { tokenFilePath } : {}),
    commandArgv
  };
}

function loadCliFileConfig(configPath: string): CliFileConfig {
  const absPath = path.resolve(configPath);
  let rawText: string;
  try {
    rawText = fs.readFileSync(absPath, "utf8");
  } catch (err) {
    throw new ConfigError(
      `Failed to read CLI config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = absPath.endsWith(".json") ? JSON.parse(rawText) : yaml.parse(rawText);
  } catch (err) {
    throw new ConfigError(
      `Failed to parse CLI config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }

  const validated = CliFileConfigSchema.safeParse(parsedRaw ?? {});
  if (!validated.success) {
    const summary = validated.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join(".") : "<root>"}: ${i.message}`)
      .join("; ");
    throw new ValidationError(`Invalid CLI configuration in "${configPath}": ${summary}`, {
      details: { issues: validated.error.issues }
    });
  }
  return validated.data;
}

/**
 * Resolves pure HTTP CLI adapter options from flags, optional YAML/JSON config, and environment.
 */
export function resolveCliAdapterOptions(
  parsed: Extract<ParsedNarinCliInvocation, { readonly kind: "command" }>,
  deps: NarinCliDeps = {}
): CliAdapterOptions {
  const env = deps.env ?? process.env;
  const resolvedConfigPath = parsed.configPath ?? env["NARIN_CONFIG"];
  const fileCfg: CliFileConfig = resolvedConfigPath ? loadCliFileConfig(resolvedConfigPath) : {};

  if (fileCfg.channels?.cli?.enabled === false) {
    throw new ConfigError("CLI channel is disabled in configuration (channels.cli.enabled = false)");
  }

  const envPortRaw = env["NARIN_HTTP_PORT"];
  let envPort: number | undefined;
  if (envPortRaw !== undefined && envPortRaw.trim().length > 0) {
    const n = Number(envPortRaw.trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new ValidationError(`Invalid NARIN_HTTP_PORT value "${envPortRaw}"`);
    }
    envPort = n;
  }

  const host = parsed.host ?? env["NARIN_HTTP_HOST"] ?? fileCfg.http?.host ?? "127.0.0.1";
  const port = parsed.port ?? envPort ?? fileCfg.http?.port ?? 8443;
  const caPath = parsed.caPath ?? env["NARIN_TLS_CA"] ?? fileCfg.http?.tls?.caPath;
  const tlsEnabled = parsed.tlsEnabled ?? (caPath !== undefined ? true : fileCfg.http?.tls?.enabled ?? false);

  const tokenEnvVar = parsed.tokenEnvVar ?? fileCfg.channels?.cli?.tokenEnvVar ?? "NARIN_CLI_TOKEN";
  const tokenFilePath = parsed.tokenFilePath ?? fileCfg.channels?.cli?.tokenFilePath;

  return {
    http: {
      host,
      port,
      tls: {
        enabled: tlsEnabled,
        ...(caPath !== undefined ? { caPath } : {}),
        ...(fileCfg.http?.tls?.certPath !== undefined ? { certPath: fileCfg.http.tls.certPath } : {}),
        ...(fileCfg.http?.tls?.keyPath !== undefined ? { keyPath: fileCfg.http.tls.keyPath } : {}),
        ...(fileCfg.http?.tls?.rejectUnauthorized !== undefined
          ? { rejectUnauthorized: fileCfg.http.tls.rejectUnauthorized }
          : {}),
        ...(fileCfg.http?.tls?.servername !== undefined ? { servername: fileCfg.http.tls.servername } : {})
      }
    },
    tokenEnvVar,
    ...(tokenFilePath !== undefined ? { tokenFilePath } : {}),
    env,
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...(deps.requestFn !== undefined ? { requestFn: deps.requestFn } : {}),
    ...(deps.writeStdout !== undefined ? { writeStdout: deps.writeStdout } : {})
  };
}

/**
 * Runs the zero-DB Narin CLI entrypoint, delegating setup/init to loadSetupWizard
 * (or lazy-loading Slice 07 setup.ts on demand) and Tier-0 commands to the pure HTTP CliAdapter.
 */
export async function runNarinCli(
  argv: readonly string[],
  deps: NarinCliDeps = {}
): Promise<NarinCliRunResult> {
  const writeStdout = deps.writeStdout ?? ((text: string) => {
    process.stdout.write(`${text}\n`);
  });
  const writeStderr = deps.writeStderr ?? ((text: string) => {
    process.stderr.write(`${text}\n`);
  });

  const parsed = parseNarinCliArgs(argv);

  if (parsed.kind === "help") {
    writeStdout(TOP_LEVEL_USAGE);
    return { kind: "help", exitCode: 0 };
  }

  if (parsed.kind === "setup") {
    const loadWizard: LoadSetupWizardFn =
      deps.loadSetupWizard ??
      (async (): Promise<SetupWizardModule> =>
        await import("../slices/07-optional-packs-setup-ui/setup.ts"));
    const mod = await loadWizard();
    const rawCode = await mod.runSetupWizard(parsed.setupArgv, {
      env: deps.env ?? process.env,
      writeStdout,
      writeStderr
    });
    return {
      kind: "setup",
      exitCode: typeof rawCode === "number" ? rawCode : 0
    };
  }

  const adapterOptions = resolveCliAdapterOptions(parsed, { ...deps, writeStdout });
  const adapter: CliAdapter = createCliAdapter(adapterOptions);
  const execResult = await adapter.runCli(parsed.commandArgv);
  if (execResult === null) {
    return { kind: "help", exitCode: 0 };
  }
  return {
    kind: "command",
    exitCode: 0,
    result: execResult
  };
}

function isDirectExecution(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(argv1) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  void runNarinCli(process.argv.slice(2))
    .then((outcome) => {
      process.exitCode = outcome.exitCode;
    })
    .catch((err) => {
      const msg = isNarinError(err) ? `[${err.code}] ${err.message}` : err instanceof Error ? err.message : String(err);
      process.stderr.write(`${redactSecrets(msg)}\n`);
      process.exitCode = 1;
    });
}
