import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "yaml";
import { z } from "zod/v4";
import {
  AgentTier,
  ConfigError,
  ConflictError,
  OutboxEffectKind,
  SecurityError,
  SystemClock,
  TaskKind,
  TaskStatus,
  ValidationError,
  createRedactingLogger,
  createSafeEgressClient,
  isNarinError,
  redactSecrets,
  type BridgeCompletionEvent,
  type BridgeDispatchRequest,
  type BridgeExecStartedEvent,
  type BridgeHeartbeatEvent,
  type BridgePausedSleepEvent,
  type BridgeQueryJobResult,
  type BridgeQuotaEvent,
  type ChannelAdapterRegistry,
  type Clock,
  type DashboardTelemetryEvent,
  type DashboardUiPort,
  type DbSession,
  type ExecutionSlotLockPort,
  type HostOpsShimPort,
  type InboundChannelCommand,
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
  AuditorVerdictSchema,
  CouncilRoundSchema,
  EscalateTurnInputSchema,
  createAntigravityDispatchTool,
  createAuditorService,
  createCouncilArbiter,
  createHttpLlmTransport,
  createHybridRouter,
  createLlmClient,
  createToolRegistry,
  createTurnRunner,
  wrapUntrustedExternalContent,
  type AuditorEvaluatorFn,
  type AuditorService,
  type CouncilArbiter,
  type CouncilSpeakerRoundFn,
  type HybridRouter,
  type LlmClient,
  type RouteIngressResult,
  type RunTurnInput,
  type RunTurnResult,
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

const PendingApprovedActionRowSchema = z.object({
  outbox_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  effect_kind: z.enum(["github_external_pr", "narin_ops_action"]),
  payload_json: z.string(),
  status: z.string(),
  external_ack_at: z.number().int().nullable()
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
  readonly configValidated: boolean;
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
  drainQueuedTasks(targetTaskId?: string): Promise<number>;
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
    async execute(ctx: ToolExecutionContext, input) {
      const res = memorySearch.search(input);
      if (!res.results.some((hit) => hit.tainted)) {
        return res;
      }
      const latchedAtMs = clock.nowMs();
      if (ctx.taskId.trim().length > 0) {
        session.withWriteTx((wtx) => {
          wtx
            .prepare("UPDATE tasks SET tainted_context = 1, updated_at = ? WHERE task_id = ? AND tainted_context = 0")
            .run(latchedAtMs, ctx.taskId);
        });
      }
      return {
        ...res,
        results: res.results.map((hit) =>
          hit.tainted
            ? {
                ...hit,
                title: wrapUntrustedExternalContent(`memory:${hit.path}`, hit.title),
                snippet: wrapUntrustedExternalContent(`memory:${hit.path}`, hit.snippet)
              }
            : hit
        )
      };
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

export function createTcpHttpHealthProbe(
  config: NarinConfig,
  getPort: () => number,
  requestImpl?: (options: http.RequestOptions, cb: (res: http.IncomingMessage) => void) => http.ClientRequest
): () => Promise<HttpHealthCheckResult> {
  return () =>
    new Promise<HttpHealthCheckResult>((resolve) => {
      const host = config.http.host === "0.0.0.0" ? "127.0.0.1" : config.http.host === "::" ? "::1" : config.http.host;
      const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
      const scheme = config.http.tls.enabled ? "https" : "http";
      const port = getPort();
      const url = `${scheme}://${formattedHost}:${port}/health`;
      if (port <= 0) {
        resolve({
          ok: false,
          statusCode: null,
          url,
          error: "HTTP server port is not bound"
        });
        return;
      }

      const requestFn = requestImpl ?? (config.http.tls.enabled ? https.request : http.request);
      let ca: Buffer | undefined;
      if (config.http.tls.enabled && config.http.tls.caPath) {
        try {
          ca = fs.readFileSync(config.http.tls.caPath);
        } catch (err) {
          resolve({
            ok: false,
            statusCode: null,
            url,
            error: `Failed to load TLS CA for health probe: ${err instanceof Error ? err.message : String(err)}`
          });
          return;
        }
      }

      const req = requestFn(
        {
          host,
          port,
          method: "GET",
          path: "/health",
          timeout: 5_000,
          headers: {
            Host: `${formattedHost}:${port}`
          },
          ...(ca !== undefined ? { ca } : {})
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
        req.destroy(new Error("TCP HTTP health probe timed out"));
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
  if (rest.length === 0 || rest === "default" || rest === "alerts" || rest === "ops") {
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

export function resolveLinuxCgroupEventsPath(
  options: {
    readonly platform?: NodeJS.Platform;
    readonly readProcCgroup?: () => string;
    readonly cgroupRoot?: string;
  } = {}
): string {
  const cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
  const fallbackPath = path.posix.join(cgroupRoot, "memory.events");
  if ((options.platform ?? process.platform) !== "linux") {
    return fallbackPath;
  }
  let procCgroup = "";
  try {
    procCgroup = options.readProcCgroup ? options.readProcCgroup() : fs.readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return fallbackPath;
  }
  for (const rawLine of procCgroup.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("0::")) {
      continue;
    }
    const rawRel = line.slice(3).trim();
    if (rawRel.split(/[\\/]/).includes("..")) {
      return fallbackPath;
    }
    const normalized = path.posix.normalize(rawRel);
    if (
      normalized.length === 0 ||
      normalized === "/" ||
      normalized === "." ||
      normalized === ".." ||
      normalized.startsWith("../")
    ) {
      return fallbackPath;
    }
    const trimmed = normalized.replace(/^\/+/, "");
    if (trimmed.length === 0 || trimmed === ".." || trimmed.startsWith("../")) {
      return fallbackPath;
    }
    return path.posix.join(cgroupRoot, trimmed, "memory.events");
  }
  return fallbackPath;
}

export function assertLinuxNonDumpable(options: {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly getUid?: () => number;
  readonly statProcEnvironUid?: () => number;
  readonly logger?: Logger;
} = {}): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return;
  }
  const env = options.env ?? process.env;
  const requireNonDumpable = env["NARIN_REQUIRE_NONDUMPABLE"] === "1";
  const processUid = options.getUid
    ? options.getUid()
    : typeof process.getuid === "function"
      ? process.getuid()
      : 0;

  if (processUid === 0) {
    const ldPreload = env["LD_PRELOAD"] ?? "";
    if (!ldPreload.includes("narin_nondumpable")) {
      if (requireNonDumpable) {
        throw new SecurityError(
          "PR_SET_DUMPABLE=0 is required in production (root process without libnarin_nondumpable.so in LD_PRELOAD)",
          { code: "PROCESS_DUMPABLE" }
        );
      }
      options.logger?.warn("Root process is missing libnarin_nondumpable.so in LD_PRELOAD", {
        uid: processUid
      });
    }
    return;
  }

  let environUid: number;
  try {
    environUid = options.statProcEnvironUid
      ? options.statProcEnvironUid()
      : fs.statSync("/proc/self/environ").uid;
  } catch (err) {
    if (requireNonDumpable) {
      throw new SecurityError(
        `PR_SET_DUMPABLE=0 verification failed: unable to stat /proc/self/environ (${err instanceof Error ? err.message : String(err)})`,
        { code: "PROCESS_DUMPABLE", cause: err }
      );
    }
    options.logger?.warn("Unable to inspect /proc/self/environ ownership for non-dumpable check", {
      error: err instanceof Error ? err.message : String(err)
    });
    return;
  }

  // On Linux (proc(5)/prctl(2)), PR_SET_DUMPABLE=0 causes the kernel to re-own
  // /proc/<pid>/environ to root (uid 0) for non-root processes.
  if (environUid !== 0) {
    if (requireNonDumpable) {
      throw new SecurityError(
        `PR_SET_DUMPABLE=0 is required in production (/proc/self/environ uid=${environUid}); preload libnarin_nondumpable.so`,
        { code: "PROCESS_DUMPABLE" }
      );
    }
    options.logger?.warn("Process is dumpable on Linux; child processes may inspect /proc/$PPID/environ", {
      environUid
    });
  }
}

/**
 * Boots the full Slice 01-06 Narin daemon with strict Boot Crash Recovery Gate ordering,
 * late-bound WorkerBridgePort, optional Slice 07 loader hooks, SIGHUP reload, and CLEAN_SHUTDOWN.
 */
export async function startNarinDaemon(options: StartNarinDaemonOptions = {}): Promise<NarinDaemon> {
  const env = options.env ?? process.env;
  const clock = options.clock ?? new SystemClock();
  const logger = options.logger ?? createRedactingLogger({ component: "daemon", clock });
  assertLinuxNonDumpable({ env, logger });
  const appVersion = options.appVersion ?? DEFAULT_APP_VERSION;
  const gitCommit = options.gitCommit ?? env["NARIN_BUILD_COMMIT"] ?? "unknown";
  const defaultProjectId = options.defaultProjectId ?? "default";

  const config = resolveInitialConfig(options, env);
  ensureRuntimeDirectories(config);

  // Slice 01: Storage & Telemetry
  const session = openDbSession({ dbPath: config.dbPath, clock, logger });
  let cleanupSignalHandlers: (() => void) | null = null;
  const teardownSteps: Array<{
    readonly label: string;
    readonly phase: "ingress" | "cleanup";
    readonly run: () => void | Promise<void>;
    ran?: boolean;
  }> = [];
  const runTeardownSteps = async (context: string, phaseFilter?: "ingress" | "cleanup"): Promise<void> => {
    for (const step of [...teardownSteps].reverse()) {
      if (step.ran || (phaseFilter !== undefined && step.phase !== phaseFilter)) {
        continue;
      }
      step.ran = true;
      try {
        await step.run();
      } catch (cleanupErr) {
        logger.warn(`Teardown step failed during ${context}`, {
          step: step.label,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
        });
      }
    }
  };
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
      cgroupEventsPath: options.cgroupEventsPath ?? resolveLinuxCgroupEventsPath(),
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
      evidenceDir: config.evidenceDir,
      session,
      clock,
      logger
    });
    const memorySearch = createMemorySearch({ session });
    const docReader = createDocReader({
      repoRoot: config.repoDir,
      isMemoryPathTainted: (canonicalPath) => {
        const barePath = canonicalPath.startsWith("/") ? canonicalPath.slice(1) : canonicalPath;
        const row = session.withReadTx(
          (tx) =>
            tx
              .prepare("SELECT tainted FROM memory_files WHERE path IN (?, ?) LIMIT 1")
              .get(canonicalPath, barePath) as { readonly tainted?: unknown } | undefined
        );
        return row?.tainted === 1;
      }
    });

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

    // Scrub CREDENTIALS_DIRECTORY and token FD/one-shot env vars once OpsShimClient has cached ops_ipc_token in RAM.
    if (options.env === undefined) {
      delete process.env["CREDENTIALS_DIRECTORY"];
      delete process.env["NARIN_OPS_TOKEN_FD"];
      delete process.env["NARIN_OPS_TOKEN_ONCE_FILE"];
      delete process.env["NARIN_REQUIRE_NONDUMPABLE"];
      delete process.env["NARIN_REQUIRE_ONESHOT_OPS_TOKEN"];
    }

    // Slice 04: LLM Gateway, ToolRegistry, Router, Council, Auditor, TurnRunner
    // Late-bind WorkerBridgePort (04 <- 05) preserving zero 04 -> 05 import.
    const lateBridge = createLateBoundWorkerBridge();
    let httpApiRef: HttpApiServer | null = null;
    const safeEgressClient = createSafeEgressClient({
      daemonHttpHost: () => config.http.host,
      daemonHttpPort: () => (httpApiRef ? httpApiRef.getPort() : config.http.port)
    });

    const llmClient = createLlmClient({
      transport:
        options.llmTransport ??
        createHttpLlmTransport({
          config: config.llm,
          egressClient: safeEgressClient,
          env,
          clock,
          logger
        }),
      budgetBreaker,
      clock,
      logger
    });
    const toolRegistry = createToolRegistry({ logger });
    teardownSteps.push({
      label: "toolRegistry",
      phase: "cleanup",
      run: () => toolRegistry.dispose()
    });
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
        const { createWebPack } = await slice07.loadWebPackModule();
        toolRegistry.registerPack(
          createWebPack({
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
        const { createGitHubPack } = await slice07.loadGitHubPackModule();
        toolRegistry.registerPack(
          createGitHubPack({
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
        const { createOpsDeployPack } = await slice07.loadOpsDeployPackModule();
        toolRegistry.registerPack(
          createOpsDeployPack({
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
      appVersion,
      externalPrRateLimits: {
        maxPerHour: config.packs.github.bot_account.max_external_prs_per_hour,
        maxPerDay: config.packs.github.bot_account.max_external_prs_per_day
      }
    });
    const hasMediumApiKey = Boolean(env[config.llm.tiers.medium.secretRef]?.trim());
    const effectiveCouncilRunSpeakerRound: CouncilSpeakerRoundFn | undefined =
      options.councilRunSpeakerRound ??
      (options.llmTransport === undefined && hasMediumApiKey
        ? async (roundInput) => {
            const out = await llmClient.completeTurn(
              {
                request: {
                  tier: "medium",
                  system_prompt:
                    "You are a Narin Council Arbiter speaker. Return ONLY valid JSON matching { claims: [{ claim_id: string, target_path: string, action: 'keep' | 'modify' | 'reject', principle_ref: string, risk_level: 'low' | 'medium' | 'high', evidence_paths: string[] }], resolution: 'PENDING' | 'RESOLVED' | 'WARN_DEGRADED' | 'VETO_BLOCKING' } with no extra keys. Round 2 must emit a non-PENDING resolution.",
                  user_prompt: JSON.stringify({
                    taskId: roundInput.taskId,
                    execId: roundInput.execId,
                    attempt: roundInput.attempt,
                    round: roundInput.round,
                    speakerRole: roundInput.speakerRole,
                    remainingConflictBudgetTokens: roundInput.remainingConflictBudgetTokens,
                    conflictSummary: roundInput.conflictSummary ?? null,
                    priorRounds: roundInput.priorRounds
                  }),
                  tools: [],
                  max_tokens: Math.min(1024, Math.max(256, roundInput.remainingConflictBudgetTokens)),
                  response_schema: CouncilRoundSchema,
                  privacy_tier: "zdr_strict",
                  tainted_context: true,
                  idempotency_key: `council:${roundInput.taskId}:${roundInput.attempt}:${roundInput.round}:${roundInput.speakerRole}`
                },
                nowMs: clock.nowMs()
              },
              roundInput.signal
            );
            const parsed = CouncilRoundSchema.safeParse(out.parsed_json);
            if (!parsed.success) {
              throw new ValidationError(`Invalid default council speaker round: ${parsed.error.message}`);
            }
            const totalTokens =
              out.input_tokens !== null && out.output_tokens !== null
                ? out.input_tokens + out.output_tokens
                : out.chargedTokens;
            return {
              payload: parsed.data,
              tokensUsed: Math.max(1, totalTokens)
            };
          }
        : undefined);
    const councilArbiter = createCouncilArbiter({
      session,
      clock,
      logger,
      precedentGovernance,
      ...(effectiveCouncilRunSpeakerRound ? { runSpeakerRound: effectiveCouncilRunSpeakerRound } : {})
    });
    const effectiveAuditorEvaluate: AuditorEvaluatorFn | undefined =
      options.auditorEvaluate ??
      (options.llmTransport === undefined && hasMediumApiKey
        ? async (ctx) => {
            const out = await llmClient.completeTurn(
              {
                request: {
                  tier: "medium",
                  system_prompt:
                    "You are Narin Exception-Only Auditor. Return ONLY valid JSON matching { severity: 'NONE' | 'WARN_DEGRADED' | 'VETO_BLOCKING', reason: string, conflict_detected: boolean, evidence_paths?: string[] } with no extra keys.",
                  user_prompt: JSON.stringify({
                    taskId: ctx.taskId,
                    execId: ctx.execId,
                    taskKind: ctx.taskKind,
                    conflictDetected: ctx.conflictDetected,
                    taintedContext: ctx.taintedContext ?? false,
                    summary: ctx.summary
                  }),
                  tools: [],
                  max_tokens: 512,
                  response_schema: AuditorVerdictSchema,
                  privacy_tier: "zdr_strict",
                  tainted_context: true,
                  idempotency_key: `auditor:${ctx.execId}`
                },
                nowMs: clock.nowMs()
              },
              ctx.signal
            );
            const parsed = AuditorVerdictSchema.safeParse(out.parsed_json);
            if (!parsed.success) {
              throw new ValidationError(`Invalid default auditor verdict: ${parsed.error.message}`);
            }
            return parsed.data;
          }
        : undefined);
    const auditorService = createAuditorService({
      session,
      clock,
      logger,
      ...(effectiveAuditorEvaluate ? { evaluate: effectiveAuditorEvaluate } : {})
    });
    const turnRunner = createTurnRunner({
      session,
      llmClient,
      toolRegistry,
      evidenceStore,
      outboxDispatcher,
      loopBreaker,
      workerBridge: lateBridge.port,
      ...(effectiveCouncilRunSpeakerRound
        ? { councilArbiter, councilRunSpeakerRound: effectiveCouncilRunSpeakerRound }
        : {}),
      ...(effectiveAuditorEvaluate ? { auditorService, auditorEvaluate: effectiveAuditorEvaluate } : {}),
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
    teardownSteps.push({
      label: "inboundMcp",
      phase: "ingress",
      run: () => inboundMcp.close()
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
      sourceUrl: config.mcp.sourceUrl,
      enabled: config.bridge.enabled,
      reconcileDeadlineMs: config.reconcileDeadlineMs,
      clock,
      logger
    });
    teardownSteps.push({
      label: "outboundBridge",
      phase: "ingress",
      run: () => outboundBridge.close()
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
      const { createDashboardUi } = await slice07.loadDashboardUiModule();
      dashboardUi = createDashboardUi({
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
    if (dashboardUi) {
      teardownSteps.push({
        label: "dashboardUi",
        phase: "cleanup",
        run: () => dashboardUi?.dispose()
      });
    }

    const emitDashboardTelemetry = (
      type: DashboardTelemetryEvent["type"],
      payload: Record<string, unknown>,
      emittedAtMs = clock.nowMs()
    ): void => {
      if (!dashboardUi || !dashboardUi.enabled) {
        return;
      }
      try {
        dashboardUi.publishTelemetryEvent({ type, payload, emittedAtMs });
      } catch (telemetryErr) {
        logger.warn("Dashboard telemetry publish failed", {
          type,
          error: telemetryErr instanceof Error ? telemetryErr.message : String(telemetryErr)
        });
      }
    };

    const unsubBridgeComplete = outboundBridge.onComplete((event) => {
      emitDashboardTelemetry(
        "task_state",
        {
          event: "bridge_complete",
          job_id: event.job_id,
          exec_id: event.exec_id,
          account_id: event.account_id,
          status: event.status,
          exit_code: event.exit_code
        },
        event.finished_at_ms
      );
    });
    const unsubBridgeQuota = outboundBridge.onQuotaExhausted((event) => {
      emitDashboardTelemetry(
        "quota_pool",
        {
          event: "bridge_quota_exhausted",
          job_id: event.job_id,
          exec_id: event.exec_id,
          account_id: event.account_id,
          retry_after_ms: event.retry_after_ms,
          opaque_error: event.opaque_error
        },
        event.occurred_at_ms
      );
    });
    teardownSteps.push({
      label: "telemetryUnsubscribers",
      phase: "cleanup",
      run: () => {
        unsubBridgeComplete();
        unsubBridgeQuota();
      }
    });

    // Slice 06: Channels, HTTP API, Registry, Scheduler
    const httpApi = createHttpApiServer({
      http: config.http,
      apiEnabled: config.channels.http.enabled,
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
    httpApiRef = httpApi;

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
    teardownSteps.push({
      label: "channelRegistry",
      phase: "ingress",
      run: () => channelRegistry.stopAll()
    });

    const resolvedHealthProbe =
      options.httpHealthProbe ??
      (options.listenSocketPath
        ? createSocketHttpHealthProbe(options.listenSocketPath, () => httpApi.getPort())
        : createTcpHttpHealthProbe(config, () => httpApi.getPort()));

    const cronScheduler = createCronScheduler({
      session,
      stateDir: config.stateDir,
      walWatchdog,
      evidenceStore,
      cgroupTelemetry,
      quotaPool,
      onQuotaTaskWoken: async (taskId) => {
        await drainQueuedTasks(taskId);
      },
      outbox: outboxDispatcher,
      hostOps,
      ...(effectiveAuditorEvaluate ? { auditorService, auditorEvaluate: effectiveAuditorEvaluate } : {}),
      httpHealthProbe: resolvedHealthProbe,
      minFreeDiskPercent: config.minFreeDiskPercent,
      evidenceTtlMs: config.evidenceTtlDays * 86_400_000,
      evidenceDiskCapBytes: config.evidenceMaxDiskBytes,
      quotaWakeupIntervalMs: config.schedules.quotaWakeupIntervalMs,
      ...(options.cronExpressions ? { cronExpressions: options.cronExpressions } : {}),
      ...(options.statfsFn ? { statfsFn: options.statfsFn } : {}),
      ...(options.unrefTimers !== undefined ? { unrefTimers: options.unrefTimers } : {}),
      onProbeAnomaly: async (report) => {
        emitDashboardTelemetry(
          "wal_health",
          {
            event: "probe_anomaly",
            anomalies: report.anomalies,
            checked_at_ms: report.checkedAtMs
          },
          report.checkedAtMs
        );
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
    teardownSteps.push({
      label: "cronScheduler",
      phase: "ingress",
      run: () => cronScheduler.stop()
    });

    const dispatchPendingApprovedActions = async (
      outboxIdFilter?: string
    ): Promise<{ readonly count: number; readonly outcomes: readonly string[] }> => {
      const enabledKinds: string[] = [];
      if (config.packs.github.enabled) {
        enabledKinds.push(OutboxEffectKind.GITHUB_EXTERNAL_PR);
      }
      if (config.packs.ops_deploy.enabled) {
        enabledKinds.push(OutboxEffectKind.NARIN_OPS_ACTION);
      }
      if (enabledKinds.length === 0) {
        return { count: 0, outcomes: [] };
      }

      const rawRows = session.withReadTx((tx) => {
        const placeholders = enabledKinds.map(() => "?").join(", ");
        if (outboxIdFilter !== undefined) {
          return tx
            .prepare(
              `SELECT outbox_id, idempotency_key, effect_kind, payload_json, status, external_ack_at
               FROM outbox_effects
               WHERE outbox_id = ?
                 AND status = 'PENDING'
                 AND external_ack_at IS NULL
                 AND effect_kind IN (${placeholders})`
            )
            .all(outboxIdFilter, ...enabledKinds);
        }
        return tx
          .prepare(
            `SELECT outbox_id, idempotency_key, effect_kind, payload_json, status, external_ack_at
             FROM outbox_effects
             WHERE status = 'PENDING'
               AND external_ack_at IS NULL
               AND effect_kind IN (${placeholders})
             ORDER BY created_at ASC
             LIMIT 20`
          )
          .all(...enabledKinds);
      });

      const candidates = rawRows
        .map((r) => PendingApprovedActionRowSchema.safeParse(r))
        .filter((r) => r.success)
        .map((r) => r.data);
      if (candidates.length === 0) {
        return { count: 0, outcomes: [] };
      }

      const slice07 = await import("../slices/07-optional-packs-setup-ui/index.ts");
      let dispatchedCount = 0;
      const outcomes: string[] = [];

      for (const row of candidates) {
        try {
          if (row.effect_kind === OutboxEffectKind.GITHUB_EXTERNAL_PR && config.packs.github.enabled) {
            const { createGitHubPort, dispatchApprovedExternalForkPr } = await slice07.loadGitHubPackModule();
            const githubPort = createGitHubPort({
              config: config.packs.github,
              session,
              clock,
              egressClient: safeEgressClient,
              env,
              logger
            });
            await dispatchApprovedExternalForkPr(
              session,
              githubPort,
              row.outbox_id,
              clock.nowMs(),
              {
                maxPerHour: config.packs.github.bot_account.max_external_prs_per_hour,
                maxPerDay: config.packs.github.bot_account.max_external_prs_per_day
              },
              config.packs.github.bot_account.max_diff_bytes
            );
            dispatchedCount += 1;
            outcomes.push(`${row.outbox_id} (github_external_pr): DISPATCHED`);
          } else if (row.effect_kind === OutboxEffectKind.NARIN_OPS_ACTION && config.packs.ops_deploy.enabled) {
            let parsedPayloadObj: unknown;
            try {
              parsedPayloadObj = JSON.parse(row.payload_json);
            } catch {
              parsedPayloadObj = null;
            }
            const opsActionParsed = z
              .object({
                action: z.string().optional()
              })
              .safeParse(parsedPayloadObj);
            const actionValue = opsActionParsed.success ? opsActionParsed.data.action : "__invalid_json__";
            if (actionValue !== undefined && actionValue !== "promote-prod") {
              const failNow = clock.nowMs();
              session.withWriteTx((tx) => {
                tx.prepare(
                  `UPDATE outbox_effects
                   SET status = 'FAILED', updated_at = ?
                   WHERE outbox_id = ?
                     AND status = 'PENDING'
                     AND external_ack_at IS NULL`
                ).run(failNow, row.outbox_id);
              });
              outcomes.push(`${row.outbox_id} (narin_ops_action): FAILED (unsupported action: ${actionValue})`);
              continue;
            }
            const { promoteProdWithAutoRollback } = await slice07.loadOpsDeployPackModule();
            const promoteRes = await promoteProdWithAutoRollback(
              session,
              hostOps,
              {
                outbox_id: row.outbox_id,
                idempotency_key: row.idempotency_key,
                payload_json: row.payload_json,
                status: row.status,
                external_ack_at: row.external_ack_at
              },
              () => clock.nowMs(),
              config.packs.ops_deploy.healthProbeSeconds * 1000
            );
            dispatchedCount += 1;
            outcomes.push(`${row.outbox_id} (deploy): ${promoteRes.outcome}`);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          outcomes.push(`${row.outbox_id} (${row.effect_kind}): FAILED (${message})`);
          logger.warn("Deterministic approved outbox dispatch failed", {
            outboxId: row.outbox_id,
            effectKind: row.effect_kind,
            error: message
          });
        }
      }

      return { count: dispatchedCount, outcomes };
    };

    const hasAnyLlmExecutionPath =
      options.llmTransport !== undefined ||
      Boolean(env[config.llm.tiers.fast.secretRef]?.trim()) ||
      Boolean(env[config.llm.tiers.medium.secretRef]?.trim()) ||
      Boolean(env[config.llm.tiers.heavy.secretRef]?.trim());

    let shuttingDown = false;
    let activeQueueDrain: Promise<number> | null = null;

    const runTaskWithEscalation = async (initialInput: RunTurnInput): Promise<RunTurnResult> => {
      let currentInput = initialInput;
      let turnResult = await turnRunner.runTurn(currentInput);
      emitDashboardTelemetry("task_state", {
        event: "turn_completed",
        task_id: turnResult.taskId,
        exec_id: turnResult.execId,
        status: turnResult.status,
        tier: turnResult.tier
      });

      let continuations = 0;
      const maxContinuations = Math.max(1, config.maxLlmTurnsPerTask);
      while (
        !shuttingDown &&
        turnResult.escalated === true &&
        turnResult.status === TaskStatus.RUNNING &&
        continuations < maxContinuations
      ) {
        continuations += 1;
        currentInput = {
          ...currentInput,
          tier: turnResult.tier
        };
        turnResult = await turnRunner.runTurn(currentInput);
        emitDashboardTelemetry("task_state", {
          event: "turn_completed",
          task_id: turnResult.taskId,
          exec_id: turnResult.execId,
          status: turnResult.status,
          tier: turnResult.tier
        });
      }
      return turnResult;
    };

    const extractQueuedPrompt = (task: {
      readonly task_id: string;
      readonly task_kind: string;
      readonly status_reason: string | null;
      readonly payload_json: string;
    }): string => {
      try {
        const parsed: unknown = JSON.parse(task.payload_json);
        if (parsed !== null && typeof parsed === "object") {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec["rawText"] === "string" && rec["rawText"].trim().length > 0) {
            return rec["rawText"].trim();
          }
          if (typeof rec["prompt"] === "string" && rec["prompt"].trim().length > 0) {
            return rec["prompt"].trim();
          }
        }
      } catch {
        // Fallback below when payload_json is empty or non-JSON.
      }
      return `Execute queued task ${task.task_id} (${task.status_reason ?? task.task_kind})`;
    };

    const drainQueuedTasksInternal = async (targetTaskId?: string): Promise<number> => {
      if (shuttingDown || !hasAnyLlmExecutionPath) {
        return 0;
      }

      let processed = 0;
      const maxTasksPerDrain = targetTaskId ? 1 : 8;
      for (let i = 0; i < maxTasksPerDrain && !shuttingDown; i += 1) {
        const nextTask = session.withReadTx((tx) => {
          if (targetTaskId) {
            const candidate = repositories.tasks.getById(targetTaskId, tx);
            return candidate && candidate.status === TaskStatus.QUEUED ? candidate : undefined;
          }
          const row = tx
            .prepare(
              `SELECT task_id
               FROM tasks
               WHERE status = 'QUEUED'
               ORDER BY priority ASC, created_at ASC
               LIMIT 1`
            )
            .get() as { readonly task_id?: unknown } | undefined;
          if (!row || typeof row.task_id !== "string") {
            return undefined;
          }
          return repositories.tasks.getById(row.task_id, tx);
        });

        if (!nextTask) {
          break;
        }

        const resolvedAgentId =
          nextTask.agent_id ?? options.defaultAgentId ?? resolveDefaultActiveAgentId(configSync);
        const targetTier =
          (nextTask.escalation_count > 0 ||
            nextTask.task_kind === TaskKind.AUDIT_RECOVERY ||
            nextTask.task_kind === TaskKind.PROBE_ANOMALY) &&
          nextTask.requested_tier === AgentTier.FAST
            ? AgentTier.MEDIUM
            : nextTask.requested_tier;
        const userPrompt = extractQueuedPrompt(nextTask);

        try {
          await runTaskWithEscalation({
            taskId: nextTask.task_id,
            ...(resolvedAgentId !== undefined ? { agentId: resolvedAgentId } : {}),
            tier: targetTier,
            userPrompt,
            sourceChannel: nextTask.source_channel
          });
          processed += 1;
        } catch (err) {
          logger.error("Queued task execution failed", {
            taskId: nextTask.task_id,
            statusReason: nextTask.status_reason,
            error: err instanceof Error ? err.message : String(err)
          });
          // Ensure a woken task that failed before TurnRunner transitioned it does not remain stuck in QUEUED.
          const current = repositories.tasks.getById(nextTask.task_id);
          if (current && current.status === TaskStatus.QUEUED) {
            try {
              session.withWriteTx((wtx) => {
                repositories.tasks.transitionStatus(
                  {
                    task_id: nextTask.task_id,
                    status: TaskStatus.FAILED,
                    status_reason: isNarinError(err) ? err.code : "QUEUED_DISPATCH_ERROR",
                    updated_at: clock.nowMs()
                  },
                  wtx
                );
              });
            } catch {
              // Ignore secondary transition failure during error recovery.
            }
          }
        }

        if (targetTaskId) {
          break;
        }
      }
      return processed;
    };

    const drainQueuedTasks = async (targetTaskId?: string): Promise<number> => {
      if (shuttingDown || !hasAnyLlmExecutionPath) {
        return 0;
      }
      const prev = activeQueueDrain;
      const runPromise = (async () => {
        if (prev) {
          try {
            await prev;
          } catch {
            // Prior drain failure already logged.
          }
        }
        return drainQueuedTasksInternal(targetTaskId);
      })();
      activeQueueDrain = runPromise;
      try {
        return await runPromise;
      } finally {
        if (activeQueueDrain === runPromise) {
          activeQueueDrain = null;
        }
      }
    };

    // Wire inbound commands from DiscordAdapter and HttpApiServer -> HybridRouter + TurnRunner
    const inFlightCommands = new Set<Promise<unknown>>();
    const executeDeterministicSlashCommand = async (
      commandName: string,
      commandArgs: readonly string[],
      projectId: string,
      cmd: InboundChannelCommand,
      nowMs: number
    ): Promise<string> => {
      const activeRemoteExecs =
        commandName === "cancel" && commandArgs[0]
          ? (session.withReadTx((tx) =>
              tx
                .prepare(
                  `SELECT e.exec_id,
                          e.remote_job_id,
                          (SELECT oe.payload_json FROM outbox_effects oe
                           WHERE oe.exec_id = e.exec_id AND oe.effect_kind = 'antigravity_dispatch'
                           ORDER BY oe.created_at DESC LIMIT 1) AS payload_json
                   FROM executions e
                   WHERE e.task_id = ?
                     AND e.execution_kind = 'remote_antigravity'
                     AND e.status IN ('RUNNING', 'RECONCILING')`
                )
                .all(commandArgs[0]!)
            ) as Array<{
              readonly exec_id: string;
              readonly remote_job_id: string | null;
              readonly payload_json: string | null;
            }>)
          : [];

      const rawText = `/${commandName}${commandArgs.length > 0 ? ` ${commandArgs.join(" ")}` : ""}`;
      const routed = hybridRouter.routeIngress({
        rawText,
        projectId,
        sourceChannel: cmd.channel,
        senderId: cmd.sender_id,
        nowMs
      });
      if (routed.kind === "deterministic_cmd") {
        if (commandName === "cancel" && activeRemoteExecs.length > 0) {
          for (const execRow of activeRemoteExecs) {
            let jobId =
              execRow.remote_job_id && execRow.remote_job_id.length > 0 ? execRow.remote_job_id : execRow.exec_id;
            if ((!execRow.remote_job_id || execRow.remote_job_id.length === 0) && execRow.payload_json) {
              try {
                const parsedPayload = z.object({ job_id: z.string().min(1) }).safeParse(JSON.parse(execRow.payload_json));
                if (parsedPayload.success) {
                  jobId = parsedPayload.data.job_id;
                }
              } catch {
                // Fallback to exec_id when payload_json has no job_id.
              }
            }
            try {
              await outboundBridge.abortJob(jobId, execRow.exec_id, "CANCELLED_BY_OPERATOR");
            } catch (err) {
              logger.warn("Failed to dispatch remote ABORT_JOB for /cancel", {
                execId: execRow.exec_id,
                jobId,
                error: err instanceof Error ? err.message : String(err)
              });
            }
          }
        }
        let approvalOutcomeSuffix = "";
        if (commandName === "approve" && "targetType" in routed.data && routed.data.targetType === "outbox") {
          const dispatched = await dispatchPendingApprovedActions(routed.data.targetId);
          if (dispatched.outcomes.length > 0) {
            approvalOutcomeSuffix = `\nDispatch outcomes: ${dispatched.outcomes.join("; ")}`;
          }
        }
        if (commandName === "resume" && "taskId" in routed.data && typeof routed.data.taskId === "string") {
          await drainQueuedTasks(routed.data.taskId);
        }
        if (commandName === "approve" || commandName === "cancel") {
          const targetId =
            "targetId" in routed.data
              ? routed.data.targetId
              : "taskId" in routed.data
                ? routed.data.taskId
                : undefined;
          emitDashboardTelemetry(
            "task_state",
            {
              event: `command_${commandName}`,
              project_id: projectId,
              target_id: targetId,
              channel: cmd.channel
            },
            nowMs
          );
        }
        return `${routed.summary}${approvalOutcomeSuffix}`;
      }
      return `Command /${commandName} routed with unexpected state "${routed.kind}"`;
    };

    const executeInboundCommand = async (cmd: InboundChannelCommand): Promise<string> => {
      const projectId = cmd.project_id ?? defaultProjectId;
      const nowMs = cmd.received_at_ms || clock.nowMs();

      if (cmd.command !== "run" || cmd.args.length === 0) {
        return executeDeterministicSlashCommand(cmd.command, cmd.args, projectId, cmd, nowMs);
      }

      const promptText = cmd.args.join(" ");
      const embeddedSlash = hybridRouter.parseCommand(promptText);
      if (embeddedSlash !== null) {
        return executeDeterministicSlashCommand(embeddedSlash.command, embeddedSlash.args, projectId, cmd, nowMs);
      }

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
          const turnResult = await runTaskWithEscalation({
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

    const handleCommand = (cmd: InboundChannelCommand): Promise<string> => {
      const p = executeInboundCommand(cmd);
      inFlightCommands.add(p);
      const cleanup = (): void => {
        inFlightCommands.delete(p);
      };
      p.then(cleanup, cleanup);
      return p;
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

        try {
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
        } catch (err) {
          logger.warn("Failed to deliver pending outbox notice", {
            outboxId: row.outbox_id,
            effectKind: row.effect_kind,
            error: err instanceof Error ? err.message : String(err)
          });
          session.withWriteTx((tx) => {
            tx.prepare(
              `UPDATE outbox_effects
               SET status = 'FAILED', updated_at = ?
               WHERE outbox_id = ? AND status = 'DISPATCHING' AND external_ack_at IS NULL`
            ).run(clock.nowMs(), row.outbox_id);
          });
        }
      }
      return deliveredCount;
    };

    // Synchronous Pre-Trigger Boot Crash Recovery Gate BEFORE starting listeners or scheduler
    const bootRecovery = bootRecoveryGate.run();
    const initialConfigSync = configSync.sync();
    const initialMemoryReconcile = await memoryStore.reconcileStartupMicroBatches();

    const reload = async (): Promise<DaemonReloadResult> => {
      let configValidated = false;
      const configReloaded = false;
      const cfgPath = options.configPath ?? env["NARIN_CONFIG"];
      if (cfgPath) {
        try {
          readAndParseConfigFile(cfgPath);
          configValidated = true;
          logger.warn("narin.yaml validated on SIGHUP; runtime config changes require daemon restart", {
            configPath: cfgPath
          });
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
        configValidated,
        configReloaded,
        syncedAgents: nextSync.syncedAgents.length,
        memoryIndexed: nextMemory.indexed
      });
      return {
        configValidated,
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

    let outboxDrainTimer: ReturnType<typeof setInterval> | null = null;
    const stopOutboxDrainTimer = (): void => {
      if (outboxDrainTimer !== null) {
        clearInterval(outboxDrainTimer);
        outboxDrainTimer = null;
      }
    };
    teardownSteps.push({
      label: "outboxDrainTimer",
      phase: "ingress",
      run: () => stopOutboxDrainTimer()
    });

    let activeOutboxDrain: Promise<unknown> | null = null;
    const shutdownHandler = createShutdownController({
      session,
      childRunner,
      walWatchdog,
      stateDir: config.stateDir,
      clock,
      ...(options.drainGraceMs !== undefined ? { drainGraceMs: options.drainGraceMs } : {}),
      logger,
      onBeforeDrain: async () => {
        shuttingDown = true;
        await runTeardownSteps("shutdown_ingress", "ingress");
        await cronScheduler.drain(5_000);
        const pendingWork: Promise<unknown>[] = [...inFlightCommands];
        if (activeQueueDrain) {
          pendingWork.push(activeQueueDrain);
        }
        if (activeOutboxDrain) {
          pendingWork.push(activeOutboxDrain);
        }
        if (pendingWork.length > 0) {
          let drainTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              Promise.allSettled(pendingWork),
              new Promise<void>((resolve) => {
                drainTimer = setTimeout(resolve, 5_000);
                drainTimer.unref?.();
              })
            ]);
          } finally {
            if (drainTimer !== null) {
              clearTimeout(drainTimer);
            }
          }
        }
        await runTeardownSteps("shutdown_cleanup", "cleanup");
      },
      onAfterClose: () => {
        unregisterSighup();
        shutdownHandler.unregisterSignalHandlers();
      }
    });
    cleanupSignalHandlers = () => {
      unregisterSighup();
      shutdownHandler.unregisterSignalHandlers();
    };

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

    if (options.registerSignalHandlers !== false) {
      shutdownHandler.registerSignalHandlers();
      if (!sighupRegistered) {
        sighupRegistered = true;
        process.on("SIGHUP", onSighup);
      }
    }

    // Start listeners and scheduler strictly AFTER Boot Recovery Gate completes.
    await channelRegistry.startAll();
    cronScheduler.start();

    await drainOutboxNotices();
    await dispatchPendingApprovedActions();
    await drainQueuedTasks();
    outboxDrainTimer = setInterval(() => {
      if (shuttingDown || activeOutboxDrain !== null) {
        return;
      }
      const run = drainOutboxNotices()
        .then(() => dispatchPendingApprovedActions())
        .then(() => drainQueuedTasks())
        .catch((err) => {
          logger.warn("Periodic outbox drain tick failed", {
            error: err instanceof Error ? err.message : String(err)
          });
        })
        .finally(() => {
          if (activeOutboxDrain === run) {
            activeOutboxDrain = null;
          }
        });
      activeOutboxDrain = run;
    }, 15_000);
    outboxDrainTimer.unref?.();

    const stop = async (signalName?: string): Promise<ShutdownResult> => {
      try {
        return await shutdownHandler.shutdown(signalName);
      } finally {
        unregisterSighup();
        shutdownHandler.unregisterSignalHandlers();
      }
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
      drainQueuedTasks,
      reload,
      stop
    };
  } catch (err) {
    cleanupSignalHandlers?.();
    await runTeardownSteps("startup_rollback");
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
  let activeDaemon: Awaited<ReturnType<typeof startNarinDaemon>> | null = null;
  let unhandledExitScheduled = false;
  process.on("unhandledRejection", (reason) => {
    const rawMsg = isNarinError(reason)
      ? `[${reason.code}] ${reason.message}`
      : reason instanceof Error
        ? reason.message
        : String(reason);
    process.stderr.write(`Fatal unhandledRejection in daemon: ${redactSecrets(rawMsg)}\n`);
    process.exitCode = 1;
    if (!unhandledExitScheduled) {
      unhandledExitScheduled = true;
      const forceExit = setTimeout(() => process.exit(1), 5_000);
      forceExit.unref?.();
      if (activeDaemon) {
        void activeDaemon
          .stop("UNHANDLED_REJECTION")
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
    const rawMsg = isNarinError(err) ? `[${err.code}] ${err.message}` : err.message;
    process.stderr.write(`Fatal uncaughtException in daemon: ${redactSecrets(rawMsg)}\n`);
    process.exit(1);
  });
  const parsedArgs = parseDaemonCliArgs(process.argv.slice(2));
  void startNarinDaemon({
    ...(parsedArgs.configPath !== undefined ? { configPath: parsedArgs.configPath } : {})
  })
    .then((daemon) => {
      activeDaemon = daemon;
    })
    .catch((err) => {
      const rawMsg = isNarinError(err) ? `[${err.code}] ${err.message}` : err instanceof Error ? err.message : String(err);
      process.stderr.write(`${redactSecrets(rawMsg)}\n`);
      process.exitCode = 1;
    });
}
