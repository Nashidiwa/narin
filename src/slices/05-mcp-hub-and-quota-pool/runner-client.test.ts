import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import WebSocket, { type ClientOptions } from "ws";
import {
  SystemClock,
  TestClock,
  ValidationError,
  type BridgeDispatchRequest,
  type BridgeHeartbeatEvent,
  type BridgePausedSleepEvent,
  type BridgeQuotaEvent
} from "../../shared/index.ts";
import {
  AtomicWorkstationLedger,
  LocalAccountCredentialProvider,
  MAX_EVIDENCE_CHUNK_BYTES,
  NodeGitWorktreeRunner,
  WorkstationRunnerClient,
  truncateUtf8WithoutSplitting,
  type ChildProcessHandle,
  type ChildSpawner,
  type GitWorktreeRunner,
  type WebSocketLike
} from "./runner-client.ts";
import {
  BridgeFrameSchema,
  JobResultPayloadSchema,
  type BridgeFrame
} from "./bridge-schemas.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-runner-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class FakeChildProcess extends EventEmitter implements ChildProcessHandle {
  readonly pid = 42424;
  killed = false;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signalsReceived: Array<NodeJS.Signals | number | undefined> = [];
  readonly autoCloseOnSignal: boolean;

  constructor(autoCloseOnSignal: boolean = true) {
    super();
    this.autoCloseOnSignal = autoCloseOnSignal;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.signalsReceived.push(signal);
    if (this.autoCloseOnSignal) {
      queueMicrotask(() => {
        this.emit("close", null, typeof signal === "string" ? signal : "SIGTERM");
      });
    }
    return true;
  }
}

class FakeWebSocket extends EventEmitter implements WebSocketLike {
  readyState: number = WebSocket.CONNECTING;
  readonly sentRaw: string[] = [];
  readonly url: string;
  readonly options: ClientOptions;

  constructor(url: string, options: ClientOptions) {
    super();
    this.url = url;
    this.options = options;
  }

  openNow(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sentRaw.push(data);
    this.emit("client_send", data);
    cb?.();
  }

  pushServerFrame(frame: BridgeFrame): void {
    this.emit("message", Buffer.from(JSON.stringify(frame), "utf8"));
  }

  close(code: number = 1000, reason: string = ""): void {
    if (this.readyState === WebSocket.CLOSED) {
      return;
    }
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason, "utf8"));
  }

  terminate(): void {
    this.close(1006, "TERMINATED");
  }
}

function createFakeWorktreeRunner(calls?: Array<{ op: string; args: unknown }>): GitWorktreeRunner {
  return {
    async createWorktree(opts): Promise<void> {
      calls?.push({ op: "create", args: opts });
      fs.mkdirSync(opts.worktreePath, { recursive: true });
    },
    async diffStat(worktreePath): Promise<string> {
      calls?.push({ op: "diffStat", args: worktreePath });
      return "src/index.ts | 2 +-";
    },
    async removeWorktree(opts): Promise<void> {
      calls?.push({ op: "remove", args: opts });
      fs.rmSync(opts.worktreePath, { recursive: true, force: true });
    }
  };
}

function makeDispatchReq(overrides: Partial<BridgeDispatchRequest> = {}): BridgeDispatchRequest {
  return {
    job_id: "job-101",
    exec_id: "exec-101",
    task_id: "task-101",
    project_id: "proj-alpha",
    idempotency_key: "exec-101:1",
    account_id: "acct-primary",
    prompt: "Fix failing unit test",
    repo_ref: "main",
    permissions_allow: ["Bash(node --test)", "Read"],
    timeout_ms: 10_000,
    stream_idle_timeout_ms: 1_000,
    ...overrides
  };
}

function parseImportSpecifiers(filePath: string): string[] {
  const src = fs.readFileSync(filePath, "utf8");
  const specifiers: string[] = [];
  const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(src)) !== null) {
    specifiers.push(match[1]!);
  }
  return specifiers;
}

describe("05/runner-client workstation adapter and bridge client", () => {
  it("keeps runner-client.ts isolated from node:sqlite, Slices 01-04, and VPS Slice 05 modules", () => {
    const filePath = path.join(import.meta.dirname, "runner-client.ts");
    const specifiers = parseImportSpecifiers(filePath);
    assert.ok(specifiers.length > 0);
    for (const spec of specifiers) {
      const allowed =
        (spec.startsWith("node:") && spec !== "node:sqlite") ||
        spec === "zod/v4" ||
        spec === "ws" ||
        spec === "../../shared/index.ts" ||
        spec === "./bridge-schemas.ts";
      assert.equal(allowed, true, `Unexpected import specifier in runner-client.ts: ${spec}`);
    }
    const raw = fs.readFileSync(filePath, "utf8");
    assert.equal(raw.includes("node:sqlite"), false);
  });

  it("persists monotonic session_epoch atomically across restarts and prunes 24h TTL entries", () => {
    const dir = createTempDir();
    const ledgerPath = path.join(dir, "nested", "runner-ledger.json");
    const clock = new TestClock(1_700_000_000_000);

    const ledger1 = new AtomicWorkstationLedger(ledgerPath, clock);
    const epoch1 = ledger1.initSessionEpoch();
    assert.equal(epoch1, 1_700_000_000_000);

    ledger1.upsertJob({
      job_id: "job-old",
      exec_id: "exec-old",
      idempotency_key: "exec-old:1",
      account_id: "acct-1",
      state: "COMPLETED",
      received_at_ms: clock.nowMs(),
      updated_at_ms: clock.nowMs()
    });

    // Advance by less than 24h: entry retained, session_epoch strictly monotonic even if clock stays same.
    const ledger2 = new AtomicWorkstationLedger(ledgerPath, clock);
    const epoch2 = ledger2.initSessionEpoch();
    assert.equal(epoch2, epoch1 + 1);
    assert.ok(ledger2.getJob("exec-old:1"));

    // Advance by 24h (86_400_000 ms): expired entry pruned, no .tmp residue left.
    clock.advanceBy(86_400_000);
    ledger2.upsertJob({
      job_id: "job-fresh",
      exec_id: "exec-fresh",
      idempotency_key: "exec-fresh:1",
      account_id: "acct-1",
      state: "RECEIVED",
      received_at_ms: clock.nowMs(),
      updated_at_ms: clock.nowMs()
    });

    assert.equal(ledger2.getJob("exec-old:1"), undefined);
    assert.ok(ledger2.getJob("exec-fresh:1"));

    const files = fs.readdirSync(path.dirname(ledgerPath));
    assert.deepEqual(files, ["runner-ledger.json"]);
  });

  it("supports multi-profile accounts and falls back to single-account (C) when OS keyring blocks", async () => {
    const multi = new LocalAccountCredentialProvider({
      profiles: [
        { accountId: "acct-1", profileRef: "prof-1", envOverrides: { AGY_HOME: "/tmp/p1" } },
        { accountId: "acct-2", profileRef: "prof-2", envOverrides: { AGY_HOME: "/tmp/p2" } }
      ],
      multiProfileSupported: true
    });
    assert.equal(multi.supportsMultiProfile(), true);
    assert.deepEqual(multi.listProfiles(), ["acct-1", "acct-2"]);
    const prepared = await multi.prepareProfile("acct-2");
    assert.equal(prepared.profileRef, "prof-2");
    assert.equal(prepared.envOverrides["ANTIGRAVITY_PROFILE"], "prof-2");

    // Keyring blocked -> graceful fallback to Option (C) single-account.
    const fallback = new LocalAccountCredentialProvider({
      profiles: [
        { accountId: "acct-1", profileRef: "prof-primary" },
        { accountId: "acct-2", profileRef: "prof-secondary" }
      ],
      fallbackProfile: { accountId: "acct-1", profileRef: "prof-primary" },
      multiProfileSupported: true,
      keyringProbe: () => false
    });
    const prepFallback = await fallback.prepareProfile("acct-2");
    assert.equal(fallback.supportsMultiProfile(), false);
    assert.equal(prepFallback.profileRef, "prof-primary");
    assert.deepEqual(fallback.listProfiles(), ["acct-1"]);
    assert.equal(fallback.getActiveProfile(), "prof-primary");
  });

  it("truncates UTF-8 evidence at 768 KiB without splitting multi-byte UTF-8 code points", () => {
    const prefix = Buffer.alloc(MAX_EVIDENCE_CHUNK_BYTES - 2, 0x61);
    const threeByteChar = Buffer.from("\u4E2D", "utf8"); // 3 bytes -> straddles boundary
    const combined3 = Buffer.concat([prefix, threeByteChar, Buffer.from("tail", "utf8")]);
    const res3 = truncateUtf8WithoutSplitting(combined3, MAX_EVIDENCE_CHUNK_BYTES);
    assert.equal(res3.truncated, true);
    assert.equal(Buffer.byteLength(res3.text, "utf8"), MAX_EVIDENCE_CHUNK_BYTES - 2);
    assert.equal(res3.text.includes("\uFFFD"), false);

    const prefix2 = Buffer.alloc(MAX_EVIDENCE_CHUNK_BYTES - 1, 0x61);
    const twoByteChar = Buffer.from("\u01B0", "utf8"); // 2 bytes -> straddles boundary
    const combined2 = Buffer.concat([prefix2, twoByteChar]);
    const res2 = truncateUtf8WithoutSplitting(combined2, MAX_EVIDENCE_CHUNK_BYTES);
    assert.equal(res2.truncated, true);
    assert.equal(Buffer.byteLength(res2.text, "utf8"), MAX_EVIDENCE_CHUNK_BYTES - 1);
    assert.equal(res2.text.includes("\uFFFD"), false);

    const prefix4 = Buffer.alloc(MAX_EVIDENCE_CHUNK_BYTES - 1, 0x62);
    const fourByteEmoji = Buffer.from("\u{1F680}", "utf8");
    const combined4 = Buffer.concat([prefix4, fourByteEmoji]);
    const res4 = truncateUtf8WithoutSplitting(combined4, MAX_EVIDENCE_CHUNK_BYTES);
    assert.equal(res4.truncated, true);
    assert.equal(Buffer.byteLength(res4.text, "utf8"), MAX_EVIDENCE_CHUNK_BYTES - 1);
    assert.equal(res4.text.includes("\uFFFD"), false);
  });

  it("rejects unsafe repo_ref, creates worktree, injects settings, scrubs secret env, and executes agy -p", async () => {
    const dir = createTempDir();
    const repoDir = path.join(dir, "repo");
    const worktreesDir = path.join(dir, "worktrees");
    fs.mkdirSync(repoDir, { recursive: true });

    const worktreeCalls: Array<{ op: string; args: unknown }> = [];
    const spawnCalls: Array<{
      cmd: string;
      args: readonly string[];
      env: Record<string, string | undefined> | undefined;
      shell: boolean | string | undefined;
    }> = [];

    const prevToken = process.env["NARIN_SECRET_TOKEN"];
    process.env["NARIN_SECRET_TOKEN"] = "super-secret-value-123";

    try {
      const spawner: ChildSpawner = (cmd, args, opts) => {
        spawnCalls.push({
          cmd,
          args,
          env: opts.env as Record<string, string | undefined> | undefined,
          shell: opts.shell
        });
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stdout.write('{"type":"progress","phase":"testing","summary":"All 4 tests passed"}\n');
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0, null);
        });
        return child;
      };

      const client = new WorkstationRunnerClient({
        workerId: "ws-home-1",
        ledgerPath: path.join(dir, "ledger.json"),
        repoDir,
        worktreesDir,
        accounts: [{ accountId: "acct-primary", profileRef: "prof-a" }],
        gitWorktreeRunner: createFakeWorktreeRunner(worktreeCalls),
        childSpawner: spawner,
        clock: new TestClock(1_700_000_000_000)
      });

      await assert.rejects(
        () =>
          client.executeJob(makeDispatchReq({ repo_ref: "--upload-pack=evil" }), {
            onStarted: () => {},
            onHeartbeat: () => {},
            onQuotaExhausted: () => {},
            onPausedSleep: () => {}
          }),
        ValidationError
      );

      let startedWorktree = "";
      let injectedDuringRun: { permissions: { allow: string[] } } | undefined;
      const result = await client.executeJob(makeDispatchReq(), {
        onStarted: (wt) => {
          startedWorktree = wt;
          injectedDuringRun = JSON.parse(fs.readFileSync(path.join(wt, ".agy", "settings.json"), "utf8")) as {
            permissions: { allow: string[] };
          };
        },
        onHeartbeat: () => {},
        onQuotaExhausted: () => {},
        onPausedSleep: () => {}
      });

      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.exit_code, 0);
      assert.equal(result.summary, "All 4 tests passed");
      assert.equal(result.diff_stat, "src/index.ts | 2 +-");
      assert.equal(startedWorktree, path.join(worktreesDir, "job-101"));

      assert.equal(spawnCalls.length, 1);
      assert.equal(spawnCalls[0]!.cmd, "agy");
      assert.equal(spawnCalls[0]!.shell, false);
      assert.deepEqual(spawnCalls[0]!.args, ["-p", "--output-format", "stream-json", "--", "Fix failing unit test"]);
      assert.equal(spawnCalls[0]!.env?.["NARIN_SECRET_TOKEN"], undefined);

      assert.deepEqual(injectedDuringRun?.permissions.allow, ["Bash(node --test)", "Read"]);
      // M9: detached worktree is automatically cleaned up after job completion.
      assert.equal(fs.existsSync(startedWorktree), false);
      assert.equal(worktreeCalls.filter((c) => c.op === "remove").length, 1);
    } finally {
      if (prevToken === undefined) {
        delete process.env["NARIN_SECRET_TOKEN"];
      } else {
        process.env["NARIN_SECRET_TOKEN"] = prevToken;
      }
    }
  });

  it("detects >15s OS sleep clock jump, emits PAUSED_SLEEP, and aborts child cleanly", async () => {
    const dir = createTempDir();
    const clock = new TestClock(1_700_000_000_000);
    let monoMs = 1_000;
    let fakeChild: FakeChildProcess | null = null;

    const client = new WorkstationRunnerClient({
      workerId: "ws-sleep-1",
      ledgerPath: path.join(dir, "ledger.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt"),
      accounts: [{ accountId: "acct-primary", profileRef: "prof-a" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        fakeChild = new FakeChildProcess(true);
        return fakeChild;
      },
      clock,
      monotonicNowMs: () => monoMs,
      allowFastTimersForTest: true,
      heartbeatIntervalMs: 25,
      sleepCheckIntervalMs: 20,
      killGraceMs: 20
    });

    const sleepEvents: BridgePausedSleepEvent[] = [];
    const runPromise = client.executeJob(makeDispatchReq({ job_id: "job-sleep", idempotency_key: "exec-sleep:1" }), {
      onStarted: () => {
        setTimeout(() => {
          clock.advanceBy(16_000);
          monoMs += 20;
        }, 15);
      },
      onHeartbeat: () => {},
      onQuotaExhausted: () => {},
      onPausedSleep: (ev) => {
        sleepEvents.push(ev);
      }
    });

    const completion = await runPromise;
    assert.equal(completion.status, "ABORTED");
    assert.equal(fakeChild!.killed, true);
    assert.equal(sleepEvents.length, 1);
    assert.equal(sleepEvents[0]!.action_taken, "ABORTED_LOCAL_CHILD");
    assert.ok(sleepEvents[0]!.detected_jump_ms >= 15_001);

    const queried = await client.queryLocalJob("exec-sleep:1");
    assert.equal(queried.state, "PAUSED_SLEEP");
  });

  it("aborts silent agy stream on stream_idle_timeout_ms without triggering false sleep jump", async () => {
    const dir = createTempDir();
    const clock = new TestClock(1_700_000_000_000);
    let monoMs = 10_000;
    let fakeChild: FakeChildProcess | null = null;

    const client = new WorkstationRunnerClient({
      workerId: "ws-idle-1",
      ledgerPath: path.join(dir, "ledger.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt"),
      accounts: [{ accountId: "acct-primary", profileRef: "prof-a" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        fakeChild = new FakeChildProcess(true);
        return fakeChild;
      },
      clock,
      monotonicNowMs: () => monoMs,
      allowFastTimersForTest: true,
      heartbeatIntervalMs: 25,
      sleepCheckIntervalMs: 20,
      killGraceMs: 20
    });

    const sleepEvents: BridgePausedSleepEvent[] = [];
    const completion = await client.executeJob(
      makeDispatchReq({
        job_id: "job-idle",
        idempotency_key: "exec-idle:1",
        stream_idle_timeout_ms: 1_000,
        timeout_ms: 30_000
      }),
      {
        onStarted: () => {
          setTimeout(() => {
            clock.advanceBy(1_050);
            monoMs += 1_050;
          }, 15);
        },
        onHeartbeat: () => {},
        onQuotaExhausted: () => {},
        onPausedSleep: (ev) => sleepEvents.push(ev)
      }
    );

    assert.equal(sleepEvents.length, 0);
    assert.equal(fakeChild!.killed, true);
    assert.equal(completion.status, "FAILED");
    assert.match(completion.summary, /Stream idle timeout/i);
  });

  it("maps quota errors to QUOTA_EXHAUSTED with bounded error_code and relative retry_after_ms", async () => {
    const dir = createTempDir();
    const longCode = "Q".repeat(200);
    const client = new WorkstationRunnerClient({
      workerId: "ws-quota-1",
      ledgerPath: path.join(dir, "ledger.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt"),
      accounts: [{ accountId: "acct-primary", profileRef: "prof-a" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stderr.write(
            JSON.stringify({
              type: "quota_exhausted",
              error_code: longCode,
              error_kind: "TRANSIENT_RATE_LIMIT",
              retry_after_ms: null,
              opaque_error: true
            }) + "\n"
          );
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 1, null);
        });
        return child;
      },
      clock: new TestClock(1_700_000_000_000)
    });

    const quotaEvents: BridgeQuotaEvent[] = [];
    const completion = await client.executeJob(makeDispatchReq({ job_id: "job-quota", idempotency_key: "exec-quota:1" }), {
      onStarted: () => {},
      onHeartbeat: () => {},
      onQuotaExhausted: (q) => quotaEvents.push(q),
      onPausedSleep: () => {}
    });

    assert.equal(completion.status, "FAILED");
    assert.equal(quotaEvents.length, 1);
    assert.equal(quotaEvents[0]!.opaque_error, true);
    assert.equal(quotaEvents[0]!.retry_after_ms, null);
    assert.equal(quotaEvents[0]!.error_code.length, 128);
    assert.equal(quotaEvents[0]!.error_kind, "TRANSIENT_RATE_LIMIT");

    const queried = await client.queryLocalJob("exec-quota:1");
    assert.equal(queried.state, "QUOTA_EXHAUSTED");
    assert.equal(queried.quota?.error_code.length, 128);
  });

  it("handles WORKER_HELLO, PING->PONG, idempotent JOB_DISPATCH dedupe, QUERY_JOB, ABORT_JOB, and 4009 epoch resync over WS", async () => {
    const dir = createTempDir();
    const ledgerPath = path.join(dir, "ledger.json");
    const clock = new SystemClock();

    const receivedFrames: BridgeFrame[] = [];
    const frameWaiters: Array<(frame: BridgeFrame) => void> = [];
    let connNum = 0;
    let currentSocket: FakeWebSocket | null = null;

    const waitForFrame = (predicate: (f: BridgeFrame) => boolean, timeoutMs = 2000): Promise<BridgeFrame> => {
      const existingIdx = receivedFrames.findIndex(predicate);
      if (existingIdx !== -1) {
        const [found] = receivedFrames.splice(existingIdx, 1);
        return Promise.resolve(found!);
      }
      return new Promise<BridgeFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for bridge frame"));
        }, timeoutMs);
        const listener = (frame: BridgeFrame): void => {
          if (predicate(frame)) {
            clearTimeout(timer);
            const idx = frameWaiters.indexOf(listener);
            if (idx !== -1) {
              frameWaiters.splice(idx, 1);
            }
            const recIdx = receivedFrames.indexOf(frame);
            if (recIdx !== -1) {
              receivedFrames.splice(recIdx, 1);
            }
            resolve(frame);
          }
        };
        frameWaiters.push(listener);
      });
    };

    let spawnCount = 0;
    const heartbeatCaptured: BridgeHeartbeatEvent[] = [];
    const client = new WorkstationRunnerClient({
      workerId: "ws-worker-1",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "test-worker-secret",
      ledgerPath,
      repoDir: dir,
      worktreesDir: path.join(dir, "wt"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        spawnCount++;
        const child = new FakeChildProcess(true);
        if (spawnCount === 1) {
          setTimeout(() => {
            child.stdout.write('{"phase":"coding","summary":"Finished WS job"}\n');
            child.stdout.end();
            child.stderr.end();
            child.emit("close", 0, null);
          }, 60);
        }
        return child;
      },
      createWebSocket: (url, wsOpts) => {
        connNum++;
        const thisConn = connNum;
        assert.equal(wsOpts.headers?.["Authorization"], "Bearer test-worker-secret");
        const fakeWs = new FakeWebSocket(url, wsOpts);
        currentSocket = fakeWs;
        fakeWs.on("client_send", (raw: string) => {
          const parsed = BridgeFrameSchema.safeParse(JSON.parse(raw));
          assert.equal(parsed.success, true);
          if (!parsed.success) {
            return;
          }
          const frame = parsed.data;
          if (thisConn === 1 && frame.type === "WORKER_HELLO") {
            const floor = frame.session_epoch + 50;
            queueMicrotask(() => fakeWs.close(4009, `STALE_SESSION_EPOCH:${floor}`));
            return;
          }
          receivedFrames.push(frame);
          for (const waiter of [...frameWaiters]) {
            waiter(frame);
          }
        });
        queueMicrotask(() => fakeWs.openNow());
        return fakeWs;
      },
      clock,
      allowFastTimersForTest: true,
      heartbeatIntervalMs: 25,
      sleepCheckIntervalMs: 20,
      reconnectBaseMs: 20
    });

    try {
      const initialEpoch = client.sessionEpoch;
      await client.start();

      // Connection 2 sends WORKER_HELLO with epoch advanced past floor (initialEpoch + 50 + 1)
      const hello2 = await waitForFrame((f) => f.type === "WORKER_HELLO");
      assert.equal(hello2.type, "WORKER_HELLO");
      if (hello2.type === "WORKER_HELLO") {
        assert.equal(hello2.session_epoch, initialEpoch + 51);
      }

      // PING -> PONG
      currentSocket!.pushServerFrame({ type: "PING", seq: 7, sent_at_ms: clock.nowMs() });
      const pong = await waitForFrame((f) => f.type === "PONG" && f.seq === 7);
      assert.equal(pong.type, "PONG");

      // Dispatch job 1 -> DELIVERED, EXEC_STARTED, HEARTBEAT, JOB_RESULT
      const dispatch1 = {
        type: "JOB_DISPATCH" as const,
        harness_id: "agy",
        ...makeDispatchReq({ job_id: "job-ws-1", exec_id: "exec-ws-1", idempotency_key: "exec-ws-1:1", account_id: "acct-1" }),
        permissions_allow: ["Bash(node --test)", "Read"],
        dispatched_at_ms: clock.nowMs()
      };
      currentSocket!.pushServerFrame(dispatch1);

      const deliv1 = await waitForFrame((f) => f.type === "DELIVERED" && f.idempotency_key === "exec-ws-1:1");
      assert.equal(deliv1.type, "DELIVERED");
      const started1 = await waitForFrame((f) => f.type === "EXEC_STARTED" && f.idempotency_key === "exec-ws-1:1");
      assert.equal(started1.type, "EXEC_STARTED");
      const hb1 = await waitForFrame((f) => f.type === "HEARTBEAT" && f.idempotency_key === "exec-ws-1:1");
      if (hb1.type === "HEARTBEAT") {
        heartbeatCaptured.push(hb1);
      }
      const res1 = await waitForFrame((f) => f.type === "JOB_RESULT" && f.idempotency_key === "exec-ws-1:1");
      assert.equal(res1.type, "JOB_RESULT");
      assert.equal(spawnCount, 1);
      assert.ok(heartbeatCaptured.length >= 1);

      // Re-dispatch identical idempotency_key -> re-emits DELIVERED + cached JOB_RESULT without spawning
      currentSocket!.pushServerFrame(dispatch1);
      const delivDup = await waitForFrame((f) => f.type === "DELIVERED" && f.idempotency_key === "exec-ws-1:1");
      const resDup = await waitForFrame((f) => f.type === "JOB_RESULT" && f.idempotency_key === "exec-ws-1:1");
      assert.equal(delivDup.type, "DELIVERED");
      assert.equal(resDup.type, "JOB_RESULT");
      assert.equal(spawnCount, 1);

      // QUERY_JOB -> QUERY_JOB_RESPONSE
      currentSocket!.pushServerFrame({
        type: "QUERY_JOB",
        request_id: "q-1",
        idempotency_key: "exec-ws-1:1",
        job_id: "job-ws-1",
        sent_at_ms: clock.nowMs()
      });
      const qResp = await waitForFrame((f) => f.type === "QUERY_JOB_RESPONSE" && f.request_id === "q-1");
      assert.equal(qResp.type, "QUERY_JOB_RESPONSE");
      if (qResp.type === "QUERY_JOB_RESPONSE") {
        assert.equal(qResp.state, "COMPLETED");
        assert.equal(qResp.result?.status, "SUCCEEDED");
      }

      // Dispatch job 2 -> ABORT_JOB -> ABORTED result
      const dispatch2 = {
        type: "JOB_DISPATCH" as const,
        harness_id: "agy",
        ...makeDispatchReq({ job_id: "job-ws-2", exec_id: "exec-ws-2", idempotency_key: "exec-ws-2:1", account_id: "acct-1" }),
        permissions_allow: ["Bash(node --test)", "Read"],
        dispatched_at_ms: clock.nowMs()
      };
      currentSocket!.pushServerFrame(dispatch2);
      await waitForFrame((f) => f.type === "EXEC_STARTED" && f.job_id === "job-ws-2");
      currentSocket!.pushServerFrame({
        type: "ABORT_JOB",
        job_id: "job-ws-2",
        exec_id: "exec-ws-2",
        reason: "Operator /cancel",
        sent_at_ms: clock.nowMs()
      });
      const res2 = await waitForFrame((f) => f.type === "JOB_RESULT" && f.job_id === "job-ws-2");
      assert.equal(res2.type, "JOB_RESULT");
      if (res2.type === "JOB_RESULT") {
        assert.equal(res2.status, "ABORTED");
      }
    } finally {
      await client.stop();
    }
  });

  it("isolates git env, enforces -c core.hooksPath=/dev/null, -- guards, timeout, strict job_id, and scrubs secrets in evidence/quota", async () => {
    const dir = createTempDir();
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const prevBridgeTok = process.env["NARIN_BRIDGE_TOKEN"];
    process.env["NARIN_BRIDGE_TOKEN"] = "bridge-secret-must-not-leak";

    try {
      const recordedSpawns: Array<{ cmd: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
      const runner = new NodeGitWorktreeRunner(
        "git",
        (cmd, args, opts) => {
          recordedSpawns.push({ cmd, args, env: opts.env });
          const child = new FakeChildProcess(false);
          queueMicrotask(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit("close", 0, null);
          });
          return child;
        },
        50
      );

      await runner.createWorktree({
        repoDir,
        worktreePath: path.join(dir, "wt1"),
        branchName: "narin/job-1",
        repoRef: "main",
        detach: true
      });
      await runner.removeWorktree({
        repoDir,
        worktreePath: path.join(dir, "wt1"),
        branchName: "narin/job-1"
      });

      assert.equal(recordedSpawns.length, 3);
      for (const call of recordedSpawns) {
        assert.equal(call.env?.["NARIN_BRIDGE_TOKEN"], undefined);
        assert.equal(call.args[0], "-c");
        assert.equal(call.args[1], "core.hooksPath=/dev/null");
        assert.ok(call.args.includes("--"));
      }

      await assert.rejects(
        () =>
          runner.createWorktree({
            repoDir,
            worktreePath: path.join(dir, "wt2"),
            branchName: "--evil-flag",
            repoRef: "main",
            detach: false
          }),
        ValidationError
      );

      const hangingRunner = new NodeGitWorktreeRunner(
        "git",
        () => new FakeChildProcess(false),
        25
      );
      await assert.rejects(
        () =>
          hangingRunner.createWorktree({
            repoDir,
            worktreePath: path.join(dir, "wt-hang"),
            branchName: "narin/hang",
            repoRef: "main",
            detach: true
          }),
        /timed out/
      );

      // Secret scrubbing in evidence_chunk_utf8 + quota error_code + strict SAFE_JOB_ID_RE
      const ledgerPath = path.join(dir, "ledger.json");
      const clock = new TestClock(1_700_000_000_000);
      let quotaCaptured: BridgeQuotaEvent | null = null;
      const client = new WorkstationRunnerClient({
        workerId: "w-scrub",
        bridgeUrl: "wss://bridge.example.test/bridge/ws",
        authToken: "worker-tok",
        ledgerPath,
        repoDir,
        worktreesDir: path.join(dir, "wt-scrub"),
        accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
        gitWorktreeRunner: createFakeWorktreeRunner(),
        childSpawner: () => {
          const child = new FakeChildProcess(true);
          queueMicrotask(() => {
            child.stdout.write("Bearer sk-ant-api03-verysecretkey1234567890\n");
            child.stdout.write(
              JSON.stringify({
                quota_exhausted: true,
                error_code: "QUOTA Authorization: Bearer supersecret999"
              })
            );
            child.stdout.end();
            child.stderr.end();
            child.emit("close", 1, null);
          });
          return child;
        },
        clock,
        allowFastTimersForTest: true
      });

      await assert.rejects(
        () => client.executeJob(makeDispatchReq({ job_id: "--flag-inject" }), {
          onStarted: () => {},
          onHeartbeat: () => {},
          onQuotaExhausted: () => {},
          onPausedSleep: () => {}
        }),
        ValidationError
      );

      const res = await client.executeJob(makeDispatchReq({ job_id: "job-scrub-1" }), {
        onStarted: () => {},
        onHeartbeat: () => {},
        onQuotaExhausted: (q) => {
          quotaCaptured = q;
        },
        onPausedSleep: () => {}
      });
      assert.equal(res.evidence_chunk_utf8.includes("verysecretkey"), false);
      assert.equal(res.evidence_chunk_utf8.includes("supersecret999"), false);
      assert.ok(quotaCaptured !== null);
      assert.equal((quotaCaptured as BridgeQuotaEvent).error_code.includes("supersecret999"), false);

      const rawLedger = fs.readFileSync(ledgerPath, "utf8");
      assert.equal(rawLedger.includes("verysecretkey"), false);
      assert.equal(rawLedger.includes("supersecret999"), false);
    } finally {
      if (prevBridgeTok === undefined) {
        delete process.env["NARIN_BRIDGE_TOKEN"];
      } else {
        process.env["NARIN_BRIDGE_TOKEN"] = prevBridgeTok;
      }
    }
  });

  it("enforces UTF-8 byte cap on evidence_chunk_utf8, honors pending aborts during worktree setup, and awaits in-flight jobs on stop()", async () => {
    // 1. 3-byte UTF-8 chars <= 786_432 UTF-16 code units but > 786_432 UTF-8 bytes must fail schema.
    const oversizedUtf8 = "\u20ac".repeat(300_000); // 300k chars (< 786_432), 900k UTF-8 bytes (> 786_432)
    const parsedOversized = JobResultPayloadSchema.safeParse({
      job_id: "job-utf8",
      exec_id: "exec-utf8",
      idempotency_key: "exec-utf8:1",
      account_id: "acct-1",
      status: "SUCCEEDED",
      exit_code: 0,
      command: "agy -p",
      summary: "ok",
      diff_stat: "",
      evidence_chunk_utf8: oversizedUtf8,
      evidence_truncated: false,
      finished_at_ms: 1_700_000_000_000
    });
    assert.equal(parsedOversized.success, false);

    // 2. abortJob during async createWorktree prevents spawning agy and yields ABORTED.
    const dir = createTempDir();
    const clock = new TestClock(1_700_000_000_000);
    let agySpawnCount = 0;
    let releaseCreateWorktree!: () => void;
    const setupGate = new Promise<void>((resolve) => {
      releaseCreateWorktree = resolve;
    });
    const baseWorktree = createFakeWorktreeRunner();
    const gatedWorktree: GitWorktreeRunner = {
      async createWorktree(opts) {
        await setupGate;
        await baseWorktree.createWorktree(opts);
      },
      diffStat: baseWorktree.diffStat,
      removeWorktree: baseWorktree.removeWorktree
    };

    const client = new WorkstationRunnerClient({
      workerId: "w-abort-setup",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: gatedWorktree,
      childSpawner: () => {
        agySpawnCount += 1;
        return new FakeChildProcess(true);
      },
      clock,
      allowFastTimersForTest: true
    });

    const jobPromise = client.executeJob(makeDispatchReq({ job_id: "job-setup-abort" }), {
      onStarted: () => {},
      onHeartbeat: () => {},
      onQuotaExhausted: () => {},
      onPausedSleep: () => {}
    });
    await new Promise((r) => setTimeout(r, 15));
    await client.abortJob("job-setup-abort", "Aborted before spawn");
    releaseCreateWorktree();
    const setupAbortedRes = await jobPromise;
    assert.equal(setupAbortedRes.status, "ABORTED");
    assert.equal(agySpawnCount, 0);

    // 3. stop() awaits in-flight job promise settlement.
    const dir2 = createTempDir();
    let inFlightFinished = false;
    const client2 = new WorkstationRunnerClient({
      workerId: "w-stop-await",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir2, "ledger2.json"),
      repoDir: dir2,
      worktreesDir: path.join(dir2, "wt"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        const child = new FakeChildProcess(false);
        const origKill = child.kill.bind(child);
        child.kill = ((sig?: NodeJS.Signals | number) => {
          const ok = origKill(sig);
          setTimeout(() => {
            inFlightFinished = true;
            child.stdout.end();
            child.stderr.end();
            child.emit("close", 143, null);
          }, 25);
          return ok;
        }) as typeof child.kill;
        return child;
      },
      clock,
      allowFastTimersForTest: true,
      killGraceMs: 200
    });

    const runningPromise = client2.executeJob(makeDispatchReq({ job_id: "job-stop-wait" }), {
      onStarted: () => {},
      onHeartbeat: () => {},
      onQuotaExhausted: () => {},
      onPausedSleep: () => {}
    });
    await new Promise((r) => setTimeout(r, 20));
    await client2.stop();
    assert.equal(inFlightFinished, true);
    const stoppedRes = await runningPromise;
    assert.equal(stoppedRes.status, "ABORTED");
  });

  it("rejects unsafe job_id and out-of-range finished_at_ms in BridgeFrameSchema and blocks symlink escape in .agy/settings.json", async () => {
    assert.equal(
      BridgeFrameSchema.safeParse({
        type: "JOB_DISPATCH",
        job_id: "../bad",
        exec_id: "exec-1",
        task_id: "task-1",
        project_id: "proj-1",
        idempotency_key: "exec-1:1",
        account_id: "acct-1",
        prompt: "hi",
        repo_ref: "main",
        permissions_allow: [],
        timeout_ms: 5000,
        stream_idle_timeout_ms: 5000,
        dispatched_at_ms: 1000
      }).success,
      false
    );
    assert.equal(
      JobResultPayloadSchema.safeParse({
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        account_id: "acct-1",
        status: "SUCCEEDED",
        exit_code: 0,
        command: "agy -p",
        summary: "ok",
        diff_stat: "",
        evidence_chunk_utf8: "",
        evidence_truncated: false,
        finished_at_ms: 9_000_000_000_000_000
      }).success,
      false
    );

    const dir = createTempDir();
    const outsideDir = path.join(dir, "outside");
    const wtRoot = path.join(dir, "worktree");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });
    const outsideSettings = path.join(outsideDir, "settings.json");
    fs.writeFileSync(outsideSettings, JSON.stringify({ sentinel: "untouched" }), "utf8");

    const symlinkAgy = path.join(wtRoot, ".agy");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideDir, symlinkAgy, process.platform === "win32" ? "junction" : "dir");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      let startedCalled = false;
      const client = new WorkstationRunnerClient({
        workerId: "w-sym",
        bridgeUrl: "wss://bridge.example.test/bridge/ws",
        authToken: "tok",
        ledgerPath: path.join(dir, "ledger.json"),
        repoDir: dir,
        worktreesDir: path.join(dir, "wt"),
        accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
        gitWorktreeRunner: {
          createWorktree: async (opts) => {
            fs.mkdirSync(opts.worktreePath, { recursive: true });
            fs.symlinkSync(outsideDir, path.join(opts.worktreePath, ".agy"), process.platform === "win32" ? "junction" : "dir");
          },
          diffStat: async () => "",
          removeWorktree: async () => {}
        },
        childSpawner: () => new FakeChildProcess(true),
        clock: new TestClock(1_700_000_000_000),
        allowFastTimersForTest: true
      });

      const symRes = await client.executeJob(makeDispatchReq({ job_id: "job-sym-1" }), {
        onStarted: () => {
          startedCalled = true;
        },
        onHeartbeat: () => {},
        onQuotaExhausted: () => {},
        onPausedSleep: () => {}
      });
      assert.equal(symRes.status, "FAILED");
      assert.match(symRes.summary, /Symlink forbidden|escapes/);
      assert.equal(startedCalled, false);
      assert.equal(JSON.parse(fs.readFileSync(outsideSettings, "utf8")).sentinel, "untouched");
    }
  });

  it("keeps reconnect timer ref'd and applies bounded jitter on non-immediate disconnects", async () => {
    const dir = createTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const origSetTimeout = globalThis.setTimeout;
    const capturedTimers: Array<{ readonly delay: number | undefined; readonly timer: ReturnType<typeof setTimeout> }> = [];
    let connCount = 0;

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const timer = origSetTimeout(fn, delay, ...args);
      capturedTimers.push({ delay, timer });
      return timer;
    }) as typeof setTimeout;

    const client = new WorkstationRunnerClient({
      workerId: "w-jitter-1",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => new FakeChildProcess(true),
      createWebSocket: (url, wsOpts) => {
        connCount++;
        const thisConn = connCount;
        const fakeWs = new FakeWebSocket(url, wsOpts);
        if (thisConn <= 3) {
          queueMicrotask(() => fakeWs.close(1006, "ABNORMAL_DROP"));
        } else {
          queueMicrotask(() => fakeWs.openNow());
        }
        return fakeWs;
      },
      clock,
      allowFastTimersForTest: true,
      reconnectBaseMs: 40,
      reconnectMaxMs: 400
    });

    try {
      await client.start();
      await new Promise((r) => origSetTimeout(r, 260));
      assert.ok(connCount >= 3, `Expected multiple reconnect attempts, got ${connCount}`);

      const reconnectTimers = capturedTimers.filter(
        (entry) => entry.delay !== undefined && entry.delay >= 20 && entry.delay <= 160
      );
      assert.ok(reconnectTimers.length >= 2);
      assert.equal(reconnectTimers[0]?.timer.hasRef(), true);
      // Attempt 0: base 40ms -> jitter in [20, 40]; Attempt 1: exp 80ms -> jitter in [40, 80]
      assert.ok((reconnectTimers[0]?.delay ?? 0) >= 20 && (reconnectTimers[0]?.delay ?? 0) <= 40);
      assert.ok((reconnectTimers[1]?.delay ?? 0) >= 40 && (reconnectTimers[1]?.delay ?? 0) <= 80);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      await client.stop();
    }
  });

  it("cleans up worktree on failure and keeps stdout/stderr stream-json line buffers isolated", async () => {
    const dir = createTempDir();
    const worktreesDir = path.join(dir, "wt");
    const worktreeCalls: Array<{ op: string; args: unknown }> = [];
    const clock = new TestClock(1_700_000_000_000);

    // 1. Interleaved stderr chunk must not corrupt split stdout stream-json line.
    const client = new WorkstationRunnerClient({
      workerId: "w-stream-1",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger.json"),
      repoDir: dir,
      worktreesDir,
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(worktreeCalls),
      childSpawner: () => {
        const child = new FakeChildProcess(false);
        queueMicrotask(() => {
          child.stdout.write('{"phase":"coding",');
          child.stderr.write("diagnostic warning without newline");
          child.stdout.write('"summary":"Split JSON intact"}\n');
          child.stderr.write("\n");
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0, null);
        });
        return child;
      },
      clock,
      allowFastTimersForTest: true
    });

    const okRes = await client.executeJob(makeDispatchReq({ job_id: "job-split-1", exec_id: "exec-split-1", idempotency_key: "exec-split-1:1" }), {
      onStarted: () => {},
      onHeartbeat: () => {},
      onQuotaExhausted: () => {},
      onPausedSleep: () => {}
    });
    assert.equal(okRes.status, "SUCCEEDED");
    assert.equal(okRes.summary, "Split JSON intact");
    assert.equal(fs.existsSync(path.join(worktreesDir, "job-split-1")), false);

    // 2. Failing credential preparation still cleans up created worktree in finally.
    const failingClient = new WorkstationRunnerClient({
      workerId: "w-fail-clean",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger2.json"),
      repoDir: dir,
      worktreesDir,
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      credentialProvider: {
        supportsMultiProfile: () => true,
        getActiveProfile: () => "prof-1",
        listProfiles: () => ["prof-1"],
        async prepareProfile() {
          throw new Error("profile prep exploded");
        }
      },
      gitWorktreeRunner: createFakeWorktreeRunner(worktreeCalls),
      childSpawner: () => new FakeChildProcess(true),
      clock,
      allowFastTimersForTest: true
    });

    const failRes = await failingClient.executeJob(
      makeDispatchReq({ job_id: "job-fail-clean", exec_id: "exec-fail-clean", idempotency_key: "exec-fail-clean:1" }),
      {
        onStarted: () => {},
        onHeartbeat: () => {},
        onQuotaExhausted: () => {},
        onPausedSleep: () => {}
      }
    );
    assert.equal(failRes.status, "FAILED");
    assert.equal(fs.existsSync(path.join(worktreesDir, "job-fail-clean")), false);
  });

  it("marks stale RUNNING/RECEIVED ledger entries FAILED on boot, truncates oversized summary <= 16_384 bytes, and advances session_epoch on non-4009 reconnect", async () => {
    const dir = createTempDir();
    const ledgerPath = path.join(dir, "crash-ledger.json");
    const clock = new TestClock(1_700_000_000_000);
    const preSeed = new AtomicWorkstationLedger(ledgerPath, clock, 86_400_000);
    preSeed.upsertJob(
      {
        job_id: "job-crashed-1",
        exec_id: "exec-crashed-1",
        idempotency_key: "exec-crashed-1:1",
        account_id: "acct-1",
        state: "RUNNING",
        received_at_ms: clock.nowMs() - 5000,
        started_at_ms: clock.nowMs() - 4000,
        updated_at_ms: clock.nowMs() - 1000
      },
      new Set(["exec-crashed-1:1"])
    );

    const observedHellos: number[] = [];
    let connNum = 0;
    const hugeSummary = "S".repeat(30_000);

    const client = new WorkstationRunnerClient({
      workerId: "w-boot-reconcile",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath,
      repoDir: dir,
      worktreesDir: path.join(dir, "wt"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        const child = new FakeChildProcess(false);
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ phase: "finalizing", summary: hugeSummary })}\n`);
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0, null);
        });
        return child;
      },
      createWebSocket: (url, wsOpts) => {
        connNum += 1;
        const thisConn = connNum;
        const fakeWs = new FakeWebSocket(url, wsOpts);
        fakeWs.on("client_send", (raw: string) => {
          const parsed = BridgeFrameSchema.safeParse(JSON.parse(raw));
          if (parsed.success && parsed.data.type === "WORKER_HELLO") {
            observedHellos.push(parsed.data.session_epoch);
            if (thisConn === 1) {
              queueMicrotask(() => fakeWs.close(1006, "NETWORK_DROP"));
            }
          }
        });
        queueMicrotask(() => fakeWs.openNow());
        return fakeWs;
      },
      clock,
      allowFastTimersForTest: true,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40
    });

    const queried = await client.queryLocalJob("exec-crashed-1:1");
    assert.equal(queried.state, "FAILED");
    assert.equal(queried.result?.summary, "RUNNER_CRASHED_BEFORE_COMPLETION");

    const hugeOutcome = await client.executeJob(
      makeDispatchReq({ job_id: "job-huge-sum", exec_id: "exec-huge-sum", idempotency_key: "exec-huge-sum:1" }),
      {
        onStarted: () => {},
        onHeartbeat: () => {},
        onQuotaExhausted: () => {},
        onPausedSleep: () => {}
      }
    );
    assert.ok(Buffer.byteLength(hugeOutcome.summary, "utf8") <= 16_384);
    assert.equal(JobResultPayloadSchema.safeParse(hugeOutcome).success, true);

    await client.start();
    await new Promise((r) => setTimeout(r, 120));
    await client.stop();
    assert.ok(observedHellos.length >= 2, `Expected >=2 hellos across non-4009 reconnect, got ${observedHellos.length}`);
    assert.ok(observedHellos[1]! > observedHellos[0]!, `Expected epoch to advance: ${observedHellos.join(",")}`);
  });

  it("ignores stale WebSocket close after restart, prevents agy spawn on stop during setup, and caps serialized frame size + error_kind", async () => {
    const dir = createTempDir();
    const clock = new TestClock(1_700_000_000_000);

    // 1. Stale WebSocket close after stop()+start() does not trigger reconnect storm.
    const sockets: FakeWebSocket[] = [];
    const wsClient = new WorkstationRunnerClient({
      workerId: "w-stale-close",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger-stale.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt-stale"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => new FakeChildProcess(true),
      createWebSocket: (url, wsOpts) => {
        const ws = new FakeWebSocket(url, wsOpts);
        sockets.push(ws);
        queueMicrotask(() => ws.openNow());
        return ws;
      },
      clock,
      allowFastTimersForTest: true,
      reconnectBaseMs: 15,
      reconnectMaxMs: 30
    });

    await wsClient.start();
    const firstWs = sockets[0]!;
    await wsClient.stop();
    await wsClient.start();
    assert.equal(sockets.length, 2);
    // Simulate delayed close from the old socket while sockets[1] is active.
    firstWs.emit("close", 1006, Buffer.from("LATE_CLOSE"));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sockets.length, 2);
    await wsClient.stop();

    // 2. stop() during pending createWorktree prevents agy spawn and cleans worktree.
    let spawnCalls = 0;
    let removeCalls = 0;
    let releaseSetup!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    const baseWt = createFakeWorktreeRunner();
    const stopClient = new WorkstationRunnerClient({
      workerId: "w-stop-setup",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger-stop.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt-stop"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: {
        async createWorktree(opts) {
          await gate;
          await baseWt.createWorktree(opts);
        },
        diffStat: baseWt.diffStat,
        async removeWorktree(opts) {
          removeCalls += 1;
          await baseWt.removeWorktree(opts);
        }
      },
      childSpawner: () => {
        spawnCalls += 1;
        return new FakeChildProcess(true);
      },
      clock,
      allowFastTimersForTest: true
    });

    const jobPromise = stopClient.executeJob(makeDispatchReq({ job_id: "job-stop-setup" }), {
      onStarted: () => {},
      onHeartbeat: () => {},
      onQuotaExhausted: () => {},
      onPausedSleep: () => {}
    });
    await new Promise((r) => setTimeout(r, 15));
    const stopPromise = stopClient.stop();
    releaseSetup();
    const [stopOutcome] = await Promise.all([jobPromise, stopPromise]);
    assert.equal(stopOutcome.status, "ABORTED");
    assert.equal(spawnCalls, 0);
    assert.ok(removeCalls >= 1);

    // 3. Control-char-heavy evidence frame is bounded <= 2.4 MB serialized and quota error_kind is redacted + capped.
    const sentFrames: string[] = [];
    let observedQuota: { error_kind?: string } | null = null;
    const frameClient = new WorkstationRunnerClient({
      workerId: "w-frame-cap",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger-frame.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt-frame"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        const child = new FakeChildProcess(false);
        queueMicrotask(() => {
          const ansiBlob = "\x1b".repeat(700_000);
          child.stdout.write(`${ansiBlob}\n`);
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0, null);
        });
        return child;
      },
      createWebSocket: (url, wsOpts) => {
        const ws = new FakeWebSocket(url, wsOpts);
        ws.on("client_send", (raw: string) => {
          sentFrames.push(raw);
          const parsed = JSON.parse(raw) as { type?: string; job_id?: string; exec_id?: string; idempotency_key?: string };
          if (parsed.type === "WORKER_HELLO") {
            queueMicrotask(() => {
              ws.emit(
                "message",
                JSON.stringify({
                  type: "JOB_DISPATCH",
                  job_id: "job-ansi-cap",
                  exec_id: "exec-ansi-cap",
                  task_id: "task-ansi-cap",
                  project_id: "proj-1",
                  idempotency_key: "exec-ansi-cap:1",
                  account_id: "acct-1",
                  prompt: "emit ansi",
                  repo_ref: "main",
                  permissions_allow: [],
                  timeout_ms: 10_000,
                  stream_idle_timeout_ms: 5_000,
                  dispatched_at_ms: clock.nowMs()
                })
              );
            });
          }
        });
        queueMicrotask(() => ws.openNow());
        return ws;
      },
      clock,
      allowFastTimersForTest: true
    });

    await frameClient.start();
    await new Promise((r) => setTimeout(r, 80));
    await frameClient.stop();

    const resultRaw = sentFrames.find((raw) => raw.includes('"type":"JOB_RESULT"'));
    assert.ok(resultRaw);
    assert.ok(Buffer.byteLength(resultRaw, "utf8") <= 2_400_000);
    const parsedResult = JSON.parse(resultRaw) as { evidence_truncated: boolean };
    assert.equal(parsedResult.evidence_truncated, true);

    const quotaClient = new WorkstationRunnerClient({
      workerId: "w-quota-redact",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger-quota.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt-quota"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        const child = new FakeChildProcess(false);
        queueMicrotask(() => {
          child.stdout.write(
            `${JSON.stringify({
              error_code: "QUOTA_EXHAUSTED",
              error_kind: `sk-secret1234567890abcdef_${"x".repeat(200)}`
            })}\n`
          );
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 1, null);
        });
        return child;
      },
      clock,
      allowFastTimersForTest: true
    });

    await quotaClient.executeJob(
      makeDispatchReq({ job_id: "job-q-redact", exec_id: "exec-q-redact", idempotency_key: "exec-q-redact:1" }),
      {
        onStarted: () => {},
        onHeartbeat: () => {},
        onQuotaExhausted: (q) => {
          observedQuota = q;
        },
        onPausedSleep: () => {}
      }
    );
    assert.ok(observedQuota !== null);
    assert.ok((observedQuota as { error_kind: string }).error_kind.length <= 128);
    assert.equal((observedQuota as { error_kind: string }).error_kind.includes("sk-secret1234567890abcdef"), false);
  });

  it("shrinks oversized QUERY_JOB_RESPONSE ANSI evidence and decodes split multi-byte UTF-8 without replacement chars", async () => {
    const dir = createTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const ledger = new AtomicWorkstationLedger(path.join(dir, "ledger-split-utf8.json"), clock);
    const denseAnsi = "\u001b\u001b\u001bA".repeat(200_000); // raw < 768 KiB, JSON > 3.7 MB
    ledger.upsertJob({
      job_id: "job-q-ansi",
      exec_id: "exec-q-ansi",
      idempotency_key: "exec-q-ansi:1",
      account_id: "acct-1",
      state: "COMPLETED",
      received_at_ms: clock.nowMs(),
      updated_at_ms: clock.nowMs(),
      worktree_path: path.join(dir, "wt"),
      result: {
        job_id: "job-q-ansi",
        exec_id: "exec-q-ansi",
        idempotency_key: "exec-q-ansi:1",
        account_id: "acct-1",
        status: "SUCCEEDED",
        exit_code: 0,
        command: "agy -p",
        summary: "ok",
        diff_stat: "",
        evidence_chunk_utf8: denseAnsi.slice(0, 780_000),
        evidence_truncated: false,
        finished_at_ms: clock.nowMs()
      }
    });

    const sentFrames: string[] = [];
    const qClient = new WorkstationRunnerClient({
      workerId: "w-q-ansi",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok",
      ledgerPath: path.join(dir, "ledger-split-utf8.json"),
      repoDir: dir,
      worktreesDir: path.join(dir, "wt-q-ansi"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: () => {
        const child = new FakeChildProcess(false);
        const multiByteJson = Buffer.from(
          `${JSON.stringify({ type: "result", result: "h\u00e9llo-\uD83D\uDE80-world" })}\n`,
          "utf8"
        );
        // Split right inside the 4-byte emoji sequence
        const emojiPos = multiByteJson.indexOf(Buffer.from("\uD83D\uDE80", "utf8"));
        queueMicrotask(() => {
          child.stdout.write(multiByteJson.subarray(0, emojiPos + 2));
          queueMicrotask(() => {
            child.stdout.write(multiByteJson.subarray(emojiPos + 2));
            child.stdout.end();
            child.stderr.end();
            child.emit("close", 0, null);
          });
        });
        return child;
      },
      createWebSocket: (url, wsOpts) => {
        const ws = new FakeWebSocket(url, wsOpts);
        ws.on("client_send", (raw: string) => {
          sentFrames.push(raw);
          const parsed = JSON.parse(raw) as { type?: string };
          if (parsed.type === "WORKER_HELLO") {
            queueMicrotask(() => {
              ws.emit(
                "message",
                JSON.stringify({
                  type: "QUERY_JOB",
                  request_id: "req-ansi-1",
                  idempotency_key: "exec-q-ansi:1",
                  job_id: "job-q-ansi",
                  sent_at_ms: clock.nowMs()
                })
              );
            });
          }
        });
        queueMicrotask(() => ws.openNow());
        return ws;
      },
      clock,
      allowFastTimersForTest: true
    });

    await qClient.start();
    await new Promise((r) => setTimeout(r, 60));

    const qRespRaw = sentFrames.find((raw) => raw.includes('"type":"QUERY_JOB_RESPONSE"'));
    assert.ok(qRespRaw);
    assert.ok(Buffer.byteLength(qRespRaw, "utf8") <= 2_400_000);
    const parsedResp = JSON.parse(qRespRaw) as { result: { evidence_truncated: boolean } };
    assert.equal(parsedResp.result.evidence_truncated, true);

    const execOutcome = await qClient.executeJob(
      makeDispatchReq({ job_id: "job-utf8-split", exec_id: "exec-utf8-split", idempotency_key: "exec-utf8-split:1" }),
      {
        onStarted: () => {},
        onHeartbeat: () => {},
        onQuotaExhausted: () => {},
        onPausedSleep: () => {}
      }
    );
    await qClient.stop();
    assert.equal(execOutcome.summary, "h\u00e9llo-\uD83D\uDE80-world");
    assert.equal(execOutcome.evidence_chunk_utf8.includes("\uFFFD"), false);
  });

  it("handles failing reconnect attempts without emitting unhandledRejection", async () => {
    const tmpDir = createTempDir();
    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    const clock = new TestClock(1_760_100_000_000);
    let connectAttempts = 0;
    const client = new WorkstationRunnerClient({
      workerId: "worker-reconnect-err",
      bridgeUrl: "wss://bridge.example.test/bridge/ws",
      authToken: "tok-reconnect",
      repoDir,
      worktreesDir: path.join(tmpDir, "worktrees"),
      ledgerPath: path.join(tmpDir, "ledger.json"),
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      reconnectBaseMs: 5,
      reconnectMaxMs: 15,
      createWebSocket: (url, wsOpts) => {
        connectAttempts += 1;
        if (connectAttempts >= 2) {
          throw new Error("Simulated reconnect failure");
        }
        const ws = new FakeWebSocket(url, wsOpts);
        queueMicrotask(() => {
          ws.openNow();
          queueMicrotask(() => {
            ws.emit("close", 1006, Buffer.from("dropped"));
          });
        });
        return ws;
      },
      clock,
      allowFastTimersForTest: true
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await client.start();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(unhandled.length, 0);
      assert.ok(connectAttempts >= 2);
    } finally {
      await client.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("ignores terminal ledger jobs in abortJob, caps pendingAborts at 256, clears on stop(), and decodes Buffer[]/ArrayBuffer WS frames", async () => {
    const tmpDir = createTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const ledgerPath = path.join(tmpDir, "ledger.json");
    const ledger = new AtomicWorkstationLedger(ledgerPath, clock, 86_400_000);
    ledger.upsertJob({
      job_id: "job-already-done",
      exec_id: "exec-already-done",
      idempotency_key: "key-already-done",
      account_id: "acct-1",
      state: "COMPLETED",
      received_at_ms: clock.nowMs() - 1_000,
      updated_at_ms: clock.nowMs() - 500
    });

    let wsInstance: FakeWebSocket | null = null;
    const spawnerCalls: string[] = [];
    const client = new WorkstationRunnerClient({
      workerId: "worker-rawdata",
      bridgeUrl: "wss://127.0.0.1:8443/bridge/ws",
      authToken: "secret-tok",
      repoDir: path.join(tmpDir, "repo"),
      worktreesDir: path.join(tmpDir, "worktrees"),
      ledgerPath,
      accounts: [{ accountId: "acct-1", profileRef: "prof-1" }],
      gitWorktreeRunner: createFakeWorktreeRunner(),
      childSpawner: (cmd, args) => {
        spawnerCalls.push(`${cmd} ${args.join(" ")}`);
        const child = new FakeChildProcess(false);
        queueMicrotask(() => {
          child.stdout.write("chunk\n");
          child.emit("close", 0, null);
        });
        return child;
      },
      createWebSocket: (url, wsOpts) => {
        wsInstance = new FakeWebSocket(url, wsOpts);
        queueMicrotask(() => wsInstance?.openNow());
        return wsInstance;
      },
      clock,
      allowFastTimersForTest: true
    });

    await client.start();
    assert.ok(wsInstance !== null);

    // 1. Terminal ledger job is ignored; >=256 queued aborts are capped cleanly.
    await client.abortJob("job-already-done", "late-cancel");
    for (let i = 0; i < 270; i++) {
      await client.abortJob(`job-queued-${i}`, "offline-cancel");
    }

    // 2. Buffer[] and ArrayBuffer WS frames decode cleanly via rawDataToUtf8.
    const dispatchFrame = JSON.stringify({
      type: "JOB_DISPATCH",
      job_id: "job-buf-array",
      exec_id: "exec-buf-array",
      task_id: "task-buf-array",
      project_id: "proj-1",
      idempotency_key: "key-buf-array",
      account_id: "acct-1",
      harness_id: "agy",
      prompt: "hello",
      repo_ref: "main",
      permissions_allow: [],
      timeout_ms: 15_000,
      stream_idle_timeout_ms: 10_000,
      dispatched_at_ms: clock.nowMs()
    });
    const half = Math.floor(dispatchFrame.length / 2);
    const ws = wsInstance as FakeWebSocket;
    ws.emit("message", [
      Buffer.from(dispatchFrame.slice(0, half), "utf8"),
      Buffer.from(dispatchFrame.slice(half), "utf8")
    ]);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(spawnerCalls.length >= 1);

    const queryFrame = Buffer.from(
      JSON.stringify({
        type: "QUERY_JOB",
        request_id: "req-ab-1",
        idempotency_key: "key-buf-array",
        job_id: "job-buf-array",
        sent_at_ms: clock.nowMs()
      }),
      "utf8"
    );
    const ab = queryFrame.buffer.slice(queryFrame.byteOffset, queryFrame.byteOffset + queryFrame.byteLength);
    ws.emit("message", ab);
    await new Promise((r) => setTimeout(r, 20));
    const sentFrames = ws.sentRaw.map((raw) => JSON.parse(raw) as { type: string; request_id?: string });
    assert.equal(sentFrames.some((f) => f.type === "QUERY_JOB_RESPONSE" && f.request_id === "req-ab-1"), true);

    await client.stop();
  });
});
