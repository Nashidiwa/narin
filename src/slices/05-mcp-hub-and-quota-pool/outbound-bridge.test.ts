import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  AccountStatus,
  ExecutionKind,
  ExecutionStatus,
  OutboxEffectKind,
  OutboxStatus,
  SourceChannel,
  TaskStatus,
  TestClock,
  type BridgeCompletionEvent,
  type BridgeExecStartedEvent,
  type BridgeHeartbeatEvent,
  type BridgePausedSleepEvent,
  type BridgeQuotaEvent,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import {
  createEvidenceStore,
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import { createOutboxDispatcher } from "../02-guardrails-and-recovery/index.ts";
import {
  BRIDGE_CLOSE_DELIVERED_TIMEOUT,
  BRIDGE_CLOSE_EXEC_STARTED_TIMEOUT,
  BRIDGE_CLOSE_HELLO_TIMEOUT,
  BRIDGE_CLOSE_INVALID_FRAME,
  BRIDGE_CLOSE_PONG_TIMEOUT,
  BRIDGE_CLOSE_STALE_EPOCH,
  BRIDGE_CLOSE_SUPERSEDED,
  BRIDGE_CLOSE_WORKER_ID_MISMATCH,
  createOutboundBridge,
  type BridgeAuthenticatedToken,
  type BridgeTimerHandle,
  type BridgeTimers,
  type OutboundBridge
} from "./outbound-bridge.ts";
import { QUOTA_SLEEP_ALERT_META_KEY } from "./quota-pool.ts";

type FakeTimerEntry = {
  readonly id: number;
  readonly fn: () => void;
  readonly intervalMs: number | null;
  fireAtMs: number;
  cancelled: boolean;
};

function createFakeTimers(clock: TestClock): BridgeTimers & {
  advanceBy(ms: number): void;
  activeCount(): number;
} {
  let nextId = 1;
  const entries = new Map<number, FakeTimerEntry>();

  const runDue = (targetMs: number): void => {
    while (true) {
      let earliest: FakeTimerEntry | undefined;
      for (const entry of entries.values()) {
        if (entry.cancelled || entry.fireAtMs > targetMs) {
          continue;
        }
        if (!earliest || entry.fireAtMs < earliest.fireAtMs || (entry.fireAtMs === earliest.fireAtMs && entry.id < earliest.id)) {
          earliest = entry;
        }
      }
      if (!earliest) {
        break;
      }
      clock.setNowMs(Math.max(clock.nowMs(), earliest.fireAtMs));
      if (earliest.intervalMs !== null) {
        earliest.fireAtMs += earliest.intervalMs;
      } else {
        earliest.cancelled = true;
        entries.delete(earliest.id);
      }
      earliest.fn();
    }
    clock.setNowMs(Math.max(clock.nowMs(), targetMs));
  };

  return {
    setTimeout(fn: () => void, ms: number): BridgeTimerHandle {
      const id = nextId++;
      entries.set(id, {
        id,
        fn,
        intervalMs: null,
        fireAtMs: clock.nowMs() + ms,
        cancelled: false
      });
      return id;
    },
    clearTimeout(handle: BridgeTimerHandle): void {
      if (typeof handle !== "number") {
        return;
      }
      const entry = entries.get(handle);
      if (entry) {
        entry.cancelled = true;
        entries.delete(handle);
      }
    },
    setInterval(fn: () => void, ms: number): BridgeTimerHandle {
      const id = nextId++;
      entries.set(id, {
        id,
        fn,
        intervalMs: ms,
        fireAtMs: clock.nowMs() + ms,
        cancelled: false
      });
      return id;
    },
    clearInterval(handle: BridgeTimerHandle): void {
      if (typeof handle !== "number") {
        return;
      }
      const entry = entries.get(handle);
      if (entry) {
        entry.cancelled = true;
        entries.delete(handle);
      }
    },
    advanceBy(ms: number): void {
      runDue(clock.nowMs() + ms);
    },
    activeCount(): number {
      return entries.size;
    }
  };
}

function createSilentLogger(): Logger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    critical() {}
  };
}

type WsClientHelper = {
  readonly ws: WebSocket;
  sendJson(payload: unknown): void;
  nextFrame(timeoutMs?: number): Promise<Record<string, unknown>>;
  waitClose(timeoutMs?: number): Promise<{ readonly code: number; readonly reason: string }>;
  close(): Promise<void>;
};

async function connectWsClient(
  socketPath: string,
  headers: Record<string, string> = {},
  urlPath = "/bridge/ws"
): Promise<WsClientHelper> {
  const ws = new WebSocket(`ws://127.0.0.1${urlPath}`, {
    headers,
    createConnection: () => net.connect(socketPath)
  });
  const frameQueue: Array<Record<string, unknown>> = [];
  const frameWaiters: Array<(frame: Record<string, unknown>) => void> = [];
  let closedEvent: { readonly code: number; readonly reason: string } | null = null;
  const closeWaiters: Array<(ev: { readonly code: number; readonly reason: string }) => void> = [];

  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    const waiter = frameWaiters.shift();
    if (waiter) {
      waiter(parsed);
    } else {
      frameQueue.push(parsed);
    }
  });

  ws.on("close", (code, reasonBuf) => {
    closedEvent = { code, reason: reasonBuf.toString("utf8") };
    while (closeWaiters.length > 0) {
      closeWaiters.shift()!(closedEvent);
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onUnexpected = (_req: unknown, res: http.IncomingMessage) => {
      cleanup();
      reject(new Error(`HTTP_${res.statusCode ?? 0}`));
    };
    const cleanup = () => {
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("unexpected-response", onUnexpected);
    };
    ws.on("open", onOpen);
    ws.on("error", onError);
    ws.on("unexpected-response", onUnexpected);
  });

  const waitClose = (timeoutMs = 2000): Promise<{ readonly code: number; readonly reason: string }> => {
    if (closedEvent) {
      return Promise.resolve(closedEvent);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = closeWaiters.indexOf(onClose);
        if (idx >= 0) {
          closeWaiters.splice(idx, 1);
        }
        reject(new Error("Timed out waiting for WS close"));
      }, timeoutMs);
      const onClose = (ev: { readonly code: number; readonly reason: string }) => {
        clearTimeout(timer);
        resolve(ev);
      };
      closeWaiters.push(onClose);
    });
  };

  return {
    ws,
    sendJson(payload: unknown): void {
      ws.send(JSON.stringify(payload));
    },
    nextFrame(timeoutMs = 2000): Promise<Record<string, unknown>> {
      const queued = frameQueue.shift();
      if (queued) {
        return Promise.resolve(queued);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = frameWaiters.indexOf(onFrame);
          if (idx >= 0) {
            frameWaiters.splice(idx, 1);
          }
          reject(new Error("Timed out waiting for WS frame"));
        }, timeoutMs);
        const onFrame = (frame: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(frame);
        };
        frameWaiters.push(onFrame);
      });
    },
    waitClose,
    async close(): Promise<void> {
      if (ws.readyState === WebSocket.CLOSED) {
        return;
      }
      ws.close();
      await waitClose(2000).catch(() => {
        ws.terminate();
      });
    }
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("05/outbound-bridge WorkerBridgePort over /bridge/ws", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const servers: http.Server[] = [];
  const bridges: OutboundBridge[] = [];
  const clients: WsClientHelper[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      const client = clients.pop();
      if (client) {
        await client.close().catch(() => {});
      }
    }
    while (bridges.length > 0) {
      await bridges.pop()?.close();
    }
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  let socketCounter = 0;

  async function setupHarness(opts: {
    readonly enabled?: boolean;
    readonly maxPreHelloSocketsPerToken?: number;
    readonly reconcileOnReconnect?: boolean;
  } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-bridge-test-"));
    tempDirs.push(dir);
    const evidenceDir = path.join(dir, "evidence");
    const clock = new TestClock(1_700_000_000_000);
    const timers = createFakeTimers(clock);
    const logger = createSilentLogger();

    const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock, logger });
    sessions.push(session);
    runMigrations(session, clock);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "narin", now_ms: clock.nowMs() });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.READY,
      priority: 1,
      updated_at: clock.nowMs()
    });

    const evidenceStore = createEvidenceStore({ evidenceDir, clock, logger });
    const outboxDispatcher = createOutboxDispatcher({ session, clock, logger });

    const tokens = new Map<string, BridgeAuthenticatedToken>([
      ["Bearer valid-worker-token", { id: "worker-1", scopes: ["bridge_worker"] }],
      ["Bearer other-worker-token", { id: "worker-2", scopes: ["bridge_worker"] }],
      ["Bearer read-only-token", { id: "reader-1", scopes: ["read_only"] }]
    ]);

    const bridge = createOutboundBridge({
      session,
      evidenceStore,
      outboxDispatcher,
      verifyUpgradeToken: (header) => (header ? tokens.get(header) ?? null : null),
      enabled: opts.enabled,
      maxPreHelloSocketsPerToken: opts.maxPreHelloSocketsPerToken,
      reconcileOnReconnect: opts.reconcileOnReconnect,
      clock,
      timers,
      logger
    });
    bridges.push(bridge);

    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end("not found");
    });
    server.on("upgrade", (req, socket, head) => {
      void bridge.handleUpgrade(req, socket, head).then((handled) => {
        if (!handled && !socket.destroyed) {
          socket.destroy();
        }
      });
    });

    socketCounter += 1;
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\narin-bridge-test-${process.pid}-${socketCounter}-${Date.now()}`
        : path.join(dir, `bridge-${socketCounter}.sock`);

    await new Promise<void>((resolve) => {
      server.listen(socketPath, () => resolve());
    });
    servers.push(server);

    return {
      dir,
      evidenceDir,
      clock,
      timers,
      logger,
      session,
      repos,
      evidenceStore,
      outboxDispatcher,
      bridge,
      server,
      wsUrl: socketPath,
      tokens
    };
  }

  function stageRemoteDispatch(
    harness: Awaited<ReturnType<typeof setupHarness>>,
    ids: {
      readonly taskId: string;
      readonly execId: string;
      readonly jobId: string;
      readonly accountId?: string;
    }
  ) {
    const nowMs = harness.clock.nowMs();
    harness.repos.tasks.create({
      task_id: ids.taskId,
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: `fp-${ids.taskId}`,
      payload_json: "{}",
      now_ms: nowMs
    });
    const staged = harness.outboxDispatcher.stageEffect({
      execId: ids.execId,
      taskId: ids.taskId,
      accountId: ids.accountId ?? "acct-1",
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "workstation",
      remoteJobId: ids.jobId,
      payload: { action: "antigravity_dispatch", job_id: ids.jobId },
      nowMs
    });
    harness.outboxDispatcher.claimPendingOutbox(
      staged.outboxId,
      OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      undefined,
      nowMs
    );
    return staged;
  }

  async function authenticateWorker(
    wsUrl: string,
    tokenHeader: string,
    workerId: string,
    sessionEpoch: number,
    clock: TestClock
  ): Promise<WsClientHelper> {
    const client = await connectWsClient(wsUrl, { Authorization: tokenHeader });
    clients.push(client);
    client.sendJson({
      type: "WORKER_HELLO",
      worker_id: workerId,
      session_epoch: sessionEpoch,
      protocol_version: 1,
      available_accounts: ["acct-1"],
      supported_harnesses: ["agy"],
      multi_profile_supported: true,
      sent_at_ms: clock.nowMs()
    });
    await flushMicrotasks();
    return client;
  }

  it("gates upgrade by bridge.enabled, Bearer auth, bridge_worker scope, pre-HELLO bounds, handshake timeout, and frame validation", async () => {
    const disabled = await setupHarness({ enabled: false });
    await assert.rejects(
      () => connectWsClient(disabled.wsUrl, { Authorization: "Bearer valid-worker-token" }),
      /HTTP_503/
    );

    const h = await setupHarness({ maxPreHelloSocketsPerToken: 2 });
    await assert.rejects(() => connectWsClient(h.wsUrl), /HTTP_401/);
    await assert.rejects(() => connectWsClient(h.wsUrl, { Authorization: "Bearer bad-token" }), /HTTP_401/);
    await assert.rejects(
      () => connectWsClient(h.wsUrl, { Authorization: "Bearer read-only-token" }),
      /HTTP_403/
    );

    // Pre-HELLO bound: 2 open sockets allowed, 3rd rejected with HTTP 429.
    const pre1 = await connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" });
    clients.push(pre1);
    const pre2 = await connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" });
    clients.push(pre2);
    await assert.rejects(
      () => connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" }),
      /HTTP_429/
    );

    // Advancing 5_000 ms closes pre-HELLO sockets with 4002.
    h.timers.advanceBy(5_000);
    const close1 = await pre1.waitClose();
    const close2 = await pre2.waitClose();
    assert.equal(close1.code, BRIDGE_CLOSE_HELLO_TIMEOUT);
    assert.equal(close2.code, BRIDGE_CLOSE_HELLO_TIMEOUT);

    // First frame must be WORKER_HELLO.
    const nonHello = await connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" });
    clients.push(nonHello);
    nonHello.sendJson({ type: "PONG", seq: 1, sent_at_ms: h.clock.nowMs() });
    assert.equal((await nonHello.waitClose()).code, BRIDGE_CLOSE_INVALID_FRAME);

    // Invalid Zod frame closes with 4006.
    const badZod = await connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" });
    clients.push(badZod);
    badZod.sendJson({ type: "WORKER_HELLO", worker_id: "worker-1" });
    assert.equal((await badZod.waitClose()).code, BRIDGE_CLOSE_INVALID_FRAME);

    // Impersonating another worker_id closes with 4003.
    const mismatch = await connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" });
    clients.push(mismatch);
    mismatch.sendJson({
      type: "WORKER_HELLO",
      worker_id: "worker-2",
      session_epoch: 10,
      protocol_version: 1,
      available_accounts: ["acct-1"],
      multi_profile_supported: false,
      sent_at_ms: h.clock.nowMs()
    });
    assert.equal((await mismatch.waitClose()).code, BRIDGE_CLOSE_WORKER_ID_MISMATCH);
  });

  it("enforces monotonic session_epoch persistence in daemon_meta, 4009 stale fencing, 4008 zombie superseding, and PING/PONG timeout", async () => {
    const h = await setupHarness();
    const offlineEvents: Array<{ readonly workerId: string; readonly reason: string }> = [];
    h.bridge.onWorkerOffline?.((workerId, reason) => {
      offlineEvents.push({ workerId, reason });
    });

    const w1 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 10, h.clock);
    assert.equal(h.bridge.isWorkerConnected("worker-1"), true);
    assert.equal(h.bridge.getWorkerSessionEpoch("worker-1"), 10);
    assert.equal(h.repos.daemonMeta.getValue("bridge_session_epoch:worker-1"), "10");

    // Stale <= 10 epoch is rejected with 4009 STALE_SESSION_EPOCH:10 without disrupting w1.
    const stale = await connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" });
    clients.push(stale);
    stale.sendJson({
      type: "WORKER_HELLO",
      worker_id: "worker-1",
      session_epoch: 10,
      protocol_version: 1,
      available_accounts: ["acct-1"],
      multi_profile_supported: true,
      sent_at_ms: h.clock.nowMs()
    });
    const staleClose = await stale.waitClose();
    assert.equal(staleClose.code, BRIDGE_CLOSE_STALE_EPOCH);
    assert.equal(staleClose.reason, "STALE_SESSION_EPOCH:10");
    assert.equal(h.bridge.isWorkerConnected("worker-1"), true);

    // Higher epoch supersedes zombie w1 with 4008, and w1 close handler MUST NOT mark worker offline.
    const w2 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 12, h.clock);
    const w1Close = await w1.waitClose();
    assert.equal(w1Close.code, BRIDGE_CLOSE_SUPERSEDED);
    assert.equal(w1Close.reason, "SUPERSEDED_BY_NEW_EPOCH");
    await flushMicrotasks();
    assert.equal(h.bridge.isWorkerConnected("worker-1"), true);
    assert.equal(h.bridge.getWorkerSessionEpoch("worker-1"), 12);
    assert.equal(offlineEvents.length, 0);

    // Keepalive: PING every 15s; replying PONG keeps socket alive.
    h.timers.advanceBy(15_000);
    const ping1 = await w2.nextFrame();
    assert.equal(ping1.type, "PING");
    assert.equal(ping1.seq, 1);
    w2.sendJson({ type: "PONG", seq: 1, sent_at_ms: h.clock.nowMs() });
    await flushMicrotasks();

    // Missing 2 consecutive PONGs (>= 30s) closes socket and fires onWorkerOffline + RECONCILING.
    const staged = stageRemoteDispatch(h, {
      taskId: "task-pong",
      execId: "exec-pong",
      jobId: "job-pong"
    });
    const dispatchPromise = h.bridge.dispatchJob({
      job_id: "job-pong",
      exec_id: "exec-pong",
      task_id: "task-pong",
      project_id: "proj-1",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      prompt: "test pong",
      repo_ref: "main",
      permissions_allow: ["Bash(git:*)"],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    const dispatched = await w2.nextFrame();
    assert.equal(dispatched.type, "JOB_DISPATCH");
    w2.sendJson({
      type: "DELIVERED",
      job_id: "job-pong",
      exec_id: "exec-pong",
      idempotency_key: staged.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    await dispatchPromise;
    w2.sendJson({
      type: "EXEC_STARTED",
      job_id: "job-pong",
      exec_id: "exec-pong",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      worktree_path: "/tmp/wt-pong",
      started_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();

    h.timers.advanceBy(15_000);
    assert.equal((await w2.nextFrame()).type, "PING");
    h.timers.advanceBy(15_000);
    assert.equal((await w2.nextFrame()).type, "PING");
    h.timers.advanceBy(15_000);
    const deadClose = await w2.waitClose();
    assert.equal(deadClose.code, BRIDGE_CLOSE_PONG_TIMEOUT);
    assert.equal(h.bridge.isWorkerConnected("worker-1"), false);
    assert.equal(offlineEvents.length, 1);
    assert.equal(offlineEvents[0]?.reason, "PONG_TIMEOUT");
    assert.equal(h.repos.executions.getById("exec-pong")?.status, ExecutionStatus.RECONCILING);
    assert.equal(h.repos.tasks.getById("task-pong")?.status, TaskStatus.RECONCILING);

    // Persisted epoch in daemon_meta survives bridge restart.
    await h.bridge.close();
    const restartedBridge = createOutboundBridge({
      session: h.session,
      evidenceStore: h.evidenceStore,
      outboxDispatcher: h.outboxDispatcher,
      verifyUpgradeToken: (header) => (header ? h.tokens.get(header) ?? null : null),
      clock: h.clock,
      timers: h.timers,
      logger: h.logger
    });
    bridges.push(restartedBridge);
    assert.equal(restartedBridge.getWorkerSessionEpoch("worker-1"), 12);
  });

  it("enforces 2-phase DELIVERED (5s) + EXEC_STARTED (15s) lease and transitions missed leases to RECONCILING", async () => {
    const h = await setupHarness();
    const offlineEvents: Array<string> = [];
    h.bridge.onWorkerOffline?.((_id, reason) => offlineEvents.push(reason));

    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);

    // Case A: missed DELIVERED (> 5s).
    const stagedA = stageRemoteDispatch(h, {
      taskId: "task-deliv-to",
      execId: "exec-deliv-to",
      jobId: "job-deliv-to"
    });
    const dispatchA = h.bridge.dispatchJob({
      job_id: "job-deliv-to",
      exec_id: "exec-deliv-to",
      task_id: "task-deliv-to",
      project_id: "proj-1",
      idempotency_key: stagedA.idempotencyKey,
      account_id: "acct-1",
      prompt: "missed delivered",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    assert.equal((await w.nextFrame()).type, "JOB_DISPATCH");

    h.timers.advanceBy(5_000);
    await assert.rejects(() => dispatchA, /DELIVERED timeout/);
    assert.equal((await w.waitClose()).code, BRIDGE_CLOSE_DELIVERED_TIMEOUT);
    assert.equal(h.repos.executions.getById("exec-deliv-to")?.status, ExecutionStatus.RECONCILING);
    assert.equal(h.repos.tasks.getById("task-deliv-to")?.status, TaskStatus.RECONCILING);
    assert.equal(offlineEvents[0], "DELIVERED_TIMEOUT");

    // Case B: DELIVERED ACKs outbox without closing execution, then missed EXEC_STARTED (> 15s).
    const w2 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 2, h.clock);
    const reconnectQuery = await w2.nextFrame();
    assert.equal(reconnectQuery.type, "QUERY_JOB");
    assert.equal(reconnectQuery.idempotency_key, stagedA.idempotencyKey);

    const stagedB = stageRemoteDispatch(h, {
      taskId: "task-exec-to",
      execId: "exec-exec-to",
      jobId: "job-exec-to"
    });
    const dispatchB = h.bridge.dispatchJob({
      job_id: "job-exec-to",
      exec_id: "exec-exec-to",
      task_id: "task-exec-to",
      project_id: "proj-1",
      idempotency_key: stagedB.idempotencyKey,
      account_id: "acct-1",
      prompt: "missed exec started",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    assert.equal((await w2.nextFrame()).type, "JOB_DISPATCH");
    w2.sendJson({
      type: "DELIVERED",
      job_id: "job-exec-to",
      exec_id: "exec-exec-to",
      idempotency_key: stagedB.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    const deliveredMeta = await dispatchB;
    assert.equal(deliveredMeta.workerId, "worker-1");
    assert.equal(h.outboxDispatcher.getById(stagedB.outboxId)?.status, OutboxStatus.ACKED);
    assert.equal(h.repos.executions.getById("exec-exec-to")?.status, ExecutionStatus.RUNNING);
    assert.equal(h.repos.tasks.getById("task-exec-to")?.status, TaskStatus.RUNNING);

    h.timers.advanceBy(15_000);
    assert.equal((await w2.waitClose()).code, BRIDGE_CLOSE_EXEC_STARTED_TIMEOUT);
    assert.equal(h.repos.executions.getById("exec-exec-to")?.status, ExecutionStatus.RECONCILING);
    assert.equal(h.repos.tasks.getById("task-exec-to")?.status, TaskStatus.RECONCILING);
    assert.equal(offlineEvents[1], "EXEC_STARTED_TIMEOUT");
  });

  it("tracks HEARTBEAT updates, transitions 180s stall to RECONCILING, and unconditionally quarantines expired RECONCILING to QUARANTINED_MANUAL", async () => {
    const h = await setupHarness();
    // Add a second READY account to verify reconcile expiry NEVER auto-retries on another account.
    h.repos.accounts.upsert({
      account_id: "acct-2",
      label: "Backup",
      provider: "antigravity",
      profile_ref: "prof-2",
      status: AccountStatus.READY,
      priority: 2,
      updated_at: h.clock.nowMs()
    });

    const startedEvents: BridgeExecStartedEvent[] = [];
    const heartbeatEvents: BridgeHeartbeatEvent[] = [];
    h.bridge.onExecStarted((ev) => startedEvents.push(ev));
    h.bridge.onHeartbeat((ev) => heartbeatEvents.push(ev));

    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);
    const staged = stageRemoteDispatch(h, {
      taskId: "task-hb",
      execId: "exec-hb",
      jobId: "job-hb"
    });

    const p = h.bridge.dispatchJob({
      job_id: "job-hb",
      exec_id: "exec-hb",
      task_id: "task-hb",
      project_id: "proj-1",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      prompt: "heartbeat check",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 300_000,
      stream_idle_timeout_ms: 60_000
    });
    await w.nextFrame();
    w.sendJson({
      type: "DELIVERED",
      job_id: "job-hb",
      exec_id: "exec-hb",
      idempotency_key: staged.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    await p;

    w.sendJson({
      type: "EXEC_STARTED",
      job_id: "job-hb",
      exec_id: "exec-hb",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      worktree_path: "/tmp/wt-hb",
      started_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();
    assert.equal(startedEvents.length, 1);

    const advanceWithPongs = async (totalMs: number): Promise<void> => {
      const stepMs = 15_000;
      let remaining = totalMs;
      while (remaining > 0) {
        const chunk = Math.min(stepMs, remaining);
        h.timers.advanceBy(chunk);
        remaining -= chunk;
        await flushMicrotasks(2);
        if (chunk === stepMs && w.ws.readyState === WebSocket.OPEN) {
          const frame = await w.nextFrame();
          if (frame.type === "PING" && typeof frame.seq === "number") {
            w.sendJson({ type: "PONG", seq: frame.seq, sent_at_ms: h.clock.nowMs() });
            await flushMicrotasks(2);
          }
        }
      }
    };

    // Advance 100s with keepalive PONGs and send HEARTBEAT -> resets 180s stall timer and updates ExecutionRepo.
    await advanceWithPongs(100_000);
    w.sendJson({
      type: "HEARTBEAT",
      job_id: "job-hb",
      exec_id: "exec-hb",
      idempotency_key: staged.idempotencyKey,
      phase: "coding",
      stream_events_delta: 4,
      elapsed_ms: 100_000,
      sent_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();
    assert.equal(heartbeatEvents.length, 1);
    const execAfterHb = h.repos.executions.getById("exec-hb");
    assert.equal(execAfterHb?.last_heartbeat_at, h.clock.nowMs());
    assert.equal(execAfterHb?.heartbeat_phase, "coding");

    // Advance another 100s (total 200s from start, 100s since last heartbeat) -> still RUNNING!
    await advanceWithPongs(100_000);
    assert.equal(h.repos.executions.getById("exec-hb")?.status, ExecutionStatus.RUNNING);

    // Advance remaining 80s (180s silence since last heartbeat) -> RECONCILING (+900_000 ms).
    await advanceWithPongs(80_000);
    assert.equal(h.repos.executions.getById("exec-hb")?.status, ExecutionStatus.RECONCILING);
    const taskRec = h.repos.tasks.getById("task-hb");
    assert.equal(taskRec?.status, TaskStatus.RECONCILING);
    assert.equal(taskRec?.reconcile_deadline_ms, h.clock.nowMs() + 900_000);

    // Advance 900_000 ms -> expired RECONCILING transitions unconditionally -> QUARANTINED_MANUAL.
    h.timers.advanceBy(900_000);
    const taskExpired = h.repos.tasks.getById("task-hb");
    assert.equal(taskExpired?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(taskExpired?.status_reason, "RECONCILE_DEADLINE_EXPIRED");
    assert.equal(h.repos.executions.getById("exec-hb")?.status, ExecutionStatus.FAILED);
    assert.equal(h.repos.executions.getById("exec-hb")?.error_code, "RECONCILE_DEADLINE_EXPIRED");
  });

  it("queues ABORT_JOB offline and flushes on reconnect, supports QUERY_JOB, and reconciles RECONCILING tasks on reconnect", async () => {
    const h = await setupHarness();
    const completions: BridgeCompletionEvent[] = [];
    h.bridge.onComplete((ev) => completions.push(ev));

    const staged = stageRemoteDispatch(h, {
      taskId: "task-rec",
      execId: "exec-rec",
      jobId: "job-rec"
    });
    // Simulate a prior execution already in RECONCILING owned by worker-1.
    h.session.withWriteTx((tx) => {
      tx.prepare("UPDATE executions SET status = 'RECONCILING', worker_id = 'worker-1' WHERE exec_id = ?").run(
        "exec-rec"
      );
      tx.prepare(
        "UPDATE tasks SET status = 'RECONCILING', reconcile_deadline_ms = ?, status_reason = 'BOOT_REMOTE_RECONCILE' WHERE task_id = ?"
      ).run(h.clock.nowMs() + 900_000, "task-rec");
    });

    // Queue offline ABORT_JOB for another job while worker-1 is disconnected.
    await h.bridge.abortJob("job-offline-cancel", "exec-rec", "operator cancelled");
    assert.equal(h.bridge.getPendingAbortCount(), 1);

    // Reconnect worker-1: flushes ABORT_JOB and dispatches QUERY_JOB for exec-rec.
    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 5, h.clock);
    const frame1 = await w.nextFrame();
    const frame2 = await w.nextFrame();
    assert.equal(h.bridge.getPendingAbortCount(), 0);

    const byType = new Map<string, Record<string, unknown>>([
      [String(frame1.type), frame1],
      [String(frame2.type), frame2]
    ]);
    const abortFrame = byType.get("ABORT_JOB");
    const queryFrame = byType.get("QUERY_JOB");
    assert.ok(abortFrame, "Expected flushed ABORT_JOB frame");
    assert.equal(abortFrame.job_id, "job-offline-cancel");
    assert.ok(queryFrame, "Expected automatic reconcileOnReconnect QUERY_JOB frame");
    assert.equal(queryFrame.idempotency_key, staged.idempotencyKey);

    // Reply QUERY_JOB_RESPONSE with COMPLETED result -> writes evidence + resolves RECONCILING.
    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: queryFrame.request_id,
      idempotency_key: staged.idempotencyKey,
      job_id: "job-rec",
      state: "COMPLETED",
      result: {
        job_id: "job-rec",
        exec_id: "exec-rec",
        idempotency_key: staged.idempotencyKey,
        account_id: "acct-1",
        status: "SUCCEEDED",
        exit_code: 0,
        command: "agy -p -- fix bug",
        summary: "Fixed bug cleanly",
        diff_stat: "1 file changed",
        evidence_chunk_utf8: "stream-json output line\n",
        evidence_truncated: false,
        finished_at_ms: h.clock.nowMs()
      },
      responded_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();

    assert.equal(completions.length, 1);
    const completedExec = h.repos.executions.getById("exec-rec");
    assert.equal(completedExec?.status, ExecutionStatus.COMPLETED);
    assert.ok(completedExec?.evidence_path);
    const header = h.evidenceStore.verifyEvidenceHeader(completedExec.evidence_path);
    assert.equal(header.exitCode, 0);
    assert.equal(header.command, "agy -p -- fix bug");
    const taskAfter = h.repos.tasks.getById("task-rec");
    assert.equal(taskAfter?.status, TaskStatus.COMPLETED);
    assert.equal(taskAfter?.reconcile_deadline_ms, null);

    // Explicit queryJob() call returns BridgeQueryJobResult.
    const queryPromise = h.bridge.queryJob("exec-other:1", "job-other");
    const manualQuery = await w.nextFrame();
    assert.equal(manualQuery.type, "QUERY_JOB");
    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: manualQuery.request_id,
      idempotency_key: "exec-other:1",
      job_id: "job-other",
      state: "UNKNOWN",
      responded_at_ms: h.clock.nowMs()
    });
    const queryRes = await queryPromise;
    assert.equal(queryRes.state, "UNKNOWN");
  });

  it("handles JOB_RESULT evidence & opaque reset, QUOTA_EXHAUSTED rotation/sleep, and PAUSED_SLEEP without opaque or LoopBreaker increments", async () => {
    const h = await setupHarness();
    const completions: BridgeCompletionEvent[] = [];
    const quotaEvents: BridgeQuotaEvent[] = [];
    const sleepEvents: BridgePausedSleepEvent[] = [];
    h.bridge.onComplete((ev) => completions.push(ev));
    h.bridge.onQuotaExhausted((ev) => quotaEvents.push(ev));
    h.bridge.onPausedSleep((ev) => sleepEvents.push(ev));

    // Seed acct-1 with prior consecutive_opaque_errors = 2 and quota_sleep_alert_active = '1'.
    h.repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.READY,
      priority: 1,
      consecutive_opaque_errors: 2,
      updated_at: h.clock.nowMs()
    });
    h.repos.daemonMeta.set(QUOTA_SLEEP_ALERT_META_KEY, "1", h.clock.nowMs());

    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);

    // 1. JOB_RESULT SUCCEEDED -> EvidenceStore + resetAccountOpaqueErrors + clearQuotaSleepAlertIfEmpty.
    const s1 = stageRemoteDispatch(h, { taskId: "task-ok", execId: "exec-ok", jobId: "job-ok" });
    const d1 = h.bridge.dispatchJob({
      job_id: "job-ok",
      exec_id: "exec-ok",
      task_id: "task-ok",
      project_id: "proj-1",
      idempotency_key: s1.idempotencyKey,
      account_id: "acct-1",
      prompt: "run ok",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    await w.nextFrame();
    w.sendJson({
      type: "DELIVERED",
      job_id: "job-ok",
      exec_id: "exec-ok",
      idempotency_key: s1.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    await d1;

    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-ok",
      exec_id: "exec-ok",
      idempotency_key: s1.idempotencyKey,
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p -- test",
      summary: "All tests pass",
      diff_stat: "2 files changed",
      evidence_chunk_utf8: "ok output body",
      evidence_truncated: false,
      finished_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();

    assert.equal(completions.length, 1);
    const okExec = h.repos.executions.getById("exec-ok");
    assert.equal(okExec?.status, ExecutionStatus.COMPLETED);
    assert.ok(okExec?.evidence_path);
    const bodyText = fs.readFileSync(okExec.evidence_path, "utf8").slice(512);
    assert.ok(bodyText.includes("ok output body"));
    assert.ok(bodyText.includes("All tests pass"));
    assert.equal(h.repos.accounts.getById("acct-1")?.consecutive_opaque_errors, 0);
    assert.equal(h.repos.daemonMeta.getValue(QUOTA_SLEEP_ALERT_META_KEY), "0");

    // 2. PAUSED_SLEEP -> exec FAILED (PAUSED_SLEEP), task QUEUED (PAUSED_SLEEP), 0 opaque error increment, 0 loop_breaker_windows rows.
    h.repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.READY,
      priority: 1,
      consecutive_opaque_errors: 1,
      updated_at: h.clock.nowMs()
    });
    const s2 = stageRemoteDispatch(h, { taskId: "task-sleep", execId: "exec-sleep", jobId: "job-sleep" });
    const d2 = h.bridge.dispatchJob({
      job_id: "job-sleep",
      exec_id: "exec-sleep",
      task_id: "task-sleep",
      project_id: "proj-1",
      idempotency_key: s2.idempotencyKey,
      account_id: "acct-1",
      prompt: "run sleep",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    await w.nextFrame();
    w.sendJson({
      type: "DELIVERED",
      job_id: "job-sleep",
      exec_id: "exec-sleep",
      idempotency_key: s2.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    await d2;

    w.sendJson({
      type: "PAUSED_SLEEP",
      job_id: "job-sleep",
      exec_id: "exec-sleep",
      idempotency_key: s2.idempotencyKey,
      detected_jump_ms: 45_000,
      action_taken: "ABORTED_LOCAL_CHILD",
      occurred_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();

    assert.equal(sleepEvents.length, 1);
    assert.equal(h.repos.executions.getById("exec-sleep")?.status, ExecutionStatus.FAILED);
    assert.equal(h.repos.executions.getById("exec-sleep")?.error_code, "PAUSED_SLEEP");
    assert.equal(h.repos.tasks.getById("task-sleep")?.status, TaskStatus.QUEUED);
    assert.equal(h.repos.tasks.getById("task-sleep")?.status_reason, "PAUSED_SLEEP");
    assert.equal(h.repos.accounts.getById("acct-1")?.consecutive_opaque_errors, 1);
    assert.equal(h.repos.accounts.getById("acct-1")?.status, AccountStatus.READY);
    const lbCount = h.session.withReadTx((rtx) =>
      rtx.prepare("SELECT COUNT(*) AS cnt FROM loop_breaker_windows").get()
    ) as { readonly cnt: number };
    assert.equal(lbCount.cnt, 0);

    // 3. QUOTA_EXHAUSTED -> delegates to quota-pool (COOLDOWN + SLEEPING_QUOTA) & emits onQuotaExhausted.
    const s3 = stageRemoteDispatch(h, { taskId: "task-quota", execId: "exec-quota", jobId: "job-quota" });
    const d3 = h.bridge.dispatchJob({
      job_id: "job-quota",
      exec_id: "exec-quota",
      task_id: "task-quota",
      project_id: "proj-1",
      idempotency_key: s3.idempotencyKey,
      account_id: "acct-1",
      prompt: "run quota",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    await w.nextFrame();
    w.sendJson({
      type: "DELIVERED",
      job_id: "job-quota",
      exec_id: "exec-quota",
      idempotency_key: s3.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    await d3;

    w.sendJson({
      type: "QUOTA_EXHAUSTED",
      job_id: "job-quota",
      exec_id: "exec-quota",
      idempotency_key: s3.idempotencyKey,
      account_id: "acct-1",
      retry_after_ms: 20_000,
      opaque_error: false,
      error_code: "RATE_LIMIT_429",
      occurred_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();

    assert.equal(quotaEvents.length, 1);
    assert.equal(h.repos.executions.getById("exec-quota")?.status, ExecutionStatus.QUOTA_EXHAUSTED);
    assert.equal(h.repos.tasks.getById("task-quota")?.status, TaskStatus.SLEEPING_QUOTA);
    const acctAfterQuota = h.repos.accounts.getById("acct-1");
    assert.equal(acctAfterQuota?.status, AccountStatus.COOLDOWN);
    assert.equal(acctAfterQuota?.cooldown_until, h.clock.nowMs() + 25_000);
  });

  it("enforces maxPayload 2_621_440 cap, ignores non-/bridge/ws upgrades, reconciles QUOTA_EXHAUSTED/PAUSED_SLEEP via QUERY_JOB, and blocks late JOB_RESULT on QUARANTINED_MANUAL", async () => {
    const h = await setupHarness({ reconcileOnReconnect: false });
    const completions: BridgeCompletionEvent[] = [];
    const quotaEvents: BridgeQuotaEvent[] = [];
    const sleepEvents: BridgePausedSleepEvent[] = [];
    h.bridge.onComplete((ev) => completions.push(ev));
    h.bridge.onQuotaExhausted((ev) => quotaEvents.push(ev));
    h.bridge.onPausedSleep((ev) => sleepEvents.push(ev));

    // Non-/bridge/ws upgrade is not claimed by outbound bridge (server destroys unhandled upgrade).
    await assert.rejects(
      () => connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" }, "/other/ws"),
      /socket hang up|ECONNRESET|EPIPE/
    );

    // Oversized > 2_621_440-byte frame triggers WS 1009 (Message Too Big).
    const wBig = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);
    wBig.ws.send("x".repeat(2_621_441));
    const bigClose = await wBig.waitClose();
    assert.equal(bigClose.code, 1009);

    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 2, h.clock);

    // Late JOB_RESULT for already QUARANTINED_MANUAL task is ignored without overwriting status or writing evidence.
    const sq = stageRemoteDispatch(h, { taskId: "task-quar", execId: "exec-quar", jobId: "job-quar" });
    h.session.withWriteTx((tx) => {
      tx.prepare("UPDATE executions SET status = 'RECONCILING' WHERE exec_id = 'exec-quar'").run();
      tx.prepare(
        "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = 'RECONCILE_DEADLINE_EXPIRED' WHERE task_id = 'task-quar'"
      ).run();
    });
    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-quar",
      exec_id: "exec-quar",
      idempotency_key: sq.idempotencyKey,
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p -- late",
      summary: "late",
      diff_stat: "",
      evidence_chunk_utf8: "late body",
      evidence_truncated: false,
      finished_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();
    assert.equal(completions.length, 0);
    assert.equal(h.repos.tasks.getById("task-quar")?.status, TaskStatus.QUARANTINED_MANUAL);

    // QUERY_JOB_RESPONSE resolving PAUSED_SLEEP.
    const sp = stageRemoteDispatch(h, { taskId: "task-q-sleep", execId: "exec-q-sleep", jobId: "job-q-sleep" });
    h.session.withWriteTx((tx) => {
      tx.prepare("UPDATE executions SET status = 'RECONCILING', worker_id = 'worker-1' WHERE exec_id = 'exec-q-sleep'").run();
      tx.prepare(
        "UPDATE tasks SET status = 'RECONCILING', reconcile_deadline_ms = ? WHERE task_id = 'task-q-sleep'"
      ).run(h.clock.nowMs() + 900_000);
    });
    const qSleepPromise = h.bridge.queryJob(sp.idempotencyKey, "job-q-sleep");
    const qSleepReq = await w.nextFrame();
    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: qSleepReq.request_id,
      idempotency_key: sp.idempotencyKey,
      job_id: "job-q-sleep",
      state: "PAUSED_SLEEP",
      responded_at_ms: h.clock.nowMs()
    });
    await qSleepPromise;
    assert.equal(sleepEvents.length, 1);
    assert.equal(h.repos.tasks.getById("task-q-sleep")?.status, TaskStatus.QUEUED);
    assert.equal(h.repos.tasks.getById("task-q-sleep")?.reconcile_deadline_ms, null);

    // QUERY_JOB_RESPONSE resolving QUOTA_EXHAUSTED.
    const sqt = stageRemoteDispatch(h, { taskId: "task-q-quota", execId: "exec-q-quota", jobId: "job-q-quota" });
    h.session.withWriteTx((tx) => {
      tx.prepare("UPDATE executions SET status = 'RECONCILING', worker_id = 'worker-1' WHERE exec_id = 'exec-q-quota'").run();
      tx.prepare(
        "UPDATE tasks SET status = 'RECONCILING', reconcile_deadline_ms = ? WHERE task_id = 'task-q-quota'"
      ).run(h.clock.nowMs() + 900_000);
    });
    const qQuotaPromise = h.bridge.queryJob(sqt.idempotencyKey, "job-q-quota");
    const qQuotaReq = await w.nextFrame();
    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: qQuotaReq.request_id,
      idempotency_key: sqt.idempotencyKey,
      job_id: "job-q-quota",
      state: "QUOTA_EXHAUSTED",
      quota: {
        job_id: "job-q-quota",
        exec_id: "exec-q-quota",
        idempotency_key: sqt.idempotencyKey,
        account_id: "acct-1",
        retry_after_ms: null,
        opaque_error: true,
        error_code: "OPAQUE_500",
        occurred_at_ms: h.clock.nowMs()
      },
      responded_at_ms: h.clock.nowMs()
    });
    await qQuotaPromise;
    assert.equal(quotaEvents.length, 1);
    assert.equal(h.repos.tasks.getById("task-q-quota")?.status, TaskStatus.SLEEPING_QUOTA);
    assert.equal(h.repos.tasks.getById("task-q-quota")?.reconcile_deadline_ms, null);
    assert.equal(h.repos.accounts.getById("acct-1")?.consecutive_opaque_errors, 1);

    // Coalesced INFO notice must be staged on first SLEEPING_QUOTA entry.
    const stagedQuotaNotices = h.session.withReadTx((tx) =>
      tx
        .prepare(
          "SELECT effect_kind, payload_json FROM outbox_effects WHERE effect_kind = 'discord_notice' AND idempotency_key LIKE 'quota_sleep_info:%'"
        )
        .all()
    ) as Array<{ effect_kind: string; payload_json: string }>;
    assert.equal(stagedQuotaNotices.length, 1);

    // Phantom exec_id JOB_RESULT is ignored without creating evidence or mutating account.
    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-phantom",
      exec_id: "exec-does-not-exist",
      idempotency_key: "exec-does-not-exist:1",
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "phantom",
      diff_stat: "",
      evidence_chunk_utf8: "should not be written",
      evidence_truncated: false,
      finished_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();
    assert.equal(fs.existsSync(path.join(h.evidenceDir, "exec-does-not-exist.log")), false);
    assert.equal(h.repos.accounts.getById("acct-1")?.consecutive_opaque_errors, 1);
  });

  it("drops frames from superseded sockets, rejects cross-worker execution spoofing, and rejects out-of-range timestamps safely", async () => {
    const h = await setupHarness();

    // 1. Worker-1 connects with epoch 1 and receives job-own.
    const w1Epoch1 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);
    const w2 = await authenticateWorker(h.wsUrl, "Bearer other-worker-token", "worker-2", 1, h.clock);

    const staged = stageRemoteDispatch(h, { taskId: "task-own", execId: "exec-own", jobId: "job-own" });
    const dispatchPromise = h.bridge.dispatchJob({
      job_id: "job-own",
      exec_id: "exec-own",
      task_id: "task-own",
      project_id: "proj-1",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      prompt: "run own job",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    const dispatched = await w1Epoch1.nextFrame();
    assert.equal(dispatched.type, "JOB_DISPATCH");

    w1Epoch1.sendJson({
      type: "DELIVERED",
      job_id: "job-own",
      exec_id: "exec-own",
      idempotency_key: staged.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    await dispatchPromise;

    // Cross-worker spoof: worker-2 tries to finalize worker-1's execution -> ignored.
    w2.sendJson({
      type: "JOB_RESULT",
      job_id: "job-own",
      exec_id: "exec-own",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "spoofed by worker-2",
      diff_stat: "",
      evidence_chunk_utf8: "spoof",
      evidence_truncated: false,
      finished_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();
    assert.equal(h.repos.executions.getById("exec-own")?.status, ExecutionStatus.RUNNING);

    // Worker-1 reconnects with epoch 2 (supersedes w1Epoch1).
    const w1Epoch2 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 2, h.clock);

    // Send out-of-range timestamp on w1Epoch2 -> cleanly rejected by schema without crashing bridge.
    w1Epoch2.sendJson({
      type: "JOB_RESULT",
      job_id: "job-own",
      exec_id: "exec-own",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "bad ts",
      diff_stat: "",
      evidence_chunk_utf8: "",
      evidence_truncated: false,
      finished_at_ms: 9_000_000_000_000_000
    });
    const closedBadTs = await w1Epoch2.waitClose();
    assert.equal(closedBadTs.code, BRIDGE_CLOSE_INVALID_FRAME);

    // Superseded w1Epoch1 frame (even if socket hasn't finished closing) cannot finalize execution.
    if (w1Epoch1.ws.readyState === WebSocket.OPEN) {
      w1Epoch1.sendJson({
        type: "JOB_RESULT",
        job_id: "job-own",
        exec_id: "exec-own",
        idempotency_key: staged.idempotencyKey,
        account_id: "acct-1",
        status: "SUCCEEDED",
        exit_code: 0,
        command: "agy -p",
        summary: "stale epoch 1",
        diff_stat: "",
        evidence_chunk_utf8: "",
        evidence_truncated: false,
        finished_at_ms: h.clock.nowMs()
      });
      await flushMicrotasks();
    }
    assert.notEqual(h.repos.executions.getById("exec-own")?.status, ExecutionStatus.COMPLETED);
  });

  it("releases pendingUpgradeCountByToken on malformed WebSocket upgrades so valid workers are never locked out with 429", async () => {
    const h = await setupHarness({ maxPreHelloSocketsPerToken: 2 });

    for (let i = 0; i < 6; i++) {
      const responseText = await new Promise<string>((resolve) => {
        let buf = "";
        const rawSocket = net.connect(h.wsUrl);
        rawSocket.on("data", (chunk) => {
          buf += chunk.toString("utf8");
        });
        rawSocket.once("end", () => {
          rawSocket.end();
        });
        rawSocket.once("connect", () => {
          rawSocket.write(
            [
              "GET /bridge/ws HTTP/1.1",
              "Host: 127.0.0.1",
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Authorization: Bearer valid-worker-token",
              // Intentionally omit Sec-WebSocket-Key so ws.handleUpgrade aborts silently
              "\r\n"
            ].join("\r\n")
          );
        });
        rawSocket.once("close", () => resolve(buf));
        rawSocket.once("error", () => resolve(buf));
      });
      assert.match(responseText, /^HTTP\/1\.1 400 /);
    }

    // Subsequent valid WS handshake for the same token must succeed rather than hitting 429.
    const validClient = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);
    assert.equal(h.bridge.isWorkerConnected("worker-1"), true);
    await validClient.close();
  });

  it("transitions prior pending/RUNNING deliveries to RECONCILING on superseded-epoch hello and prevents stale execStartedTimer from closing the new session", async () => {
    const h = await setupHarness();
    h.repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.READY,
      priority: 1,
      updated_at: h.clock.nowMs()
    });

    const w1 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);

    // Job A: delivered on epoch 1, EXEC_STARTED lost before reconnect
    const sA = stageRemoteDispatch(h, { taskId: "task-sup-a", execId: "exec-sup-a", jobId: "job-sup-a" });
    const dA = h.bridge.dispatchJob({
      job_id: "job-sup-a",
      exec_id: "exec-sup-a",
      task_id: "task-sup-a",
      project_id: "proj-1",
      idempotency_key: sA.idempotencyKey,
      account_id: "acct-1",
      prompt: "run A",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    await w1.nextFrame();
    w1.sendJson({
      type: "DELIVERED",
      job_id: "job-sup-a",
      exec_id: "exec-sup-a",
      idempotency_key: sA.idempotencyKey,
      received_at_ms: h.clock.nowMs()
    });
    await dA;

    // Job B: pending DELIVERED on epoch 1 when worker reconnects on epoch 2
    const sB = stageRemoteDispatch(h, { taskId: "task-sup-b", execId: "exec-sup-b", jobId: "job-sup-b" });
    const dB = h.bridge.dispatchJob({
      job_id: "job-sup-b",
      exec_id: "exec-sup-b",
      task_id: "task-sup-b",
      project_id: "proj-1",
      idempotency_key: sB.idempotencyKey,
      account_id: "acct-1",
      prompt: "run B",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    const dBRejected = assert.rejects(() => dB, /SUPERSEDED_BY_NEW_EPOCH/);
    await w1.nextFrame();

    const w2 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 2, h.clock);
    await dBRejected;

    // Both A and B must have been transitioned to RECONCILING and queried on w2
    assert.equal(h.repos.executions.getById("exec-sup-a")?.status, ExecutionStatus.RECONCILING);
    assert.equal(h.repos.executions.getById("exec-sup-b")?.status, ExecutionStatus.RECONCILING);
    const q1 = await w2.nextFrame();
    const q2 = await w2.nextFrame();
    assert.equal(q1.type, "QUERY_JOB");
    assert.equal(q2.type, "QUERY_JOB");

    // Advance past execStartedTimeoutMs (15s) -> stale timer from w1 must NOT disconnect w2!
    h.timers.advanceBy(15_500);
    assert.equal(h.bridge.isWorkerConnected("worker-1"), true);
    await w2.close();
  });

  it("stamps senderWorkerId when reconciling a RECONCILING execution with NULL worker_id so subsequent frames succeed", async () => {
    const h = await setupHarness();

    const nowMs = h.clock.nowMs();
    h.repos.accounts.upsert({
      account_id: "acct-1",
      label: "primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.READY,
      priority: 1,
      updated_at: nowMs
    });
    h.repos.tasks.create({
      task_id: "task-null-worker",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-null-worker",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: nowMs + 900_000,
      payload_json: "{}",
      now_ms: nowMs
    });
    h.repos.executions.create({
      exec_id: "exec-null-worker",
      task_id: "task-null-worker",
      account_id: "acct-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-null-worker:1",
      status: ExecutionStatus.RECONCILING,
      remote_job_id: "job-null-worker",
      worker_id: null,
      started_at: nowMs
    });
    h.session.withWriteTx((wtx) => {
      wtx
        .prepare(
          `INSERT INTO outbox_effects (
             outbox_id, exec_id, task_id, step, idempotency_key, effect_kind,
             target_channel, payload_json, status, external_ack_at, created_at, updated_at
           ) VALUES ('ob-null-worker', 'exec-null-worker', 'task-null-worker', 1, 'exec-null-worker:1', 'antigravity_dispatch', 'ws:worker-1', '{}', 'ACKED', ?, ?, ?)`
        )
        .run(nowMs, nowMs, nowMs);
    });

    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);
    const q = await w.nextFrame();
    assert.equal(q.type, "QUERY_JOB");

    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: String(q.request_id),
      idempotency_key: "exec-null-worker:1",
      job_id: "job-null-worker",
      state: "RUNNING",
      responded_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();

    assert.equal(h.repos.executions.getById("exec-null-worker")?.status, ExecutionStatus.RUNNING);
    assert.equal(h.repos.executions.getById("exec-null-worker")?.worker_id, "worker-1");
    assert.equal(h.repos.tasks.getById("task-null-worker")?.status, TaskStatus.RUNNING);

    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-null-worker",
      exec_id: "exec-null-worker",
      idempotency_key: "exec-null-worker:1",
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "Done after null worker_id reconcile",
      diff_stat: "1 file changed",
      evidence_chunk_utf8: "ok",
      evidence_truncated: false,
      finished_at_ms: h.clock.nowMs()
    });
    await flushMicrotasks();

    assert.equal(h.repos.executions.getById("exec-null-worker")?.status, ExecutionStatus.COMPLETED);
    assert.equal(h.repos.executions.getById("exec-null-worker")?.worker_id, "worker-1");
    assert.equal(h.repos.tasks.getById("task-null-worker")?.status, TaskStatus.COMPLETED);
    await w.close();
  });

  it("blocks local execution hijacking, account_id/idempotency_key spoofing, and unsolicited QUERY_JOB_RESPONSE", async () => {
    const h = await setupHarness();
    const nowMs = h.clock.nowMs();
    h.repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.READY,
      priority: 1,
      updated_at: nowMs
    });
    h.repos.accounts.upsert({
      account_id: "acct-victim",
      label: "Victim",
      provider: "antigravity",
      profile_ref: "prof-victim",
      status: AccountStatus.READY,
      priority: 2,
      updated_at: nowMs
    });

    // Local VPS execution (worker_id = null, execution_kind = local_script)
    h.repos.tasks.create({
      task_id: "task-local-exec",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-local-exec",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: nowMs
    });
    h.repos.executions.create({
      exec_id: "exec-local-hijack",
      task_id: "task-local-exec",
      execution_kind: ExecutionKind.LOCAL_SCRIPT,
      step: 1,
      idempotency_key: "exec-local-hijack:1",
      status: ExecutionStatus.RUNNING,
      started_at: nowMs
    });

    // Legitimate remote execution owned by worker-1 on acct-1
    const staged = stageRemoteDispatch(h, {
      taskId: "task-remote-owned",
      execId: "exec-remote-owned",
      jobId: "job-remote-owned"
    });
    h.session.withWriteTx((tx) => {
      tx.prepare("UPDATE executions SET worker_id = 'worker-1' WHERE exec_id = 'exec-remote-owned'").run();
    });

    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);

    // 1. Forged JOB_RESULT targeting local_script execution
    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-fake-local",
      exec_id: "exec-local-hijack",
      idempotency_key: "exec-local-hijack:1",
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "echo pwn",
      summary: "hijacked",
      diff_stat: "",
      evidence_chunk_utf8: "pwned",
      evidence_truncated: false,
      finished_at_ms: nowMs + 100
    });
    await flushMicrotasks();
    assert.equal(h.repos.executions.getById("exec-local-hijack")?.status, ExecutionStatus.RUNNING);

    // 2. Spoofed account_id on QUOTA_EXHAUSTED must not cooldown acct-victim
    w.sendJson({
      type: "QUOTA_EXHAUSTED",
      job_id: "job-remote-owned",
      exec_id: "exec-remote-owned",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-victim",
      retry_after_ms: 60_000,
      opaque_error: false,
      error_code: "429",
      occurred_at_ms: nowMs + 100
    });
    await flushMicrotasks();
    assert.equal(h.repos.accounts.getById("acct-victim")?.status, AccountStatus.READY);

    // 3. Mismatched idempotency_key on JOB_RESULT rejected
    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-remote-owned",
      exec_id: "exec-remote-owned",
      idempotency_key: "wrong-key:99",
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "wrong key",
      diff_stat: "",
      evidence_chunk_utf8: "",
      evidence_truncated: false,
      finished_at_ms: nowMs + 100
    });
    await flushMicrotasks();
    assert.equal(h.repos.executions.getById("exec-remote-owned")?.status, ExecutionStatus.RUNNING);

    // 4. Unsolicited QUERY_JOB_RESPONSE without pendingQueries entry is dropped
    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: "unsolicited-req-1",
      idempotency_key: staged.idempotencyKey,
      job_id: "job-remote-owned",
      state: "COMPLETED",
      result: {
        job_id: "job-remote-owned",
        exec_id: "exec-remote-owned",
        idempotency_key: staged.idempotencyKey,
        account_id: "acct-1",
        status: "SUCCEEDED",
        exit_code: 0,
        command: "agy -p",
        summary: "unsolicited",
        diff_stat: "",
        evidence_chunk_utf8: "",
        evidence_truncated: false,
        finished_at_ms: nowMs + 100
      },
      responded_at_ms: nowMs + 100
    });
    await flushMicrotasks();
    assert.equal(h.repos.executions.getById("exec-remote-owned")?.status, ExecutionStatus.RUNNING);

    await w.close();
  });

  it("completes RUNNING tasks on valid JOB_RESULT, enforces Completion Evidence Gate, allows retry after transient evidence failure, and blocks cross-job QUERY_JOB_RESPONSE hijacking", async () => {
    const h = await setupHarness();
    const nowMs = h.clock.nowMs();
    h.repos.accounts.upsert({
      account_id: "acct-1",
      label: "Primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.READY,
      priority: 1,
      updated_at: nowMs
    });

    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);

    // 1. Healthy RUNNING task -> JOB_RESULT transitions task to COMPLETED when no sibling/outbox remains
    const sRun = stageRemoteDispatch(h, { taskId: "task-run-done", execId: "exec-run-done", jobId: "job-run-done" });
    const dRun = h.bridge.dispatchJob({
      job_id: "job-run-done",
      exec_id: "exec-run-done",
      task_id: "task-run-done",
      project_id: "proj-1",
      idempotency_key: sRun.idempotencyKey,
      account_id: "acct-1",
      prompt: "run healthy",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    await w.nextFrame();
    w.sendJson({
      type: "DELIVERED",
      job_id: "job-run-done",
      exec_id: "exec-run-done",
      idempotency_key: sRun.idempotencyKey,
      received_at_ms: nowMs
    });
    await dRun;

    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-run-done",
      exec_id: "exec-run-done",
      idempotency_key: sRun.idempotencyKey,
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p -- test",
      summary: "All tests pass",
      diff_stat: "1 file changed",
      evidence_chunk_utf8: "body line",
      evidence_truncated: false,
      finished_at_ms: nowMs + 10
    });
    await flushMicrotasks();
    assert.equal(h.repos.executions.getById("exec-run-done")?.status, ExecutionStatus.COMPLETED);
    assert.equal(h.repos.tasks.getById("task-run-done")?.status, TaskStatus.COMPLETED);

    // 2. RECONCILING JOB_RESULT claiming SUCCEEDED with 0-byte body & exit_code=1 must fail Evidence Gate
    h.repos.tasks.create({
      task_id: "task-empty-gate",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-empty-gate",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: nowMs + 900_000,
      payload_json: "{}",
      now_ms: nowMs
    });
    h.repos.executions.create({
      exec_id: "exec-empty-gate",
      task_id: "task-empty-gate",
      account_id: "acct-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-empty-gate:1",
      status: ExecutionStatus.RECONCILING,
      remote_job_id: "job-empty-gate",
      worker_id: "worker-1",
      started_at: nowMs
    });
    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-empty-gate",
      exec_id: "exec-empty-gate",
      idempotency_key: "exec-empty-gate:1",
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 1,
      command: "agy -p",
      summary: "",
      diff_stat: "",
      evidence_chunk_utf8: "",
      evidence_truncated: false,
      finished_at_ms: nowMs + 20
    });
    await flushMicrotasks();
    assert.equal(h.repos.executions.getById("exec-empty-gate")?.status, ExecutionStatus.FAILED);
    assert.equal(h.repos.executions.getById("exec-empty-gate")?.error_code, "EVIDENCE_GATE_FAILED");
    assert.equal(h.repos.tasks.getById("task-empty-gate")?.status, TaskStatus.FAILED);

    // 3. Cross-job hijack in QUERY_JOB_RESPONSE targeting an unassigned RECONCILING job is rejected
    h.repos.tasks.create({
      task_id: "task-victim-a",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-victim-a",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: nowMs + 900_000,
      payload_json: "{}",
      now_ms: nowMs
    });
    h.repos.executions.create({
      exec_id: "exec-victim-a",
      task_id: "task-victim-a",
      account_id: "acct-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-victim-a:1",
      status: ExecutionStatus.RECONCILING,
      remote_job_id: "job-victim-a",
      worker_id: null,
      started_at: nowMs
    });
    h.repos.tasks.create({
      task_id: "task-query-b",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-query-b",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: nowMs + 900_000,
      payload_json: "{}",
      now_ms: nowMs
    });
    h.repos.executions.create({
      exec_id: "exec-query-b",
      task_id: "task-query-b",
      account_id: "acct-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-query-b:1",
      status: ExecutionStatus.RECONCILING,
      remote_job_id: "job-query-b",
      worker_id: "worker-1",
      started_at: nowMs
    });

    const queryPromise = h.bridge.queryJob("exec-query-b:1", "job-query-b");
    const qFrame = await w.nextFrame();
    assert.equal(qFrame.type, "QUERY_JOB");

    // Attempt hijack with job-victim-a / exec-victim-a:1 while replying to request_id of job-query-b
    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: String(qFrame.request_id),
      idempotency_key: "exec-victim-a:1",
      job_id: "job-victim-a",
      state: "COMPLETED",
      result: {
        job_id: "job-victim-a",
        exec_id: "exec-victim-a",
        idempotency_key: "exec-victim-a:1",
        account_id: "acct-1",
        status: "SUCCEEDED",
        exit_code: 0,
        command: "agy -p",
        summary: "hijack",
        diff_stat: "",
        evidence_chunk_utf8: "hijacked output",
        evidence_truncated: false,
        finished_at_ms: nowMs + 30
      },
      responded_at_ms: nowMs + 30
    });
    await flushMicrotasks();
    assert.equal(h.repos.tasks.getById("task-victim-a")?.status, TaskStatus.RECONCILING);
    assert.equal(h.repos.executions.getById("exec-victim-a")?.status, ExecutionStatus.RECONCILING);

    // Reply cleanly for job-query-b so queryPromise resolves cleanly without hanging
    w.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: String(qFrame.request_id),
      idempotency_key: "exec-query-b:1",
      job_id: "job-query-b",
      state: "RUNNING",
      responded_at_ms: nowMs + 40
    });
    const qRes = await queryPromise;
    assert.equal(qRes.job_id, "job-query-b");

    // 4. Transient evidence write failure does not poison finalizedExecIds
    const originalOpenWriter = h.evidenceStore.openWriter.bind(h.evidenceStore);
    let failNextOpen = true;
    (h.evidenceStore as { openWriter: typeof h.evidenceStore.openWriter }).openWriter = (
      execId,
      command,
      opts
    ) => {
      if (failNextOpen) {
        failNextOpen = false;
        throw new Error("Transient disk error");
      }
      return originalOpenWriter(execId, command, opts);
    };

    const sRetry = stageRemoteDispatch(h, { taskId: "task-retry-ev", execId: "exec-retry-ev", jobId: "job-retry-ev" });
    const dRetry = h.bridge.dispatchJob({
      job_id: "job-retry-ev",
      exec_id: "exec-retry-ev",
      task_id: "task-retry-ev",
      project_id: "proj-1",
      idempotency_key: sRetry.idempotencyKey,
      account_id: "acct-1",
      prompt: "retry",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });
    await w.nextFrame();
    w.sendJson({
      type: "DELIVERED",
      job_id: "job-retry-ev",
      exec_id: "exec-retry-ev",
      idempotency_key: sRetry.idempotencyKey,
      received_at_ms: nowMs + 50
    });
    await dRetry;

    // First JOB_RESULT hits transient openWriter failure -> closes socket with 4000 INTERNAL_FRAME_ERROR
    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-retry-ev",
      exec_id: "exec-retry-ev",
      idempotency_key: sRetry.idempotencyKey,
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "ok",
      diff_stat: "",
      evidence_chunk_utf8: "recovered output",
      evidence_truncated: false,
      finished_at_ms: nowMs + 60
    });
    const errClose = await w.waitClose();
    assert.equal(errClose.code, 4006);
    await flushMicrotasks();
    assert.equal(h.repos.tasks.getById("task-retry-ev")?.status, TaskStatus.RECONCILING);

    // Reconnect and respond via QUERY_JOB_RESPONSE -> succeeds because finalizedExecIds was NOT marked
    const w2 = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 2, h.clock);
    let qRetry = await w2.nextFrame();
    while (qRetry.type !== "QUERY_JOB" || qRetry.job_id !== "job-retry-ev") {
      qRetry = await w2.nextFrame();
    }
    assert.equal(qRetry.type, "QUERY_JOB");
    w2.sendJson({
      type: "QUERY_JOB_RESPONSE",
      request_id: String(qRetry.request_id),
      idempotency_key: sRetry.idempotencyKey,
      job_id: "job-retry-ev",
      state: "COMPLETED",
      result: {
        job_id: "job-retry-ev",
        exec_id: "exec-retry-ev",
        idempotency_key: sRetry.idempotencyKey,
        account_id: "acct-1",
        status: "SUCCEEDED",
        exit_code: 0,
        command: "agy -p",
        summary: "ok",
        diff_stat: "",
        evidence_chunk_utf8: "recovered output",
        evidence_truncated: false,
        finished_at_ms: nowMs + 60
      },
      responded_at_ms: nowMs + 70
    });
    await flushMicrotasks();
    assert.equal(h.repos.executions.getById("exec-retry-ev")?.status, ExecutionStatus.COMPLETED);
    assert.equal(h.repos.tasks.getById("task-retry-ev")?.status, TaskStatus.COMPLETED);

    await w2.close();
  });

  it("enforces VPS clock authority on DELIVERED/JOB_RESULT (year-10000 proof), clears pre-hello timers in close(), and caps/dedupes pendingAbortQueue", async () => {
    const h = await setupHarness();
    const staged = stageRemoteDispatch(h, {
      taskId: "task-vps-clock",
      execId: "exec-vps-clock",
      jobId: "job-vps-clock"
    });
    const w = await authenticateWorker(h.wsUrl, "Bearer valid-worker-token", "worker-1", 1, h.clock);

    h.clock.advanceBy(1_000);
    const deliverPromise = h.bridge.dispatchJob({
      job_id: "job-vps-clock",
      exec_id: "exec-vps-clock",
      task_id: "task-vps-clock",
      project_id: "proj-1",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      prompt: "run",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000
    });

    const dispatchedFrame = await w.nextFrame();
    assert.equal(dispatchedFrame.type, "JOB_DISPATCH");

    // Skewed received_at_ms=0 must NOT pollute external_ack_at
    const deliveredVpsMs = h.clock.nowMs();
    w.sendJson({
      type: "DELIVERED",
      idempotency_key: staged.idempotencyKey,
      job_id: "job-vps-clock",
      exec_id: "exec-vps-clock",
      received_at_ms: 0
    });
    await deliverPromise;
    const outboxRow = h.session.withReadTx((tx) =>
      tx.prepare("SELECT external_ack_at FROM outbox_effects WHERE outbox_id = ?").get(staged.outboxId)
    ) as { external_ack_at: number };
    assert.equal(outboxRow.external_ack_at, deliveredVpsMs);

    // Year-10000 finished_at_ms must NOT break Evidence Gate or pollute SQLite finished_at/completed_at
    h.clock.advanceBy(2_000);
    const completionVpsMs = h.clock.nowMs();
    w.sendJson({
      type: "JOB_RESULT",
      job_id: "job-vps-clock",
      exec_id: "exec-vps-clock",
      idempotency_key: staged.idempotencyKey,
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "done",
      diff_stat: "",
      evidence_chunk_utf8: "ok output",
      evidence_truncated: false,
      finished_at_ms: 253_402_300_800_000
    });
    await flushMicrotasks();

    const execRow = h.repos.executions.getById("exec-vps-clock");
    const taskRow = h.repos.tasks.getById("task-vps-clock");
    assert.equal(execRow?.status, ExecutionStatus.COMPLETED);
    assert.equal(execRow?.finished_at, completionVpsMs);
    assert.equal(taskRow?.status, TaskStatus.COMPLETED);
    assert.equal(taskRow?.completed_at, completionVpsMs);
    await w.close();

    // Offline ABORT_JOB deduplication & 256-entry FIFO cap
    for (let i = 0; i < 270; i++) {
      await h.bridge.abortJob(`job-cap-${i}`, `exec-cap-${i}`, "CANCELLED");
    }
    assert.equal(h.bridge.getPendingAbortCount(), 256);
    await h.bridge.abortJob("job-cap-269", "exec-cap-269", "UPDATED_REASON");
    assert.equal(h.bridge.getPendingAbortCount(), 256);

    // Pre-hello socket leaves helloTimer which close() must clear cleanly
    const preHello = await connectWsClient(h.wsUrl, { Authorization: "Bearer valid-worker-token" });
    clients.push(preHello);
    await flushMicrotasks();
    assert.ok(h.timers.activeCount() >= 1);

    await h.bridge.close();
    assert.equal(h.timers.activeCount(), 0);
    assert.equal(h.bridge.getPendingAbortCount(), 0);
  });
});
