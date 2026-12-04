import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { StorageError, TestClock, type DbSession, type Logger } from "../../shared/index.ts";
import {
  createCgroupTelemetry,
  createEvidenceStore,
  createWalWatchdog,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import { createExecutionSlotLock, createLocalChildRunner } from "./child-runner.ts";
import { CLEAN_SHUTDOWN_FILENAME, createShutdownController } from "./shutdown.ts";

function createSilentLogger(): Logger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    critical() {}
  };
}

describe("02/shutdown createShutdownController", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];
  const unregisterCbs: Array<() => void> = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (unregisterCbs.length > 0) {
      unregisterCbs.pop()?.();
    }
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("drains active child, truncates WAL, atomically writes CLEAN_SHUTDOWN, closes DbSession, and is idempotent", async () => {
    const stateDir = makeTempDir();
    const evidenceDir = path.join(stateDir, "evidence");
    const dbPath = path.join(stateDir, "state.db");
    const clock = new TestClock(1_700_000_000_000);
    const logger = createSilentLogger();

    const session = openDbSession({ dbPath, clock, logger });
    sessions.push(session);
    runMigrations(session);

    // Populate WAL frames so TRUNCATE checkpoint has real work to truncate.
    session.withWriteTx((tx) => {
      const stmt = tx.prepare(
        "INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES (?, ?, ?)"
      );
      for (let i = 0; i < 40; i++) {
        stmt.run(`shutdown_test_${i}`, "x".repeat(4096), clock.nowMs() + i);
      }
    });

    const walWatchdog = createWalWatchdog({ session, dbPath, logger });
    assert.ok(walWatchdog.getWalSizeBytes() > 0);

    const evidenceStore = createEvidenceStore({ evidenceDir, clock, logger });
    const slotLock = createExecutionSlotLock();
    const childRunner = createLocalChildRunner({
      allowlist: [
        {
          command: process.execPath,
          argPatterns: ["^-e$", "^setTimeout\\("],
          maxArgs: 2
        }
      ],
      evidenceStore,
      slotLock,
      clock,
      logger
    });

    // Start a short-lived child that finishes cleanly within drainGraceMs.
    const childPromise = childRunner.run({
      execId: "exec-shutdown-drain",
      command: process.execPath,
      args: ["-e", "setTimeout(() => { console.log('clean-child-done'); }, 80);"]
    });

    // Wait briefly so child is actively running when shutdown starts.
    await new Promise((r) => setTimeout(r, 30));

    const controller = createShutdownController({
      session,
      childRunner,
      walWatchdog,
      stateDir,
      clock,
      drainGraceMs: 3_000,
      logger
    });

    assert.equal(controller.isShuttingDown(), false);
    assert.equal(controller.hasCompleted(), false);

    // Concurrent/duplicate shutdown calls share the same idempotent execution.
    const [res1, res2] = await Promise.all([
      controller.shutdown("SIGTERM"),
      controller.shutdown("SIGINT")
    ]);

    assert.deepEqual(res1, res2);
    assert.equal(res1.signalName, "SIGTERM");
    assert.equal(res1.walCheckpointBusy, 0);
    assert.equal(res1.walBytesRemaining, 0);
    assert.equal(controller.isShuttingDown(), true);
    assert.equal(controller.hasCompleted(), true);

    const childRes = await childPromise;
    assert.equal(childRes.exitCode, 0);
    assert.equal(childRunner.activeCount(), 0);
    evidenceStore.verifyEvidenceHeader(childRes.evidencePath);

    // Verify CLEAN_SHUTDOWN marker exists atomically (no temp leftovers).
    const cleanPath = path.join(stateDir, CLEAN_SHUTDOWN_FILENAME);
    assert.equal(res1.cleanShutdownPath, cleanPath);
    assert.equal(fs.existsSync(cleanPath), true);
    const leftovers = fs.readdirSync(stateDir).filter((name) => name.includes(".tmp."));
    assert.deepEqual(leftovers, []);

    const parsedMarker = JSON.parse(fs.readFileSync(cleanPath, "utf8")) as {
      signal: string | null;
      shutdown_at: string;
      wal_checkpoint_busy: number;
      wal_bytes_remaining: number;
    };
    assert.equal(parsedMarker.signal, "SIGTERM");
    assert.equal(parsedMarker.shutdown_at, clock.nowIsoUtc());
    assert.equal(parsedMarker.wal_checkpoint_busy, 0);
    assert.equal(parsedMarker.wal_bytes_remaining, 0);

    // Verify DbSession was closed.
    assert.throws(
      () => session.withReadTx((tx) => tx.prepare("SELECT 1").get()),
      StorageError
    );

    // Verify subsequent boot cgroup telemetry sees CLEAN_SHUTDOWN present.
    const reopened = openDbSession({ dbPath, clock, logger });
    sessions.push(reopened);
    const telemetry = createCgroupTelemetry({
      cgroupEventsPath: path.join(stateDir, "missing-cgroup-events"),
      stateDir,
      session: reopened,
      clock,
      logger
    });
    const summary = telemetry.inspect({ persist: false });
    assert.equal(summary.cleanShutdownPresent, true);
    assert.equal(summary.oomDetected, false);
  });

  it("terminates hung child when drainGraceMs expires during shutdown", async () => {
    const stateDir = makeTempDir();
    const evidenceDir = path.join(stateDir, "evidence");
    const dbPath = path.join(stateDir, "state.db");
    const clock = new TestClock(1_700_000_000_000);
    const logger = createSilentLogger();

    const session = openDbSession({ dbPath, clock, logger });
    sessions.push(session);
    runMigrations(session);

    const walWatchdog = createWalWatchdog({ session, dbPath, logger });
    const evidenceStore = createEvidenceStore({ evidenceDir, clock, logger });
    const slotLock = createExecutionSlotLock();
    const childRunner = createLocalChildRunner({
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
      killGraceMs: 50,
      logger
    });

    const hungPromise = childRunner.run({
      execId: "exec-hung-shutdown",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"]
    });
    await new Promise((r) => setTimeout(r, 40));

    const controller = createShutdownController({
      session,
      childRunner,
      walWatchdog,
      stateDir,
      clock,
      drainGraceMs: 60,
      logger
    });

    const result = await controller.shutdown("SIGINT");
    assert.equal(result.signalName, "SIGINT");
    assert.equal(childRunner.activeCount(), 0);
    assert.equal(fs.existsSync(result.cleanShutdownPath), true);

    const childResult = await hungPromise;
    evidenceStore.verifyEvidenceHeader(childResult.evidencePath);
  });

  it("registers and unregisters SIGTERM/SIGINT handlers idempotently", () => {
    const stateDir = makeTempDir();
    const dbPath = path.join(stateDir, "state.db");
    const clock = new TestClock(1_700_000_000_000);
    const session = openDbSession({ dbPath, clock });
    sessions.push(session);
    runMigrations(session);

    const walWatchdog = createWalWatchdog({ session, dbPath });
    const childRunner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, allowZeroArgs: true }],
      evidenceStore: createEvidenceStore({ evidenceDir: path.join(stateDir, "evidence"), clock }),
      slotLock: createExecutionSlotLock(),
      clock
    });

    const controller = createShutdownController({
      session,
      childRunner,
      walWatchdog,
      stateDir,
      clock
    });
    unregisterCbs.push(() => controller.unregisterSignalHandlers());

    const baseSigterm = process.listenerCount("SIGTERM");
    const baseSigint = process.listenerCount("SIGINT");

    controller.registerSignalHandlers();
    controller.registerSignalHandlers();
    assert.equal(process.listenerCount("SIGTERM"), baseSigterm + 1);
    assert.equal(process.listenerCount("SIGINT"), baseSigint + 1);

    controller.unregisterSignalHandlers();
    controller.unregisterSignalHandlers();
    assert.equal(process.listenerCount("SIGTERM"), baseSigterm);
    assert.equal(process.listenerCount("SIGINT"), baseSigint);
  });

  it("bounds onBeforeDrain by shutdownTimeoutMs without hanging shutdown", async () => {
    const stateDir = makeTempDir();
    const dbPath = path.join(stateDir, "state.db");
    const clock = new TestClock(1_700_000_000_000);
    const session = openDbSession({ dbPath, clock });
    sessions.push(session);
    runMigrations(session);

    const walWatchdog = createWalWatchdog({ session, dbPath });
    const childRunner = createLocalChildRunner({
      allowlist: [{ command: process.execPath, allowZeroArgs: true }],
      evidenceStore: createEvidenceStore({ evidenceDir: path.join(stateDir, "evidence"), clock }),
      slotLock: createExecutionSlotLock(),
      clock
    });

    const controller = createShutdownController({
      session,
      childRunner,
      walWatchdog,
      stateDir,
      clock,
      shutdownTimeoutMs: 30,
      onBeforeDrain: () => new Promise<void>(() => {})
    });

    const started = Date.now();
    const res = await controller.shutdown("SIGTERM");
    assert.equal(res.signalName, "SIGTERM");
    assert.ok(Date.now() - started < 2_000);
    assert.equal(fs.existsSync(res.cleanShutdownPath), true);
  });
});
