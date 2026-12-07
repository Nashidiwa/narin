import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  SecurityError,
  TestClock,
  ValidationError,
  type ExecutionSlotLockPort,
  type Logger
} from "../../shared/index.ts";
import {
  HEADER_BYTES,
  MAX_BODY_STREAM_BYTES,
  MAX_EVIDENCE_BYTES,
  TRUNCATION_MARKER,
  TRUNCATION_MARKER_BYTES,
  createEvidenceStore
} from "../01-runtime-and-storage/index.ts";
import {
  ChildAllowlistRuleSchema,
  ChildAllowlistSchema,
  buildSanitizedChildEnv,
  createExecutionSlotLock,
  createLocalChildRunner,
  type ChildAllowlist
} from "./child-runner.ts";

function createSilentLogger(): Logger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    critical() {}
  };
}

describe("02/child-runner", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("createExecutionSlotLock enforces 1x mutual exclusion, FIFO queue, AbortSignal, and idempotent release", async () => {
    const lock = createExecutionSlotLock();
    assert.equal(lock.isLocked(), false);
    assert.equal(lock.currentOwner(), null);

    const release1 = await lock.acquire("local_script");
    assert.equal(lock.isLocked(), true);
    assert.equal(lock.currentOwner(), "local_script");

    const order: string[] = [];

    const p2 = lock.acquire("web_dom_parse").then((rel) => {
      order.push("waiter-2");
      return rel;
    });

    const abortController = new AbortController();
    const pAborted = lock.acquire("local_script", abortController.signal);
    const abortedAssertion = assert.rejects(pAborted, (err: unknown) => {
      return err instanceof Error && err.name === "AbortError";
    });

    const p3 = lock.acquire("local_script").then((rel) => {
      order.push("waiter-3");
      return rel;
    });

    // Abort queued waiter #2b before lock is released.
    abortController.abort();
    await abortedAssertion;

    // Release waiter 1; waiter 2 must acquire next.
    release1();
    const release2 = await p2;
    assert.equal(lock.isLocked(), true);
    assert.equal(lock.currentOwner(), "web_dom_parse");

    // Calling release1() a second time must be a no-op and must not steal release2's lock.
    release1();
    assert.equal(lock.isLocked(), true);
    assert.equal(lock.currentOwner(), "web_dom_parse");

    release2();
    const release3 = await p3;
    assert.equal(lock.currentOwner(), "local_script");
    assert.deepEqual(order, ["waiter-2", "waiter-3"]);

    release3();
    release3();
    assert.equal(lock.isLocked(), false);
    assert.equal(lock.currentOwner(), null);

    // Pre-aborted signal must reject even when lock is free.
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(lock.acquire("local_script", preAborted.signal), {
      name: "AbortError"
    });
    assert.equal(lock.isLocked(), false);
  });

  it("rejects non-allowlisted commands and args pre-spawn without acquiring slot or opening evidence", async () => {
    const evidenceDir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const baseLock = createExecutionSlotLock();

    let acquireCalls = 0;
    const spyLock: ExecutionSlotLockPort = {
      acquire(owner, signal) {
        acquireCalls++;
        return baseLock.acquire(owner, signal);
      },
      isLocked: () => baseLock.isLocked(),
      currentOwner: () => baseLock.currentOwner()
    };

    const allowlist: ChildAllowlist = [
      {
        command: process.execPath,
        positionalArgPatterns: ["^-e$", "^console\\.log\\('ok'\\)$"],
        maxArgs: 2,
        allowZeroArgs: false
      }
    ];

    assert.equal(ChildAllowlistRuleSchema.safeParse(allowlist[0]).success, true);
    assert.equal(ChildAllowlistSchema.safeParse(allowlist).success, true);
    assert.equal(ChildAllowlistSchema.safeParse([]).success, false);

    const runner = createLocalChildRunner({
      allowlist,
      evidenceStore,
      slotLock: spyLock,
      clock,
      logger: createSilentLogger()
    });

    await assert.rejects(
      runner.run({
        execId: "exec-denied-cmd",
        command: "sh",
        args: ["-c", "echo pwn"]
      }),
      SecurityError
    );

    await assert.rejects(
      runner.run({
        execId: "exec-denied-args",
        command: process.execPath,
        args: ["-e", "process.exit(99)"]
      }),
      SecurityError
    );

    await assert.rejects(
      runner.run({
        execId: "../bad-exec-id",
        command: process.execPath,
        args: ["-e", "console.log('ok')"]
      }),
      ValidationError
    );

    assert.equal(acquireCalls, 0);
    assert.equal(baseLock.isLocked(), false);
    assert.deepEqual(fs.readdirSync(evidenceDir), []);
  });

  it("buildSanitizedChildEnv strips secret vars, forces HOME=/nonexistent, and keeps baseline vars", async () => {
    const fakeSourceEnv: Record<string, string | undefined> = {
      PATH: "/usr/local/bin:/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      LC_CTYPE: "UTF-8",
      SystemRoot: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
      HOME: "/home/leaked",
      OPENAI_API_KEY: "sk-proj-secret",
      DISCORD_BOT_TOKEN: "tok-123",
      WEBHOOK_SECRET: "sec-123",
      GITHUB_BOT_PAT: "ghp_123",
      DB_PASSWORD: "pw",
      ROOT_PASSWD: "pw2",
      APP_PRIVATE_KEY: "pem",
      CLOUD_CREDENTIAL: "cred",
      BASIC_AUTH: "auth"
    };

    const sanitized = buildSanitizedChildEnv(
      {
        HOME: "/tmp/override-attempt",
        SAFE_FLAG: "yes",
        CUSTOM_API_KEY: "nope",
        EXTRA_TOKEN: "nope",
        EXTRA_SECRET: "nope",
        EXTRA_PAT: "nope",
        EXTRA_PASSWORD: "nope",
        EXTRA_PASSWD: "nope",
        EXTRA_PRIVATE_KEY: "nope",
        EXTRA_CREDENTIAL: "nope",
        EXTRA_AUTH: "nope",
        NODE_OPTIONS: "--max-old-space-size=128 --optimize-for-size"
      },
      fakeSourceEnv
    );

    assert.equal(sanitized["HOME"], "/nonexistent");
    assert.equal(sanitized["PATH"], "/usr/local/bin:/usr/bin");
    assert.equal(sanitized["LANG"], "C.UTF-8");
    assert.equal(sanitized["LC_ALL"], "C.UTF-8");
    assert.equal(sanitized["LC_CTYPE"], "UTF-8");
    assert.equal(sanitized["SAFE_FLAG"], "yes");
    assert.equal(sanitized["NODE_OPTIONS"], "--max-old-space-size=128");
    if (process.platform === "win32") {
      assert.equal(sanitized["SystemRoot"], "C:\\Windows");
      assert.equal(sanitized["COMSPEC"], "C:\\Windows\\System32\\cmd.exe");
      assert.equal(sanitized["PATHEXT"], ".COM;.EXE;.BAT");
      assert.equal(sanitized["TEMP"], "C:\\Temp");
      assert.equal(sanitized["TMP"], "C:\\Temp");
    }

    for (const forbidden of [
      "OPENAI_API_KEY",
      "DISCORD_BOT_TOKEN",
      "WEBHOOK_SECRET",
      "GITHUB_BOT_PAT",
      "DB_PASSWORD",
      "ROOT_PASSWD",
      "APP_PRIVATE_KEY",
      "CLOUD_CREDENTIAL",
      "BASIC_AUTH",
      "CUSTOM_API_KEY",
      "EXTRA_TOKEN",
      "EXTRA_SECRET",
      "EXTRA_PAT",
      "EXTRA_PASSWORD",
      "EXTRA_PASSWD",
      "EXTRA_PRIVATE_KEY",
      "EXTRA_CREDENTIAL",
      "EXTRA_AUTH"
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(sanitized, forbidden), false, `${forbidden} leaked`);
    }

    // Verify in an actual spawned node child process (including --max-old-space-size=128 injection).
    const evidenceDir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const slotLock = createExecutionSlotLock();
    const runner = createLocalChildRunner({
      allowlist: [
        {
          command: process.execPath,
          positionalArgPatterns: ["^-e$", "^console\\.log\\(JSON\\.stringify\\(\\{.*\\}\\)\\)$"],
          maxArgs: 2,
          allowZeroArgs: false
        }
      ],
      evidenceStore,
      slotLock,
      clock,
      logger: createSilentLogger()
    });

    const prevKey = process.env["NARIN_TEST_API_KEY"];
    process.env["NARIN_TEST_API_KEY"] = "sk-test-secret";
    try {
      const res = await runner.run({
        execId: "exec-env-probe",
        command: process.execPath,
        args: [
          "-e",
          "console.log(JSON.stringify({home:process.env.HOME,key:process.env.NARIN_TEST_API_KEY??null,extra:process.env.SAFE_CHILD_VAR??null,tok:process.env.CHILD_TOKEN??null,execArgv:process.execArgv}))"
        ],
        env: {
          SAFE_CHILD_VAR: "ok",
          CHILD_TOKEN: "should-be-stripped",
          HOME: "/bad"
        }
      });

      assert.equal(res.exitCode, 0);
      const raw = fs.readFileSync(res.evidencePath, "utf8");
      const body = raw.slice(HEADER_BYTES).trim();
      const parsed = JSON.parse(body) as {
        home: string;
        key: string | null;
        extra: string | null;
        tok: string | null;
        execArgv: string[];
      };
      assert.equal(parsed.home, "/nonexistent");
      assert.equal(parsed.key, null);
      assert.equal(parsed.tok, null);
      assert.equal(parsed.extra, "ok");
      assert.equal(parsed.execArgv.includes("--max-old-space-size=128"), true);
    } finally {
      if (prevKey === undefined) {
        delete process.env["NARIN_TEST_API_KEY"];
      } else {
        process.env["NARIN_TEST_API_KEY"] = prevKey;
      }
    }
  });

  it("serializes concurrent executions (max_concurrent_local_scripts = 1)", async () => {
    const evidenceDir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const slotLock = createExecutionSlotLock();
    const runner = createLocalChildRunner({
      allowlist: [
        {
          command: process.execPath,
          argPatterns: ["^-e$", "^const s=Date\\.now\\(\\);"],
          maxArgs: 2
        }
      ],
      evidenceStore,
      slotLock,
      clock,
      logger: createSilentLogger()
    });

    const script =
      "const s=Date.now();setTimeout(()=>{console.log(JSON.stringify({s,e:Date.now()}));},120);";

    const [r1, r2] = await Promise.all([
      runner.run({ execId: "exec-ser-1", command: process.execPath, args: ["-e", script] }),
      runner.run({ execId: "exec-ser-2", command: process.execPath, args: ["-e", script] })
    ]);

    assert.equal(r1.exitCode, 0);
    assert.equal(r2.exitCode, 0);
    assert.equal(slotLock.isLocked(), false);
    assert.equal(runner.activeCount(), 0);

    const t1 = JSON.parse(fs.readFileSync(r1.evidencePath, "utf8").slice(HEADER_BYTES).trim()) as {
      s: number;
      e: number;
    };
    const t2 = JSON.parse(fs.readFileSync(r2.evidencePath, "utf8").slice(HEADER_BYTES).trim()) as {
      s: number;
      e: number;
    };
    assert.ok(t2.s >= t1.e - 10, `expected serialized start (${t2.s}) >= first end (${t1.e})`);
  });

  it("terminates timed-out child via SIGTERM -> killGraceMs -> SIGKILL and finalizes header", async () => {
    const evidenceDir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const slotLock = createExecutionSlotLock();
    const runner = createLocalChildRunner({
      allowlist: [
        {
          command: process.execPath,
          argPatterns: ["^-e$", "^process\\.on\\("],
          maxArgs: 2
        }
      ],
      evidenceStore,
      slotLock,
      clock,
      timeoutMs: 120,
      killGraceMs: 80,
      logger: createSilentLogger()
    });

    const res = await runner.run({
      execId: "exec-timeout-kill",
      command: process.execPath,
      args: [
        "-e",
        "process.on('SIGTERM', () => { process.stdout.write('trapped\\n'); }); setInterval(() => {}, 1000);"
      ]
    });

    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, false);
    assert.equal(slotLock.isLocked(), false);
    assert.equal(runner.activeCount(), 0);
    if (process.platform === "win32") {
      assert.ok(res.signal === "SIGTERM" || res.signal === "SIGKILL");
    } else {
      assert.equal(res.signal, "SIGKILL");
      assert.equal(res.exitCode, 137);
    }

    const verified = evidenceStore.verifyEvidenceHeader(res.evidencePath);
    assert.equal(verified.exitCode, res.exitCode);
  });

  it("caps > 5 MiB stdout stream at 2_097_152 bytes with valid 512B header, 46B marker, and < 10 MB heapUsed delta", async () => {
    const evidenceDir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const slotLock = createExecutionSlotLock();
    const runner = createLocalChildRunner({
      allowlist: [
        {
          command: process.execPath,
          argPatterns: ["^-e$", "^const chunk="],
          maxArgs: 2
        }
      ],
      evidenceStore,
      slotLock,
      clock,
      timeoutMs: 10_000,
      killGraceMs: 100,
      logger: createSilentLogger()
    });

    const heapBefore = process.memoryUsage().heapUsed;
    const res = await runner.run({
      execId: "exec-5mb-cap",
      command: process.execPath,
      args: [
        "-e",
        // Stream 6 MiB in 64 KiB chunks.
        "const chunk=Buffer.alloc(65536,0x61);for(let i=0;i<96;i++){if(!process.stdout.write(chunk)){}}setTimeout(()=>{},2000);"
      ]
    });
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaBytes = heapAfter - heapBefore;

    assert.equal(res.truncated, true);
    assert.equal(res.bodyBytesWritten, MAX_BODY_STREAM_BYTES);
    assert.equal(slotLock.isLocked(), false);
    assert.equal(runner.activeCount(), 0);
    assert.ok(
      heapDeltaBytes < 10 * 1024 * 1024,
      `expected heapUsed delta < 10 MB, got ${heapDeltaBytes} bytes`
    );

    const fileBuf = fs.readFileSync(res.evidencePath);
    assert.equal(fileBuf.length, MAX_EVIDENCE_BYTES);
    assert.equal(
      fileBuf.subarray(MAX_EVIDENCE_BYTES - TRUNCATION_MARKER_BYTES).toString("utf8"),
      TRUNCATION_MARKER
    );

    const verified = evidenceStore.verifyEvidenceHeader(res.evidencePath);
    assert.equal(verified.byteSize, MAX_EVIDENCE_BYTES);
    assert.equal(verified.exitCode, res.exitCode);
  });

  it("supports AbortSignal mid-execution and drain(graceMs) termination", async () => {
    const evidenceDir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir, clock });
    const slotLock = createExecutionSlotLock();
    const runner = createLocalChildRunner({
      allowlist: [
        {
          command: process.execPath,
          argPatterns: ["^-e$", "^setInterval\\("],
          maxArgs: 2
        }
      ],
      evidenceStore,
      slotLock,
      clock,
      timeoutMs: 10_000,
      killGraceMs: 50,
      logger: createSilentLogger()
    });

    const ac = new AbortController();
    const runPromise = runner.run({
      execId: "exec-abort-mid",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      signal: ac.signal
    });

    setTimeout(() => ac.abort(), 80);
    const abortRes = await runPromise;
    assert.equal(abortRes.aborted, true);
    assert.equal(slotLock.isLocked(), false);
    assert.equal(runner.activeCount(), 0);
    evidenceStore.verifyEvidenceHeader(abortRes.evidencePath);

    // Test drain(graceMs) terminating an active long-running child.
    const longRun = runner.run({
      execId: "exec-drain-kill",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"]
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(runner.activeCount(), 1);

    await runner.drain(50);
    const drainRes = await longRun;
    assert.equal(runner.activeCount(), 0);
    assert.equal(slotLock.isLocked(), false);
    evidenceStore.verifyEvidenceHeader(drainRes.evidencePath);
  });

  it("rejects cleanly and releases ExecutionSlotLockPort when evidence write or finalize throws ENOSPC", async () => {
    const dir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const slotLock = createExecutionSlotLock();
    const enospc = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

    // 1. write() throws mid-stream
    const failWriteRunner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, argPatterns: ["^-e$", "^console\\.log\\("], maxArgs: 2 }],
      evidenceStore: {
        evidenceDir: dir,
        openWriter: (execId) => ({
          execId,
          filePath: path.join(dir, "w1.log"),
          bodyBytesWritten: 0,
          truncated: false,
          write() {
            throw enospc;
          },
          finalize() {}
        }),
        verifyEvidenceHeader: () => {
          throw new Error("unused");
        },
        reapExpired: () => 0
      },
      slotLock,
      clock,
      timeoutMs: 5_000,
      killGraceMs: 50,
      logger: createSilentLogger()
    });

    await assert.rejects(
      () =>
        failWriteRunner.run({
          execId: "exec-enospc-write",
          command: process.execPath,
          args: ["-e", "console.log('hi')"]
        }),
      /ENOSPC/
    );
    assert.equal(slotLock.isLocked(), false);
    assert.equal(failWriteRunner.activeCount(), 0);

    // 2. finalize() throws on close
    const failFinalizeRunner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, argPatterns: ["^-e$", "^console\\.log\\("], maxArgs: 2 }],
      evidenceStore: {
        evidenceDir: dir,
        openWriter: (execId) => ({
          execId,
          filePath: path.join(dir, "w2.log"),
          bodyBytesWritten: 3,
          truncated: false,
          write() {
            return true;
          },
          finalize() {
            throw enospc;
          }
        }),
        verifyEvidenceHeader: () => {
          throw new Error("unused");
        },
        reapExpired: () => 0
      },
      slotLock,
      clock,
      timeoutMs: 5_000,
      killGraceMs: 50,
      logger: createSilentLogger()
    });

    await assert.rejects(
      () =>
        failFinalizeRunner.run({
          execId: "exec-enospc-finalize",
          command: process.execPath,
          args: ["-e", "console.log('hi')"]
        }),
      /ENOSPC/
    );
    assert.equal(slotLock.isLocked(), false);
    assert.equal(failFinalizeRunner.activeCount(), 0);
  });

  it("terminates long-running child before releasing slotLock when evidence write throws, and reaps pipe-inheriting grandchild on timeout", async () => {
    const dir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const slotLock = createExecutionSlotLock();
    const pidFile = path.join(dir, "long-child.pid");

    const failLongWriteRunner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, argPatterns: ["^-e$", ".*"], maxArgs: 2 }],
      evidenceStore: {
        evidenceDir: dir,
        openWriter: (execId) => ({
          execId,
          filePath: path.join(dir, "w3.log"),
          bodyBytesWritten: 0,
          truncated: false,
          write() {
            throw Object.assign(new Error("ENOSPC: write failed"), { code: "ENOSPC" });
          },
          finalize() {
            // noop
          }
        }),
        verifyEvidenceHeader: () => {
          throw new Error("unused");
        },
        reapExpired: () => 0
      },
      slotLock,
      clock,
      timeoutMs: 5_000,
      killGraceMs: 60,
      logger: createSilentLogger()
    });

    const childScript =
      `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));` +
      `console.log('trigger-write');setInterval(()=>{},1000);`;
    await assert.rejects(
      () =>
        failLongWriteRunner.run({
          execId: "exec-enospc-kill",
          command: process.execPath,
          args: ["-e", childScript]
        }),
      /ENOSPC/
    );
    assert.equal(slotLock.isLocked(), false);
    assert.equal(failLongWriteRunner.activeCount(), 0);
    const killedPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.throws(() => process.kill(killedPid, 0));

    // Grandchild inheriting stdout pipe should not hang timeout/SIGKILL close or slotLock
    const evidenceStore = createEvidenceStore({ evidenceDir: dir, clock });
    const grandchildRunner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, argPatterns: ["^-e$", ".*"], maxArgs: 2 }],
      evidenceStore,
      slotLock,
      clock,
      timeoutMs: 120,
      killGraceMs: 60,
      logger: createSilentLogger()
    });
    const grandchildScript =
      `const {spawn}=require('node:child_process');` +
      `const c=spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:['ignore','inherit','inherit']});` +
      `c.unref();setInterval(()=>{},1000);`;

    const gcRes = await grandchildRunner.run({
      execId: "exec-grandchild-timeout",
      command: process.execPath,
      args: ["-e", grandchildScript]
    });
    assert.equal(gcRes.timedOut, true);
    assert.equal(slotLock.isLocked(), false);
    assert.equal(grandchildRunner.activeCount(), 0);
  });

  it("strips underscore --optimize_for_size and lowercase node_options and closes truncated runs before killGraceMs", async () => {
    const cleanedEnv = buildSanitizedChildEnv({
      node_options: "--max-old-space-size=128 --optimize_for_size --optimize-for-size=true",
      SAFE_FLAG: "1"
    });
    assert.equal(cleanedEnv["node_options"], "--max-old-space-size=128");
    assert.equal(cleanedEnv["SAFE_FLAG"], "1");

    const dir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir: dir, clock });
    const slotLock = createExecutionSlotLock();
    const runner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, argPatterns: ["^-e$", ".*"], maxArgs: 2 }],
      evidenceStore,
      slotLock,
      clock,
      timeoutMs: 10_000,
      killGraceMs: 4_000,
      logger: createSilentLogger()
    });

    const startMs = Date.now();
    const res = await runner.run({
      execId: "exec-fast-trunc",
      command: process.execPath,
      args: [
        "-e",
        "process.on('SIGTERM',()=>process.exit(0));const b=Buffer.alloc(65536,0x61);for(let i=0;i<64;i++)process.stdout.write(b);"
      ]
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(res.truncated, true);
    assert.ok(elapsedMs < 2_500, `expected truncated child exit well under 4000ms killGraceMs, took ${elapsedMs}ms`);
  });

  it("escalates SIGKILL to the POSIX process group even when the leader exits immediately on SIGTERM", async () => {
    if (process.platform === "win32") {
      return;
    }
    const dir = makeTempDir();
    const clock = new TestClock(1_700_000_000_000);
    const evidenceStore = createEvidenceStore({ evidenceDir: dir, clock });
    const slotLock = createExecutionSlotLock();
    const runner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, argPatterns: ["^-e$", ".*"], maxArgs: 2 }],
      evidenceStore,
      slotLock,
      clock,
      timeoutMs: 300,
      killGraceMs: 60,
      logger: createSilentLogger()
    });

    const grandchildPidFile = path.join(dir, "grandchild.pid");
    const script =
      `const fs=require('node:fs');const {spawn}=require('node:child_process');` +
      `const g=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit']});` +
      `fs.writeFileSync(${JSON.stringify(grandchildPidFile)},String(g.pid));` +
      `process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);`;

    const res = await runner.run({
      execId: "exec-pgid-kill",
      command: process.execPath,
      args: ["-e", script]
    });

    assert.equal(res.timedOut, true);
    assert.equal(slotLock.isLocked(), false);
    const gcPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);
    const deadline = Date.now() + 1_000;
    let gone = false;
    try {
      while (Date.now() < deadline) {
        try {
          process.kill(gcPid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            gone = true;
            break;
          }
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      assert.equal(gone, true, `expected grandchild pid ${gcPid} to exit after SIGKILL`);
    } finally {
      if (!gone) {
        try {
          process.kill(gcPid, "SIGKILL");
        } catch {
          // Grandchild already exited.
        }
      }
    }
  });
});
