import { z } from "zod/v4";
import { ConfigError } from "./errors.ts";

const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");
const SERVICE_NAME_PATTERN = new RegExp("^[a-z0-9][a-z0-9_.-]{0,63}$");
const ENV_VAR_NAME_PATTERN = new RegExp("^[A-Z_][A-Z0-9_]{1,63}$");
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
export const DEFAULT_SOURCE_URL = "https://github.com/Nashidiwa/narin";
const SELF_UNIT_NAMES = new Set(["narin", "narin.service", "narin-ops", "narin-ops.service", "narin-ops.socket"]);

export function isSelfProtectedUnitName(raw: string): boolean {
  const bare = raw.trim().toLowerCase().replace(/\.(?:service|socket|timer|target|slice|path)$/, "");
  return (
    SELF_UNIT_NAMES.has(bare) ||
    bare === "narin" ||
    bare.startsWith("narin-") ||
    bare.startsWith("narin.") ||
    bare.startsWith("narin_") ||
    bare.startsWith("narin@")
  );
}
const DENIED_GITHUB_PERMISSIONS = [
  "workflows:write",
  "administration:write",
  "secrets:write",
  "organization_administration:write"
] as const;

export const McpTokenConfigSchema = z.object({
  id: z.string().min(1).max(64),
  tokenSha256: z.string().regex(SHA256_HEX_PATTERN),
  scopes: z.array(z.enum(["read_only", "append_only", "operator_admin", "bridge_worker"])).min(1)
});

export const LlmTierBindingSchema = z.object({
  provider: z.enum(["anthropic", "openai", "gemini", "openai_compat", "openrouter"]),
  model: z.string().min(1),
  baseUrl: z.url({ protocol: /^https?$/ }).optional(),
  secretRef: z.string().regex(ENV_VAR_NAME_PATTERN)
});

export const NarinConfigSchema = z.object({
  stateDir: z.string().default("/var/lib/narin"),
  repoDir: z.string().default("/var/lib/narin/repo"),
  dbPath: z.string().default("/var/lib/narin/state.db"),
  evidenceDir: z.string().default("/var/lib/narin/evidence"),
  evidenceMaxBytes: z.int().min(4096).default(2_097_152),
  evidenceMaxDiskBytes: z.int().min(2_097_152).default(268_435_456),
  evidenceTtlDays: z.int().min(1).default(14),
  minFreeDiskPercent: z.int().min(1).max(50).default(10),
  walWarnBytes: z.int().min(1_048_576).default(33_554_432),
  localScriptTimeoutMs: z.int().min(1000).default(15_000),
  maxConcurrentLocalScripts: z.literal(1).default(1),
  reconcileDeadlineMs: z.int().min(60_000).default(900_000),
  maxEscalations: z.literal(1).default(1),
  maxLlmTurnsPerTask: z.int().min(4).max(32).default(8),
  maxQuotaRetriesPerTask: z.int().min(1).max(20).default(5),
  http: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.int().min(1).max(65535).default(8443),
    tls: z.object({
      enabled: z.boolean().default(false),
      certPath: z.string().optional(),
      keyPath: z.string().optional(),
      caPath: z.string().optional(),
      requireClientCert: z.boolean().default(false)
    }).prefault({})
  }).prefault({}),
  mcp: z.object({
    inbound: z.object({
      enabled: z.boolean().default(true)
    }).default({ enabled: true }),
    sourceUrl: z.url({ protocol: /^https?$/ }),
    appendLogsMaxBytes: z.literal(16_384).default(16_384),
    appendLogsRpm: z.int().min(1).max(60).default(30),
    tokens: z.array(McpTokenConfigSchema).default([])
  }),
  bridge: z.object({
    enabled: z.boolean().default(true),
    pingIntervalMs: z.int().min(1000).default(15_000),
    pongDeadMs: z.int().min(2000).default(30_000),
    deliveredTimeoutMs: z.int().min(1000).default(5_000),
    execStartedTimeoutMs: z.int().min(1000).default(15_000),
    heartbeatStallMs: z.int().min(5000).default(180_000)
  }).prefault({}),
  channels: z.object({
    discord: z.object({
      enabled: z.boolean().default(true),
      tokenEnvVar: z.string().regex(ENV_VAR_NAME_PATTERN).default("DISCORD_BOT_TOKEN"),
      alertChannelId: z.string().min(1).optional(),
      allowedUserIds: z.array(z.string().min(1)).default([]),
      allowedGuildIds: z.array(z.string().min(1)).default([])
    }).prefault({}),
    http: z.object({
      enabled: z.boolean().default(true)
    }).prefault({}),
    cli: z.object({
      enabled: z.boolean().default(true),
      tokenEnvVar: z.string().regex(ENV_VAR_NAME_PATTERN).default("NARIN_CLI_TOKEN"),
      tokenFilePath: z.string().min(1).optional()
    }).prefault({})
  }).prefault({}),
  llm: z.object({
    tierHourlyTokenLimits: z.object({
      fast: z.int().min(1000),
      medium: z.int().min(1000),
      heavy: z.int().min(1000)
    }),
    globalHourlyTokenLimit: z.int().min(1000),
    tiers: z.object({
      fast: LlmTierBindingSchema,
      medium: LlmTierBindingSchema,
      heavy: LlmTierBindingSchema
    }),
    defaultEndpoint: z.string().min(1).optional(),
    privacyPolicy: z.object({
      allowFreeTier: z.boolean().default(false),
      defaultPrivacyTier: z.enum(["zdr_strict", "standard", "public_ok"]).default("zdr_strict")
    }).optional(),
    endpoints: z.record(z.string().min(1), z.object({
      provider: z.string().min(1),
      model: z.string().min(1).optional(),
      baseUrl: z.url({ protocol: /^https?$/ }).optional(),
      secretRef: z.string().regex(ENV_VAR_NAME_PATTERN).optional(),
      privacyTier: z.enum(["zdr_strict", "standard", "public_ok"]).default("zdr_strict"),
      supportsZdr: z.boolean().default(false)
    })).optional()
  }),
  loopBreaker: z.object({
    taskMaxWakes: z.int().min(1).default(5),
    taskWindowMs: z.int().min(1000).default(600_000),
    fingerprintMaxWakes: z.int().min(1).default(5),
    fingerprintWindowMs: z.int().min(1000).default(900_000),
    globalMaxWakesPerMin: z.int().min(1).default(20)
  }).prefault({}),
  schedules: z.object({
    timezone: z.literal("UTC").default("UTC"),
    quotaWakeupIntervalMs: z.int().min(1000).default(30_000)
  }).prefault({}),
  hostOps: z.object({
    transport: z.literal("unix_socket").default("unix_socket"),
    socketPath: z
      .string()
      .min(1)
      .regex(/^[^\r\n\0\s]+$/, "hostOps.socketPath must not contain whitespace or control characters")
      .default("/run/narin-ops/ops.sock"),
    allowlistedServices: z.array(z.string().regex(SERVICE_NAME_PATTERN)).default(["narin.service"]),
    managedApps: z.array(z.string().regex(SERVICE_NAME_PATTERN)).default([])
  }).prefault({}),
  packs: z.object({
    web: z.object({
      enabled: z.boolean().default(false),
      provider: z.enum(["tavily", "exa", "brave", "remote_searxng"]).default("tavily"),
      apiKeyEnvVar: z.string().regex(ENV_VAR_NAME_PATTERN).default("TAVILY_API_KEY"),
      remoteSearxngUrl: z.url({ protocol: /^https$/ }).optional(),
      fetchMaxBodyBytes: z.int().min(4096).max(1_048_576).default(1_048_576),
      fetchMaxHtmlBytes: z.int().min(4096).max(524_288).default(524_288),
      fetchTimeoutMs: z.int().min(1000).max(30_000).default(10_000),
      fetchMaxRedirects: z.int().min(0).max(3).default(3)
    }).prefault({}),
    github: z.object({
      enabled: z.boolean().default(false),
      app: z.object({
        appId: z.string().min(1).optional(),
        installationId: z.string().min(1).optional(),
        privateKeyPath: z.string().min(1).optional(),
        deniedPermissions: z.array(z.string()).default(() => [...DENIED_GITHUB_PERMISSIONS])
      }).prefault({}),
      patFallbackEnvVar: z.string().regex(ENV_VAR_NAME_PATTERN).optional(),
      bot_account: z.object({
        enabled: z.boolean().default(false),
        username: z.string().min(1).optional(),
        pat_env_var: z.string().regex(ENV_VAR_NAME_PATTERN).default("GITHUB_BOT_PAT"),
        require_human_approval: z.literal(true).default(true),
        max_external_prs_per_hour: z.int().min(1).max(10).default(2),
        max_external_prs_per_day: z.int().min(1).max(25).default(5),
        max_diff_bytes: z.int().min(1024).max(65_536).default(65_536)
      }).prefault({})
    }).prefault({}),
    ops_deploy: z.object({
      enabled: z.boolean().default(false),
      releasesRoot: z.string().default("/opt/apps"),
      healthProbeSeconds: z.int().min(5).max(120).default(30),
      autoPromotePatchApps: z.array(z.string().regex(SERVICE_NAME_PATTERN)).default([])
    }).prefault({})
  }).prefault({}),
  ui: z.object({
    dashboard: z.object({
      enabled: z.boolean().default(false),
      defaultLocale: z.enum(["en", "vi"]).default("en"),
      maxStaticBundleBytes: z.int().min(1024).max(153_600).default(153_600),
      sseHeartbeatMs: z.int().min(5000).max(60_000).default(15_000),
      maxSseClients: z.int().min(1).max(32).default(8),
      allowedHostHeaders: z.array(z.string().min(1)).default([]),
      allowedTailscalePeerIps: z.array(z.string().min(1)).default([])
    }).prefault({})
  }).prefault({}),
  setup: z.object({
    defaultLocale: z.enum(["en", "vi"]).default("en"),
    nonInteractiveAllowed: z.boolean().default(true)
  }).prefault({})
}).superRefine((cfg, ctx) => {
  if (!cfg.http.tls.enabled && !LOOPBACK_HOSTS.has(cfg.http.host)) {
    ctx.addIssue({
      code: "custom",
      path: ["http", "host"],
      message: "Plain HTTP binding outside loopback (127.0.0.1, ::1, localhost) is forbidden; enable TLS"
    });
  }
  if (cfg.http.tls.enabled && (!cfg.http.tls.certPath || !cfg.http.tls.keyPath)) {
    ctx.addIssue({
      code: "custom",
      path: ["http", "tls"],
      message: "http.tls.enabled requires both certPath and keyPath"
    });
  }
  if (cfg.http.tls.enabled && cfg.http.tls.requireClientCert && !cfg.http.tls.caPath) {
    ctx.addIssue({
      code: "custom",
      path: ["http", "tls", "caPath"],
      message: "http.tls.requireClientCert requires http.tls.caPath"
    });
  }
  if ((cfg.mcp.inbound.enabled || cfg.bridge.enabled || cfg.channels.http.enabled) && cfg.mcp.tokens.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["mcp", "tokens"],
      message: "At least one scoped Bearer token is required when inbound HTTP, MCP, or bridge is enabled"
    });
  }
  const seenTokenIds = new Set<string>();
  for (const tok of cfg.mcp.tokens) {
    if (seenTokenIds.has(tok.id)) {
      ctx.addIssue({ code: "custom", path: ["mcp", "tokens"], message: `Duplicate token id "${tok.id}"` });
    }
    seenTokenIds.add(tok.id);
    if ((tok.scopes.includes("bridge_worker") || tok.scopes.includes("append_only")) && tok.scopes.includes("operator_admin")) {
      ctx.addIssue({ code: "custom", path: ["mcp", "tokens"], message: "bridge_worker and append_only tokens must not hold operator_admin scope" });
    }
  }
  if (cfg.channels.discord.enabled && cfg.channels.discord.allowedUserIds.length === 0) {
    ctx.addIssue({ code: "custom", path: ["channels", "discord", "allowedUserIds"], message: "allowedUserIds must contain at least one Discord user ID when discord is enabled" });
  }
  if (cfg.channels.cli.enabled && !cfg.channels.http.enabled) {
    ctx.addIssue({ code: "custom", path: ["channels", "cli", "enabled"], message: "channels.http.enabled must be true when channels.cli.enabled is true" });
  }
  if (cfg.bridge.pongDeadMs <= cfg.bridge.pingIntervalMs) {
    ctx.addIssue({ code: "custom", path: ["bridge", "pongDeadMs"], message: "pongDeadMs must exceed pingIntervalMs" });
  }
  if (cfg.packs.web.fetchMaxHtmlBytes > cfg.packs.web.fetchMaxBodyBytes) {
    ctx.addIssue({ code: "custom", path: ["packs", "web", "fetchMaxHtmlBytes"], message: "fetchMaxHtmlBytes must not exceed fetchMaxBodyBytes" });
  }
  if (cfg.packs.github.bot_account.max_external_prs_per_hour > cfg.packs.github.bot_account.max_external_prs_per_day) {
    ctx.addIssue({ code: "custom", path: ["packs", "github", "bot_account"], message: "hourly PR limit must not exceed daily limit" });
  }
  const managedSet = new Set(cfg.hostOps.managedApps);
  for (const appName of cfg.hostOps.managedApps) {
    if (isSelfProtectedUnitName(appName)) {
      ctx.addIssue({ code: "custom", path: ["hostOps", "managedApps"], message: "narin/narin-ops units cannot appear in hostOps.managedApps" });
    }
    if (appName.trim().toLowerCase().endsWith(".service")) {
      ctx.addIssue({
        code: "custom",
        path: ["hostOps", "managedApps"],
        message: "hostOps.managedApps entries must be bare app IDs without .service suffix"
      });
    }
  }
  for (const appName of cfg.packs.ops_deploy.autoPromotePatchApps) {
    if (isSelfProtectedUnitName(appName) || !managedSet.has(appName)) {
      ctx.addIssue({ code: "custom", path: ["packs", "ops_deploy", "autoPromotePatchApps"], message: "autoPromotePatchApps must be a subset of hostOps.managedApps (excluding narin/narin-ops)" });
    }
  }
  for (const denied of DENIED_GITHUB_PERMISSIONS) {
    if (!cfg.packs.github.app.deniedPermissions.includes(denied)) {
      ctx.addIssue({ code: "custom", path: ["packs", "github", "app", "deniedPermissions"], message: `Hard-denied GitHub scope "${denied}" cannot be removed` });
    }
  }
  if (cfg.packs.web.enabled && cfg.packs.web.provider === "remote_searxng") {
    if (!cfg.packs.web.remoteSearxngUrl || !cfg.packs.web.remoteSearxngUrl.startsWith("https://")) {
      ctx.addIssue({
        code: "custom",
        path: ["packs", "web", "remoteSearxngUrl"],
        message: "remoteSearxngUrl must be configured with https:// when provider is remote_searxng"
      });
    }
  }
  // When bot_account.enabled is true without App/PAT creds, owned-repo GitHub tools remain disabled.
  if (cfg.packs.github.enabled && !cfg.packs.github.bot_account.enabled) {
    const hasAppCreds = Boolean(
      cfg.packs.github.app.appId &&
      cfg.packs.github.app.installationId &&
      cfg.packs.github.app.privateKeyPath
    );
    const hasPatFallback = Boolean(cfg.packs.github.patFallbackEnvVar);
    if (!hasAppCreds && !hasPatFallback) {
      ctx.addIssue({
        code: "custom",
        path: ["packs", "github"],
        message: "packs.github requires either Dedicated GitHub App credentials (appId, installationId, privateKeyPath) or patFallbackEnvVar"
      });
    }
  }
  if (cfg.packs.github.bot_account.enabled) {
    if (!cfg.packs.github.enabled) {
      ctx.addIssue({
        code: "custom",
        path: ["packs", "github", "bot_account", "enabled"],
        message: "packs.github.enabled must be true before enabling bot_account"
      });
    }
    if (!cfg.packs.github.bot_account.username) {
      ctx.addIssue({
        code: "custom",
        path: ["packs", "github", "bot_account", "username"],
        message: "bot_account.username is required when bot_account.enabled is true"
      });
    }
  }
  if (cfg.llm.defaultEndpoint && !cfg.llm.endpoints?.[cfg.llm.defaultEndpoint]) {
    ctx.addIssue({ code: "custom", path: ["llm", "defaultEndpoint"], message: "defaultEndpoint must reference a key in llm.endpoints" });
  }
  for (const tierName of ["fast", "medium", "heavy"] as const) {
    const tierCfg = cfg.llm.tiers[tierName];
    if (tierCfg.secretRef.startsWith("AKIA")) {
      ctx.addIssue({
        code: "custom",
        path: ["llm", "tiers", tierName, "secretRef"],
        message: "Literal API/AWS keys are forbidden in narin.yaml; specify an env variable name in secretRef"
      });
    }
  }
  for (const [epKey, ep] of Object.entries(cfg.llm.endpoints ?? {})) {
    if (ep.secretRef && ep.secretRef.startsWith("AKIA")) {
      ctx.addIssue({
        code: "custom",
        path: ["llm", "endpoints", epKey, "secretRef"],
        message: "Literal API/AWS keys are forbidden in narin.yaml; specify an env variable name in secretRef"
      });
    }
  }
}).meta({ id: "NarinConfig", title: "Narin Runtime Configuration" });

export type NarinConfig = z.infer<typeof NarinConfigSchema>;

/**
 * Validates raw configuration input using Zod v4 safeParse and throws ConfigError on failure.
 */
export function parseNarinConfig(raw: unknown): NarinConfig {
  const result = NarinConfigSchema.safeParse(raw);
  if (!result.success) {
    const summary = result.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid Narin configuration: ${summary}`, {
      details: { issues: result.error.issues }
    });
  }
  return result.data;
}
