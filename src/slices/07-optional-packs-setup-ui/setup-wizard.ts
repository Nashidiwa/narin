import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as clack from "@clack/prompts";
import yaml from "yaml";
import { z } from "zod/v4";
import {
  ConfigError,
  DEFAULT_SOURCE_URL,
  NarinConfigSchema,
  SecurityError,
  ValidationError,
  isSelfProtectedUnitName,
  parseNarinConfig,
  type NarinConfig
} from "../../shared/index.ts";

export const SUPPORTED_SETUP_LOCALES = ["en", "vi"] as const;
export type SetupLocale = (typeof SUPPORTED_SETUP_LOCALES)[number];

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]{1,63}$/;
const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const DENIED_GITHUB_PERMISSIONS = [
  "workflows:write",
  "administration:write",
  "secrets:write",
  "organization_administration:write"
] as const;

const FORBIDDEN_BOOTSTRAP_SECRET_KEYS = new Set([
  "secrets",
  "rawTokens",
  "rawToken",
  "apiKey",
  "api_key",
  "botToken",
  "bot_token",
  "ipcToken",
  "ipc_token",
  "password",
  "passwd",
  "privateKey",
  "private_key"
]);

const KNOWN_INLINE_SECRET_VALUE_RE =
  /^(?:sk-proj-|sk-ant-|sk-or-v1-|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|tvly-[A-Za-z0-9_-]{12,}|xox[baprs]-|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/;

export const SetupLocaleMessagesSchema = z.object({
  locale: z.enum(SUPPORTED_SETUP_LOCALES),
  introTitle: z.string().min(1),
  outroSuccess: z.string().min(1),
  cancelled: z.string().min(1),
  usageHeader: z.string().min(1),
  prompts: z.object({
    httpHost: z.string().min(1),
    httpPort: z.string().min(1),
    tlsEnabled: z.string().min(1),
    tlsCertPath: z.string().min(1),
    tlsKeyPath: z.string().min(1),
    tlsCaPath: z.string().min(1),
    sourceUrl: z.string().min(1),
    stateDir: z.string().min(1),
    discordEnabled: z.string().min(1),
    discordAllowedUserIds: z.string().min(1),
    discordAlertChannelId: z.string().min(1),
    discordBotToken: z.string().min(1),
    fastProvider: z.string().min(1),
    fastModel: z.string().min(1),
    fastSecretRef: z.string().min(1),
    fastApiKey: z.string().min(1),
    mediumProvider: z.string().min(1),
    mediumModel: z.string().min(1),
    mediumSecretRef: z.string().min(1),
    mediumApiKey: z.string().min(1),
    heavyProvider: z.string().min(1),
    heavyModel: z.string().min(1),
    heavySecretRef: z.string().min(1),
    heavyApiKey: z.string().min(1),
    webPackEnabled: z.string().min(1),
    webProvider: z.string().min(1),
    webApiKeyEnvVar: z.string().min(1),
    remoteSearxngUrl: z.string().min(1),
    githubPackEnabled: z.string().min(1),
    githubPatFallbackEnvVar: z.string().min(1),
    opsDeployEnabled: z.string().min(1),
    managedApps: z.string().min(1),
    dashboardEnabled: z.string().min(1),
    dashboardLocale: z.string().min(1)
  }),
  summary: z.object({
    generatedFilesTitle: z.string().min(1),
    tokensTitle: z.string().min(1),
    ownershipTitle: z.string().min(1),
    ownershipNote: z.string().min(1)
  }),
  errors: z.object({
    required: z.string().min(1),
    invalidPort: z.string().min(1),
    invalidUrl: z.string().min(1),
    invalidHttpsUrl: z.string().min(1),
    invalidEnvVar: z.string().min(1),
    loopbackRequired: z.string().min(1)
  })
});

export type SetupLocaleMessages = z.infer<typeof SetupLocaleMessagesSchema>;

const BootstrapLlmTierSchema = z.object({
  provider: z.enum(["anthropic", "openai", "gemini", "openai_compat", "openrouter"]),
  model: z.string().min(1),
  baseUrl: z.url({ protocol: /^https?$/ }).optional(),
  secretRef: z.string().regex(ENV_VAR_NAME_RE)
});

export const BootstrapConfigSchema = z.object({
  stateDir: z.string().min(1).optional(),
  repoDir: z.string().min(1).optional(),
  dbPath: z.string().min(1).optional(),
  evidenceDir: z.string().min(1).optional(),
  evidenceMaxBytes: z.int().min(4096).optional(),
  evidenceMaxDiskBytes: z.int().min(2_097_152).optional(),
  evidenceTtlDays: z.int().min(1).optional(),
  minFreeDiskPercent: z.int().min(1).max(50).optional(),
  walWarnBytes: z.int().min(1_048_576).optional(),
  localScriptTimeoutMs: z.int().min(1000).optional(),
  maxConcurrentLocalScripts: z.literal(1).optional(),
  reconcileDeadlineMs: z.int().min(60_000).optional(),
  maxEscalations: z.literal(1).optional(),
  maxLlmTurnsPerTask: z.int().min(4).max(32).optional(),
  maxQuotaRetriesPerTask: z.int().min(1).max(20).optional(),
  http: z
    .object({
      host: z.string().min(1).optional(),
      port: z.int().min(1).max(65535).optional(),
      tls: z
        .object({
          enabled: z.boolean().optional(),
          certPath: z.string().min(1).optional(),
          keyPath: z.string().min(1).optional(),
          caPath: z.string().min(1).optional(),
          requireClientCert: z.boolean().optional()
        })
        .optional()
    })
    .optional(),
  mcp: z.object({
    inbound: z
      .object({
        enabled: z.boolean().optional()
      })
      .optional(),
    sourceUrl: z.url({ protocol: /^https?$/ }),
    appendLogsMaxBytes: z.literal(16_384).optional(),
    appendLogsRpm: z.int().min(1).max(60).optional(),
    tokens: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          tokenSha256: z.string().regex(/^[a-f0-9]{64}$/),
          scopes: z.array(z.enum(["read_only", "append_only", "operator_admin", "bridge_worker"])).min(1)
        })
      )
      .optional()
  }),
  bridge: z
    .object({
      enabled: z.boolean().optional(),
      pingIntervalMs: z.int().min(1000).optional(),
      pongDeadMs: z.int().min(2000).optional(),
      deliveredTimeoutMs: z.int().min(1000).optional(),
      execStartedTimeoutMs: z.int().min(1000).optional(),
      heartbeatStallMs: z.int().min(5000).optional()
    })
    .optional(),
  channels: z
    .object({
      discord: z
        .object({
          enabled: z.boolean().optional(),
          tokenEnvVar: z.string().regex(ENV_VAR_NAME_RE).optional(),
          alertChannelId: z.string().min(1).optional(),
          allowedUserIds: z.array(z.string().min(1)).optional(),
          allowedGuildIds: z.array(z.string().min(1)).optional()
        })
        .optional(),
      http: z
        .object({
          enabled: z.boolean().optional()
        })
        .optional(),
      cli: z
        .object({
          enabled: z.boolean().optional(),
          tokenEnvVar: z.string().regex(ENV_VAR_NAME_RE).optional(),
          tokenFilePath: z.string().min(1).optional()
        })
        .optional()
    })
    .optional(),
  llm: z.object({
    tierHourlyTokenLimits: z
      .object({
        fast: z.int().min(1000),
        medium: z.int().min(1000),
        heavy: z.int().min(1000)
      })
      .default({ fast: 200_000, medium: 120_000, heavy: 80_000 }),
    globalHourlyTokenLimit: z.int().min(1000).default(300_000),
    tiers: z.object({
      fast: BootstrapLlmTierSchema,
      medium: BootstrapLlmTierSchema,
      heavy: BootstrapLlmTierSchema
    }),
    defaultEndpoint: z.string().min(1).optional(),
    privacyPolicy: z
      .object({
        allowFreeTier: z.boolean().optional(),
        defaultPrivacyTier: z.enum(["zdr_strict", "standard", "public_ok"]).optional()
      })
      .optional(),
    endpoints: z
      .record(
        z.string().min(1),
        z.object({
          provider: z.string().min(1),
          model: z.string().min(1).optional(),
          baseUrl: z.url({ protocol: /^https?$/ }).optional(),
          secretRef: z.string().regex(ENV_VAR_NAME_RE).optional(),
          privacyTier: z.enum(["zdr_strict", "standard", "public_ok"]).optional(),
          supportsZdr: z.boolean().optional()
        })
      )
      .optional()
  }),
  loopBreaker: z
    .object({
      taskMaxWakes: z.int().min(1).optional(),
      taskWindowMs: z.int().min(1000).optional(),
      fingerprintMaxWakes: z.int().min(1).optional(),
      fingerprintWindowMs: z.int().min(1000).optional(),
      globalMaxWakesPerMin: z.int().min(1).optional()
    })
    .optional(),
  schedules: z
    .object({
      timezone: z.literal("UTC").optional(),
      quotaWakeupIntervalMs: z.int().min(1000).optional()
    })
    .optional(),
  hostOps: z
    .object({
      transport: z.literal("unix_socket").optional(),
      socketPath: z
        .string()
        .min(1)
        .regex(/^[^\r\n\0\s]+$/, "hostOps.socketPath must not contain whitespace or control characters")
        .optional(),
      allowlistedServices: z.array(z.string().regex(SERVICE_NAME_RE)).optional(),
      managedApps: z.array(z.string().regex(SERVICE_NAME_RE)).optional()
    })
    .optional(),
  packs: z
    .object({
      web: z
        .object({
          enabled: z.boolean().optional(),
          provider: z.enum(["tavily", "exa", "brave", "remote_searxng"]).optional(),
          apiKeyEnvVar: z.string().regex(ENV_VAR_NAME_RE).optional(),
          remoteSearxngUrl: z.url({ protocol: /^https$/ }).optional(),
          fetchMaxBodyBytes: z.int().min(4096).max(1_048_576).optional(),
          fetchMaxHtmlBytes: z.int().min(4096).max(524_288).optional(),
          fetchTimeoutMs: z.int().min(1000).max(30_000).optional(),
          fetchMaxRedirects: z.int().min(0).max(3).optional()
        })
        .optional(),
      github: z
        .object({
          enabled: z.boolean().optional(),
          app: z
            .object({
              appId: z.string().min(1).optional(),
              installationId: z.string().min(1).optional(),
              privateKeyPath: z.string().min(1).optional(),
              deniedPermissions: z.array(z.string()).optional()
            })
            .optional(),
          patFallbackEnvVar: z.string().regex(ENV_VAR_NAME_RE).optional(),
          bot_account: z
            .object({
              enabled: z.boolean().optional(),
              username: z.string().min(1).optional(),
              pat_env_var: z.string().regex(ENV_VAR_NAME_RE).optional(),
              require_human_approval: z.literal(true).optional(),
              max_external_prs_per_hour: z.int().min(1).max(10).optional(),
              max_external_prs_per_day: z.int().min(1).max(25).optional(),
              max_diff_bytes: z.int().min(1024).max(65_536).optional()
            })
            .optional()
        })
        .optional(),
      ops_deploy: z
        .object({
          enabled: z.boolean().optional(),
          releasesRoot: z.string().min(1).optional(),
          healthProbeSeconds: z.int().min(5).max(120).optional(),
          autoPromotePatchApps: z.array(z.string().regex(SERVICE_NAME_RE)).optional()
        })
        .optional()
    })
    .optional(),
  ui: z
    .object({
      dashboard: z
        .object({
          enabled: z.boolean().optional(),
          defaultLocale: z.enum(SUPPORTED_SETUP_LOCALES).optional(),
          maxStaticBundleBytes: z.int().min(1024).max(153_600).optional(),
          sseHeartbeatMs: z.int().min(5000).max(60_000).optional(),
          maxSseClients: z.int().min(1).max(32).optional(),
          allowedHostHeaders: z.array(z.string().min(1)).optional(),
          allowedTailscalePeerIps: z.array(z.string().min(1)).optional()
        })
        .optional()
    })
    .optional(),
  setup: z
    .object({
      defaultLocale: z.enum(SUPPORTED_SETUP_LOCALES).optional(),
      nonInteractiveAllowed: z.boolean().optional()
    })
    .optional()
});

export type BootstrapConfig = z.infer<typeof BootstrapConfigSchema>;

const StdinSecretsRecordSchema = z.record(z.string().regex(ENV_VAR_NAME_RE), z.string().min(1));

export type ParsedSetupArgs =
  | { readonly kind: "help"; readonly lang: SetupLocale }
  | {
      readonly kind: "run";
      readonly nonInteractive: boolean;
      readonly configPath?: string;
      readonly lang?: SetupLocale;
      readonly outDir?: string;
      readonly configOut?: string;
      readonly envOut?: string;
      readonly ipcTokenOut?: string;
      readonly deployOut?: string;
      readonly secretsStdin: boolean;
    };

export type SetupPromptOption<T extends string> = {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
};

export type SetupPromptAdapter = {
  intro(title: string): void;
  outro(message: string): void;
  cancel(message: string): void;
  note(message: string, title?: string): void;
  isCancel(value: unknown): value is symbol;
  text(opts: {
    readonly message: string;
    readonly placeholder?: string;
    readonly defaultValue?: string;
    readonly initialValue?: string;
    readonly validate?: (value: string | undefined) => string | Error | undefined;
  }): Promise<string | symbol>;
  password(opts: {
    readonly message: string;
    readonly validate?: (value: string | undefined) => string | Error | undefined;
  }): Promise<string | symbol>;
  confirm(opts: {
    readonly message: string;
    readonly initialValue?: boolean;
  }): Promise<boolean | symbol>;
  select<T extends string>(opts: {
    readonly message: string;
    readonly options: readonly SetupPromptOption<T>[];
    readonly initialValue?: T;
  }): Promise<T | symbol>;
};

export type SetupWizardDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
  readonly stdinText?: string;
  readonly readStdin?: () => Promise<string>;
  readonly i18nDir?: string;
  readonly promptAdapter?: SetupPromptAdapter;
};

export type GeneratedTokenPair = {
  readonly rawToken: string;
  readonly tokenSha256: string;
};

export type SetupOutputPaths = {
  readonly configOut: string;
  readonly envOut: string;
  readonly ipcTokenOut: string;
  readonly deployOut: string;
};

export type SetupTemplateFiles = {
  readonly narinService: string;
  readonly narinOpsService: string;
  readonly narinOpsSocket: string;
  readonly narinOpsAllowlistJson: string;
  readonly tmpfilesConf: string;
  readonly installScript: string;
};

export type SetupWizardOutcome =
  | { readonly status: "help"; readonly exitCode: 0 }
  | { readonly status: "cancelled"; readonly exitCode: 1 }
  | {
      readonly status: "completed";
      readonly exitCode: 0;
      readonly locale: SetupLocale;
      readonly config: NarinConfig;
      readonly paths: SetupOutputPaths;
      readonly deployFiles: readonly string[];
      readonly generatedTokenIds: readonly string[];
    };

function readFlagValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new ValidationError(`Missing value for setup flag ${flag}`);
  }
  return val;
}

function parseLocaleValue(raw: string): SetupLocale {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "en" || normalized === "vi") {
    return normalized;
  }
  throw new ValidationError(`Unsupported setup locale "${raw}"; expected "en" or "vi"`);
}

/**
 * Parses setup wizard CLI flags and rejects raw secrets passed directly in argv.
 */
export function parseSetupWizardArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): ParsedSetupArgs {
  let help = false;
  let nonInteractive = false;
  let configPath: string | undefined;
  let lang: SetupLocale | undefined;
  let outDir: string | undefined;
  let configOut: string | undefined;
  let envOut: string | undefined;
  let ipcTokenOut: string | undefined;
  let deployOut: string | undefined;
  let secretsStdin = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--token" || arg.startsWith("--token=") || arg === "--secret" || arg.startsWith("--secret=")) {
      throw new SecurityError("Passing raw secrets on setup CLI argv is forbidden; use env or stdin", {
        code: "RAW_TOKEN_ARGV_FORBIDDEN"
      });
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--non-interactive") {
      nonInteractive = true;
      continue;
    }
    if (arg === "--secrets-stdin") {
      secretsStdin = true;
      continue;
    }
    if (arg === "--config") {
      configPath = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
      continue;
    }
    if (arg === "--lang") {
      lang = parseLocaleValue(readFlagValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg.startsWith("--lang=")) {
      lang = parseLocaleValue(arg.slice("--lang=".length));
      continue;
    }
    if (arg === "--out-dir") {
      outDir = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--out-dir=")) {
      outDir = arg.slice("--out-dir=".length);
      continue;
    }
    if (arg === "--config-out") {
      configOut = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--config-out=")) {
      configOut = arg.slice("--config-out=".length);
      continue;
    }
    if (arg === "--env-out") {
      envOut = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--env-out=")) {
      envOut = arg.slice("--env-out=".length);
      continue;
    }
    if (arg === "--ipc-token-out") {
      ipcTokenOut = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--ipc-token-out=")) {
      ipcTokenOut = arg.slice("--ipc-token-out=".length);
      continue;
    }
    if (arg === "--deploy-out") {
      deployOut = readFlagValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--deploy-out=")) {
      deployOut = arg.slice("--deploy-out=".length);
      continue;
    }
    throw new ValidationError(`Unknown setup wizard argument "${arg}"`);
  }

  const envLang = env["NARIN_SETUP_LANG"];
  const fallbackLang = envLang ? parseLocaleValue(envLang) : "en";

  if (help) {
    return { kind: "help", lang: lang ?? fallbackLang };
  }

  if (nonInteractive && (!configPath || configPath.trim().length === 0)) {
    throw new ConfigError("--non-interactive requires --config <path>");
  }

  return {
    kind: "run",
    nonInteractive,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(lang !== undefined ? { lang } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    ...(configOut !== undefined ? { configOut } : {}),
    ...(envOut !== undefined ? { envOut } : {}),
    ...(ipcTokenOut !== undefined ? { ipcTokenOut } : {}),
    ...(deployOut !== undefined ? { deployOut } : {}),
    secretsStdin
  };
}

/**
 * Loads and validates localized setup strings from assets/setup/i18n/{en,vi}.json.
 */
export function loadSetupLocaleMessages(locale: SetupLocale, i18nDirOverride?: string): SetupLocaleMessages {
  const baseDir = i18nDirOverride ?? path.resolve(import.meta.dirname, "../../../assets/setup/i18n");
  const targetPath = path.join(baseDir, `${locale}.json`);
  let rawText: string;
  try {
    rawText = fs.readFileSync(targetPath, "utf8");
  } catch (err) {
    throw new ConfigError(
      `Failed to read setup i18n dictionary "${targetPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    throw new ConfigError(
      `Failed to parse setup i18n JSON "${targetPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  const validated = SetupLocaleMessagesSchema.safeParse(parsedJson);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid setup i18n dictionary "${targetPath}": ${summary}`, {
      details: { issues: validated.error.issues }
    });
  }
  return validated.data;
}

/**
 * Generates a 256-bit CSPRNG token and its SHA-256 hex digest.
 */
export function generateCsprngBearerToken(): GeneratedTokenPair {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenSha256 = crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
  return { rawToken, tokenSha256 };
}

function resolveSetupOutputPaths(parsed: Extract<ParsedSetupArgs, { readonly kind: "run" }>): SetupOutputPaths {
  if (parsed.outDir) {
    const baseDir = path.resolve(parsed.outDir);
    return {
      configOut: path.resolve(parsed.configOut ?? path.join(baseDir, "narin.yaml")),
      envOut: path.resolve(parsed.envOut ?? path.join(baseDir, ".env")),
      ipcTokenOut: path.resolve(parsed.ipcTokenOut ?? path.join(baseDir, "ipc.token")),
      deployOut: path.resolve(parsed.deployOut ?? path.join(baseDir, "deploy"))
    };
  }
  return {
    configOut: path.resolve(parsed.configOut ?? "/etc/narin/narin.yaml"),
    envOut: path.resolve(parsed.envOut ?? "/etc/narin/.env"),
    ipcTokenOut: path.resolve(parsed.ipcTokenOut ?? "/etc/narin-ops/ipc.token"),
    deployOut: path.resolve(parsed.deployOut ?? "/etc/narin/deploy")
  };
}

function scanBootstrapObjectForRawSecrets(value: unknown, currentPath: string[] = []): void {
  if (value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    if (KNOWN_INLINE_SECRET_VALUE_RE.test(value.trim())) {
      throw new SecurityError(
        `Raw secret literal detected in bootstrap config at "${currentPath.join(".")}"; supply secrets via env or stdin only`,
        { code: "RAW_SECRET_IN_BOOTSTRAP_CONFIG" }
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let idx = 0; idx < value.length; idx += 1) {
      scanBootstrapObjectForRawSecrets(value[idx], [...currentPath, String(idx)]);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_BOOTSTRAP_SECRET_KEYS.has(key)) {
        throw new SecurityError(
          `Forbidden raw secret field "${[...currentPath, key].join(".")}" in bootstrap config; use env or stdin`,
          { code: "FORBIDDEN_SECRET_FIELD" }
        );
      }
      scanBootstrapObjectForRawSecrets(entry, [...currentPath, key]);
    }
  }
}

function loadBootstrapConfigFile(configPath: string): BootstrapConfig {
  const absPath = path.resolve(configPath);
  let rawText: string;
  try {
    rawText = fs.readFileSync(absPath, "utf8");
  } catch (err) {
    throw new ConfigError(
      `Failed to read setup bootstrap config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = absPath.toLowerCase().endsWith(".json") ? JSON.parse(rawText) : yaml.parse(rawText);
  } catch (err) {
    throw new ConfigError(
      `Failed to parse setup bootstrap config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
  scanBootstrapObjectForRawSecrets(parsedRaw);

  const validated = BootstrapConfigSchema.safeParse(parsedRaw);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(`Invalid bootstrap config "${configPath}": ${summary}`, {
      details: { issues: validated.error.issues }
    });
  }
  if (validated.data.setup?.nonInteractiveAllowed === false) {
    throw new ConfigError("Bootstrap config forbids non-interactive setup (setup.nonInteractiveAllowed = false)");
  }
  return validated.data;
}

async function readProcessStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseStdinSecrets(rawText: string): Record<string, string> {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return {};
  }
  if (trimmed.startsWith("{")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch (err) {
      throw new ValidationError(
        `Invalid JSON secret payload on stdin: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
    const validated = StdinSecretsRecordSchema.safeParse(parsedJson);
    if (!validated.success) {
      const summary = validated.error.issues
        .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
        .join("; ");
      throw new ValidationError(`Invalid stdin secrets JSON schema: ${summary}`);
    }
    for (const [k, v] of Object.entries(validated.data)) {
      if (v.includes("\r") || v.includes("\n") || v.includes("\0")) {
        throw new ValidationError(`Secret "${k}" from stdin contains forbidden control characters`);
      }
    }
    return { ...validated.data };
  }

  const out: Record<string, string> = {};
  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      throw new ValidationError(`Malformed KEY=VALUE secret line on stdin at line ${i + 1}`);
    }
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (!ENV_VAR_NAME_RE.test(key)) {
      throw new ValidationError(`Invalid env var name "${key}" on stdin at line ${i + 1}`);
    }
    if (val.includes("\0")) {
      throw new ValidationError(`Secret "${key}" from stdin contains NUL byte`);
    }
    if (val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

function collectReferencedEnvVars(config: NarinConfig): string[] {
  const vars = new Set<string>();
  if (config.channels.cli.enabled) {
    vars.add(config.channels.cli.tokenEnvVar);
  }
  vars.add("NARIN_BRIDGE_TOKEN");
  if (config.channels.discord.enabled) {
    vars.add(config.channels.discord.tokenEnvVar);
  }
  vars.add(config.llm.tiers.fast.secretRef);
  vars.add(config.llm.tiers.medium.secretRef);
  vars.add(config.llm.tiers.heavy.secretRef);
  for (const ep of Object.values(config.llm.endpoints ?? {})) {
    if (ep.secretRef) {
      vars.add(ep.secretRef);
    }
  }
  if (config.packs.web.enabled && config.packs.web.provider !== "remote_searxng") {
    vars.add(config.packs.web.apiKeyEnvVar);
  }
  if (config.packs.github.enabled && config.packs.github.patFallbackEnvVar) {
    vars.add(config.packs.github.patFallbackEnvVar);
  }
  if (config.packs.github.enabled && config.packs.github.bot_account.enabled) {
    vars.add(config.packs.github.bot_account.pat_env_var);
  }
  return [...vars];
}

function hydrateReferencedEnvSecrets(
  config: NarinConfig,
  env: Readonly<Record<string, string | undefined>>,
  secretsMap: Map<string, string>
): void {
  for (const varName of collectReferencedEnvVars(config)) {
    if (secretsMap.has(varName)) {
      continue;
    }
    const envVal = env[varName];
    if (typeof envVal === "string" && envVal.length > 0) {
      secretsMap.set(varName, envVal);
    }
  }
}

function formatEnvValue(val: string): string {
  if (val.includes("\r") || val.includes("\n") || val.includes("\0")) {
    throw new ValidationError("Secret value contains forbidden newline or NUL character");
  }
  if (/^[A-Za-z0-9_./:@+-]+$/.test(val)) {
    return val;
  }
  const escaped = val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function renderEnvFileContent(
  config: NarinConfig,
  secretsMap: ReadonlyMap<string, string>
): string {
  const referencedVars = collectReferencedEnvVars(config);
  const lines: string[] = [
    "# Generated by narin setup wizard (mode 0600; never commit this file)",
    `# Target config: ${config.stateDir}`
  ];
  const emitted = new Set<string>();
  for (const varName of referencedVars) {
    emitted.add(varName);
    const val = secretsMap.get(varName);
    if (val !== undefined && val.length > 0) {
      lines.push(`${varName}=${formatEnvValue(val)}`);
    } else {
      lines.push(`# ${varName}=`);
    }
  }
  for (const [varName, val] of secretsMap.entries()) {
    if (!emitted.has(varName) && val.length > 0) {
      lines.push(`${varName}=${formatEnvValue(val)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function chmodSafe(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "ENOSYS" || code === "EINVAL")) {
      return;
    }
    throw err;
  }
}

/**
 * Atomically writes a file via same-directory temp file, strict mode chmod, and rename.
 */
export function writeFileAtomic(targetPath: string, content: string, mode: number): void {
  const absPath = path.resolve(targetPath);
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(absPath)}.tmp-${process.pid}-${crypto.randomUUID()}`);

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    chmodSafe(tmpPath, mode);
    fs.renameSync(tmpPath, absPath);
    chmodSafe(absPath, mode);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore cleanup close error.
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup unlink error.
    }
    throw err;
  }
}

/**
 * Generates systemd unit files, tmpfiles.d rules, narin-ops allowlist, and host setup script.
 */
export function buildDeploymentTemplates(config: NarinConfig, paths: SetupOutputPaths): SetupTemplateFiles {
  const readOnlyServices = Array.from(
    new Set([
      "narin.service",
      ...config.hostOps.allowlistedServices,
      ...config.hostOps.managedApps.map((app) => `${app}.service`)
    ])
  );
  const managedApps = [...config.hostOps.managedApps];
  const allowlistObj: {
    readOnlyServices: string[];
    managedApps: string[];
    appHealthChecks?: Record<string, { url: string; stagingPort: number }>;
  } = {
    readOnlyServices,
    managedApps
  };
  if (managedApps.length > 0) {
    const checks: Record<string, { url: string; stagingPort: number }> = {};
    for (let i = 0; i < managedApps.length; i += 1) {
      const appId = managedApps[i]!;
      checks[appId] = {
        url: `http://127.0.0.1:${3000 + i * 2}/health`,
        stagingPort: 3001 + i * 2
      };
    }
    allowlistObj.appHealthChecks = checks;
  }

  const assertNoControlLinebreaks = (value: string, label: string): string => {
    if (/[\r\n\0]/.test(value)) {
      throw new ValidationError(`${label} contains forbidden newline or NUL byte`);
    }
    return value;
  };
  const assertSafeSystemdSocket = (value: string, label: string): string => {
    assertNoControlLinebreaks(value, label);
    if (/[\s"'%]/.test(value)) {
      throw new ValidationError(`${label} contains forbidden whitespace, quote, or systemd specifier`);
    }
    return value;
  };
  const escapeSystemdSpecifiers = (value: string, label: string): string => {
    assertNoControlLinebreaks(value, label);
    return value.replaceAll("%", "%%");
  };
  const formatSystemdArg = (value: string, label: string): string => {
    const escaped = escapeSystemdSpecifiers(value, label);
    if (/[\s"'\\]/.test(escaped)) {
      return `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    }
    return escaped;
  };
  const formatSystemdEnvDirective = (key: string, value: string, label: string): string => {
    const escaped = escapeSystemdSpecifiers(value, label);
    const assignment = `${key}=${escaped}`;
    if (/[\s"'\\]/.test(assignment)) {
      return `Environment="${assignment.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    }
    return `Environment=${assignment}`;
  };
  const formatTmpfilesPath = (value: string, label: string): string => {
    const escaped = escapeSystemdSpecifiers(value, label);
    return escaped
      .replaceAll("\\", "\\\\")
      .replaceAll(" ", "\\x20")
      .replaceAll("\t", "\\x09");
  };
  const posixShellSingleQuote = (value: string, label: string): string => {
    assertNoControlLinebreaks(value, label);
    return `'${value.replaceAll("'", "'\\''")}'`;
  };

  const safeSocketPath = assertSafeSystemdSocket(config.hostOps.socketPath, "hostOps.socketPath");
  const safeStateDir = assertNoControlLinebreaks(config.stateDir, "stateDir");
  const safeRepoDir = assertNoControlLinebreaks(config.repoDir, "repoDir");
  const safeEvidenceDir = assertNoControlLinebreaks(config.evidenceDir, "evidenceDir");
  const safeConfigOut = assertNoControlLinebreaks(paths.configOut, "configOut");
  const safeEnvOut = assertNoControlLinebreaks(paths.envOut, "envOut");
  const safeIpcTokenOut = assertNoControlLinebreaks(paths.ipcTokenOut, "ipcTokenOut");

  const sdStateDir = formatSystemdArg(safeStateDir, "stateDir");
  const sdConfigEnv = formatSystemdEnvDirective("NARIN_CONFIG", safeConfigOut, "configOut");
  const sdEnvFile = formatSystemdArg(safeEnvOut, "envOut");
  const sdIpcTokenOut = formatSystemdArg(safeIpcTokenOut, "ipcTokenOut");
  const sdLoadCredential = formatSystemdArg(`ops_ipc_token:${safeIpcTokenOut}`, "ipcTokenOut");

  const narinService = [
    "[Unit]",
    "Description=narin Sentinel Control Plane and Dual-Role MCP Hub",
    "After=network-online.target narin-ops.socket",
    "Wants=network-online.target narin-ops.socket",
    "",
    "[Service]",
    "Type=simple",
    "User=narin",
    "Group=narin",
    "SupplementaryGroups=narin-ops",
    "DynamicUser=no",
    "WorkingDirectory=/opt/narin",
    "RuntimeDirectory=narin",
    "RuntimeDirectoryMode=0700",
    "Environment=NODE_ENV=production",
    "Environment=NODE_OPTIONS=--max-old-space-size=128",
    "Environment=LD_PRELOAD=/opt/narin/deploy/libnarin_nondumpable.so",
    "Environment=NARIN_REQUIRE_NONDUMPABLE=1",
    "Environment=NARIN_OPS_TOKEN_ONCE_FILE=/run/narin/ops_ipc_token.once",
    "Environment=NARIN_REQUIRE_ONESHOT_OPS_TOKEN=1",
    sdConfigEnv,
    `EnvironmentFile=${sdEnvFile}`,
    `ExecStartPre=+/usr/bin/install -m 0400 -o narin -g narin ${sdIpcTokenOut} /run/narin/ops_ipc_token.once`,
    "ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size /opt/narin/dist/app/daemon.js",
    "ExecStopPost=+/usr/bin/rm -f /run/narin/ops_ipc_token.once",
    "Restart=on-failure",
    "RestartSec=5s",
    "TimeoutStopSec=25s",
    "",
    "# Filesystem & Privilege Hardening",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "NoNewPrivileges=yes",
    "ProtectKernelLogs=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectControlGroups=yes",
    "ProtectClock=yes",
    "PrivateDevices=yes",
    "PrivateTmp=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "CapabilityBoundingSet=",
    "LimitCORE=0",
    "ProtectProc=invisible",
    "ProcSubset=pid",
    "SystemCallFilter=~@debug",
    "StateDirectory=narin",
    `ReadWritePaths=${sdStateDir} -${safeSocketPath}`,
    "",
    "# Cgroup v2 Memory Ceiling (< 1 GB VPS Protection)",
    "MemoryAccounting=yes",
    "MemoryHigh=200M",
    "MemoryMax=256M",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    ""
  ].join("\n");

  const narinOpsService = [
    "[Unit]",
    "Description=narin-ops Tier 2 Allowlisted Host Control Daemon",
    "Requires=narin-ops.socket",
    "After=narin-ops.socket",
    "",
    "[Service]",
    "Type=simple",
    "User=root",
    "Environment=NODE_ENV=production",
    "Environment=NODE_OPTIONS=--max-old-space-size=64",
    "Environment=LD_PRELOAD=/opt/narin/deploy/libnarin_nondumpable.so",
    "ProtectHome=yes",
    "PrivateDevices=yes",
    "PrivateTmp=yes",
    "ProtectClock=yes",
    "ProtectKernelLogs=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "LockPersonality=yes",
    "LimitCORE=0",
    "SystemCallFilter=~@debug",
    "ReadOnlyPaths=/opt/narin /etc/narin-ops",
    "MemoryAccounting=yes",
    "MemoryMax=64M",
    "TimeoutStopSec=45s",
    `LoadCredential=${sdLoadCredential}`,
    "ExecStart=/usr/bin/node --max-old-space-size=64 --optimize-for-size /opt/narin/dist/app/narin-ops-daemon.js",
    "Restart=on-failure",
    "RestartSec=2s",
    ""
  ].join("\n");

  const narinOpsSocket = [
    "[Unit]",
    "Description=narin-ops Host Control Socket",
    "",
    "[Socket]",
    `ListenStream=${safeSocketPath}`,
    "DirectoryMode=0750",
    "SocketUser=root",
    "SocketGroup=narin-ops",
    "SocketMode=0660",
    "",
    "[Install]",
    "WantedBy=sockets.target",
    ""
  ].join("\n");

  const configDir = assertNoControlLinebreaks(path.posix.dirname(safeConfigOut.replace(/\\/g, "/")), "configOut");
  const ipcDir = assertNoControlLinebreaks(path.posix.dirname(safeIpcTokenOut.replace(/\\/g, "/")), "ipcTokenOut");
  const tmpfilesConf = [
    "# systemd-tmpfiles configuration for narin mutable state and config directories",
    `d ${formatTmpfilesPath(safeStateDir, "stateDir")} 0750 narin narin -`,
    `d ${formatTmpfilesPath(safeRepoDir, "repoDir")} 0750 narin narin -`,
    `d ${formatTmpfilesPath(safeEvidenceDir, "evidenceDir")} 0750 narin narin -`,
    `d ${formatTmpfilesPath(configDir, "configDir")} 0750 root narin -`,
    `d ${formatTmpfilesPath(ipcDir, "ipcDir")} 0750 root root -`,
    ""
  ].join("\n");

  const qStateDir = posixShellSingleQuote(safeStateDir, "stateDir");
  const qRepoDir = posixShellSingleQuote(safeRepoDir, "repoDir");
  const qEvidenceDir = posixShellSingleQuote(safeEvidenceDir, "evidenceDir");
  const qConfigDir = posixShellSingleQuote(configDir, "configDir");
  const qIpcDir = posixShellSingleQuote(ipcDir, "ipcDir");
  const qConfigOut = posixShellSingleQuote(paths.configOut, "configOut");
  const qEnvOut = posixShellSingleQuote(paths.envOut, "envOut");
  const qIpcTokenOut = posixShellSingleQuote(paths.ipcTokenOut, "ipcTokenOut");

  const installScript = [
    "#!/usr/bin/env sh",
    "set -eu",
    "",
    "getent group narin-ops >/dev/null || groupadd --system narin-ops",
    "getent group narin >/dev/null || groupadd --system narin",
    "id -u narin >/dev/null 2>&1 || useradd --system --gid narin --groups narin-ops --home-dir /nonexistent --shell /usr/sbin/nologin narin",
    "",
    `install -d -o narin -g narin -m 0750 ${qStateDir} ${qRepoDir} ${qEvidenceDir}`,
    `install -d -o root -g narin -m 0750 ${qConfigDir}`,
    `install -d -o root -g root -m 0750 ${qIpcDir}`,
    "",
    `chown root:narin ${qConfigOut} && chmod 0640 ${qConfigOut}`,
    `chown root:root ${qEnvOut} ${qIpcTokenOut} && chmod 0600 ${qEnvOut} ${qIpcTokenOut}`,
    "",
    'install -m 0644 -o root -g root "$(dirname "$0")/narin-ops-allowlist.json" /etc/narin-ops/allowlist.json',
    'install -m 0644 -o root -g root "$(dirname "$0")/narin.service" /etc/systemd/system/narin.service',
    'install -m 0644 -o root -g root "$(dirname "$0")/narin-ops.service" /etc/systemd/system/narin-ops.service',
    'install -m 0644 -o root -g root "$(dirname "$0")/narin-ops.socket" /etc/systemd/system/narin-ops.socket',
    'install -m 0644 -o root -g root "$(dirname "$0")/narin.tmpfiles.conf" /etc/tmpfiles.d/narin.conf',
    "",
    "systemd-tmpfiles --create /etc/tmpfiles.d/narin.conf",
    "systemctl daemon-reload",
    "systemctl enable --now narin-ops.socket narin.service",
    ""
  ].join("\n");

  return {
    narinService,
    narinOpsService,
    narinOpsSocket,
    narinOpsAllowlistJson: `${JSON.stringify(allowlistObj, null, 2)}\n`,
    tmpfilesConf,
    installScript
  };
}

function defaultPromptAdapter(): SetupPromptAdapter {
  return {
    intro: (title) => clack.intro(title),
    outro: (message) => clack.outro(message),
    cancel: (message) => clack.cancel(message),
    note: (message, title) => clack.note(message, title),
    isCancel: (value): value is symbol => clack.isCancel(value),
    text: (opts) => clack.text(opts),
    password: (opts) => clack.password(opts),
    confirm: (opts) => clack.confirm(opts),
    select: async <T extends string>(opts: {
      readonly message: string;
      readonly options: readonly SetupPromptOption<T>[];
      readonly initialValue?: T;
    }): Promise<T | symbol> => {
      const result = await clack.select<T>({
        message: opts.message,
        options: opts.options.map((o) => ({
          value: o.value,
          label: o.label,
          ...(o.hint !== undefined ? { hint: o.hint } : {})
        })) as clack.Option<T>[],
        ...(opts.initialValue !== undefined ? { initialValue: opts.initialValue } : {})
      });
      return result;
    }
  };
}

function buildConfigFromBootstrap(
  bootstrap: BootstrapConfig,
  locale: SetupLocale,
  secretsMap: ReadonlyMap<string, string>
): { readonly candidate: Record<string, unknown>; readonly generatedTokenIds: string[] } {
  const stateDir = bootstrap.stateDir ?? "/var/lib/narin";
  const repoDir = bootstrap.repoDir ?? path.posix.join(stateDir.replace(/\\/g, "/"), "repo");
  const dbPath = bootstrap.dbPath ?? path.posix.join(stateDir.replace(/\\/g, "/"), "state.db");
  const evidenceDir = bootstrap.evidenceDir ?? path.posix.join(stateDir.replace(/\\/g, "/"), "evidence");

  const cliTokenEnvVar = bootstrap.channels?.cli?.tokenEnvVar ?? "NARIN_CLI_TOKEN";
  const existingTokens = [...(bootstrap.mcp.tokens ?? [])];
  const existingIds = new Set(existingTokens.map((t) => t.id));
  const generatedTokenIds: string[] = [];

  if (!existingIds.has("operator-cli")) {
    const cliSecret = secretsMap.get(cliTokenEnvVar);
    const pair =
      cliSecret && cliSecret.length >= 32
        ? {
            rawToken: cliSecret,
            tokenSha256: crypto.createHash("sha256").update(cliSecret, "utf8").digest("hex")
          }
        : generateCsprngBearerToken();
    existingTokens.push({
      id: "operator-cli",
      tokenSha256: pair.tokenSha256,
      scopes: ["read_only", "operator_admin"]
    });
    if (!cliSecret || cliSecret.length < 32) {
      (secretsMap as Map<string, string>).set(cliTokenEnvVar, pair.rawToken);
    }
    generatedTokenIds.push("operator-cli");
  }

  if (!existingIds.has("workstation-runner")) {
    const bridgeSecret = secretsMap.get("NARIN_BRIDGE_TOKEN");
    const pair =
      bridgeSecret && bridgeSecret.length >= 32
        ? {
            rawToken: bridgeSecret,
            tokenSha256: crypto.createHash("sha256").update(bridgeSecret, "utf8").digest("hex")
          }
        : generateCsprngBearerToken();
    existingTokens.push({
      id: "workstation-runner",
      tokenSha256: pair.tokenSha256,
      scopes: ["read_only", "append_only", "bridge_worker"]
    });
    if (!bridgeSecret || bridgeSecret.length < 32) {
      (secretsMap as Map<string, string>).set("NARIN_BRIDGE_TOKEN", pair.rawToken);
    }
    generatedTokenIds.push("workstation-runner");
  }

  const managedApps = bootstrap.hostOps?.managedApps ?? [];
  const allowlistedServices = Array.from(
    new Set([
      "narin.service",
      ...(bootstrap.hostOps?.allowlistedServices ?? []),
      ...managedApps.map((app) => `${app}.service`)
    ])
  );

  const candidate: Record<string, unknown> = {
    ...bootstrap,
    stateDir,
    repoDir,
    dbPath,
    evidenceDir,
    ...(bootstrap.hostOps !== undefined || managedApps.length > 0
      ? {
          hostOps: {
            ...bootstrap.hostOps,
            allowlistedServices
          }
        }
      : {}),
    mcp: {
      ...bootstrap.mcp,
      tokens: existingTokens
    },
    setup: {
      defaultLocale: bootstrap.setup?.defaultLocale ?? locale,
      nonInteractiveAllowed: bootstrap.setup?.nonInteractiveAllowed ?? true
    }
  };

  if (bootstrap.packs?.github) {
    const existingDenied = new Set(bootstrap.packs.github.app?.deniedPermissions ?? DENIED_GITHUB_PERMISSIONS);
    for (const d of DENIED_GITHUB_PERMISSIONS) {
      existingDenied.add(d);
    }
    candidate.packs = {
      ...bootstrap.packs,
      github: {
        ...bootstrap.packs.github,
        app: {
          ...(bootstrap.packs.github.app ?? {}),
          deniedPermissions: [...existingDenied]
        }
      }
    };
  }

  return { candidate, generatedTokenIds };
}

function renderOwnershipNote(messages: SetupLocaleMessages, config: NarinConfig, paths: SetupOutputPaths): string {
  return messages.summary.ownershipNote
    .replaceAll("{{stateDir}}", config.stateDir)
    .replaceAll("{{repoDir}}", config.repoDir)
    .replaceAll("{{evidenceDir}}", config.evidenceDir)
    .replaceAll("{{configOut}}", paths.configOut)
    .replaceAll("{{envOut}}", paths.envOut)
    .replaceAll("{{ipcTokenOut}}", paths.ipcTokenOut)
    .replaceAll("{{deployOut}}", paths.deployOut);
}

function assertYamlContainsNoRawSecrets(
  yamlText: string,
  secretsMap: ReadonlyMap<string, string>,
  ipcToken: string
): void {
  if (ipcToken.length > 0 && yamlText.includes(ipcToken)) {
    throw new SecurityError("Generated narin.yaml unexpectedly contains raw ops_ipc_token", {
      code: "RAW_SECRET_LEAK_GUARD"
    });
  }
  for (const [key, secretValue] of secretsMap.entries()) {
    if (secretValue.length >= 8 && yamlText.includes(secretValue)) {
      throw new SecurityError(`Generated narin.yaml unexpectedly contains raw secret for ${key}`, {
        code: "RAW_SECRET_LEAK_GUARD"
      });
    }
  }
}

async function runInteractivePrompts(
  prompt: SetupPromptAdapter,
  initialLocale: SetupLocale | undefined,
  defaults: BootstrapConfig | undefined,
  secretsMap: Map<string, string>,
  i18nDirOverride?: string
): Promise<{ readonly locale: SetupLocale; readonly bootstrap: BootstrapConfig } | null> {
  let locale: SetupLocale;
  if (initialLocale) {
    locale = initialLocale;
  } else {
    const selectedLang = await prompt.select<SetupLocale>({
      message: "Select setup wizard language (English / Vietnamese)",
      initialValue: defaults?.setup?.defaultLocale ?? "en",
      options: [
        { value: "en", label: "English" },
        { value: "vi", label: "Tieng Viet (Vietnamese)" }
      ]
    });
    if (prompt.isCancel(selectedLang)) {
      return null;
    }
    locale = selectedLang;
  }

  const messages = loadSetupLocaleMessages(locale, i18nDirOverride);
  prompt.intro(messages.introTitle);

  const askText = async (
    message: string,
    defaultValue: string,
    validate?: (value: string | undefined) => string | undefined
  ): Promise<string | null> => {
    const result = await prompt.text({
      message,
      defaultValue,
      initialValue: defaultValue,
      ...(validate ? { validate } : {})
    });
    if (prompt.isCancel(result)) {
      prompt.cancel(messages.cancelled);
      return null;
    }
    return result.trim();
  };

  const askPassword = async (message: string): Promise<string | null> => {
    const result = await prompt.password({ message });
    if (prompt.isCancel(result)) {
      prompt.cancel(messages.cancelled);
      return null;
    }
    return result.trim();
  };

  const askConfirm = async (message: string, initialValue: boolean): Promise<boolean | null> => {
    const result = await prompt.confirm({ message, initialValue });
    if (prompt.isCancel(result)) {
      prompt.cancel(messages.cancelled);
      return null;
    }
    return result;
  };

  const tlsEnabled = await askConfirm(messages.prompts.tlsEnabled, defaults?.http?.tls?.enabled ?? false);
  if (tlsEnabled === null) return null;

  const httpHost = await askText(messages.prompts.httpHost, defaults?.http?.host ?? "127.0.0.1", (v) => {
    const val = (v ?? "").trim();
    if (!val) return messages.errors.required;
    if (!tlsEnabled && !LOOPBACK_HOSTS.has(val)) return messages.errors.loopbackRequired;
    return undefined;
  });
  if (httpHost === null) return null;

  const httpPortRaw = await askText(messages.prompts.httpPort, String(defaults?.http?.port ?? 8443), (v) => {
    const n = Number((v ?? "").trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) return messages.errors.invalidPort;
    return undefined;
  });
  if (httpPortRaw === null) return null;

  let tlsCertPath: string | undefined;
  let tlsKeyPath: string | undefined;
  let tlsCaPath: string | undefined;
  if (tlsEnabled) {
    const cert = await askText(messages.prompts.tlsCertPath, defaults?.http?.tls?.certPath ?? "/etc/narin/tls/cert.pem", (v) =>
      !(v ?? "").trim() ? messages.errors.required : undefined
    );
    if (cert === null) return null;
    tlsCertPath = cert;

    const key = await askText(messages.prompts.tlsKeyPath, defaults?.http?.tls?.keyPath ?? "/etc/narin/tls/key.pem", (v) =>
      !(v ?? "").trim() ? messages.errors.required : undefined
    );
    if (key === null) return null;
    tlsKeyPath = key;

    const ca = await askText(messages.prompts.tlsCaPath, defaults?.http?.tls?.caPath ?? "");
    if (ca === null) return null;
    tlsCaPath = ca.length > 0 ? ca : undefined;
  }

  const sourceUrl = await askText(
    messages.prompts.sourceUrl,
    defaults?.mcp.sourceUrl ?? DEFAULT_SOURCE_URL,
    (v) => {
      const val = (v ?? "").trim();
      if (!/^https?:\/\/.+/.test(val)) return messages.errors.invalidUrl;
      return undefined;
    }
  );
  if (sourceUrl === null) return null;

  const stateDir = await askText(messages.prompts.stateDir, defaults?.stateDir ?? "/var/lib/narin", (v) =>
    !(v ?? "").trim() ? messages.errors.required : undefined
  );
  if (stateDir === null) return null;

  const discordEnabled = await askConfirm(
    messages.prompts.discordEnabled,
    defaults?.channels?.discord?.enabled ?? true
  );
  if (discordEnabled === null) return null;

  let discordAllowedUserIds: string[] = defaults?.channels?.discord?.allowedUserIds ?? [];
  let discordAlertChannelId: string | undefined = defaults?.channels?.discord?.alertChannelId;
  const discordTokenEnvVar = defaults?.channels?.discord?.tokenEnvVar ?? "DISCORD_BOT_TOKEN";
  if (discordEnabled) {
    const rawUsers = await askText(
      messages.prompts.discordAllowedUserIds,
      discordAllowedUserIds.join(","),
      (v) => {
        const parts = (v ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        return parts.length === 0 ? messages.errors.required : undefined;
      }
    );
    if (rawUsers === null) return null;
    discordAllowedUserIds = rawUsers
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const rawAlert = await askText(messages.prompts.discordAlertChannelId, discordAlertChannelId ?? "");
    if (rawAlert === null) return null;
    discordAlertChannelId = rawAlert.length > 0 ? rawAlert : undefined;

    const botToken = await askPassword(messages.prompts.discordBotToken);
    if (botToken === null) return null;
    if (botToken.length > 0) {
      secretsMap.set(discordTokenEnvVar, botToken);
    }
  }

  type LlmProvider = "anthropic" | "openai" | "gemini" | "openai_compat" | "openrouter";
  const askTier = async (
    tierDefaults: { provider: LlmProvider; model: string; secretRef: string },
    labels: { provider: string; model: string; secretRef: string; apiKey: string }
  ): Promise<{ provider: LlmProvider; model: string; secretRef: string } | null> => {
    const provider = await prompt.select<LlmProvider>({
      message: labels.provider,
      initialValue: tierDefaults.provider,
      options: [
        { value: "gemini", label: "gemini" },
        { value: "anthropic", label: "anthropic" },
        { value: "openai", label: "openai" },
        { value: "openrouter", label: "openrouter" },
        { value: "openai_compat", label: "openai_compat" }
      ]
    });
    if (prompt.isCancel(provider)) {
      prompt.cancel(messages.cancelled);
      return null;
    }
    const model = await askText(labels.model, tierDefaults.model, (v) =>
      !(v ?? "").trim() ? messages.errors.required : undefined
    );
    if (model === null) return null;

    const secretRef = await askText(labels.secretRef, tierDefaults.secretRef, (v) => {
      const val = (v ?? "").trim();
      return ENV_VAR_NAME_RE.test(val) ? undefined : messages.errors.invalidEnvVar;
    });
    if (secretRef === null) return null;

    const apiKey = await askPassword(labels.apiKey);
    if (apiKey === null) return null;
    if (apiKey.length > 0) {
      secretsMap.set(secretRef, apiKey);
    }
    return { provider, model, secretRef };
  };

  const fastTier = await askTier(
    defaults?.llm.tiers.fast ?? { provider: "gemini", model: "gemini-2.5-flash", secretRef: "GEMINI_API_KEY" },
    {
      provider: messages.prompts.fastProvider,
      model: messages.prompts.fastModel,
      secretRef: messages.prompts.fastSecretRef,
      apiKey: messages.prompts.fastApiKey
    }
  );
  if (fastTier === null) return null;

  const mediumTier = await askTier(
    defaults?.llm.tiers.medium ?? {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      secretRef: "ANTHROPIC_API_KEY"
    },
    {
      provider: messages.prompts.mediumProvider,
      model: messages.prompts.mediumModel,
      secretRef: messages.prompts.mediumSecretRef,
      apiKey: messages.prompts.mediumApiKey
    }
  );
  if (mediumTier === null) return null;

  const heavyTier = await askTier(
    defaults?.llm.tiers.heavy ?? {
      provider: "anthropic",
      model: "claude-opus-4-5",
      secretRef: "ANTHROPIC_API_KEY"
    },
    {
      provider: messages.prompts.heavyProvider,
      model: messages.prompts.heavyModel,
      secretRef: messages.prompts.heavySecretRef,
      apiKey: messages.prompts.heavyApiKey
    }
  );
  if (heavyTier === null) return null;

  const webEnabled = await askConfirm(messages.prompts.webPackEnabled, defaults?.packs?.web?.enabled ?? false);
  if (webEnabled === null) return null;

  let webProvider: "tavily" | "exa" | "brave" | "remote_searxng" = defaults?.packs?.web?.provider ?? "tavily";
  let webApiKeyEnvVar = defaults?.packs?.web?.apiKeyEnvVar ?? "TAVILY_API_KEY";
  let remoteSearxngUrl = defaults?.packs?.web?.remoteSearxngUrl;
  if (webEnabled) {
    const selectedWebProvider = await prompt.select<"tavily" | "exa" | "brave" | "remote_searxng">({
      message: messages.prompts.webProvider,
      initialValue: webProvider,
      options: [
        { value: "tavily", label: "tavily" },
        { value: "exa", label: "exa" },
        { value: "brave", label: "brave" },
        { value: "remote_searxng", label: "remote_searxng" }
      ]
    });
    if (prompt.isCancel(selectedWebProvider)) {
      prompt.cancel(messages.cancelled);
      return null;
    }
    webProvider = selectedWebProvider;
    if (webProvider === "remote_searxng") {
      const urlVal = await askText(messages.prompts.remoteSearxngUrl, remoteSearxngUrl ?? "", (v) =>
        !(v ?? "").trim().startsWith("https://") ? messages.errors.invalidHttpsUrl : undefined
      );
      if (urlVal === null) return null;
      remoteSearxngUrl = urlVal;
    } else {
      const envVarVal = await askText(messages.prompts.webApiKeyEnvVar, webApiKeyEnvVar, (v) =>
        ENV_VAR_NAME_RE.test((v ?? "").trim()) ? undefined : messages.errors.invalidEnvVar
      );
      if (envVarVal === null) return null;
      webApiKeyEnvVar = envVarVal;
    }
  }

  const githubEnabled = await askConfirm(messages.prompts.githubPackEnabled, defaults?.packs?.github?.enabled ?? false);
  if (githubEnabled === null) return null;
  let patFallbackEnvVar = defaults?.packs?.github?.patFallbackEnvVar;
  if (githubEnabled) {
    const rawPatEnv = await askText(messages.prompts.githubPatFallbackEnvVar, patFallbackEnvVar ?? "GITHUB_SCOPED_PAT");
    if (rawPatEnv === null) return null;
    patFallbackEnvVar = rawPatEnv.length > 0 ? rawPatEnv : undefined;
  }

  const opsDeployEnabled = await askConfirm(
    messages.prompts.opsDeployEnabled,
    defaults?.packs?.ops_deploy?.enabled ?? false
  );
  if (opsDeployEnabled === null) return null;

  let managedApps: string[] = defaults?.hostOps?.managedApps ?? [];
  if (opsDeployEnabled) {
    const rawApps = await askText(messages.prompts.managedApps, managedApps.join(","), (v) => {
      const entries = (v ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const entry of entries) {
        if (!SERVICE_NAME_RE.test(entry)) {
          return `Invalid app id "${entry}"`;
        }
        if (entry.toLowerCase().endsWith(".service")) {
          return `App id "${entry}" must omit the .service suffix`;
        }
        if (isSelfProtectedUnitName(entry)) {
          return `Self-protected unit "${entry}" cannot appear in managedApps`;
        }
      }
      return undefined;
    });
    if (rawApps === null) return null;
    managedApps = rawApps
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && SERVICE_NAME_RE.test(s));
  }

  const dashboardEnabled = await askConfirm(
    messages.prompts.dashboardEnabled,
    defaults?.ui?.dashboard?.enabled ?? false
  );
  if (dashboardEnabled === null) return null;

  let dashboardLocale: SetupLocale = defaults?.ui?.dashboard?.defaultLocale ?? locale;
  if (dashboardEnabled) {
    const selectedDashLocale = await prompt.select<SetupLocale>({
      message: messages.prompts.dashboardLocale,
      initialValue: dashboardLocale,
      options: [
        { value: "en", label: "en" },
        { value: "vi", label: "vi" }
      ]
    });
    if (prompt.isCancel(selectedDashLocale)) {
      prompt.cancel(messages.cancelled);
      return null;
    }
    dashboardLocale = selectedDashLocale;
  }

  const bootstrap: BootstrapConfig = {
    stateDir,
    http: {
      host: httpHost,
      port: Number(httpPortRaw),
      tls: {
        enabled: tlsEnabled,
        ...(tlsCertPath ? { certPath: tlsCertPath } : {}),
        ...(tlsKeyPath ? { keyPath: tlsKeyPath } : {}),
        ...(tlsCaPath ? { caPath: tlsCaPath } : {})
      }
    },
    mcp: {
      sourceUrl
    },
    channels: {
      discord: {
        enabled: discordEnabled,
        tokenEnvVar: discordTokenEnvVar,
        allowedUserIds: discordAllowedUserIds,
        ...(discordAlertChannelId ? { alertChannelId: discordAlertChannelId } : {})
      }
    },
    llm: {
      tierHourlyTokenLimits: defaults?.llm.tierHourlyTokenLimits ?? {
        fast: 200_000,
        medium: 120_000,
        heavy: 80_000
      },
      globalHourlyTokenLimit: defaults?.llm.globalHourlyTokenLimit ?? 300_000,
      tiers: {
        fast: fastTier,
        medium: mediumTier,
        heavy: heavyTier
      }
    },
    hostOps: {
      allowlistedServices: Array.from(
        new Set([
          "narin.service",
          ...(defaults?.hostOps?.allowlistedServices ?? []),
          ...managedApps.map((app) => `${app}.service`)
        ])
      ),
      managedApps
    },
    packs: {
      web: {
        enabled: webEnabled,
        provider: webProvider,
        apiKeyEnvVar: webApiKeyEnvVar,
        ...(remoteSearxngUrl ? { remoteSearxngUrl } : {})
      },
      github: {
        enabled: githubEnabled,
        ...(patFallbackEnvVar ? { patFallbackEnvVar } : {})
      },
      ops_deploy: {
        enabled: opsDeployEnabled
      }
    },
    ui: {
      dashboard: {
        enabled: dashboardEnabled,
        defaultLocale: dashboardLocale
      }
    },
    setup: {
      defaultLocale: locale,
      nonInteractiveAllowed: true
    }
  };

  return { locale, bootstrap };
}

/**
 * Executes the Narin setup wizard (interactive @clack/prompts or --non-interactive)
 * and returns structured details of generated config, secrets, and systemd templates.
 */
export async function executeSetupWizard(
  argv: readonly string[],
  deps: SetupWizardDeps = {}
): Promise<SetupWizardOutcome> {
  const env = deps.env ?? process.env;
  const writeStdout =
    deps.writeStdout ??
    ((text: string) => {
      process.stdout.write(`${text}\n`);
    });
  const prompt = deps.promptAdapter ?? defaultPromptAdapter();

  const parsed = parseSetupWizardArgs(argv, env);
  if (parsed.kind === "help") {
    const messages = loadSetupLocaleMessages(parsed.lang, deps.i18nDir);
    writeStdout(`${messages.introTitle}\n\n${messages.usageHeader}`);
    return { status: "help", exitCode: 0 };
  }

  const secretsMap = new Map<string, string>();

  if (deps.stdinText !== undefined) {
    for (const [k, v] of Object.entries(parseStdinSecrets(deps.stdinText))) {
      secretsMap.set(k, v);
    }
  } else if (deps.readStdin) {
    const rawStdin = await deps.readStdin();
    for (const [k, v] of Object.entries(parseStdinSecrets(rawStdin))) {
      secretsMap.set(k, v);
    }
  } else if (parsed.secretsStdin) {
    const rawStdin = await readProcessStdinText();
    for (const [k, v] of Object.entries(parseStdinSecrets(rawStdin))) {
      secretsMap.set(k, v);
    }
  }

  const existingBootstrap = parsed.configPath ? loadBootstrapConfigFile(parsed.configPath) : undefined;
  let locale: SetupLocale;
  let bootstrap: BootstrapConfig;

  if (parsed.nonInteractive) {
    if (!existingBootstrap) {
      throw new ConfigError("--non-interactive requires --config <path>");
    }
    locale = parsed.lang ?? existingBootstrap.setup?.defaultLocale ?? "en";
    bootstrap = existingBootstrap;
  } else {
    const interactiveResult = await runInteractivePrompts(
      prompt,
      parsed.lang,
      existingBootstrap,
      secretsMap,
      deps.i18nDir
    );
    if (!interactiveResult) {
      return { status: "cancelled", exitCode: 1 };
    }
    locale = interactiveResult.locale;
    bootstrap = interactiveResult.bootstrap;
  }

  const messages = loadSetupLocaleMessages(locale, deps.i18nDir);
  const paths = resolveSetupOutputPaths(parsed);

  // Pull pre-supplied CLI/bridge tokens from env if not already passed via stdin.
  const cliEnvVarName = bootstrap.channels?.cli?.tokenEnvVar ?? "NARIN_CLI_TOKEN";
  if (!secretsMap.has(cliEnvVarName) && typeof env[cliEnvVarName] === "string" && env[cliEnvVarName]!.length > 0) {
    secretsMap.set(cliEnvVarName, env[cliEnvVarName]!);
  }
  if (!secretsMap.has("NARIN_BRIDGE_TOKEN") && typeof env["NARIN_BRIDGE_TOKEN"] === "string" && env["NARIN_BRIDGE_TOKEN"]!.length > 0) {
    secretsMap.set("NARIN_BRIDGE_TOKEN", env["NARIN_BRIDGE_TOKEN"]!);
  }

  const { candidate, generatedTokenIds } = buildConfigFromBootstrap(bootstrap, locale, secretsMap);
  const validatedConfig = parseNarinConfig(candidate);
  hydrateReferencedEnvSecrets(validatedConfig, env, secretsMap);

  const envIpcToken = env["NARIN_OPS_IPC_TOKEN"];
  const candidateIpcToken = secretsMap.get("NARIN_OPS_IPC_TOKEN") ?? envIpcToken;
  const ipcTokenRaw =
    candidateIpcToken && candidateIpcToken.length >= 32
      ? candidateIpcToken
      : generateCsprngBearerToken().rawToken;
  secretsMap.delete("NARIN_OPS_IPC_TOKEN");

  const yamlText = `# Generated by narin setup wizard (${locale})\n${yaml.stringify(validatedConfig, {
    indent: 2,
    lineWidth: 120
  })}`;

  assertYamlContainsNoRawSecrets(yamlText, secretsMap, ipcTokenRaw);

  const roundTripParsed = NarinConfigSchema.safeParse(yaml.parse(yamlText));
  if (!roundTripParsed.success) {
    throw new ConfigError("Generated narin.yaml failed round-trip NarinConfigSchema validation");
  }

  const envText = renderEnvFileContent(validatedConfig, secretsMap);
  const ipcTokenText = `${ipcTokenRaw}\n`;
  const templates = buildDeploymentTemplates(validatedConfig, paths);

  writeFileAtomic(paths.configOut, yamlText, 0o640);
  writeFileAtomic(paths.envOut, envText, 0o600);
  writeFileAtomic(paths.ipcTokenOut, ipcTokenText, 0o600);

  const deployTargets: Array<{ readonly fileName: string; readonly content: string; readonly mode: number }> = [
    { fileName: "narin.service", content: templates.narinService, mode: 0o644 },
    { fileName: "narin-ops.service", content: templates.narinOpsService, mode: 0o644 },
    { fileName: "narin-ops.socket", content: templates.narinOpsSocket, mode: 0o644 },
    { fileName: "narin-ops-allowlist.json", content: templates.narinOpsAllowlistJson, mode: 0o644 },
    { fileName: "narin.tmpfiles.conf", content: templates.tmpfilesConf, mode: 0o644 },
    { fileName: "install-systemd.sh", content: templates.installScript, mode: 0o750 }
  ];

  const deployFiles: string[] = [];
  for (const item of deployTargets) {
    const target = path.join(paths.deployOut, item.fileName);
    writeFileAtomic(target, item.content, item.mode);
    deployFiles.push(target);
  }

  const ownershipNote = renderOwnershipNote(messages, validatedConfig, paths);
  if (parsed.nonInteractive) {
    writeStdout(
      [
        messages.introTitle,
        `${messages.summary.generatedFilesTitle}: ${paths.configOut}, ${paths.envOut}, ${paths.ipcTokenOut}, ${paths.deployOut}`,
        `${messages.summary.tokensTitle}: ${generatedTokenIds.join(", ") || "existing"}`,
        `${messages.summary.ownershipTitle}:\n${ownershipNote}`
      ].join("\n")
    );
  } else {
    prompt.note(
      [
        `${paths.configOut} (0640)`,
        `${paths.envOut} (0600)`,
        `${paths.ipcTokenOut} (0600)`,
        `${paths.deployOut} (systemd + narin-ops)`
      ].join("\n"),
      messages.summary.generatedFilesTitle
    );
    prompt.note(ownershipNote, messages.summary.ownershipTitle);
    prompt.outro(messages.outroSuccess);
  }

  return {
    status: "completed",
    exitCode: 0,
    locale,
    config: validatedConfig,
    paths,
    deployFiles,
    generatedTokenIds
  };
}

/**
 * Ephemeral setup wizard entrypoint compatible with SetupWizardRunner in src/app/cli.ts.
 */
export async function runSetupWizard(argv: readonly string[], deps: SetupWizardDeps = {}): Promise<number> {
  const outcome = await executeSetupWizard(argv, deps);
  return outcome.exitCode;
}
