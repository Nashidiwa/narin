# Blueprint 03b — Runtime Configuration (`NarinConfigSchema` & `narin.yaml`)

> **Provenance:** Split from legacy `Blueprint 03` (§3) into `v1.0.0` baseline ([`./README.md`](./README.md)), amended additively per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/06-channels-scheduler-hardening.md`](../../roadmap/v1.0.0/06-channels-scheduler-hardening.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), [`../../adr/ADR-0022-github-identity-and-bot-account.md`](../../adr/ADR-0022-github-identity-and-bot-account.md), [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md), [`../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md).

---

## 1. Runtime Configuration (`NarinConfigSchema` & `narin.yaml`)

### 1.1 `src/shared/config.ts` (`Zod v4`)

```ts
import { z } from "zod/v4";

const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");
const SERVICE_NAME_PATTERN = new RegExp("^[a-z0-9][a-z0-9_.-]{0,63}$");
const ENV_VAR_NAME_PATTERN = new RegExp("^[A-Z_][A-Z0-9_]{1,63}$");
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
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
  maxLlmTurnsPerTask: z.literal(4).default(4),
  http: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.int().min(1).max(65535).default(8443),
    tls: z.object({
      enabled: z.boolean().default(false),
      certPath: z.string().optional(),
      keyPath: z.string().optional(),
      caPath: z.string().optional()
    })
  }),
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
  }),
  channels: z.object({
    discord: z.object({
      enabled: z.boolean().default(true),
      tokenEnvVar: z.string().regex(ENV_VAR_NAME_PATTERN).default("DISCORD_BOT_TOKEN"),
      allowedUserIds: z.array(z.string().min(1)).default([]),
      allowedGuildIds: z.array(z.string().min(1)).default([])
    }),
    http: z.object({
      enabled: z.boolean().default(true)
    }),
    cli: z.object({
      enabled: z.boolean().default(true)
    })
  }),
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
  }),
  hostOps: z.object({
    transport: z.literal("unix_socket").default("unix_socket"),
    socketPath: z.string().default("/run/narin-ops/ops.sock"),
    allowlistedServices: z.array(z.string().regex(SERVICE_NAME_PATTERN)).default(["narin.service"]),
    managedApps: z.array(z.string().regex(SERVICE_NAME_PATTERN)).default([])
  }),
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
    }).default({
      enabled: false,
      provider: "tavily",
      apiKeyEnvVar: "TAVILY_API_KEY",
      fetchMaxBodyBytes: 1_048_576,
      fetchMaxHtmlBytes: 524_288,
      fetchTimeoutMs: 10_000,
      fetchMaxRedirects: 3
    }),
    github: z.object({
      enabled: z.boolean().default(false),
      app: z.object({
        appId: z.string().min(1).optional(),
        installationId: z.string().min(1).optional(),
        privateKeyPath: z.string().min(1).optional(),
        deniedPermissions: z.array(z.string()).default([...DENIED_GITHUB_PERMISSIONS])
      }).default({
        deniedPermissions: [...DENIED_GITHUB_PERMISSIONS]
      }),
      patFallbackEnvVar: z.string().regex(ENV_VAR_NAME_PATTERN).optional(),
      bot_account: z.object({
        enabled: z.boolean().default(false),
        username: z.string().min(1).optional(),
        pat_env_var: z.string().regex(ENV_VAR_NAME_PATTERN).default("GITHUB_BOT_PAT"),
        require_human_approval: z.literal(true).default(true),
        max_external_prs_per_hour: z.int().min(1).max(10).default(2),
        max_external_prs_per_day: z.int().min(1).max(25).default(5),
        max_diff_bytes: z.int().min(1024).max(65_536).default(65_536)
      }).default({
        enabled: false,
        pat_env_var: "GITHUB_BOT_PAT",
        require_human_approval: true,
        max_external_prs_per_hour: 2,
        max_external_prs_per_day: 5,
        max_diff_bytes: 65_536
      })
    }).default({
      enabled: false,
      app: { deniedPermissions: [...DENIED_GITHUB_PERMISSIONS] },
      bot_account: {
        enabled: false,
        pat_env_var: "GITHUB_BOT_PAT",
        require_human_approval: true,
        max_external_prs_per_hour: 2,
        max_external_prs_per_day: 5,
        max_diff_bytes: 65_536
      }
    }),
    ops_deploy: z.object({
      enabled: z.boolean().default(false),
      releasesRoot: z.string().default("/opt/apps"),
      healthProbeSeconds: z.int().min(5).max(120).default(30),
      autoPromotePatchApps: z.array(z.string().regex(SERVICE_NAME_PATTERN)).default([])
    }).default({
      enabled: false,
      releasesRoot: "/opt/apps",
      healthProbeSeconds: 30,
      autoPromotePatchApps: []
    })
  }).default({
    web: {
      enabled: false,
      provider: "tavily",
      apiKeyEnvVar: "TAVILY_API_KEY",
      fetchMaxBodyBytes: 1_048_576,
      fetchMaxHtmlBytes: 524_288,
      fetchTimeoutMs: 10_000,
      fetchMaxRedirects: 3
    },
    github: {
      enabled: false,
      app: { deniedPermissions: [...DENIED_GITHUB_PERMISSIONS] },
      bot_account: {
        enabled: false,
        pat_env_var: "GITHUB_BOT_PAT",
        require_human_approval: true,
        max_external_prs_per_hour: 2,
        max_external_prs_per_day: 5,
        max_diff_bytes: 65_536
      }
    },
    ops_deploy: {
      enabled: false,
      releasesRoot: "/opt/apps",
      healthProbeSeconds: 30,
      autoPromotePatchApps: []
    }
  }),
  ui: z.object({
    dashboard: z.object({
      enabled: z.boolean().default(false),
      defaultLocale: z.enum(["en", "vi"]).default("en"),
      maxStaticBundleBytes: z.int().min(1024).max(153_600).default(153_600),
      sseHeartbeatMs: z.int().min(5000).max(60_000).default(15_000),
      maxSseClients: z.int().min(1).max(32).default(8)
    }).default({
      enabled: false,
      defaultLocale: "en",
      maxStaticBundleBytes: 153_600,
      sseHeartbeatMs: 15_000,
      maxSseClients: 8
    })
  }).default({
    dashboard: {
      enabled: false,
      defaultLocale: "en",
      maxStaticBundleBytes: 153_600,
      sseHeartbeatMs: 15_000,
      maxSseClients: 8
    }
  }),
  setup: z.object({
    defaultLocale: z.enum(["en", "vi"]).default("en"),
    nonInteractiveAllowed: z.boolean().default(true)
  }).default({
    defaultLocale: "en",
    nonInteractiveAllowed: true
  })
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
    if (tok.scopes.includes("bridge_worker") && tok.scopes.includes("operator_admin")) {
      ctx.addIssue({ code: "custom", path: ["mcp", "tokens"], message: "bridge_worker tokens must not hold operator_admin scope" });
    }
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
    if (appName === "narin.service" || appName === "narin") {
      ctx.addIssue({ code: "custom", path: ["hostOps", "managedApps"], message: "narin.service cannot appear in hostOps.managedApps" });
    }
  }
  for (const appName of cfg.packs.ops_deploy.autoPromotePatchApps) {
    if (appName === "narin.service" || appName === "narin" || !managedSet.has(appName)) {
      ctx.addIssue({ code: "custom", path: ["packs", "ops_deploy", "autoPromotePatchApps"], message: "autoPromotePatchApps must be a subset of hostOps.managedApps (excluding narin)" });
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
  const FORBIDDEN_KEY_PREFIXES = ["sk-", "sk-ant-", "sk-or-", "AIza", "gsk_"] as const;
  for (const [epKey, ep] of Object.entries(cfg.llm.endpoints ?? {})) {
    if (ep.secretRef && FORBIDDEN_KEY_PREFIXES.some((prefix) => ep.secretRef!.startsWith(prefix))) {
      ctx.addIssue({
        code: "custom",
        path: ["llm", "endpoints", epKey, "secretRef"],
        message: "Literal API keys are forbidden in narin.yaml; specify an env variable name in secretRef"
      });
    }
  }
}).meta({ id: "NarinConfig", title: "Narin Runtime Configuration" });

export type NarinConfig = z.infer<typeof NarinConfigSchema>;
```

### 1.2 `narin.yaml` Template

```yaml
stateDir: /var/lib/narin
repoDir: /var/lib/narin/repo
dbPath: /var/lib/narin/state.db
evidenceDir: /var/lib/narin/evidence
evidenceMaxBytes: 2097152
evidenceMaxDiskBytes: 268435456
evidenceTtlDays: 14
minFreeDiskPercent: 10
walWarnBytes: 33554432
localScriptTimeoutMs: 15000
maxConcurrentLocalScripts: 1
reconcileDeadlineMs: 900000
maxEscalations: 1
maxLlmTurnsPerTask: 4
http:
  host: 127.0.0.1
  port: 8443
  tls:
    enabled: false
mcp:
  inbound:
    enabled: true
  sourceUrl: https://git.example.org/org/narin
  appendLogsMaxBytes: 16384
  appendLogsRpm: 30
  tokens:
    - id: workstation-runner
      tokenSha256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
      scopes: [read_only, append_only, bridge_worker]
    - id: operator-cli
      tokenSha256: abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789
      scopes: [read_only, operator_admin]
bridge:
  enabled: true
  pingIntervalMs: 15000
  pongDeadMs: 30000
  deliveredTimeoutMs: 5000
  execStartedTimeoutMs: 15000
  heartbeatStallMs: 180000
  channels:
    discord:
      enabled: true
      tokenEnvVar: DISCORD_BOT_TOKEN
      allowedUserIds: []
      allowedGuildIds: []
    http:
      enabled: true
    cli:
      enabled: true
llm:
  tierHourlyTokenLimits:
    fast: 200000
    medium: 120000
    heavy: 80000
  globalHourlyTokenLimit: 300000
  tiers:
    fast:
      provider: gemini
      model: gemini-2.5-flash
      secretRef: GEMINI_API_KEY
    medium:
      provider: anthropic
      model: claude-sonnet-4-5
      secretRef: ANTHROPIC_API_KEY
    heavy:
      provider: anthropic
      model: claude-opus-4-5
      secretRef: ANTHROPIC_API_KEY
loopBreaker:
  taskMaxWakes: 5
  taskWindowMs: 600000
  fingerprintMaxWakes: 5
  fingerprintWindowMs: 900000
  globalMaxWakesPerMin: 20
hostOps:
  transport: unix_socket
  socketPath: /run/narin-ops/ops.sock
  allowlistedServices:
    - narin.service
  managedApps: []
packs:
  web:
    enabled: false
    provider: tavily
    apiKeyEnvVar: TAVILY_API_KEY
    fetchMaxBodyBytes: 1048576
    fetchMaxHtmlBytes: 524288
    fetchTimeoutMs: 10000
    fetchMaxRedirects: 3
  github:
    enabled: false
    # patFallbackEnvVar: GITHUB_SCOPED_PAT # optional scoped PAT fallback (pat_fallback_env_var)
    app:
      deniedPermissions:
        - "workflows:write"
        - "administration:write"
        - "secrets:write"
        - "organization_administration:write"
    bot_account:
      enabled: false
      pat_env_var: GITHUB_BOT_PAT
      require_human_approval: true
      max_external_prs_per_hour: 2
      max_external_prs_per_day: 5
      max_diff_bytes: 65536
  ops_deploy:
    enabled: false
    releasesRoot: /opt/apps
    healthProbeSeconds: 30
    autoPromotePatchApps: []
ui:
  dashboard:
    enabled: false
    defaultLocale: en
    maxStaticBundleBytes: 153600
    sseHeartbeatMs: 15000
    maxSseClients: 8
setup:
  defaultLocale: en
  nonInteractiveAllowed: true
```
