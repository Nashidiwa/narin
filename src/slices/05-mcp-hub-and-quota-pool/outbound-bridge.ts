import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  DEFAULT_SOURCE_URL,
  ExecutionKind,
  ExecutionStatus,
  GuardrailError,
  NarinError,
  OutboxEffectKind,
  SystemClock,
  TaskStatus,
  ValidationError,
  generateUuidV7,
  type BridgeCompletionEvent,
  type BridgeDispatchRequest,
  type BridgeExecStartedEvent,
  type BridgeHeartbeatEvent,
  type BridgePausedSleepEvent,
  type BridgeQueryJobResult,
  type BridgeQuotaEvent,
  type Clock,
  type DbSession,
  type Logger,
  type NarinConfig,
  type WorkerBridgePort,
  type WriteTx
} from "../../shared/index.ts";
import {
  HEADER_BYTES,
  createStorageRepositories,
  type EvidenceStore,
  type VerifiedEvidenceHeader
} from "../01-runtime-and-storage/index.ts";
import {
  enforceReconcileDeadlines,
  type OutboxDispatcher
} from "../02-guardrails-and-recovery/index.ts";
import {
  BridgeFrameSchema,
  JobDispatchFrameSchema,
  type AbortJobFrame,
  type BridgeFrame,
  type DeliveredFrame,
  type ExecStartedFrame,
  type HeartbeatFrame,
  type JobResultPayload,
  type PausedSleepFrame,
  type PongFrame,
  type QueryJobResponseFrame,
  type QuotaExhaustedFrame,
  type WorkerHelloFrame
} from "./bridge-schemas.ts";
import {
  DEFAULT_QUOTA_PROVIDER,
  clearQuotaSleepAlertIfEmpty,
  createQuotaPoolService,
  resetAccountOpaqueErrors,
  type QuotaPoolService
} from "./quota-pool.ts";

export const BRIDGE_WS_PATH = "/bridge/ws";
export const BRIDGE_MAX_PAYLOAD_BYTES = 2_621_440; // 2.5 MiB
export const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
export const DEFAULT_PING_INTERVAL_MS = 15_000;
export const DEFAULT_PONG_DEAD_MS = 30_000;
export const DEFAULT_DELIVERED_TIMEOUT_MS = 5_000;
export const DEFAULT_EXEC_STARTED_TIMEOUT_MS = 15_000;
export const DEFAULT_HEARTBEAT_STALL_MS = 180_000;
export const DEFAULT_RECONCILE_DEADLINE_MS = 900_000;
export const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_PRE_HELLO_SOCKETS_PER_TOKEN = 4;

export const BRIDGE_CLOSE_DELIVERED_TIMEOUT = 4000;
export const BRIDGE_CLOSE_UNAUTHORIZED = 4001;
export const BRIDGE_CLOSE_HELLO_TIMEOUT = 4002;
export const BRIDGE_CLOSE_WORKER_ID_MISMATCH = 4003;
export const BRIDGE_CLOSE_EXEC_STARTED_TIMEOUT = 4004;
export const BRIDGE_CLOSE_PONG_TIMEOUT = 4005;
export const BRIDGE_CLOSE_INVALID_FRAME = 4006;
export const BRIDGE_CLOSE_SUPERSEDED = 4008;
export const BRIDGE_CLOSE_STALE_EPOCH = 4009;
export const BRIDGE_CLOSE_TOO_MANY_HANDSHAKES = 4029;

const DAEMON_META_EPOCH_PREFIX = "bridge_session_epoch:";

export type BridgeTokenScope = "read_only" | "append_only" | "operator_admin" | "bridge_worker";

export type BridgeAuthenticatedToken = {
  readonly id: string;
  readonly scopes: readonly BridgeTokenScope[];
};

export type BridgeAuthVerifier = (
  authorizationHeader: string | undefined
) => BridgeAuthenticatedToken | null | Promise<BridgeAuthenticatedToken | null>;

export type BridgeTimerHandle = unknown;

export type BridgeTimers = {
  setTimeout(fn: () => void, ms: number): BridgeTimerHandle;
  clearTimeout(handle: BridgeTimerHandle): void;
  setInterval(fn: () => void, ms: number): BridgeTimerHandle;
  clearInterval(handle: BridgeTimerHandle): void;
};

export type ConnectedWorkerCapabilities = {
  readonly workerId: string;
  readonly sessionEpoch: number;
  readonly availableAccounts: readonly string[];
  readonly supportedHarnesses: readonly string[];
  readonly multiProfileSupported: boolean;
};

export type OutboundBridgeOptions = {
  readonly session: DbSession;
  readonly evidenceStore: EvidenceStore;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly verifyUpgradeToken: BridgeAuthVerifier;
  readonly quotaPool?: QuotaPoolService;
  readonly config?: Pick<NarinConfig, "bridge" | "reconcileDeadlineMs">;
  readonly sourceUrl?: string;
  readonly enabled?: boolean;
  readonly path?: string;
  readonly maxPayloadBytes?: number;
  readonly helloTimeoutMs?: number;
  readonly pingIntervalMs?: number;
  readonly pongDeadMs?: number;
  readonly deliveredTimeoutMs?: number;
  readonly execStartedTimeoutMs?: number;
  readonly heartbeatStallMs?: number;
  readonly reconcileDeadlineMs?: number;
  readonly queryTimeoutMs?: number;
  readonly maxPreHelloSocketsPerToken?: number;
  readonly reconcileOnReconnect?: boolean;
  readonly quotaProvider?: string;
  readonly clock?: Clock;
  readonly timers?: BridgeTimers;
  readonly logger?: Logger;
};

export interface OutboundBridge extends WorkerBridgePort {
  readonly path: string;
  readonly enabled: boolean;
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean>;
  getWorkerSessionEpoch(workerId: string): number;
  getConnectedWorkerIds(): readonly string[];
  getConnectedWorkerCapabilities(workerId: string): ConnectedWorkerCapabilities | null;
  getPendingAbortCount(): number;
  enforceReconcileDeadlines(): number;
  close(): Promise<void>;
}

type ActiveWorkerSession = {
  readonly workerId: string;
  readonly socket: WebSocket;
  readonly sessionEpoch: number;
  readonly availableAccounts: readonly string[];
  readonly supportedHarnesses: readonly string[];
  readonly multiProfileSupported: boolean;
  readonly pendingPingSeqs: Set<number>;
  nextPingSeq: number;
  lastPongAtMs: number;
  pingIntervalHandle: BridgeTimerHandle | null;
};

type PendingDelivery = {
  readonly req: BridgeDispatchRequest;
  readonly workerId: string;
  readonly socket: WebSocket;
  readonly timer: BridgeTimerHandle;
  readonly resolve: (value: { readonly deliveredAtMs: number; readonly workerId: string }) => void;
  readonly reject: (err: Error) => void;
};

type TrackedExecution = {
  readonly execId: string;
  readonly taskId: string;
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly accountId: string;
  workerId: string;
  execStartedTimer: BridgeTimerHandle | null;
  heartbeatStallTimer: BridgeTimerHandle | null;
};

type PendingQuery = {
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly jobId: string;
  readonly socket: WebSocket;
  readonly timer: BridgeTimerHandle;
  readonly resolve: (result: BridgeQueryJobResult) => void;
  readonly reject: (err: Error) => void;
};

type QueuedAbort = {
  readonly targetWorkerId: string | null;
  readonly frame: AbortJobFrame;
};

type ListenerRegistry<T extends readonly unknown[]> = {
  add(cb: (...args: T) => void): () => void;
  emit(...args: T): void;
  clear(): void;
};

function createListenerRegistry<T extends readonly unknown[]>(logger?: Logger): ListenerRegistry<T> {
  const listeners = new Set<(...args: T) => void>();
  return {
    add(cb: (...args: T) => void): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    emit(...args: T): void {
      for (const cb of [...listeners]) {
        try {
          cb(...args);
        } catch (err) {
          logger?.error("Bridge event listener threw", {
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    },
    clear(): void {
      listeners.clear();
    }
  };
}

function createDefaultBridgeTimers(): BridgeTimers {
  return {
    setTimeout(fn: () => void, ms: number): BridgeTimerHandle {
      return globalThis.setTimeout(fn, ms);
    },
    clearTimeout(handle: BridgeTimerHandle): void {
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
    },
    setInterval(fn: () => void, ms: number): BridgeTimerHandle {
      return globalThis.setInterval(fn, ms);
    },
    clearInterval(handle: BridgeTimerHandle): void {
      globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
    }
  };
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function safeParsePathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return "";
  }
}

function resolveBearerHeader(request: IncomingMessage): string | undefined {
  const raw = request.headers.authorization;
  if (typeof raw !== "string") {
    return undefined;
  }
  return raw;
}

function rejectHttpUpgrade(socket: Duplex, statusCode: number, reason: string, sourceUrl: string): void {
  if (socket.destroyed || socket.writableEnded) {
    return;
  }
  const statusText =
    statusCode === 401
      ? "Unauthorized"
      : statusCode === 403
        ? "Forbidden"
        : statusCode === 429
          ? "Too Many Requests"
          : statusCode === 503
            ? "Service Unavailable"
            : "Bad Request";
  const body = `${reason}\n`;
  if (socket.listenerCount("error") === 0) {
    socket.on("error", () => {
      // Ignore client write/EPIPE errors during upgrade rejection.
    });
  }
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n` +
      `Link: <${sourceUrl}>; rel="source"\r\n` +
      "Connection: close\r\n\r\n" +
      body
  );
  socket.destroy();
}

function extractAuthFailureStatus(err: unknown): 401 | 403 {
  if (err !== null && typeof err === "object") {
    const rec = err as { readonly statusCode?: unknown; readonly code?: unknown };
    if (rec.statusCode === 403 || rec.code === "FORBIDDEN" || rec.code === "INSUFFICIENT_SCOPE") {
      return 403;
    }
  }
  return 401;
}

function safeCloseSocket(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
    return;
  }
  try {
    ws.close(code, reason.slice(0, 120));
  } catch {
    try {
      ws.terminate();
    } catch {
      // Ignore secondary terminate failures.
    }
  }
}

function sendFrame(ws: WebSocket, frame: BridgeFrame): boolean {
  if (ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  const validated = BridgeFrameSchema.safeParse(frame);
  if (!validated.success) {
    throw new ValidationError(`Attempted to send invalid bridge frame: ${validated.error.message}`);
  }
  ws.send(JSON.stringify(validated.data));
  return true;
}

function mapResultToExecutionStatus(status: JobResultPayload["status"]): {
  readonly execStatus: (typeof ExecutionStatus)[keyof typeof ExecutionStatus];
  readonly errorCode: string | null;
} {
  if (status === "SUCCEEDED") {
    return { execStatus: ExecutionStatus.COMPLETED, errorCode: null };
  }
  if (status === "ABORTED") {
    return { execStatus: ExecutionStatus.FAILED, errorCode: "JOB_ABORTED" };
  }
  return { execStatus: ExecutionStatus.FAILED, errorCode: "REMOTE_EXEC_FAILED" };
}

function buildEvidenceMetadataFooter(result: JobResultPayload): string {
  const lines = [
    "",
    "--- bridge_metadata ---",
    `job_id: ${result.job_id}`,
    `status: ${result.status}`,
    `evidence_truncated: ${String(result.evidence_truncated)}`
  ];
  if (result.summary.length > 0) {
    lines.push(`summary: ${result.summary}`);
  }
  if (result.diff_stat.length > 0) {
    lines.push(`diff_stat: ${result.diff_stat}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Creates the VPS-side WebSocket bridge server implementing WorkerBridgePort (FORK-1)
 * over /bridge/ws with session_epoch fencing, 2-phase lease tracking, heartbeat stall
 * detection, offline ABORT_JOB queueing, reconnect QUERY_JOB reconciliation, and EvidenceStore output.
 */
export function createOutboundBridge(options: OutboundBridgeOptions): OutboundBridge {
  const clock = options.clock ?? new SystemClock();
  const timers = options.timers ?? createDefaultBridgeTimers();
  const logger = options.logger;
  const session = options.session;
  const evidenceStore = options.evidenceStore;
  const outboxDispatcher = options.outboxDispatcher;
  const quotaPool =
    options.quotaPool ??
    createQuotaPoolService({
      session,
      clock,
      logger,
      defaultProvider: options.quotaProvider ?? DEFAULT_QUOTA_PROVIDER
    });
  const repos = createStorageRepositories(session);

  const enabled = options.enabled ?? options.config?.bridge.enabled ?? true;
  const sourceUrl = options.sourceUrl ?? DEFAULT_SOURCE_URL;
  const bridgePath = options.path ?? BRIDGE_WS_PATH;
  const maxPayloadBytes = options.maxPayloadBytes ?? BRIDGE_MAX_PAYLOAD_BYTES;
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const pingIntervalMs = options.pingIntervalMs ?? options.config?.bridge.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const pongDeadMs = options.pongDeadMs ?? options.config?.bridge.pongDeadMs ?? DEFAULT_PONG_DEAD_MS;
  const deliveredTimeoutMs =
    options.deliveredTimeoutMs ?? options.config?.bridge.deliveredTimeoutMs ?? DEFAULT_DELIVERED_TIMEOUT_MS;
  const execStartedTimeoutMs =
    options.execStartedTimeoutMs ?? options.config?.bridge.execStartedTimeoutMs ?? DEFAULT_EXEC_STARTED_TIMEOUT_MS;
  const heartbeatStallMs =
    options.heartbeatStallMs ?? options.config?.bridge.heartbeatStallMs ?? DEFAULT_HEARTBEAT_STALL_MS;
  const reconcileDeadlineMs =
    options.reconcileDeadlineMs ?? options.config?.reconcileDeadlineMs ?? DEFAULT_RECONCILE_DEADLINE_MS;
  const queryTimeoutMs = options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const maxPreHelloSocketsPerToken =
    options.maxPreHelloSocketsPerToken ?? DEFAULT_MAX_PRE_HELLO_SOCKETS_PER_TOKEN;
  const reconcileOnReconnect = options.reconcileOnReconnect ?? true;
  const quotaProvider = options.quotaProvider ?? DEFAULT_QUOTA_PROVIDER;

  const wss = new WebSocketServer({ noServer: true, maxPayload: maxPayloadBytes });

  const preHelloSocketsByToken = new Map<string, Set<WebSocket>>();
  const pendingUpgradeCountByToken = new Map<string, number>();
  const activeWorkers = new Map<string, ActiveWorkerSession>();
  const pendingDeliveries = new Map<string, PendingDelivery>();
  const trackedExecutionsByExecId = new Map<string, TrackedExecution>();
  const trackedExecutionsByKey = new Map<string, TrackedExecution>();
  const pendingQueries = new Map<string, PendingQuery>();
  const finalizedExecIds = new Set<string>();
  const MAX_FINALIZED_EXEC_IDS = 2_048;
  const markFinalizedExecId = (execId: string): void => {
    if (finalizedExecIds.has(execId)) {
      return;
    }
    finalizedExecIds.add(execId);
    while (finalizedExecIds.size > MAX_FINALIZED_EXEC_IDS) {
      const oldest = finalizedExecIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      finalizedExecIds.delete(oldest);
    }
  };
  const pendingAbortQueue: QueuedAbort[] = [];
  const MAX_PENDING_ABORTS = 256;
  const preHelloTimersBySocket = new Map<WebSocket, BridgeTimerHandle>();
  const reconcileTimersByTaskId = new Map<string, BridgeTimerHandle>();

  const execStartedListeners = createListenerRegistry<[BridgeExecStartedEvent]>(logger);
  const heartbeatListeners = createListenerRegistry<[BridgeHeartbeatEvent]>(logger);
  const completeListeners = createListenerRegistry<[BridgeCompletionEvent]>(logger);
  const quotaExhaustedListeners = createListenerRegistry<[BridgeQuotaEvent]>(logger);
  const pausedSleepListeners = createListenerRegistry<[BridgePausedSleepEvent]>(logger);
  const workerOfflineListeners = createListenerRegistry<[string, string]>(logger);

  let closing = false;
  let requestCounter = 0;

  const nextUniqueRequestId = (): string => {
    requestCounter += 1;
    return `${generateUuidV7(clock.nowMs())}-${requestCounter}`;
  };

  const trackPreHelloSocket = (tokenId: string, ws: WebSocket): void => {
    let set = preHelloSocketsByToken.get(tokenId);
    if (!set) {
      set = new Set<WebSocket>();
      preHelloSocketsByToken.set(tokenId, set);
    }
    set.add(ws);
  };

  const untrackPreHelloSocket = (tokenId: string, ws: WebSocket): void => {
    const set = preHelloSocketsByToken.get(tokenId);
    if (!set) {
      return;
    }
    set.delete(ws);
    if (set.size === 0) {
      preHelloSocketsByToken.delete(tokenId);
    }
  };

  const getPreHelloCount = (tokenId: string): number =>
    (preHelloSocketsByToken.get(tokenId)?.size ?? 0) + (pendingUpgradeCountByToken.get(tokenId) ?? 0);

  const clearExecutionTimers = (tracked: TrackedExecution): void => {
    if (tracked.execStartedTimer !== null) {
      timers.clearTimeout(tracked.execStartedTimer);
      tracked.execStartedTimer = null;
    }
    if (tracked.heartbeatStallTimer !== null) {
      timers.clearTimeout(tracked.heartbeatStallTimer);
      tracked.heartbeatStallTimer = null;
    }
  };

  const removeTrackedExecution = (execId: string): void => {
    const tracked = trackedExecutionsByExecId.get(execId);
    if (!tracked) {
      return;
    }
    clearExecutionTimers(tracked);
    trackedExecutionsByExecId.delete(execId);
    trackedExecutionsByKey.delete(tracked.idempotencyKey);
  };

  const scheduleReconcileEnforcementForTasks = (taskIds: readonly string[]): void => {
    if (closing || taskIds.length === 0) {
      return;
    }
    for (const taskId of taskIds) {
      if (reconcileTimersByTaskId.has(taskId)) {
        continue;
      }
      const handle = timers.setTimeout(() => {
        reconcileTimersByTaskId.delete(taskId);
        if (closing) {
          return;
        }
        try {
          enforceReconcileDeadlines({
            session,
            clock,
            outbox: outboxDispatcher,
            logger
          });
        } catch (err) {
          logger?.error("Failed enforcing reconcile deadlines on timer", {
            taskId,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }, reconcileDeadlineMs);
      reconcileTimersByTaskId.set(taskId, handle);
    }
  };

  const transitionExecutionToReconciling = (
    execId: string,
    execErrorCode: string,
    taskReason: string,
    tx?: WriteTx
  ): string | null => {
    const nowMs = clock.nowMs();
    const deadlineMs = nowMs + reconcileDeadlineMs;

    const apply = (wtx: WriteTx): string | null => {
      const execRow = repos.executions.getById(execId, wtx);
      if (!execRow || execRow.status !== ExecutionStatus.RUNNING) {
        return null;
      }
      wtx
        .prepare(
          `UPDATE executions
           SET status = 'RECONCILING', error_code = ?
           WHERE exec_id = ? AND status = 'RUNNING'`
        )
        .run(execErrorCode, execId);

      const taskRow = repos.tasks.getById(execRow.task_id, wtx);
      if (taskRow && taskRow.status === TaskStatus.RUNNING) {
        repos.tasks.transitionStatus(
          {
            task_id: execRow.task_id,
            status: TaskStatus.RECONCILING,
            reconcile_deadline_ms: deadlineMs,
            status_reason: taskReason,
            updated_at: nowMs
          },
          wtx
        );
        return execRow.task_id;
      }
      return null;
    };

    const transitionedTaskId = tx ? apply(tx) : session.withWriteTx(apply);
    removeTrackedExecution(execId);
    if (transitionedTaskId !== null) {
      scheduleReconcileEnforcementForTasks([transitionedTaskId]);
    }
    return transitionedTaskId;
  };

  const rejectSocketPendingPromises = (ws: WebSocket, reason: string): void => {
    for (const [key, pending] of [...pendingDeliveries.entries()]) {
      if (pending.socket !== ws) {
        continue;
      }
      timers.clearTimeout(pending.timer);
      pendingDeliveries.delete(key);
      pending.reject(new GuardrailError(reason, { code: "RUNNER_OFFLINE" }));
    }

    for (const [reqId, pending] of [...pendingQueries.entries()]) {
      if (pending.socket !== ws) {
        continue;
      }
      timers.clearTimeout(pending.timer);
      pendingQueries.delete(reqId);
      pending.reject(new GuardrailError(reason, { code: "RUNNER_OFFLINE" }));
    }
  };

  const markWorkerOffline = (workerId: string, closedSocket: WebSocket, reason: string): void => {
    const current = activeWorkers.get(workerId);
    if (!current || current.socket !== closedSocket) {
      return;
    }

    if (current.pingIntervalHandle !== null) {
      timers.clearInterval(current.pingIntervalHandle);
      current.pingIntervalHandle = null;
    }
    activeWorkers.delete(workerId);

    const transitionedTaskIds: string[] = [];
    const nowMs = clock.nowMs();
    const deadlineMs = nowMs + reconcileDeadlineMs;

    const affectedExecIds = new Set<string>();
    for (const tracked of trackedExecutionsByExecId.values()) {
      if (tracked.workerId === workerId) {
        affectedExecIds.add(tracked.execId);
      }
    }
    for (const [key, pending] of pendingDeliveries.entries()) {
      if (pending.workerId === workerId) {
        affectedExecIds.add(pending.req.exec_id);
        timers.clearTimeout(pending.timer);
        pendingDeliveries.delete(key);
        transitionExecutionToReconciling(pending.req.exec_id, reason, "RUNNER_OFFLINE");
        pending.reject(new GuardrailError(`Worker ${workerId} offline (${reason})`, { code: "RUNNER_OFFLINE" }));
      }
    }

    session.withWriteTx((wtx) => {
      const runningDbRows = wtx
        .prepare(
          `SELECT exec_id, task_id
           FROM executions
           WHERE execution_kind = ?
             AND status = 'RUNNING'
             AND worker_id = ?`
        )
        .all(ExecutionKind.REMOTE_ANTIGRAVITY, workerId) as Array<{
        readonly exec_id: unknown;
        readonly task_id: unknown;
      }>;

      for (const row of runningDbRows) {
        if (typeof row.exec_id === "string") {
          affectedExecIds.add(row.exec_id);
        }
      }

      for (const execId of affectedExecIds) {
        const execRow = repos.executions.getById(execId, wtx);
        if (!execRow || execRow.status !== ExecutionStatus.RUNNING) {
          continue;
        }
        wtx
          .prepare(
            `UPDATE executions
             SET status = 'RECONCILING', error_code = ?
             WHERE exec_id = ? AND status = 'RUNNING'`
          )
          .run(reason, execId);

        const taskRow = repos.tasks.getById(execRow.task_id, wtx);
        if (taskRow && taskRow.status === TaskStatus.RUNNING) {
          wtx
            .prepare(
              `UPDATE tasks
               SET status = 'RECONCILING',
                   reconcile_deadline_ms = ?,
                   status_reason = 'RUNNER_OFFLINE',
                   updated_at = ?
               WHERE task_id = ? AND status = 'RUNNING'`
            )
            .run(deadlineMs, nowMs, execRow.task_id);
          transitionedTaskIds.push(execRow.task_id);
        }
      }
    });

    for (const execId of affectedExecIds) {
      removeTrackedExecution(execId);
    }

    rejectSocketPendingPromises(closedSocket, `Worker ${workerId} disconnected (${reason})`);
    scheduleReconcileEnforcementForTasks(transitionedTaskIds);
    logger?.warn("Workstation bridge worker marked RUNNER_OFFLINE", {
      workerId,
      reason,
      reconcilingExecutions: affectedExecIds.size
    });
    workerOfflineListeners.emit(workerId, reason);
  };

  const armHeartbeatStallTimer = (tracked: TrackedExecution): void => {
    if (tracked.heartbeatStallTimer !== null) {
      timers.clearTimeout(tracked.heartbeatStallTimer);
      tracked.heartbeatStallTimer = null;
    }
    tracked.heartbeatStallTimer = timers.setTimeout(() => {
      tracked.heartbeatStallTimer = null;
      if (closing) {
        return;
      }
      const taskId = transitionExecutionToReconciling(
        tracked.execId,
        "HEARTBEAT_STALL",
        "HEARTBEAT_STALL"
      );
      logger?.warn("Remote execution transitioned to RECONCILING after heartbeat stall", {
        execId: tracked.execId,
        jobId: tracked.jobId,
        workerId: tracked.workerId,
        taskId,
        heartbeatStallMs
      });
    }, heartbeatStallMs);
  };

  const isExecutionOwnedByWorker = (
    execId: string,
    senderWorkerId: string | undefined,
    dbWorkerId: string | null | undefined,
    options?: { readonly allowUnassignedReconciling?: boolean }
  ): boolean => {
    if (!senderWorkerId) {
      return false;
    }
    const trackedOwner = trackedExecutionsByExecId.get(execId)?.workerId;
    let owner = trackedOwner ?? dbWorkerId ?? null;
    if (owner === null) {
      const outboxOwner = session.withReadTx(
        (tx) =>
          tx
            .prepare(
              `SELECT remote_ref
               FROM outbox_effects
               WHERE exec_id = ? AND effect_kind = 'antigravity_dispatch' AND remote_ref IS NOT NULL
               ORDER BY created_at DESC LIMIT 1`
            )
            .get(execId) as { readonly remote_ref?: unknown } | undefined
      );
      if (typeof outboxOwner?.remote_ref === "string" && outboxOwner.remote_ref.length > 0) {
        owner = outboxOwner.remote_ref;
      }
    }
    if (owner === null) {
      if (options?.allowUnassignedReconciling) {
        return true;
      }
      logger?.warn("Rejected bridge frame for execution without owning worker", {
        execId,
        senderWorkerId
      });
      return false;
    }
    if (owner !== senderWorkerId) {
      logger?.warn("Rejected bridge frame from non-owning worker", {
        execId,
        ownerWorkerId: owner,
        senderWorkerId
      });
      return false;
    }
    return true;
  };

  const validateRemoteExecutionFrame = (
    dbExec: {
      readonly exec_id: string;
      readonly execution_kind: string;
      readonly idempotency_key: string;
      readonly status: string;
      readonly worker_id: string | null;
      readonly account_id: string | null;
    },
    frame: {
      readonly idempotency_key: string;
      readonly account_id?: string;
    },
    senderWorkerId: string | undefined,
    options?: { readonly allowUnassignedReconciling?: boolean }
  ): boolean => {
    if (dbExec.execution_kind !== ExecutionKind.REMOTE_ANTIGRAVITY) {
      logger?.warn("Rejected bridge frame targeting non-remote execution", {
        execId: dbExec.exec_id,
        executionKind: dbExec.execution_kind,
        senderWorkerId
      });
      return false;
    }
    if (frame.idempotency_key !== dbExec.idempotency_key) {
      logger?.warn("Rejected bridge frame with mismatched idempotency_key", {
        execId: dbExec.exec_id,
        expectedKey: dbExec.idempotency_key,
        receivedKey: frame.idempotency_key,
        senderWorkerId
      });
      return false;
    }
    if (
      frame.account_id !== undefined &&
      dbExec.account_id !== null &&
      frame.account_id !== dbExec.account_id
    ) {
      logger?.warn("Rejected bridge frame with mismatched account_id", {
        execId: dbExec.exec_id,
        expectedAccountId: dbExec.account_id,
        receivedAccountId: frame.account_id,
        senderWorkerId
      });
      return false;
    }
    return isExecutionOwnedByWorker(dbExec.exec_id, senderWorkerId, dbExec.worker_id, {
      allowUnassignedReconciling:
        options?.allowUnassignedReconciling === true && dbExec.status === ExecutionStatus.RECONCILING
    });
  };

  const handleDelivered = (workerSession: ActiveWorkerSession, frame: DeliveredFrame): void => {
    const pending = pendingDeliveries.get(frame.idempotency_key);
    if (!pending) {
      logger?.debug("Received DELIVERED frame with no active delivery waiter", {
        workerId: workerSession.workerId,
        idempotencyKey: frame.idempotency_key
      });
      return;
    }
    if (pending.socket !== workerSession.socket || pending.workerId !== workerSession.workerId) {
      logger?.warn("Rejected DELIVERED frame from mismatched worker/socket", {
        expectedWorkerId: pending.workerId,
        actualWorkerId: workerSession.workerId,
        idempotencyKey: frame.idempotency_key
      });
      return;
    }
    if (pending.req.job_id !== frame.job_id || pending.req.exec_id !== frame.exec_id) {
      logger?.warn("Mismatched DELIVERED frame identifiers ignored", {
        expectedJobId: pending.req.job_id,
        actualJobId: frame.job_id,
        expectedExecId: pending.req.exec_id,
        actualExecId: frame.exec_id
      });
      return;
    }

    timers.clearTimeout(pending.timer);
    pendingDeliveries.delete(frame.idempotency_key);

    outboxDispatcher.recordAck({
      idempotencyKey: frame.idempotency_key,
      remoteRef: workerSession.workerId,
      nowMs: clock.nowMs(),
      completeExecution: false,
      completeTask: false
    });

    const tracked: TrackedExecution = {
      execId: pending.req.exec_id,
      taskId: pending.req.task_id,
      jobId: pending.req.job_id,
      idempotencyKey: pending.req.idempotency_key,
      accountId: pending.req.account_id,
      workerId: workerSession.workerId,
      execStartedTimer: null,
      heartbeatStallTimer: null
    };

    tracked.execStartedTimer = timers.setTimeout(() => {
      tracked.execStartedTimer = null;
      if (closing) {
        return;
      }
      const current = activeWorkers.get(tracked.workerId);
      if (current && current.socket === workerSession.socket) {
        markWorkerOffline(tracked.workerId, current.socket, "EXEC_STARTED_TIMEOUT");
        safeCloseSocket(current.socket, BRIDGE_CLOSE_EXEC_STARTED_TIMEOUT, "EXEC_STARTED_TIMEOUT");
      } else {
        transitionExecutionToReconciling(tracked.execId, "EXEC_STARTED_TIMEOUT", "RUNNER_OFFLINE");
      }
    }, execStartedTimeoutMs);

    trackedExecutionsByExecId.set(tracked.execId, tracked);
    trackedExecutionsByKey.set(tracked.idempotencyKey, tracked);

    pending.resolve({
      deliveredAtMs: frame.received_at_ms,
      workerId: workerSession.workerId
    });
  };

  const handleExecStarted = (workerSession: ActiveWorkerSession, frame: ExecStartedFrame): void => {
    const preExec = repos.executions.getById(frame.exec_id);
    if (!preExec || !validateRemoteExecutionFrame(preExec, frame, workerSession.workerId)) {
      return;
    }
    let tracked = trackedExecutionsByExecId.get(frame.exec_id);
    if (tracked) {
      if (tracked.execStartedTimer !== null) {
        timers.clearTimeout(tracked.execStartedTimer);
        tracked.execStartedTimer = null;
      }
      tracked.workerId = workerSession.workerId;
    } else {
      const dbExec = repos.executions.getById(frame.exec_id);
      if (dbExec) {
        tracked = {
          execId: dbExec.exec_id,
          taskId: dbExec.task_id,
          jobId: frame.job_id,
          idempotencyKey: frame.idempotency_key,
          accountId: frame.account_id,
          workerId: workerSession.workerId,
          execStartedTimer: null,
          heartbeatStallTimer: null
        };
        trackedExecutionsByExecId.set(tracked.execId, tracked);
        trackedExecutionsByKey.set(tracked.idempotencyKey, tracked);
      }
    }

    const nowMs = clock.nowMs();
    session.withWriteTx((wtx) => {
      const dbExec = repos.executions.getById(frame.exec_id, wtx);
      if (!dbExec) {
        return;
      }
      wtx
        .prepare(
          `UPDATE executions
           SET status = CASE WHEN status = 'RECONCILING' THEN 'RUNNING' ELSE status END,
               worker_id = ?,
               remote_job_id = COALESCE(remote_job_id, ?),
               error_code = CASE WHEN status = 'RECONCILING' THEN NULL ELSE error_code END
           WHERE exec_id = ? AND status IN ('RUNNING', 'RECONCILING')`
        )
        .run(workerSession.workerId, frame.job_id, frame.exec_id);

      const dbTask = repos.tasks.getById(dbExec.task_id, wtx);
      if (dbTask && dbTask.status === TaskStatus.RECONCILING) {
        repos.tasks.transitionStatus(
          {
            task_id: dbTask.task_id,
            status: TaskStatus.RUNNING,
            reconcile_deadline_ms: null,
            status_reason: "EXEC_STARTED_RESUMED",
            updated_at: nowMs
          },
          wtx
        );
      }
    });

    if (tracked) {
      armHeartbeatStallTimer(tracked);
    }

    execStartedListeners.emit({
      job_id: frame.job_id,
      exec_id: frame.exec_id,
      idempotency_key: frame.idempotency_key,
      account_id: frame.account_id,
      worktree_path: frame.worktree_path,
      started_at_ms: frame.started_at_ms
    });
  };

  const handleHeartbeat = (workerSession: ActiveWorkerSession, frame: HeartbeatFrame): void => {
    const preExec = repos.executions.getById(frame.exec_id);
    if (!preExec || !validateRemoteExecutionFrame(preExec, frame, workerSession.workerId)) {
      return;
    }
    const tracked = trackedExecutionsByExecId.get(frame.exec_id);
    if (tracked) {
      tracked.workerId = workerSession.workerId;
      armHeartbeatStallTimer(tracked);
    }

    repos.executions.updateHeartbeat({
      exec_id: frame.exec_id,
      last_heartbeat_at: frame.sent_at_ms,
      heartbeat_phase: frame.phase,
      worker_id: workerSession.workerId
    });

    heartbeatListeners.emit({
      job_id: frame.job_id,
      exec_id: frame.exec_id,
      idempotency_key: frame.idempotency_key,
      phase: frame.phase,
      stream_events_delta: frame.stream_events_delta,
      elapsed_ms: frame.elapsed_ms,
      sent_at_ms: frame.sent_at_ms
    });
  };

  const applyJobCompletion = (
    result: JobResultPayload,
    senderWorkerId?: string,
    options?: { readonly allowUnassignedReconciling?: boolean }
  ): void => {
    if (finalizedExecIds.has(result.exec_id)) {
      removeTrackedExecution(result.exec_id);
      logger?.debug("Ignoring duplicate terminal job result", {
        execId: result.exec_id,
        jobId: result.job_id
      });
      return;
    }

    const existingExec = repos.executions.getById(result.exec_id);
    if (!existingExec) {
      logger?.warn("Ignoring JOB_RESULT for unknown exec_id", {
        execId: result.exec_id,
        jobId: result.job_id
      });
      return;
    }
    if (!validateRemoteExecutionFrame(existingExec, result, senderWorkerId, options)) {
      return;
    }
    removeTrackedExecution(result.exec_id);
    if (
      existingExec.status !== ExecutionStatus.RUNNING &&
      existingExec.status !== ExecutionStatus.RECONCILING
    ) {
      markFinalizedExecId(result.exec_id);
      logger?.debug("Execution already terminal before JOB_RESULT arrival", {
        execId: result.exec_id,
        status: existingExec.status
      });
      return;
    }

    const existingTask = repos.tasks.getById(existingExec.task_id);
    if (existingTask && existingTask.status === TaskStatus.QUARANTINED_MANUAL) {
      markFinalizedExecId(result.exec_id);
      logger?.warn("Ignoring late JOB_RESULT for already QUARANTINED_MANUAL task", {
        execId: result.exec_id,
        taskId: existingTask.task_id
      });
      return;
    }

    const safeCommand = result.command.trim().length > 0 ? result.command : "agy-remote";
    const vpsNowMs = clock.nowMs();
    const vpsNowIso = clock.nowIsoUtc();
    const writer = evidenceStore.openWriter(result.exec_id, safeCommand, {
      startedIsoUtc: vpsNowIso
    });
    if (result.evidence_chunk_utf8.length > 0) {
      writer.write(result.evidence_chunk_utf8);
    }
    if (result.summary.length > 0 || result.diff_stat.length > 0 || result.evidence_truncated) {
      writer.write(buildEvidenceMetadataFooter(result));
    }
    writer.finalize(result.exit_code, vpsNowIso);

    let verifiedHeader: VerifiedEvidenceHeader | null = null;
    let evidenceVerifyError: string | null = null;
    try {
      verifiedHeader = evidenceStore.verifyEvidenceHeader(writer.filePath);
    } catch (err) {
      evidenceVerifyError = err instanceof Error ? err.message : String(err);
    }

    const evidenceGatePassed =
      result.status === "SUCCEEDED" &&
      result.exit_code === 0 &&
      verifiedHeader !== null &&
      verifiedHeader.exitCode === 0 &&
      verifiedHeader.byteSize > HEADER_BYTES;

    const mapped = mapResultToExecutionStatus(result.status);
    const effectiveExecStatus =
      result.status === "SUCCEEDED" && !evidenceGatePassed ? ExecutionStatus.FAILED : mapped.execStatus;
    const effectiveErrorCode =
      result.status === "SUCCEEDED" && !evidenceGatePassed
        ? "EVIDENCE_GATE_FAILED"
        : mapped.errorCode;
    const effectiveErrorSummary =
      result.status === "SUCCEEDED" && !evidenceGatePassed
        ? evidenceVerifyError ??
          (result.exit_code !== 0
            ? `Completion Evidence Gate rejected non-zero exit_code=${result.exit_code}`
            : "Completion Evidence Gate rejected empty 0-byte evidence body")
        : result.status === "SUCCEEDED"
          ? null
          : result.summary || null;

    session.withWriteTx((wtx) => {
      const dbExec = repos.executions.getById(result.exec_id, wtx);
      if (dbExec) {
        if (evidenceGatePassed) {
          wtx
            .prepare(
              `UPDATE outbox_effects
               SET status = 'ACKED',
                   external_ack_at = COALESCE(external_ack_at, ?),
                   updated_at = ?
               WHERE exec_id = ?
                 AND effect_kind = 'antigravity_dispatch'
                 AND status IN ('PENDING', 'DISPATCHING')`
            )
            .run(vpsNowMs, vpsNowMs, result.exec_id);
        }

        repos.executions.complete(
          {
            exec_id: result.exec_id,
            status: effectiveExecStatus,
            finished_at: vpsNowMs,
            evidence_path: writer.filePath,
            exit_code: result.exit_code,
            remote_job_id: result.job_id,
            error_code: effectiveErrorCode,
            error_summary: effectiveErrorSummary
          },
          wtx
        );

        const dbTask = repos.tasks.getById(dbExec.task_id, wtx);
        if (
          dbTask &&
          (dbTask.status === TaskStatus.RECONCILING || dbTask.status === TaskStatus.RUNNING)
        ) {
          const wasReconciling = dbTask.status === TaskStatus.RECONCILING;
          if (evidenceGatePassed) {
            const pendingActionOutbox = wtx
              .prepare(
                `SELECT 1
                 FROM outbox_effects
                 WHERE task_id = ?
                   AND effect_kind NOT IN ('discord_notice', 'http_callback')
                   AND status IN ('AWAITING_APPROVAL', 'PENDING', 'DISPATCHING')
                 LIMIT 1`
              )
              .get(dbTask.task_id);
            const activeSiblingExecution = wtx
              .prepare(
                `SELECT 1
                 FROM executions
                 WHERE task_id = ?
                   AND exec_id != ?
                   AND status IN ('RUNNING', 'RECONCILING')
                 LIMIT 1`
              )
              .get(dbTask.task_id, result.exec_id);

            if (pendingActionOutbox === undefined && activeSiblingExecution === undefined) {
              repos.tasks.transitionStatus(
                {
                  task_id: dbTask.task_id,
                  status: TaskStatus.COMPLETED,
                  reconcile_deadline_ms: null,
                  status_reason: wasReconciling ? "RECONCILED_JOB_SUCCEEDED" : "REMOTE_JOB_SUCCEEDED",
                  completed_at: vpsNowMs,
                  updated_at: vpsNowMs
                },
                wtx
              );
            } else if (wasReconciling) {
              repos.tasks.transitionStatus(
                {
                  task_id: dbTask.task_id,
                  status: TaskStatus.RUNNING,
                  reconcile_deadline_ms: null,
                  status_reason: "RECONCILED_RUNNING",
                  updated_at: vpsNowMs
                },
                wtx
              );
            }
          } else {
            repos.tasks.transitionStatus(
              {
                task_id: dbTask.task_id,
                status: TaskStatus.FAILED,
                reconcile_deadline_ms: null,
                status_reason:
                  result.status === "SUCCEEDED"
                    ? "EVIDENCE_GATE_FAILED"
                    : wasReconciling
                      ? "RECONCILED_JOB_FAILED"
                      : "REMOTE_JOB_FAILED",
                completed_at: vpsNowMs,
                updated_at: vpsNowMs
              },
              wtx
            );
          }
        }
      }

      if (evidenceGatePassed) {
        resetAccountOpaqueErrors(wtx, result.account_id, vpsNowMs);
        clearQuotaSleepAlertIfEmpty(wtx, vpsNowMs);
      }
    });

    markFinalizedExecId(result.exec_id);

    completeListeners.emit({
      job_id: result.job_id,
      exec_id: result.exec_id,
      idempotency_key: result.idempotency_key,
      account_id: result.account_id,
      status: evidenceGatePassed ? result.status : "FAILED",
      exit_code: result.exit_code,
      command: result.command,
      summary: result.summary,
      diff_stat: result.diff_stat,
      evidence_chunk_utf8: result.evidence_chunk_utf8,
      evidence_truncated: result.evidence_truncated,
      finished_at_ms: result.finished_at_ms
    });
  };

  const applyQuotaExhausted = (
    frame: Omit<QuotaExhaustedFrame, "type">,
    senderWorkerId?: string,
    options?: { readonly allowUnassignedReconciling?: boolean }
  ): void => {
    if (finalizedExecIds.has(frame.exec_id)) {
      removeTrackedExecution(frame.exec_id);
      return;
    }

    const dbExec = repos.executions.getById(frame.exec_id);
    if (!dbExec) {
      logger?.warn("Ignoring QUOTA_EXHAUSTED for unknown exec_id", {
        execId: frame.exec_id,
        jobId: frame.job_id
      });
      return;
    }
    if (!validateRemoteExecutionFrame(dbExec, frame, senderWorkerId, options)) {
      return;
    }
    removeTrackedExecution(frame.exec_id);
    if (
      dbExec.status !== ExecutionStatus.RUNNING &&
      dbExec.status !== ExecutionStatus.RECONCILING
    ) {
      markFinalizedExecId(frame.exec_id);
      return;
    }

    const vpsNowMs = clock.nowMs();
    session.withWriteTx((wtx) => {
      const exhaustion = quotaPool.recordQuotaExhaustion(
        {
          accountId: frame.account_id,
          provider: quotaProvider,
          execId: frame.exec_id,
          taskId: dbExec.task_id,
          retryAfterMs: frame.retry_after_ms,
          opaqueError: frame.opaque_error,
          errorCode: frame.error_code,
          vpsNowMs
        },
        wtx
      );
      if (exhaustion.emitCoalescedInfo) {
        outboxDispatcher.stageNoticeOutbox(
          {
            execId: frame.exec_id,
            taskId: dbExec.task_id,
            idempotencyKey: `quota_sleep_info:${frame.exec_id}:${vpsNowMs}`,
            effectKind: OutboxEffectKind.DISCORD_NOTICE,
            targetChannel: "discord:alerts",
            payload: {
              severity: "INFO",
              title: "Worker quota pool exhausted; task entering SLEEPING_QUOTA",
              body: `Account "${frame.account_id}" hit ${frame.error_code}. Coalesced SLEEPING_QUOTA alerts active.`
            },
            nowMs: vpsNowMs
          },
          wtx
        );
      }
      wtx
        .prepare("UPDATE tasks SET reconcile_deadline_ms = NULL WHERE task_id = ? AND status != 'RECONCILING'")
        .run(dbExec.task_id);
    });

    markFinalizedExecId(frame.exec_id);

    quotaExhaustedListeners.emit({
      job_id: frame.job_id,
      exec_id: frame.exec_id,
      idempotency_key: frame.idempotency_key,
      account_id: frame.account_id,
      retry_after_ms: frame.retry_after_ms,
      opaque_error: frame.opaque_error,
      error_code: frame.error_code,
      ...(frame.error_kind !== undefined ? { error_kind: frame.error_kind } : {}),
      occurred_at_ms: frame.occurred_at_ms
    });
  };

  const applyPausedSleep = (
    frame: Omit<PausedSleepFrame, "type">,
    senderWorkerId?: string,
    options?: { readonly allowUnassignedReconciling?: boolean }
  ): void => {
    if (finalizedExecIds.has(frame.exec_id)) {
      removeTrackedExecution(frame.exec_id);
      return;
    }

    const dbExec = repos.executions.getById(frame.exec_id);
    if (!dbExec) {
      logger?.warn("Ignoring PAUSED_SLEEP for unknown exec_id", {
        execId: frame.exec_id,
        jobId: frame.job_id
      });
      return;
    }
    if (!validateRemoteExecutionFrame(dbExec, frame, senderWorkerId, options)) {
      return;
    }
    removeTrackedExecution(frame.exec_id);
    if (
      dbExec.status !== ExecutionStatus.RUNNING &&
      dbExec.status !== ExecutionStatus.RECONCILING
    ) {
      markFinalizedExecId(frame.exec_id);
      return;
    }

    const nowMs = clock.nowMs();
    session.withWriteTx((wtx) => {
      repos.executions.complete(
        {
          exec_id: frame.exec_id,
          status: ExecutionStatus.FAILED,
          finished_at: nowMs,
          error_code: "PAUSED_SLEEP",
          error_summary: `Workstation sleep jump detected (${frame.detected_jump_ms} ms, ${frame.action_taken})`
        },
        wtx
      );

      wtx
        .prepare(
          `UPDATE outbox_effects
           SET status = 'FAILED', updated_at = ?
           WHERE exec_id = ? AND status IN ('PENDING', 'DISPATCHING')`
        )
        .run(nowMs, frame.exec_id);

      repos.tasks.transitionStatus(
        {
          task_id: dbExec.task_id,
          status: TaskStatus.QUEUED,
          status_reason: "PAUSED_SLEEP",
          reconcile_deadline_ms: null,
          updated_at: nowMs
        },
        wtx
      );
    });

    markFinalizedExecId(frame.exec_id);

    pausedSleepListeners.emit({
      job_id: frame.job_id,
      exec_id: frame.exec_id,
      idempotency_key: frame.idempotency_key,
      detected_jump_ms: frame.detected_jump_ms,
      action_taken: frame.action_taken,
      occurred_at_ms: frame.occurred_at_ms
    });
  };

  const applyReconcileQueryOutcome = (
    frame: QueryJobResponseFrame,
    senderWorkerId?: string,
    options?: { readonly allowUnassignedReconciling?: boolean }
  ): void => {
    if ((frame.state === "COMPLETED" || frame.state === "FAILED" || frame.state === "ABORTED") && frame.result) {
      if (frame.result.idempotency_key !== frame.idempotency_key || frame.result.job_id !== frame.job_id) {
        logger?.warn("Rejected QUERY_JOB_RESPONSE with mismatched nested result correlation", {
          workerId: senderWorkerId,
          frameJobId: frame.job_id,
          resultJobId: frame.result.job_id,
          frameKey: frame.idempotency_key,
          resultKey: frame.result.idempotency_key
        });
        return;
      }
      applyJobCompletion(frame.result, senderWorkerId, options);
      return;
    }
    if (frame.state === "QUOTA_EXHAUSTED" && frame.quota) {
      if (frame.quota.idempotency_key !== frame.idempotency_key || frame.quota.job_id !== frame.job_id) {
        logger?.warn("Rejected QUERY_JOB_RESPONSE with mismatched nested quota correlation", {
          workerId: senderWorkerId,
          frameJobId: frame.job_id,
          quotaJobId: frame.quota.job_id,
          frameKey: frame.idempotency_key,
          quotaKey: frame.quota.idempotency_key
        });
        return;
      }
      applyQuotaExhausted(frame.quota, senderWorkerId, options);
      return;
    }

    const dbExec = repos.executions.getByIdempotencyKey(frame.idempotency_key);
    if (!dbExec) {
      return;
    }
    if (!validateRemoteExecutionFrame(dbExec, frame, senderWorkerId, options)) {
      return;
    }

    if (frame.state === "PAUSED_SLEEP") {
      applyPausedSleep(
        {
          job_id: frame.job_id,
          exec_id: dbExec.exec_id,
          idempotency_key: frame.idempotency_key,
          detected_jump_ms: 15_001,
          action_taken: "ABORTED_LOCAL_CHILD",
          occurred_at_ms: frame.responded_at_ms
        },
        senderWorkerId,
        options
      );
      return;
    }

    if (
      (frame.state === "RUNNING" || frame.state === "RECEIVED") &&
      dbExec.status === ExecutionStatus.RECONCILING
    ) {
      const nowMs = clock.nowMs();
      const resolvedWorkerId = dbExec.worker_id ?? senderWorkerId ?? "unknown";
      session.withWriteTx((wtx) => {
        wtx
          .prepare(
            `UPDATE executions
             SET status = 'RUNNING',
                 error_code = NULL,
                 worker_id = COALESCE(worker_id, ?)
             WHERE exec_id = ? AND status = 'RECONCILING'`
          )
          .run(senderWorkerId ?? dbExec.worker_id, dbExec.exec_id);

        const dbTask = repos.tasks.getById(dbExec.task_id, wtx);
        if (dbTask && dbTask.status === TaskStatus.RECONCILING) {
          repos.tasks.transitionStatus(
            {
              task_id: dbTask.task_id,
              status: TaskStatus.RUNNING,
              reconcile_deadline_ms: null,
              status_reason: "RECONCILED_RUNNING",
              updated_at: nowMs
            },
            wtx
          );
        }
      });

      const tracked: TrackedExecution = {
        execId: dbExec.exec_id,
        taskId: dbExec.task_id,
        jobId: frame.job_id,
        idempotencyKey: frame.idempotency_key,
        accountId: dbExec.account_id ?? "unknown",
        workerId: resolvedWorkerId,
        execStartedTimer: null,
        heartbeatStallTimer: null
      };
      trackedExecutionsByExecId.set(tracked.execId, tracked);
      trackedExecutionsByKey.set(tracked.idempotencyKey, tracked);
      armHeartbeatStallTimer(tracked);
    }
  };

  const handleQueryJobResponse = (workerSession: ActiveWorkerSession, frame: QueryJobResponseFrame): void => {
    const pending = pendingQueries.get(frame.request_id);
    if (!pending) {
      logger?.warn("Rejected unsolicited QUERY_JOB_RESPONSE without matching pending query", {
        workerId: workerSession.workerId,
        requestId: frame.request_id,
        jobId: frame.job_id
      });
      return;
    }
    if (pending.socket !== workerSession.socket) {
      logger?.warn("Rejected QUERY_JOB_RESPONSE from mismatched worker socket", {
        workerId: workerSession.workerId,
        requestId: frame.request_id
      });
      return;
    }
    if (frame.idempotency_key !== pending.idempotencyKey || frame.job_id !== pending.jobId) {
      logger?.warn("Rejected QUERY_JOB_RESPONSE with mismatched idempotency_key or job_id", {
        workerId: workerSession.workerId,
        requestId: frame.request_id,
        expectedJobId: pending.jobId,
        actualJobId: frame.job_id,
        expectedKey: pending.idempotencyKey,
        actualKey: frame.idempotency_key
      });
      return;
    }
    timers.clearTimeout(pending.timer);
    pendingQueries.delete(frame.request_id);

    applyReconcileQueryOutcome(frame, workerSession.workerId, { allowUnassignedReconciling: true });

    pending.resolve({
      request_id: frame.request_id,
      idempotency_key: frame.idempotency_key,
      job_id: frame.job_id,
      state: frame.state,
      ...(frame.result !== undefined ? { result: frame.result } : {}),
      ...(frame.quota !== undefined
        ? {
            quota: {
              job_id: frame.quota.job_id,
              exec_id: frame.quota.exec_id,
              idempotency_key: frame.quota.idempotency_key,
              account_id: frame.quota.account_id,
              retry_after_ms: frame.quota.retry_after_ms,
              opaque_error: frame.quota.opaque_error,
              error_code: frame.quota.error_code,
              ...(frame.quota.error_kind !== undefined ? { error_kind: frame.quota.error_kind } : {}),
              occurred_at_ms: frame.quota.occurred_at_ms
            }
          }
        : {}),
      responded_at_ms: frame.responded_at_ms
    });
  };

  const handlePong = (workerSession: ActiveWorkerSession, frame: PongFrame): void => {
    workerSession.lastPongAtMs = clock.nowMs();
    for (const seq of [...workerSession.pendingPingSeqs]) {
      if (seq <= frame.seq) {
        workerSession.pendingPingSeqs.delete(seq);
      }
    }
  };

  const flushQueuedAborts = (workerSession: ActiveWorkerSession): void => {
    for (let i = 0; i < pendingAbortQueue.length; ) {
      const queued = pendingAbortQueue[i]!;
      if (queued.targetWorkerId !== null && queued.targetWorkerId !== workerSession.workerId) {
        i += 1;
        continue;
      }
      if (sendFrame(workerSession.socket, queued.frame)) {
        pendingAbortQueue.splice(i, 1);
      } else {
        break;
      }
    }
  };

  const sendQueryJobOnSession = (
    workerSession: ActiveWorkerSession,
    idempotencyKey: string,
    jobId: string
  ): Promise<BridgeQueryJobResult> => {
    const requestId = nextUniqueRequestId();
    return new Promise<BridgeQueryJobResult>((resolve, reject) => {
      const timer = timers.setTimeout(() => {
        pendingQueries.delete(requestId);
        reject(
          new GuardrailError(`QUERY_JOB timeout for job ${jobId} (${idempotencyKey})`, {
            code: "QUERY_JOB_TIMEOUT"
          })
        );
      }, queryTimeoutMs);

      pendingQueries.set(requestId, {
        requestId,
        idempotencyKey,
        jobId,
        socket: workerSession.socket,
        timer,
        resolve,
        reject
      });

      try {
        const sent = sendFrame(workerSession.socket, {
          type: "QUERY_JOB",
          request_id: requestId,
          idempotency_key: idempotencyKey,
          job_id: jobId,
          sent_at_ms: clock.nowMs()
        });
        if (!sent) {
          timers.clearTimeout(timer);
          pendingQueries.delete(requestId);
          reject(new GuardrailError("Worker socket is not open for QUERY_JOB", { code: "RUNNER_OFFLINE" }));
        }
      } catch (err) {
        timers.clearTimeout(timer);
        pendingQueries.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const reconcileWorkerOnReconnect = (workerSession: ActiveWorkerSession): void => {
    if (!reconcileOnReconnect || closing) {
      return;
    }

    const reconcilingRows = session.withReadTx((rtx) =>
      rtx
        .prepare(
          `SELECT e.exec_id, e.idempotency_key, e.remote_job_id
           FROM executions e
           JOIN tasks t ON t.task_id = e.task_id
           WHERE e.execution_kind = ?
             AND e.status = 'RECONCILING'
             AND t.status = 'RECONCILING'
             AND (e.worker_id = ? OR e.worker_id IS NULL)
           ORDER BY e.started_at ASC`
        )
        .all(ExecutionKind.REMOTE_ANTIGRAVITY, workerSession.workerId) as Array<{
        readonly exec_id: unknown;
        readonly idempotency_key: unknown;
        readonly remote_job_id: unknown;
      }>
    );

    for (const row of reconcilingRows) {
      if (typeof row.exec_id !== "string" || typeof row.idempotency_key !== "string") {
        continue;
      }
      const jobId =
        typeof row.remote_job_id === "string" && row.remote_job_id.length > 0
          ? row.remote_job_id
          : row.exec_id;
      void sendQueryJobOnSession(workerSession, row.idempotency_key, jobId).catch((err) => {
        logger?.warn("Reconnect QUERY_JOB failed", {
          workerId: workerSession.workerId,
          execId: row.exec_id,
          idempotencyKey: row.idempotency_key,
          error: err instanceof Error ? err.message : String(err)
        });
      });
    }
  };

  const startKeepalive = (workerSession: ActiveWorkerSession): void => {
    workerSession.pingIntervalHandle = timers.setInterval(() => {
      if (closing) {
        return;
      }
      const current = activeWorkers.get(workerSession.workerId);
      if (!current || current.socket !== workerSession.socket) {
        if (workerSession.pingIntervalHandle !== null) {
          timers.clearInterval(workerSession.pingIntervalHandle);
          workerSession.pingIntervalHandle = null;
        }
        return;
      }

      const nowMs = clock.nowMs();
      if (
        workerSession.pendingPingSeqs.size >= 2 &&
        nowMs - workerSession.lastPongAtMs >= pongDeadMs
      ) {
        markWorkerOffline(workerSession.workerId, workerSession.socket, "PONG_TIMEOUT");
        safeCloseSocket(workerSession.socket, BRIDGE_CLOSE_PONG_TIMEOUT, "PONG_TIMEOUT");
        return;
      }

      const seq = workerSession.nextPingSeq;
      workerSession.nextPingSeq += 1;
      workerSession.pendingPingSeqs.add(seq);
      try {
        sendFrame(workerSession.socket, {
          type: "PING",
          seq,
          sent_at_ms: nowMs
        });
      } catch (err) {
        logger?.warn("Failed sending bridge PING", {
          workerId: workerSession.workerId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }, pingIntervalMs);
  };

  const handleWorkerHello = (
    ws: WebSocket,
    token: BridgeAuthenticatedToken,
    frame: WorkerHelloFrame
  ): ActiveWorkerSession | null => {
    if (frame.worker_id !== token.id) {
      logger?.warn("Rejected WORKER_HELLO due to worker_id/token mismatch", {
        tokenId: token.id,
        claimedWorkerId: frame.worker_id
      });
      safeCloseSocket(ws, BRIDGE_CLOSE_WORKER_ID_MISMATCH, "WORKER_ID_MISMATCH");
      return null;
    }

    const nowMs = clock.nowMs();
    const metaKey = `${DAEMON_META_EPOCH_PREFIX}${frame.worker_id}`;
    const fenceResult = session.withWriteTx((tx): { readonly ok: true } | { readonly ok: false; readonly floor: number } => {
      const existingRaw = repos.daemonMeta.getValue(metaKey, tx);
      const parsedPersisted = existingRaw !== undefined ? Number.parseInt(existingRaw, 10) : 0;
      const persistedFloor =
        Number.isSafeInteger(parsedPersisted) && parsedPersisted >= 0 ? parsedPersisted : 0;
      const activeEpoch = activeWorkers.get(frame.worker_id)?.sessionEpoch ?? 0;
      const floor = Math.max(persistedFloor, activeEpoch);

      if (frame.session_epoch <= floor) {
        return { ok: false, floor };
      }

      repos.daemonMeta.set(metaKey, String(frame.session_epoch), nowMs, tx);
      return { ok: true };
    });

    if (!fenceResult.ok) {
      logger?.warn("Rejected WORKER_HELLO with stale session_epoch", {
        workerId: frame.worker_id,
        incomingEpoch: frame.session_epoch,
        vpsFloor: fenceResult.floor
      });
      safeCloseSocket(ws, BRIDGE_CLOSE_STALE_EPOCH, `STALE_SESSION_EPOCH:${fenceResult.floor}`);
      return null;
    }

    const priorSession = activeWorkers.get(frame.worker_id);
    const newSession: ActiveWorkerSession = {
      workerId: frame.worker_id,
      socket: ws,
      sessionEpoch: frame.session_epoch,
      availableAccounts: frame.available_accounts,
      supportedHarnesses: frame.supported_harnesses,
      multiProfileSupported: frame.multi_profile_supported,
      pendingPingSeqs: new Set<number>(),
      nextPingSeq: 1,
      lastPongAtMs: nowMs,
      pingIntervalHandle: null
    };

    // Update activeWorkers BEFORE closing prior zombie socket so its close handler sees active.socket !== closedSocket.
    activeWorkers.set(frame.worker_id, newSession);

    if (priorSession) {
      if (priorSession.pingIntervalHandle !== null) {
        timers.clearInterval(priorSession.pingIntervalHandle);
        priorSession.pingIntervalHandle = null;
      }
      for (const [key, pending] of [...pendingDeliveries.entries()]) {
        if (pending.socket !== priorSession.socket) {
          continue;
        }
        timers.clearTimeout(pending.timer);
        pendingDeliveries.delete(key);
        transitionExecutionToReconciling(pending.req.exec_id, "SUPERSEDED_BY_NEW_EPOCH", "RUNNER_OFFLINE");
        pending.reject(new GuardrailError("SUPERSEDED_BY_NEW_EPOCH", { code: "RUNNER_OFFLINE" }));
      }
      for (const tracked of [...trackedExecutionsByExecId.values()]) {
        if (tracked.workerId === priorSession.workerId) {
          transitionExecutionToReconciling(tracked.execId, "SUPERSEDED_BY_NEW_EPOCH", "RUNNER_OFFLINE");
        }
      }
      const runningDbRows = session.withReadTx((rtx) =>
        rtx
          .prepare(
            `SELECT exec_id
             FROM executions
             WHERE execution_kind = ?
               AND status = 'RUNNING'
               AND worker_id = ?`
          )
          .all(ExecutionKind.REMOTE_ANTIGRAVITY, priorSession.workerId) as Array<{ readonly exec_id: unknown }>
      );
      for (const row of runningDbRows) {
        if (typeof row.exec_id === "string" && row.exec_id.length > 0) {
          transitionExecutionToReconciling(row.exec_id, "SUPERSEDED_BY_NEW_EPOCH", "RUNNER_OFFLINE");
        }
      }
      rejectSocketPendingPromises(priorSession.socket, "SUPERSEDED_BY_NEW_EPOCH");
      safeCloseSocket(priorSession.socket, BRIDGE_CLOSE_SUPERSEDED, "SUPERSEDED_BY_NEW_EPOCH");
    }

    startKeepalive(newSession);
    flushQueuedAborts(newSession);
    reconcileWorkerOnReconnect(newSession);
    logger?.info("Workstation bridge worker authenticated", {
      workerId: newSession.workerId,
      sessionEpoch: newSession.sessionEpoch,
      availableAccounts: newSession.availableAccounts.length
    });
    return newSession;
  };

  const handleAuthenticatedFrame = (workerSession: ActiveWorkerSession, frame: BridgeFrame): void => {
    switch (frame.type) {
      case "PONG":
        handlePong(workerSession, frame);
        return;
      case "DELIVERED":
        handleDelivered(workerSession, frame);
        return;
      case "EXEC_STARTED":
        handleExecStarted(workerSession, frame);
        return;
      case "HEARTBEAT":
        handleHeartbeat(workerSession, frame);
        return;
      case "JOB_RESULT":
        applyJobCompletion(frame, workerSession.workerId);
        return;
      case "QUOTA_EXHAUSTED":
        applyQuotaExhausted(frame, workerSession.workerId);
        return;
      case "PAUSED_SLEEP":
        applyPausedSleep(frame, workerSession.workerId);
        return;
      case "QUERY_JOB_RESPONSE":
        handleQueryJobResponse(workerSession, frame);
        return;
      case "WORKER_HELLO":
        logger?.warn("Unexpected duplicate WORKER_HELLO on active socket", {
          workerId: workerSession.workerId
        });
        safeCloseSocket(workerSession.socket, BRIDGE_CLOSE_INVALID_FRAME, "DUPLICATE_WORKER_HELLO");
        return;
      default:
        logger?.warn("Unsupported upstream bridge frame from workstation", {
          workerId: workerSession.workerId,
          type: frame.type
        });
        safeCloseSocket(workerSession.socket, BRIDGE_CLOSE_INVALID_FRAME, "UNEXPECTED_FRAME_TYPE");
    }
  };

  const attachSocketLifecycle = (ws: WebSocket, token: BridgeAuthenticatedToken): void => {
    if (getPreHelloCount(token.id) >= maxPreHelloSocketsPerToken) {
      safeCloseSocket(ws, BRIDGE_CLOSE_TOO_MANY_HANDSHAKES, "TOO_MANY_PENDING_HANDSHAKES");
      return;
    }

    trackPreHelloSocket(token.id, ws);
    let workerSession: ActiveWorkerSession | null = null;
    let helloTimer: BridgeTimerHandle | null = timers.setTimeout(() => {
      helloTimer = null;
      preHelloTimersBySocket.delete(ws);
      untrackPreHelloSocket(token.id, ws);
      if (workerSession === null) {
        safeCloseSocket(ws, BRIDGE_CLOSE_HELLO_TIMEOUT, "WORKER_HELLO_TIMEOUT");
      }
    }, helloTimeoutMs);
    preHelloTimersBySocket.set(ws, helloTimer);

    const clearHelloTimer = (): void => {
      if (helloTimer !== null) {
        timers.clearTimeout(helloTimer);
        helloTimer = null;
      }
      preHelloTimersBySocket.delete(ws);
      untrackPreHelloSocket(token.id, ws);
    };

    ws.on("message", (rawData: RawData, isBinary: boolean) => {
      if (closing) {
        return;
      }
      if (isBinary) {
        clearHelloTimer();
        safeCloseSocket(ws, BRIDGE_CLOSE_INVALID_FRAME, "BINARY_FRAMES_UNSUPPORTED");
        return;
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawDataToUtf8(rawData));
      } catch {
        clearHelloTimer();
        safeCloseSocket(ws, BRIDGE_CLOSE_INVALID_FRAME, "INVALID_JSON");
        return;
      }

      const parsed = BridgeFrameSchema.safeParse(rawJson);
      if (!parsed.success) {
        logger?.warn("Rejected invalid bridge control frame", {
          tokenId: token.id,
          issues: parsed.error.issues.map((i) => i.message)
        });
        clearHelloTimer();
        safeCloseSocket(ws, BRIDGE_CLOSE_INVALID_FRAME, "INVALID_BRIDGE_FRAME");
        return;
      }

      try {
        if (workerSession === null) {
          clearHelloTimer();
          if (parsed.data.type !== "WORKER_HELLO") {
            safeCloseSocket(ws, BRIDGE_CLOSE_INVALID_FRAME, "EXPECTED_WORKER_HELLO");
            return;
          }
          workerSession = handleWorkerHello(ws, token, parsed.data);
          return;
        }

        const current = activeWorkers.get(workerSession.workerId);
        if (!current || current.socket !== ws) {
          logger?.debug("Ignoring bridge frame from superseded or offline socket", {
            workerId: workerSession.workerId,
            frameType: parsed.data.type
          });
          return;
        }

        handleAuthenticatedFrame(workerSession, parsed.data);
      } catch (err) {
        logger?.error("Unhandled error processing bridge WebSocket frame", {
          tokenId: token.id,
          frameType: parsed.data.type,
          error: err instanceof Error ? err.message : String(err)
        });
        clearHelloTimer();
        safeCloseSocket(ws, BRIDGE_CLOSE_INVALID_FRAME, "INTERNAL_FRAME_ERROR");
      }
    });

    ws.on("close", (code: number, reasonBuf: Buffer) => {
      clearHelloTimer();
      if (closing) {
        return;
      }
      if (workerSession === null) {
        return;
      }
      const current = activeWorkers.get(workerSession.workerId);
      if (!current || current.socket !== ws) {
        // Guarded against 4008 superseded zombie socket close overwriting the newer active session.
        return;
      }
      const reason = reasonBuf.toString("utf8") || `WS_CLOSE_${code}`;
      markWorkerOffline(workerSession.workerId, ws, reason);
    });

    ws.on("error", (err: Error) => {
      logger?.warn("Workstation bridge socket error", {
        tokenId: token.id,
        workerId: workerSession?.workerId,
        error: err.message
      });
    });
  };

  const selectWorkerForDispatch = (accountId: string): ActiveWorkerSession | null => {
    const connected = [...activeWorkers.values()].filter(
      (entry) => entry.socket.readyState === WebSocket.OPEN
    );
    if (connected.length === 0) {
      return null;
    }
    const matchingAccount = connected.find((entry) => entry.availableAccounts.includes(accountId));
    return matchingAccount ?? connected[0] ?? null;
  };

  const getWorkerSessionEpoch = (workerId: string): number => {
    const active = activeWorkers.get(workerId)?.sessionEpoch ?? 0;
    const raw = repos.daemonMeta.getValue(`${DAEMON_META_EPOCH_PREFIX}${workerId}`);
    const persisted = raw !== undefined ? Number.parseInt(raw, 10) : 0;
    const safePersisted = Number.isSafeInteger(persisted) && persisted >= 0 ? persisted : 0;
    return Math.max(active, safePersisted);
  };

  return {
    path: bridgePath,
    enabled,

    async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
      if (safeParsePathname(request.url) !== bridgePath) {
        return false;
      }
      if (closing) {
        rejectHttpUpgrade(socket, 503, "Bridge shutting down", sourceUrl);
        return true;
      }
      if (!enabled) {
        rejectHttpUpgrade(socket, 503, "Outbound bridge disabled", sourceUrl);
        return true;
      }

      const authHeader = resolveBearerHeader(request);
      if (!authHeader || !/^Bearer\s+\S+/i.test(authHeader)) {
        rejectHttpUpgrade(socket, 401, "Missing Bearer token", sourceUrl);
        return true;
      }

      let token: BridgeAuthenticatedToken | null = null;
      try {
        token = await options.verifyUpgradeToken(authHeader);
      } catch (err) {
        const status = extractAuthFailureStatus(err);
        rejectHttpUpgrade(
          socket,
          status,
          status === 403 ? "Insufficient scope" : "Invalid Bearer token",
          sourceUrl
        );
        return true;
      }

      if (!token) {
        rejectHttpUpgrade(socket, 401, "Invalid Bearer token", sourceUrl);
        return true;
      }
      if (!token.scopes.includes("bridge_worker")) {
        rejectHttpUpgrade(socket, 403, "bridge_worker scope required", sourceUrl);
        return true;
      }

      if (getPreHelloCount(token.id) >= maxPreHelloSocketsPerToken) {
        rejectHttpUpgrade(socket, 429, "Too many pending bridge handshakes", sourceUrl);
        return true;
      }

      const prevPending = pendingUpgradeCountByToken.get(token.id) ?? 0;
      pendingUpgradeCountByToken.set(token.id, prevPending + 1);

      let pendingReleased = false;
      const releasePending = (): void => {
        if (pendingReleased) {
          return;
        }
        pendingReleased = true;
        const curPending = pendingUpgradeCountByToken.get(token.id) ?? 0;
        if (curPending <= 1) {
          pendingUpgradeCountByToken.delete(token.id);
        } else {
          pendingUpgradeCountByToken.set(token.id, curPending - 1);
        }
      };

      let upgraded = false;
      socket.once("close", releasePending);

      try {
        wss.handleUpgrade(request, socket, head, (ws) => {
          upgraded = true;
          socket.off("close", releasePending);
          releasePending();
          attachSocketLifecycle(ws, token);
        });
        if (!upgraded && (socket.destroyed || socket.writableEnded)) {
          socket.off("close", releasePending);
          releasePending();
        }
      } catch (err) {
        socket.off("close", releasePending);
        releasePending();
        rejectHttpUpgrade(socket, 400, err instanceof Error ? err.message : "Upgrade failed", sourceUrl);
      }

      return true;
    },

    dispatchJob(req: BridgeDispatchRequest): Promise<{ readonly deliveredAtMs: number; readonly workerId: string }> {
      if (closing) {
        return Promise.reject(new GuardrailError("Outbound bridge is closing", { code: "RUNNER_OFFLINE" }));
      }
      const worker = selectWorkerForDispatch(req.account_id);
      if (!worker) {
        return Promise.reject(
          new GuardrailError("No connected workstation worker available", { code: "RUNNER_OFFLINE" })
        );
      }

      const dispatchFrameRaw = {
        type: "JOB_DISPATCH" as const,
        job_id: req.job_id,
        exec_id: req.exec_id,
        task_id: req.task_id,
        project_id: req.project_id,
        idempotency_key: req.idempotency_key,
        account_id: req.account_id,
        harness_id: req.harness_id ?? "agy",
        ...(req.model_hint !== undefined ? { model_hint: req.model_hint } : {}),
        prompt: req.prompt,
        repo_ref: req.repo_ref,
        permissions_allow: [...req.permissions_allow],
        timeout_ms: req.timeout_ms,
        stream_idle_timeout_ms: req.stream_idle_timeout_ms,
        dispatched_at_ms: clock.nowMs()
      };

      const parsedFrame = JobDispatchFrameSchema.safeParse(dispatchFrameRaw);
      if (!parsedFrame.success) {
        return Promise.reject(
          new ValidationError(`Invalid BridgeDispatchRequest: ${parsedFrame.error.message}`)
        );
      }

      session.withWriteTx((wtx) => {
        wtx
          .prepare(
            `UPDATE executions
             SET worker_id = ?, remote_job_id = COALESCE(remote_job_id, ?)
             WHERE exec_id = ?`
          )
          .run(worker.workerId, req.job_id, req.exec_id);
      });

      return new Promise<{ readonly deliveredAtMs: number; readonly workerId: string }>((resolve, reject) => {
        const timer = timers.setTimeout(() => {
          pendingDeliveries.delete(req.idempotency_key);
          if (closing) {
            reject(new GuardrailError("Outbound bridge closed", { code: "RUNNER_OFFLINE" }));
            return;
          }
          transitionExecutionToReconciling(req.exec_id, "DELIVERED_TIMEOUT", "RUNNER_OFFLINE");
          const current = activeWorkers.get(worker.workerId);
          if (current && current.socket === worker.socket) {
            markWorkerOffline(worker.workerId, worker.socket, "DELIVERED_TIMEOUT");
            safeCloseSocket(worker.socket, BRIDGE_CLOSE_DELIVERED_TIMEOUT, "DELIVERED_TIMEOUT");
          }
          reject(
            new NarinError(`DELIVERED timeout (${deliveredTimeoutMs} ms) for job ${req.job_id}`, {
              code: "DELIVERED_TIMEOUT"
            })
          );
        }, deliveredTimeoutMs);

        pendingDeliveries.set(req.idempotency_key, {
          req,
          workerId: worker.workerId,
          socket: worker.socket,
          timer,
          resolve,
          reject
        });

        try {
          const sent = sendFrame(worker.socket, parsedFrame.data);
          if (!sent) {
            timers.clearTimeout(timer);
            pendingDeliveries.delete(req.idempotency_key);
            transitionExecutionToReconciling(req.exec_id, "RUNNER_OFFLINE", "RUNNER_OFFLINE");
            reject(new GuardrailError("Worker socket closed before JOB_DISPATCH send", { code: "RUNNER_OFFLINE" }));
          }
        } catch (err) {
          timers.clearTimeout(timer);
          pendingDeliveries.delete(req.idempotency_key);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },

    async abortJob(jobId: string, execId: string, reason: string): Promise<void> {
      const safeReason = reason.trim().length > 0 ? reason.slice(0, 256) : "ABORTED";
      const abortFrame: AbortJobFrame = {
        type: "ABORT_JOB",
        job_id: jobId,
        exec_id: execId,
        reason: safeReason,
        sent_at_ms: clock.nowMs()
      };
      const parsed = BridgeFrameSchema.safeParse(abortFrame);
      if (!parsed.success || parsed.data.type !== "ABORT_JOB") {
        throw new ValidationError(`Invalid ABORT_JOB frame: ${parsed.success ? "" : parsed.error.message}`);
      }
      const abortData = parsed.data;

      const tracked = trackedExecutionsByExecId.get(execId);
      const targetWorkerId = tracked?.workerId ?? repos.executions.getById(execId)?.worker_id ?? null;

      if (targetWorkerId !== null) {
        const worker = activeWorkers.get(targetWorkerId);
        if (worker && sendFrame(worker.socket, abortData)) {
          return;
        }
      } else {
        const firstOpen = [...activeWorkers.values()].find(
          (entry) => entry.socket.readyState === WebSocket.OPEN
        );
        if (firstOpen && sendFrame(firstOpen.socket, abortData)) {
          return;
        }
      }

      const existingIdx = pendingAbortQueue.findIndex(
        (q) => q.frame.job_id === abortData.job_id && q.frame.exec_id === abortData.exec_id
      );
      if (existingIdx !== -1) {
        pendingAbortQueue[existingIdx] = {
          targetWorkerId,
          frame: abortData
        };
        return;
      }
      if (pendingAbortQueue.length >= MAX_PENDING_ABORTS) {
        pendingAbortQueue.shift();
      }
      pendingAbortQueue.push({
        targetWorkerId,
        frame: abortData
      });
    },

    queryJob(idempotencyKey: string, jobId: string): Promise<BridgeQueryJobResult> {
      if (closing) {
        return Promise.reject(new GuardrailError("Outbound bridge is closing", { code: "RUNNER_OFFLINE" }));
      }
      const dbExec = repos.executions.getByIdempotencyKey(idempotencyKey);
      const targetWorker =
        (dbExec?.worker_id ? activeWorkers.get(dbExec.worker_id) : undefined) ??
        [...activeWorkers.values()].find((entry) => entry.socket.readyState === WebSocket.OPEN);

      if (!targetWorker || targetWorker.socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(
          new GuardrailError("No connected workstation worker available for QUERY_JOB", {
            code: "RUNNER_OFFLINE"
          })
        );
      }
      return sendQueryJobOnSession(targetWorker, idempotencyKey, jobId);
    },

    onExecStarted(cb: (event: BridgeExecStartedEvent) => void): () => void {
      return execStartedListeners.add(cb);
    },

    onHeartbeat(cb: (event: BridgeHeartbeatEvent) => void): () => void {
      return heartbeatListeners.add(cb);
    },

    onComplete(cb: (event: BridgeCompletionEvent) => void): () => void {
      return completeListeners.add(cb);
    },

    onQuotaExhausted(cb: (event: BridgeQuotaEvent) => void): () => void {
      return quotaExhaustedListeners.add(cb);
    },

    onPausedSleep(cb: (event: BridgePausedSleepEvent) => void): () => void {
      return pausedSleepListeners.add(cb);
    },

    onWorkerOffline(cb: (workerId: string, reason: string) => void): () => void {
      return workerOfflineListeners.add(cb);
    },

    isWorkerConnected(workerId?: string): boolean {
      if (workerId !== undefined) {
        const sessionEntry = activeWorkers.get(workerId);
        return sessionEntry !== undefined && sessionEntry.socket.readyState === WebSocket.OPEN;
      }
      for (const sessionEntry of activeWorkers.values()) {
        if (sessionEntry.socket.readyState === WebSocket.OPEN) {
          return true;
        }
      }
      return false;
    },

    getWorkerSessionEpoch,

    getConnectedWorkerIds(): readonly string[] {
      return [...activeWorkers.values()]
        .filter((entry) => entry.socket.readyState === WebSocket.OPEN)
        .map((entry) => entry.workerId);
    },

    getConnectedWorkerCapabilities(workerId: string): ConnectedWorkerCapabilities | null {
      const entry = activeWorkers.get(workerId);
      if (!entry || entry.socket.readyState !== WebSocket.OPEN) {
        return null;
      }
      return {
        workerId: entry.workerId,
        sessionEpoch: entry.sessionEpoch,
        availableAccounts: entry.availableAccounts,
        supportedHarnesses: entry.supportedHarnesses,
        multiProfileSupported: entry.multiProfileSupported
      };
    },

    getPendingAbortCount(): number {
      return pendingAbortQueue.length;
    },

    enforceReconcileDeadlines(): number {
      return enforceReconcileDeadlines({
        session,
        clock,
        outbox: outboxDispatcher,
        logger
      });
    },

    async close(): Promise<void> {
      if (closing) {
        return;
      }
      closing = true;

      for (const handle of reconcileTimersByTaskId.values()) {
        timers.clearTimeout(handle);
      }
      reconcileTimersByTaskId.clear();

      for (const [key, pending] of [...pendingDeliveries.entries()]) {
        timers.clearTimeout(pending.timer);
        pendingDeliveries.delete(key);
        pending.reject(new GuardrailError("Outbound bridge closed", { code: "RUNNER_OFFLINE" }));
      }

      for (const [reqId, pending] of [...pendingQueries.entries()]) {
        timers.clearTimeout(pending.timer);
        pendingQueries.delete(reqId);
        pending.reject(new GuardrailError("Outbound bridge closed", { code: "RUNNER_OFFLINE" }));
      }

      for (const tracked of [...trackedExecutionsByExecId.values()]) {
        clearExecutionTimers(tracked);
      }
      trackedExecutionsByExecId.clear();
      trackedExecutionsByKey.clear();

      for (const timerHandle of preHelloTimersBySocket.values()) {
        timers.clearTimeout(timerHandle);
      }
      preHelloTimersBySocket.clear();
      pendingAbortQueue.length = 0;

      for (const workerSession of [...activeWorkers.values()]) {
        if (workerSession.pingIntervalHandle !== null) {
          timers.clearInterval(workerSession.pingIntervalHandle);
          workerSession.pingIntervalHandle = null;
        }
        safeCloseSocket(workerSession.socket, 1001, "BRIDGE_SHUTDOWN");
      }
      activeWorkers.clear();

      for (const set of preHelloSocketsByToken.values()) {
        for (const ws of set) {
          safeCloseSocket(ws, 1001, "BRIDGE_SHUTDOWN");
        }
      }
      preHelloSocketsByToken.clear();
      pendingUpgradeCountByToken.clear();

      execStartedListeners.clear();
      heartbeatListeners.clear();
      completeListeners.clear();
      quotaExhaustedListeners.clear();
      pausedSleepListeners.clear();
      workerOfflineListeners.clear();

      await new Promise<void>((resolve) => {
        const forceTimer = globalThis.setTimeout(() => {
          for (const ws of wss.clients) {
            try {
              ws.terminate();
            } catch {
              // Ignore terminate failures during shutdown.
            }
          }
        }, 250);
        forceTimer.unref?.();
        wss.close(() => {
          globalThis.clearTimeout(forceTimer);
          resolve();
        });
      });
    }
  };
}
