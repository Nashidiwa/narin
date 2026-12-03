import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "yaml";
import { z } from "zod/v4";
import {
  ConfigError,
  ConflictError,
  OutboxEffectKind,
  SystemClock,
  ValidationError,
  createRedactingLogger,
  createSafeEgressClient,
  isNarinError,
  type BridgeCompletionEvent,
  type BridgeDispatchRequest,
  type BridgeExecStartedEvent,
  type BridgeHeartbeatEvent,
  type BridgePausedSleepEvent,
  type BridgeQueryJobResult,
  type BridgeQuotaEvent,
  type ChannelAdapterRegistry,
  type Clock,
  type DashboardUiPort,
  type DbSession,
  type ExecutionSlotLockPort,
  type HostOpsShimPort,
  type InboundChannelCommand,
  type LlmCompletionRequest,
  type LlmCompletionResult,
  type LlmTransportPort,
  type Logger,
  type NarinConfig,
  type OutboundChannelNotice,
  type PrecedentGovernancePort,
  type SafeEgressClient,
  type ToolExecutionContext,
  type ToolPackPort,
  type WorkerBridgePort,
  parseNarinConfig
} from "../shared/index.ts";
import {
  createCgroupTelemetry,
  createEvidenceStore,
  createStorageRepositories,
  createWalWatchdog,
  openDbSession,
  runMigrations,
  type EvidenceStore,
  type HealthTelemetry,
  type StatfsResult,
  type StorageRepositories,
  type WalWatchdog
} from "../slices/01-runtime-and-storage/index.ts";
import {
  OutboxPayloadSchema,
  createBootRecoveryGate,
  createBudgetBreaker,
  createExecutionSlotLock,
  createLocalChildRunner,
  createLoopBreaker,
  createOutboxDispatcher,
  createShutdownController,
  type BootRecoveryGate,
  type BootRecoveryResult,
  type BudgetBreaker,
  type ChildAllowlist,
  type LocalChildRunner,
  type LoopBreaker,
  type OutboxDispatcher,
  type ShutdownHandler,
  type ShutdownResult
} from "../slices/02-guardrails-and-recovery/index.ts";
import {
  SearchMemoryInputSchema,
  SearchMemoryOutputSchema,
  createConfigSyncService,
  createDocReader,
  createMemorySearch,
  createMemoryStore,
  createPrecedentGovernance,
  type ConfigSyncResult,
  type ConfigSyncService,
  type DocReader,
  type MemorySearch,
  type MemoryStore,
  type ReconcileMemoryResult
} from "../slices/03-governance-and-memory/index.ts";
import {
  EscalateTurnInputSchema,
  createAntigravityDispatchTool,
  createAuditorService,
  createCouncilArbiter,
  createHybridRouter,
  createLlmClient,
  createToolRegistry,
  createTurnRunner,
  type AuditorEvaluatorFn,
  type AuditorService,
  type CouncilArbiter,
  type CouncilSpeakerRoundFn,
  type HybridRouter,
  type LlmClient,
  type RouteIngressResult,
  type RunTurnInput,
  type ToolRegistry,
  type TurnRunner
} from "../slices/04-llm-gateway-and-council/index.ts";
import {
  createBearerTokenVerifier,
  createInboundMcpHandler,
  createOutboundBridge,
  createQuotaPoolService,
  type BridgeAuthVerifier,
  type InboundMcpHandler,
  type OutboundBridge,
  type QuotaPoolService
} from "../slices/05-mcp-hub-and-quota-pool/index.ts";
import {
  createChannelAdapterRegistry,
  createCronScheduler,
  createDiscordAdapter,
  createHttpApiServer,
  createOpsShimClient,
  type CronScheduler,
  type DiscordAdapter,
  type HttpApiServer,
  type HttpHealthCheckResult,
  type OceanicClientFactory,
  type OpsShimTransport,
  type ScheduleJobKind
} from "../slices/06-channels-scheduler-hardening/index.ts";

const DEFAULT_CONFIG_PATH = "/etc/narin/narin.yaml";
const DEFAULT_APP_VERSION = "1.0.0";
const DEFAULT_LOCAL_CHILD_ALLOWLIST: ChildAllowlist = [
  { command: "git", exactArgs: [["status", "--porcelain"]] }
];

const PendingNoticeRowSchema = z.object({
  outbox_id: z.string().min(1),
  task_id: z.string().min(1).nullable(),
  idempotency_key: z.string().min(1),
  effect_kind: z.enum(["discord_notice", "http_callback"]),
  target_channel: z.string().min(1),
  payload_json: z.string()
});

export type OptionalPacksLoaderContext = {
  readonly config: NarinConfig;
  readonly session: DbSession;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly executionSlotLock: ExecutionSlotLockPort;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly hostOps: HostOpsShimPort;
  readonly safeEgressClient: SafeEgressClient;
  readonly evidenceStore: EvidenceStore;
  readonly env: Readonly<Record<string, string | undefined>>;
};

export type DashboardUiLoaderContext = {
  readonly config: NarinConfig;
  readonly session: DbSession;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly walWatchdog: WalWatchdog;
  readonly healthTelemetry: HealthTelemetry;
  readonly outboundBridge: OutboundBridge;
  readonly sourceUrl: string;
  readonly appVersion: string;
  readonly gitCommit: string;
};

export type LoadOptionalPacksFn = (
  context: OptionalPacksLoaderContext
) => Promise<readonly ToolPackPort[]> | readonly ToolPackPort[];

export type LoadDashboardUiFn = (
  context: DashboardUiLoaderContext
) => Promise<DashboardUiPort | undefined> | DashboardUiPort | undefined;

export type ResolveRunTurnInputFn = (
  routed: Extract<RouteIngressResult, { readonly kind: "enqueue_turn" }>,
  command: InboundChannelCommand
) => Partial<Omit<RunTurnInput, "taskId">>;

export type StartNarinDaemonOptions = {
  readonly config?: unknown;
  readonly configPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly appVersion?: string;
  readonly gitCommit?: string;
  readonly licensePath?: string;
  readonly listenSocketPath?: string;
  readonly opsSocketPath?: string;
  readonly opsToken?: string;
  readonly opsTokenFilePath?: string;
  readonly opsTransport?: OpsShimTransport;
  readonly hostOps?: HostOpsShimPort;
  readonly llmTransport?: LlmTransportPort;
  readonly discordToken?: string;
  readonly discordClientFactory?: OceanicClientFactory;
  readonly cgroupEventsPath?: string;
  readonly systemdResultProvider?: () => string;
  readonly statfsFn?: (targetPath: string) => StatfsResult;
  readonly childAllowlist?: ChildAllowlist;
  readonly councilRunSpeakerRound?: CouncilSpeakerRoundFn;
  readonly auditorEvaluate?: AuditorEvaluatorFn;
  readonly httpHealthProbe?: () => Promise<HttpHealthCheckResult>;
  readonly cronExpressions?: Partial<Record<ScheduleJobKind, string>>;
  readonly unrefTimers?: boolean;
  readonly drainGraceMs?: number;
  readonly defaultProjectId?: string;
  readonly defaultAgentId?: string;
  readonly registerSignalHandlers?: boolean;
  readonly resolveRunTurnInput?: ResolveRunTurnInputFn;
  readonly loadOptionalPacks?: LoadOptionalPacksFn;
  readonly loadDashboardUi?: LoadDashboardUiFn;
  readonly onBeforeStartListeners?: (context: {
    readonly config: NarinConfig;
    readonly session: DbSession;
    readonly bootRecovery: BootRecoveryResult;
    readonly configSync: ConfigSyncResult;
    readonly memoryReconcile: ReconcileMemoryResult;
    readonly httpApi: HttpApiServer;
    readonly discordAdapter: DiscordAdapter;
    readonly cronScheduler: CronScheduler;
  }) => Promise<void> | void;
};

export type DaemonReloadResult = {
  readonly configReloaded: boolean;
  readonly configSync: ConfigSyncResult;
  readonly memoryReconcile: ReconcileMemoryResult;
};

export interface NarinDaemon {
  readonly config: NarinConfig;
  readonly session: DbSession;
  readonly walWatchdog: WalWatchdog;
  readonly evidenceStore: EvidenceStore;
  readonly cgroupTelemetry: HealthTelemetry;
  readonly repositories: StorageRepositories;
  readonly executionSlotLock: ExecutionSlotLockPort;
  readonly childRunner: LocalChildRunner;
  readonly loopBreaker: LoopBreaker;
  readonly budgetBreaker: BudgetBreaker;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly bootRecoveryGate: BootRecoveryGate;
  readonly shutdownHandler: ShutdownHandler;
  readonly precedentGovernance: PrecedentGovernancePort;
  readonly configSync: ConfigSyncService;
  readonly memoryStore: MemoryStore;
  readonly memorySearch: MemorySearch;
  readonly docReader: DocReader;
  readonly llmClient: LlmClient;
  readonly toolRegistry: ToolRegistry;
  readonly hybridRouter: HybridRouter;
  readonly councilArbiter: CouncilArbiter;
  readonly auditorService: AuditorService;
  readonly turnRunner: TurnRunner;
  readonly quotaPool: QuotaPoolService;
  readonly inboundMcp: InboundMcpHandler;
  readonly outboundBridge: OutboundBridge;
  readonly workerBridge: WorkerBridgePort;
  readonly hostOps: HostOpsShimPort;
  readonly httpApi: HttpApiServer;
  readonly discordAdapter: DiscordAdapter;
  readonly channelRegistry: ChannelAdapterRegistry;
  readonly cronScheduler: CronScheduler;
  readonly dashboardUi: DashboardUiPort | undefined;
  readonly bootRecovery: BootRecoveryResult;
  readonly initialConfigSync: ConfigSyncResult;
  readonly initialMemoryReconcile: ReconcileMemoryResult;
  handleCommand(command: InboundChannelCommand): Promise<string>;
  drainOutboxNotices(): Promise<number>;
  reload(): Promise<DaemonReloadResult>;
  stop(signalName?: string): Promise<ShutdownResult>;
}

type LateBoundWorkerBridge = {
  readonly port: WorkerBridgePort;
  bind(target: WorkerBridgePort): void;
  isBound(): boolean;
};

function readAndParseConfigFile(configPath: string): NarinConfig {
  const absPath = path.resolve(configPath);
  let rawText: string;
  try {
    rawText = fs.readFileSync(absPath, "utf8");
  } catch (err) {
    throw new ConfigError(
      `Failed to read Narin config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = absPath.endsWith(".json") ? JSON.parse(rawText) : yaml.parse(rawText);
  } catch (err) {
    throw new ConfigError(
      `Failed to parse Narin config "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }

  return parseNarinConfig(parsedRaw ?? {});
}

function resolveInitialConfig(options: StartNarinDaemonOptions, env: Readonly<Record<string, string | undefined>>): NarinConfig {
  if (options.config !== undefined) {
    return parseNarinConfig(options.config);
  }
  const configPath = options.configPath ?? env["NARIN_CONFIG"] ?? DEFAULT_CONFIG_PATH;
  return readAndParseConfigFile(configPath);
}

function createUnavailableLlmTransport(): LlmTransportPort {
  return {
    async completeTurn(_request: LlmCompletionRequest, _signal: AbortSignal): Promise<LlmCompletionResult> {
      throw new ConfigError(
        "LlmTransportPort is not configured; inject llmTransport in startNarinDaemon options or enable a provider adapter",
        { code: "LLM_TRANSPORT_UNAVAILABLE" }
      );
    }
  };
}

function createLateBoundWorkerBridge(): LateBoundWorkerBridge {
  let target: WorkerBridgePort | null = null;

  const requireTarget = (): WorkerBridgePort => {
    if (target === null) {
      throw new ConflictError("WorkerBridgePort has not been bound yet", {
        code: "WORKER_BRIDGE_NOT_BOUND"
      });
    }
    return target;
  };

  const port: WorkerBridgePort = {
    dispatchJob(req: BridgeDispatchRequest): Promise<{ readonly deliveredAtMs: number; readonly workerId: string }> {
      return requireTarget().dispatchJob(req);
    },
    abortJob(jobId: string, execId: string, reason: string): Promise<void> {
      return requireTarget().abortJob(jobId, execId, reason);
    },
    queryJob(idempotencyKey: string, jobId: string): Promise<BridgeQueryJobResult> {
      return requireTarget().queryJob(idempotencyKey, jobId);
    },
    onExecStarted(cb: (event: BridgeExecStartedEvent) => void): () => void {
      return requireTarget().onExecStarted(cb);
    },
    onHeartbeat(cb: (event: BridgeHeartbeatEvent) => void): () => void {
      return requireTarget().onHeartbeat(cb);
    },
    onComplete(cb: (event: BridgeCompletionEvent) => void): () => void {
      return requireTarget().onComplete(cb);
    },
    onQuotaExhausted(cb: (event: BridgeQuotaEvent) => void): () => void {
      return requireTarget().onQuotaExhausted(cb);
    },
    onPausedSleep(cb: (event: BridgePausedSleepEvent) => void): () => void {
      return requireTarget().onPausedSleep(cb);
    },
    onWorkerOffline(cb: (workerId: string, reason: string) => void): () => void {
      const bridge = requireTarget();
      if (!bridge.onWorkerOffline) {
        return () => {};
      }
      return bridge.onWorkerOffline(cb);
    },
    isWorkerConnected(workerId?: string): boolean {
      return target !== null ? target.isWorkerConnected(workerId) : false;
    }
  };

  return {
    port,
    bind(nextTarget: WorkerBridgePort): void {
      target = nextTarget;
    },
    isBound(): boolean {
      return target !== null;
    }
  };
}

function registerCoreBuiltinTools(params: {
  readonly toolRegistry: ToolRegistry;
  readonly session: DbSession;
  readonly memorySearch: MemorySearch;
  readonly repositories: StorageRepositories;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly workerBridge: WorkerBridgePort;
  readonly bridgeEnabled: boolean;
  readonly clock: Clock;
}): void {
  const { toolRegistry, session, memorySearch, repositories, outboxDispatcher, workerBridge, bridgeEnabled, clock } =
    params;

  toolRegistry.registerBuiltin({
    name: "search_memory",
    description: "Search curated /memory FTS5 index",
    inputSchema: SearchMemoryInputSchema,
    outputSchema: SearchMemoryOutputSchema,
    mutating: false,
    allowedWhenTainted: true,
    async execute(_ctx: ToolExecutionContext, input) {
      return memorySearch.search(input);
    }
  });

  toolRegistry.registerBuiltin({
    name: "get_status",
    description: "Read deterministic task or summary status from SQLite",
    inputSchema: z.object({
      task_id: z.string().min(1).max(128).optional()
    }),
    mutating: false,
    allowedWhenTainted: true,
    async execute(_ctx: ToolExecutionContext, input) {
      return session.withReadTx((tx) => {
        if (input.task_id) {
          const task = repositories.tasks.getById(input.task_id, tx);
          return {
            found: task !== undefined,
            task: task ?? null
          };
        }
        const rows = tx.prepare("SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status").all();
        return { counts: rows };
      });
    }
  });

  toolRegistry.registerBuiltin({
    name: "propose_dispatch",
    description: "Propose a remote workstation dispatch plan without mutating external state",
    inputSchema: z.object({
      summary: z.string().min(1).max(1000),
      target_tier: z.enum(["medium", "heavy"]).optional()
    }),
    mutating: false,
    allowedWhenTainted: true,
    async execute(_ctx: ToolExecutionContext, input) {
      return {
        proposed: true,
        summary: input.summary,
        target_tier: input.target_tier ?? "medium"
      };
    }
  });

  toolRegistry.registerBuiltin({
    name: "escalate_turn",
    description: "Escalate turn tier from fast to medium or heavy",
    inputSchema: EscalateTurnInputSchema,
    mutating: false,
    allowedWhenTainted: true,
    async execute(_ctx: ToolExecutionContext, input) {
      return {
        escalate_requested: true,
        target_tier: input.target_tier,
        reason: input.reason
      };
    }
  });

  if (bridgeEnabled) {
    toolRegistry.registerBuiltin(
      createAntigravityDispatchTool({
        session,
        outboxDispatcher,
        workerBridge,
        clock
      })
    );
  }
}

function createSocketHttpHealthProbe(listenSocketPath: string, getPort: () => number): () => Promise<HttpHealthCheckResult> {
  return () =>
    new Promise<HttpHealthCheckResult>((resolve) => {
      const req = http.request(
        {
          socketPath: listenSocketPath,
          method: "GET",
          path: "/health",
          timeout: 5_000,
          headers: {
            Host: `127.0.0.1:${getPort()}`
          }
        },
        (res) => {
          res.resume();
          const code = res.statusCode ?? null;
          resolve({
            ok: code !== null && code >= 200 && code < 300,
            statusCode: code,
            url: `http://127.0.0.1:${getPort()}/health`
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error("Socket HTTP health probe timed out"));
      });
      req.on("error", (err) => {
        resolve({
          ok: false,
          statusCode: null,
          url: `http://127.0.0.1:${getPort()}/health`,
          error: err.message
        });
      });
      req.end();
    });
}

function createTcpHealthProbe(config: NarinConfig, getPort: () => number): () => Promise<HttpHealthCheckResult> {
  return () =>
    new Promise<HttpHealthCheckResult>((resolve) => {
      const host = config.http.host === "0.0.0.0" ? "127.0.0.1" : config.http.host === "::" ? "::1" : config.http.host;
      const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      const scheme = config.http.tls.enabled ? "https" : "http";
      const port = getPort();
      const url = `${scheme}://${formattedHost}:${port}/health`;
      const ca = config.http.tls.enabled && config.http.tls.caPath ? fs.readFileSync(config.http.tls.caPath) : undefined;
      const transport = config.http.tls.enabled ? https : http;

      const req = transport.request(
        {
          hostname: host,
          port,
          method: "GET",
          path: "/health",
          timeout: 5_000,
          ...(ca !== undefined ? { ca } : {}),
          ...(config.http.tls.enabled ? { rejectUnauthorized: true } : {})
        },
        (res) => {
          res.resume();
          const code = res.statusCode ?? null;
          resolve({
            ok: code !== null && code >= 200 && code < 300,
            statusCode: code,
            url
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error("HTTP health probe timed out"));
      });
      req.on("error", (err) => {
        resolve({
          ok: false,
          statusCode: null,
          url,
          error: err.message
        });
      });
      req.end();
    });
}

function resolveDefaultActiveAgentId(configSync: ConfigSyncService): string | undefined {
  const active = configSync.listAgents("active");
  const liaison = active.find((agent) => agent.role === "liaison");
  return liaison?.agent_id ?? active[0]?.agent_id;
}

function resolveDiscordChannelTarget(targetChannel: string): string | undefined {
  if (!targetChannel.startsWith("discord:")) {
    return undefined;
  }
  const rest = targetChannel.slice("discord:".length);
  if (rest.length === 0 || rest === "default") {
    return undefined;
  }
  return rest;
}

function ensureRuntimeDirectories(config: NarinConfig): void {
  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  fs.mkdirSync(config.evidenceDir, { recursive: true });
  fs.mkdirSync(config.repoDir, { recursive: true });
}

/**
 * Boots the full Slice 01-06 Narin daemon with strict Boot Crash Recovery Gate ordering,
 * late-bound WorkerBridgePort, optional Slice 07 loader hooks, SIGHUP reload, and CLEAN_SHUTDOWN.
 */
export async function startNarinDaemon(options: StartNarinDaemonOptions = {}): Promise<NarinDaemon> {
  const env = options.env ?? process.env;
  const clock = options.clock ?? new SystemClock();
  const logger = options.logger ?? createRedactingLogger({ component: "daemon", clock });
  const appVersion = options.appVersion ?? DEFAULT_APP_VERSION;
  const gitCommit = options.gitCommit ?? env["NARIN_BUILD_COMMIT"] ?? "unknown";
  const defaultProjectId = options.defaultProjectId ?? "default";

  const config = resolveInitialConfig(options, env);
  ensureRuntimeDirectories(config);

  // Slice 01: Storage & Telemetry
  const session = openDbSession({ dbPath: config.dbPath, clock, logger });
  try {
    runMigrations(session, clock);

    const walWatchdog = createWalWatchdog({
      session,
      dbPath: config.dbPath,
      walWarnBytes: config.walWarnBytes,
      logger
    });
    const evidenceStore = createEvidenceStore({
      evidenceDir: config.evidenceDir,
      clock,
      ...(options.statfsFn ? { statfsFn: options.statfsFn } : {}),
      logger
    });
    const cgroupTelemetry = createCgroupTelemetry({
      cgroupEventsPath: options.cgroupEventsPath ?? "/sys/fs/cgroup/memory.events",
      stateDir: config.stateDir,
      session,
      clock,
      logger,
      ...(options.systemdResultProvider ? { systemdResultProvider: options.systemdResultProvider } : {})
    });
    const repositories = createStorageRepositories(session);

    // Slice 02: Guardrails, Outbox, Boot Gate & Shutdown
    const executionSlotLock = createExecutionSlotLock();
    const childRunner = createLocalChildRunner({
      allowlist: options.childAllowlist ?? DEFAULT_LOCAL_CHILD_ALLOWLIST,
      evidenceStore,
      slotLock: executionSlotLock,
      clock,
      timeoutMs: config.localScriptTimeoutMs,
      logger
    });
    const loopBreaker = createLoopBreaker({
      session,
      clock,
      limits: {
        taskMax: config.loopBreaker.taskMaxWakes,
        taskMs: config.loopBreaker.taskWindowMs,
        fpMax: config.loopBreaker.fingerprintMaxWakes,
        fpMs: config.loopBreaker.fingerprintWindowMs,
        globalMax: config.loopBreaker.globalMaxWakesPerMin,
        globalMs: 60_000
      },
      logger
    });
    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: config.llm.tierHourlyTokenLimits,
      globalHourlyLimit: config.llm.globalHourlyTokenLimit,
      logger
    });
    const outboxDispatcher = createOutboxDispatcher({ session, clock, logger });
    const bootRecoveryGate = createBootRecoveryGate({
      session,
      cgroupTelemetry,
      outbox: outboxDispatcher,
      stateDir: config.stateDir,
      clock,
      reconcileWindowMs: config.reconcileDeadlineMs,
      logger
    });

    // Slice 03: Governance & Memory
    const principlesPath = path.join(config.repoDir, "principles.md");
    const memoryRoot = path.join(config.repoDir, "memory");
    const precedentGovernance = createPrecedentGovernance({
      principlesPath,
      session,
      clock,
      logger
    });
    const configSync = createConfigSyncService({
      repoRoot: config.repoDir,
      session,
      outbox: outboxDispatcher,
      clock,
      logger
    });
    const memoryStore = createMemoryStore({
      memoryRoot,
      session,
      clock,
      logger
    });
    const memorySearch = createMemorySearch({ session });
    const docReader = createDocReader({ repoRoot: config.repoDir });

    // Slice 06 HostOpsShimPort (constructed early so optional packs can share it)
    const hostOps: HostOpsShimPort =
      options.hostOps ??
      createOpsShimClient({
        socketPath: options.opsSocketPath ?? config.hostOps.socketPath,
        ...(options.opsToken !== undefined ? { token: options.opsToken } : {}),
        ...(options.opsTokenFilePath !== undefined ? { tokenFilePath: options.opsTokenFilePath } : {}),
        ...(options.opsTransport !== undefined ? { transport: options.opsTransport } : {}),
        allowlistedServices: config.hostOps.allowlistedServices,
        managedApps: config.hostOps.managedApps,
        env,
        logger
      });

    // Slice 04: LLM Gateway, ToolRegistry, Router, Council, Auditor, TurnRunner
    // Late-bind WorkerBridgePort (04 <- 05) preserving zero 04 -> 05 import.
    const lateBridge = createLateBoundWorkerBridge();
    const safeEgressClient = createSafeEgressClient();

    const llmClient = createLlmClient({
      transport: options.llmTransport ?? createUnavailableLlmTransport(),
      budgetBreaker,
      clock,
      logger
    });
    const toolRegistry = createToolRegistry({ logger });
    registerCoreBuiltinTools({
      toolRegistry,
      session,
      memorySearch,
      repositories,
      outboxDispatcher,
      workerBridge: lateBridge.port,
      bridgeEnabled: config.bridge.enabled,
      clock
    });

    if (options.loadOptionalPacks) {
      const packs = await options.loadOptionalPacks({
        config,
        session,
        clock,
        logger,
        executionSlotLock,
        outboxDispatcher,
        hostOps,
        safeEgressClient,
        evidenceStore,
        env
      });
      for (const pack of packs) {
        toolRegistry.registerPack(pack);
      }
    } else if (
      config.packs.web.enabled ||
      config.packs.github.enabled ||
      config.packs.ops_deploy.enabled
    ) {
      const slice07 = await import("../slices/07-optional-packs-setup-ui/index.ts");
      if (config.packs.web.enabled) {
        toolRegistry.registerPack(
          slice07.createWebPack({
            config: config.packs.web,
            session,
            clock,
            egressClient: safeEgressClient,
            env,
            logger
          })
        );
      }
      if (config.packs.github.enabled) {
        toolRegistry.registerPack(
          slice07.createGitHubPack({
            config: config.packs.github,
            session,
            clock,
            egressClient: safeEgressClient,
            env,
            logger
          })
        );
      }
      if (config.packs.ops_deploy.enabled) {
        toolRegistry.registerPack(
          slice07.createOpsDeployPack({
            session,
            hostOps,
            evidenceStore,
            autoPromotePatchApps: config.packs.ops_deploy.autoPromotePatchApps,
            healthProbeSeconds: config.packs.ops_deploy.healthProbeSeconds,
            ...(options.defaultAgentId !== undefined ? { defaultAgentId: options.defaultAgentId } : {}),
            clock,
            logger
          })
        );
      }
    }

    const hybridRouter = createHybridRouter({
      session,
      loopBreaker,
      precedents: precedentGovernance,
      clock,
      logger,
      sourceUrl: config.mcp.sourceUrl,
      appVersion
    });
    const councilArbiter = createCouncilArbiter({
      session,
      clock,
      logger,
      precedentGovernance,
      ...(options.councilRunSpeakerRound ? { runSpeakerRound: options.councilRunSpeakerRound } : {})
    });
    const auditorService = createAuditorService({
      session,
      clock,
      logger,
      ...(options.auditorEvaluate ? { evaluate: options.auditorEvaluate } : {})
    });
    const turnRunner = createTurnRunner({
      session,
      llmClient,
      toolRegistry,
      evidenceStore,
      outboxDispatcher,
      workerBridge: lateBridge.port,
      councilArbiter,
      ...(options.councilRunSpeakerRound ? { councilRunSpeakerRound: options.councilRunSpeakerRound } : {}),
      auditorService,
      ...(options.auditorEvaluate ? { auditorEvaluate: options.auditorEvaluate } : {}),
      executionSlotLock,
      clock,
      logger,
      maxLlmTurnsPerTask: config.maxLlmTurnsPerTask,
      ...(config.llm.privacyPolicy?.defaultPrivacyTier
        ? { configuredPrivacyTier: config.llm.privacyPolicy.defaultPrivacyTier }
        : {})
    });

    // Slice 05: MCP Hub, Outbound Bridge & Quota Pool
    const quotaPool = createQuotaPoolService({
      session,
      clock,
      logger,
      maxQuotaRetries: config.maxQuotaRetriesPerTask
    });
    const inboundMcp = createInboundMcpHandler({
      enabled: config.mcp.inbound.enabled,
      sourceUrl: config.mcp.sourceUrl,
      tokens: config.mcp.tokens,
      memorySearch,
      docReader,
      memoryStore,
      appendLogsRpm: config.mcp.appendLogsRpm,
      clock,
      logger,
      httpBind: {
        host: config.http.host,
        tls: config.http.tls
      },
      serverInfo: {
        name: "narin",
        version: appVersion
      }
    });

    const tokenVerifier = createBearerTokenVerifier(config.mcp.tokens);
    const verifyUpgradeToken: BridgeAuthVerifier = (authorizationHeader) => {
      const authResult = tokenVerifier.authenticateHeader(authorizationHeader);
      return authResult.ok ? authResult.token : null;
    };

    const outboundBridge = createOutboundBridge({
      session,
      evidenceStore,
      outboxDispatcher,
      verifyUpgradeToken,
      quotaPool,
      config,
      enabled: config.bridge.enabled,
      reconcileDeadlineMs: config.reconcileDeadlineMs,
      clock,
      logger
    });

    // Bind Slice 05 OutboundBridge to Slice 04 WorkerBridgePort.
    lateBridge.bind(outboundBridge);

    // Optional Slice 07 DashboardUiPort via injected loader hook or conditional dynamic import
    let dashboardUi: DashboardUiPort | undefined;
    if (options.loadDashboardUi) {
      dashboardUi = await options.loadDashboardUi({
        config,
        session,
        clock,
        logger,
        walWatchdog,
        healthTelemetry: cgroupTelemetry,
        outboundBridge,
        sourceUrl: config.mcp.sourceUrl,
        appVersion,
        gitCommit
      });
    } else if (config.ui.dashboard.enabled) {
      const slice07 = await import("../slices/07-optional-packs-setup-ui/index.ts");
      dashboardUi = slice07.createDashboardUi({
        enabled: true,
        config,
        session,
        walWatchdog,
        healthTelemetry: cgroupTelemetry,
        outboundBridge,
        sourceUrl: config.mcp.sourceUrl,
        appVersion,
        gitCommit,
        clock,
        logger
      });
    }

    // Slice 06: Channels, HTTP API, Registry, Scheduler
    const httpApi = createHttpApiServer({
      http: config.http,
      tokens: config.mcp.tokens,
      sourceUrl: config.mcp.sourceUrl,
      session,
      hybridRouter,
      precedents: precedentGovernance,
      inboundMcp,
      outboundBridge,
      walWatchdog,
      healthTelemetry: cgroupTelemetry,
      ...(dashboardUi ? { dashboardUi } : {}),
      ui: config.ui,
      appVersion,
      gitCommit,
      ...(options.licensePath ? { licensePath: options.licensePath } : {}),
      ...(options.listenSocketPath ? { listenSocketPath: options.listenSocketPath } : {}),
      clock,
      logger
    });

    const discordAdapter = createDiscordAdapter({
      config: config.channels.discord,
      ...(options.discordToken !== undefined ? { token: options.discordToken } : {}),
      env,
      sourceUrl: config.mcp.sourceUrl,
      appVersion,
      defaultProjectId,
      session,
      outbox: outboxDispatcher,
      clock,
      logger,
      ...(options.discordClientFactory ? { clientFactory: options.discordClientFactory } : {})
    });

    const channelRegistry = createChannelAdapterRegistry();
    channelRegistry.register(httpApi);
    channelRegistry.register(discordAdapter);

    const resolvedHealthProbe =
      options.httpHealthProbe ??
      (options.listenSocketPath
        ? createSocketHttpHealthProbe(options.listenSocketPath, () => httpApi.getPort())
        : createTcpHealthProbe(config, () => httpApi.getPort()));

    const cronScheduler = createCronScheduler({
      session,
      stateDir: config.stateDir,
      walWatchdog,
      evidenceStore,
      cgroupTelemetry,
      quotaPool,
      outbox: outboxDispatcher,
      hostOps,
      auditorService,
      ...(options.auditorEvaluate ? { auditorEvaluate: options.auditorEvaluate } : {}),
      httpHealthProbe: resolvedHealthProbe,
      minFreeDiskPercent: config.minFreeDiskPercent,
      evidenceTtlMs: config.evidenceTtlDays * 86_400_000,
      evidenceDiskCapBytes: config.evidenceMaxDiskBytes,
      quotaWakeupIntervalMs: config.schedules.quotaWakeupIntervalMs,
      ...(options.cronExpressions ? { cronExpressions: options.cronExpressions } : {}),
      ...(options.statfsFn ? { statfsFn: options.statfsFn } : {}),
      ...(options.unrefTimers !== undefined ? { unrefTimers: options.unrefTimers } : {}),
      onProbeAnomaly: async (report) => {
        const channels: Array<"http" | "discord"> = ["http"];
        if (config.channels.discord.enabled && config.channels.discord.alertChannelId) {
          channels.push("discord");
        }
        try {
          await channelRegistry.broadcastNotice(
            {
              severity: "WARN",
              title: "Health probe anomaly detected",
              body: report.anomalies.join("; "),
              idempotency_key: `probe_anomaly:${report.checkedAtMs}`
            },
            channels
          );
        } catch (err) {
          logger.warn("Failed to broadcast probe anomaly notice", {
            error: err instanceof Error ? err.message : String(err)
          });
        }
      },
      clock,
      logger
    });

    // Wire inbound commands from DiscordAdapter and HttpApiServer -> HybridRouter + TurnRunner
    const handleCommand = async (cmd: InboundChannelCommand): Promise<string> => {
      const projectId = cmd.project_id ?? defaultProjectId;
      const nowMs = cmd.received_at_ms || clock.nowMs();

      if (cmd.command !== "run" || cmd.args.length === 0) {
        const rawText = `/${cmd.command}${cmd.args.length > 0 ? ` ${cmd.args.join(" ")}` : ""}`;
        const routed = hybridRouter.routeIngress({
          rawText,
          projectId,
          sourceChannel: cmd.channel,
          senderId: cmd.sender_id,
          nowMs
        });
        if (routed.kind === "deterministic_cmd") {
          return routed.summary;
        }
        return `Command /${cmd.command} routed with unexpected state "${routed.kind}"`;
      }

      const promptText = cmd.args.join(" ");
      const resolvedAgentId = options.defaultAgentId ?? resolveDefaultActiveAgentId(configSync);
      const routed = hybridRouter.routeIngress({
        rawText: promptText,
        projectId,
        ...(resolvedAgentId !== undefined ? { agentId: resolvedAgentId } : {}),
        sourceChannel: cmd.channel,
        senderId: cmd.sender_id,
        nowMs
      });

      switch (routed.kind) {
        case "deterministic_cmd":
          return routed.summary;
        case "gatekeeper_confirm":
          return routed.prompt;
        case "project_inactive":
          return routed.reason;
        case "agent_blocked":
          return `Agent blocked: ${routed.reason}${routed.agentId ? ` (${routed.agentId})` : ""}`;
        case "loop_blocked":
          return `Loop breaker blocked (${routed.trippedScope}) for project "${routed.projectId}"`;
        case "enqueue_turn": {
          const overrideInput = options.resolveRunTurnInput ? options.resolveRunTurnInput(routed, cmd) : {};
          const turnResult = await turnRunner.runTurn({
            taskId: routed.task.task_id,
            ...(routed.agentId !== null ? { agentId: routed.agentId } : {}),
            tier: routed.requestedTier,
            userPrompt: promptText,
            sourceChannel: cmd.channel,
            userIntentProvenance: {
              channel: cmd.channel,
              senderId: cmd.sender_id,
              receivedAtMs: cmd.received_at_ms
            },
            ...overrideInput
          });
          const detail = turnResult.llmResult?.raw_text || turnResult.reason || "";
          return detail.length > 0
            ? `Task ${turnResult.taskId} [${turnResult.status}]: ${detail}`
            : `Task ${turnResult.taskId} [${turnResult.status}]`;
        }
      }
    };

    httpApi.onCommand(handleCommand);
    discordAdapter.onCommand(handleCommand);

    // Wire OutboxDispatcher PENDING notice draining -> ChannelAdapterRegistry
    const drainOutboxNotices = async (): Promise<number> => {
      const pendingRows = session.withReadTx((tx) =>
        tx
          .prepare(
            `SELECT outbox_id, task_id, idempotency_key, effect_kind, target_channel, payload_json
             FROM outbox_effects
             WHERE status = 'PENDING'
               AND external_ack_at IS NULL
               AND effect_kind IN ('discord_notice', 'http_callback')
             ORDER BY created_at ASC
             LIMIT 50`
          )
          .all()
      );

      let deliveredCount = 0;
      for (const rawRow of pendingRows) {
        const parsedRow = PendingNoticeRowSchema.safeParse(rawRow);
        if (!parsedRow.success) {
          continue;
        }
        const row = parsedRow.data;

        let parsedPayloadJson: unknown = {};
        try {
          parsedPayloadJson = JSON.parse(row.payload_json);
        } catch {
          parsedPayloadJson = {};
        }
        const payloadCheck = OutboxPayloadSchema.safeParse(parsedPayloadJson);
        const payload = payloadCheck.success ? payloadCheck.data : {};

        const notice: OutboundChannelNotice = {
          severity: payload.severity ?? "INFO",
          title: payload.title ?? "Narin Notice",
          body: payload.body ?? "",
          ...(row.task_id !== null ? { task_id: row.task_id } : {}),
          ...(payload.evidence_path ? { evidence_path: payload.evidence_path } : {}),
          idempotency_key: row.idempotency_key,
          ...(resolveDiscordChannelTarget(row.target_channel)
            ? { channel_id: resolveDiscordChannelTarget(row.target_channel) }
            : {})
        };

        if (row.effect_kind === "discord_notice") {
          if (!discordAdapter.enabled) {
            continue;
          }
          const targetChannel = notice.channel_id ?? config.channels.discord.alertChannelId;
          if (!targetChannel) {
            continue;
          }
          await discordAdapter.sendNotice(notice);
          deliveredCount += 1;
        } else {
          const claimed = outboxDispatcher.claimPendingOutbox(
            row.outbox_id,
            OutboxEffectKind.HTTP_CALLBACK,
            undefined,
            clock.nowMs()
          );
          if (!claimed) {
            continue;
          }
          const res = await httpApi.sendNotice(notice);
          outboxDispatcher.recordAck({
            idempotencyKey: row.idempotency_key,
            remoteRef: res.remoteRef,
            nowMs: clock.nowMs()
          });
          deliveredCount += 1;
        }
      }
      return deliveredCount;
    };

    // Synchronous Pre-Trigger Boot Crash Recovery Gate BEFORE starting listeners or scheduler
    const bootRecovery = bootRecoveryGate.run();
    const initialConfigSync = configSync.sync();
    const initialMemoryReconcile = await memoryStore.reconcileStartupMicroBatches();

    const reload = async (): Promise<DaemonReloadResult> => {
      let configReloaded = false;
      const cfgPath = options.configPath ?? env["NARIN_CONFIG"];
      if (cfgPath) {
        try {
          readAndParseConfigFile(cfgPath);
          configReloaded = true;
        } catch (err) {
          logger.error("SIGHUP config reload rejected; retaining active runtime configuration", {
            configPath: cfgPath,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
      const nextSync = configSync.sync();
      const nextMemory = await memoryStore.reconcileStartupMicroBatches();
      logger.info("Daemon reload completed", {
        configReloaded,
        syncedAgents: nextSync.syncedAgents.length,
        memoryIndexed: nextMemory.indexed
      });
      return {
        configReloaded,
        configSync: nextSync,
        memoryReconcile: nextMemory
      };
    };

    const onSighup = (): void => {
      void reload().catch((err) => {
        logger.error("SIGHUP reload handler failed", {
          error: err instanceof Error ? err.message : String(err)
        });
      });
    };

    let sighupRegistered = false;
    const unregisterSighup = (): void => {
      if (sighupRegistered) {
        sighupRegistered = false;
        process.off("SIGHUP", onSighup);
      }
    };

    const shutdownHandler = createShutdownController({
      session,
      childRunner,
      walWatchdog,
      stateDir: config.stateDir,
      clock,
      ...(options.drainGraceMs !== undefined ? { drainGraceMs: options.drainGraceMs } : {}),
      logger,
      onBeforeDrain: async () => {
        unregisterSighup();
        cronScheduler.stop();
        await outboundBridge.close();
        await inboundMcp.close();
        await channelRegistry.stopAll();
        await toolRegistry.dispose();
      }
    });

    if (options.onBeforeStartListeners) {
      await options.onBeforeStartListeners({
        config,
        session,
        bootRecovery,
        configSync: initialConfigSync,
        memoryReconcile: initialMemoryReconcile,
        httpApi,
        discordAdapter,
        cronScheduler
      });
    }

    // Start listeners and scheduler strictly AFTER Boot Recovery Gate completes.
    await channelRegistry.startAll();
    cronScheduler.start();

    if (options.registerSignalHandlers !== false) {
      shutdownHandler.registerSignalHandlers();
      if (!sighupRegistered) {
        sighupRegistered = true;
        process.on("SIGHUP", onSighup);
      }
    }

    const stop = async (signalName?: string): Promise<ShutdownResult> => {
      unregisterSighup();
      shutdownHandler.unregisterSignalHandlers();
      return shutdownHandler.shutdown(signalName);
    };

    logger.info("Narin daemon started", {
      httpAddress: httpApi.getAddress(),
      discordEnabled: discordAdapter.enabled,
      bridgeEnabled: outboundBridge.enabled,
      inboundMcpEnabled: config.mcp.inbound.enabled,
      recoveredOnBoot: bootRecovery.recoveredCount
    });

    return {
      config,
      session,
      walWatchdog,
      evidenceStore,
      cgroupTelemetry,
      repositories,
      executionSlotLock,
      childRunner,
      loopBreaker,
      budgetBreaker,
      outboxDispatcher,
      bootRecoveryGate,
      shutdownHandler,
      precedentGovernance,
      configSync,
      memoryStore,
      memorySearch,
      docReader,
      llmClient,
      toolRegistry,
      hybridRouter,
      councilArbiter,
      auditorService,
      turnRunner,
      quotaPool,
      inboundMcp,
      outboundBridge,
      workerBridge: lateBridge.port,
      hostOps,
      httpApi,
      discordAdapter,
      channelRegistry,
      cronScheduler,
      dashboardUi,
      bootRecovery,
      initialConfigSync,
      initialMemoryReconcile,
      handleCommand,
      drainOutboxNotices,
      reload,
      stop
    };
  } catch (err) {
    try {
      session.close();
    } catch {
      // Preserve primary startup error.
    }
    throw err;
  }
}

function parseDaemonCliArgs(argv: readonly string[]): { readonly configPath?: string } {
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new ValidationError("Missing value for --config");
      }
      configPath = next;
      i += 1;
    }
  }
  return configPath !== undefined ? { configPath } : {};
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
  const parsedArgs = parseDaemonCliArgs(process.argv.slice(2));
  void startNarinDaemon({
    ...(parsedArgs.configPath !== undefined ? { configPath: parsedArgs.configPath } : {})
  }).catch((err) => {
    const msg = isNarinError(err) ? `[${err.code}] ${err.message}` : err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exitCode = 1;
  });
}
