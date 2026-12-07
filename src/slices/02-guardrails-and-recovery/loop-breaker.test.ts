import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  SourceChannel,
  TaskStatus,
  TestClock,
  ValidationError,
  createRedactingLogger,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import {
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import {
  checkAndRecordLoopBreaker,
  createLoopBreaker
} from "./loop-breaker.ts";

type CapturedLog = {
  readonly level: string;
  readonly message: string;
  readonly meta?: Record<string, unknown>;
};

function createCapturingLogger(clock: TestClock): {
  readonly logger: Logger;
  readonly logs: CapturedLog[];
} {
  const logs: CapturedLog[] = [];
  const logger = createRedactingLogger({
    clock,
    minLevel: "debug",
    writeLine(line: string) {
      logs.push(JSON.parse(line) as CapturedLog);
    }
  });
  return { logger, logs };
}

function setupDb(clock: TestClock): {
  readonly dir: string;
  readonly session: DbSession;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-lb-test-"));
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);
  return { dir, session };
}

describe("02/loop-breaker hierarchical rate-limiting & anti-self-DoS", () => {
  const tempDirs: string[] = [];
  const sessions: DbSession[] = [];

  afterEach(() => {
    while (sessions.length > 0) {
      sessions.pop()?.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("trips per-task at > 5 wakes/10m, quarantines task, preserves global counter, and resets after window", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-1",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-task",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const { logger } = createCapturingLogger(clock);
    const breaker = createLoopBreaker({ session, clock, logger });

    for (let i = 1; i <= 5; i++) {
      clock.advanceBy(1_000);
      const res = breaker.checkAndRecord({
        taskId: "task-1",
        projectId: "proj-1",
        sourceChannel: SourceChannel.DISCORD,
        dedupFingerprint: "fp-task"
      });
      assert.deepEqual(res, { allowed: true, trippedScope: null });
    }

    // Attempt 6 within 10 minutes trips task scope without incrementing global:daemon.
    clock.advanceBy(1_000);
    const tripped = breaker.checkAndRecord({
      taskId: "task-1",
      projectId: "proj-1",
      sourceChannel: SourceChannel.DISCORD,
      dedupFingerprint: "fp-task"
    });
    assert.deepEqual(tripped, { allowed: false, trippedScope: "task" });

    const taskRow = repos.tasks.getById("task-1");
    assert.equal(taskRow?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(taskRow?.status_reason, "LOOP_BREAKER_TASK");

    const globalRow = session.withReadTx((tx) =>
      tx.prepare("SELECT wake_count, tripped_at FROM loop_breaker_windows WHERE window_key = 'global:daemon'").get()
    ) as { wake_count: number; tripped_at: number | null } | undefined;
    assert.equal(globalRow?.wake_count, 5);
    assert.equal(globalRow?.tripped_at, null);

    // After 10 minutes (600_000 ms), task window expires (use different fp to isolate task window reset).
    clock.advanceBy(600_000);
    const afterReset = breaker.checkAndRecord({
      taskId: "task-1",
      projectId: "proj-1",
      sourceChannel: SourceChannel.DISCORD,
      dedupFingerprint: "fp-after-task-reset"
    });
    assert.deepEqual(afterReset, { allowed: true, trippedScope: null });
  });

  it("trips fingerprint window on 6th distinct task_id within 15m, quarantines 6th task, and supports null taskId", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    for (let i = 1; i <= 6; i++) {
      repos.tasks.create({
        task_id: `task-fp-${i}`,
        project_id: "proj-1",
        source_channel: SourceChannel.HTTP,
        dedup_fingerprint: "shared-fp",
        payload_json: "{}",
        now_ms: clock.nowMs()
      });
    }

    const breaker = createLoopBreaker({ session, clock });

    for (let i = 1; i <= 5; i++) {
      clock.advanceBy(5_000);
      const res = breaker.checkAndRecord({
        taskId: `task-fp-${i}`,
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "shared-fp"
      });
      assert.deepEqual(res, { allowed: true, trippedScope: null });
    }

    // 6th distinct task_id sharing (source_channel, dedup_fingerprint, project_id) trips fingerprint.
    clock.advanceBy(5_000);
    const tripped = breaker.checkAndRecord({
      taskId: "task-fp-6",
      projectId: "proj-1",
      sourceChannel: SourceChannel.HTTP,
      dedupFingerprint: "shared-fp"
    });
    assert.deepEqual(tripped, { allowed: false, trippedScope: "fingerprint" });

    const quarantined = repos.tasks.getById("task-fp-6");
    assert.equal(quarantined?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(quarantined?.status_reason, "LOOP_BREAKER_FINGERPRINT");

    // Pre-insert null taskId check also trips fingerprint without incrementing global:daemon.
    clock.advanceBy(1_000);
    const nullTaskTrip = breaker.checkAndRecord({
      taskId: null,
      projectId: "proj-1",
      sourceChannel: SourceChannel.HTTP,
      dedupFingerprint: "shared-fp"
    });
    assert.deepEqual(nullTaskTrip, { allowed: false, trippedScope: "fingerprint" });

    const globalRow = session.withReadTx((tx) =>
      tx.prepare("SELECT wake_count FROM loop_breaker_windows WHERE window_key = 'global:daemon'").get()
    ) as { wake_count: number } | undefined;
    assert.equal(globalRow?.wake_count, 5);

    // After 15 minutes (900_000 ms), fingerprint window resets.
    clock.advanceBy(900_000);
    const resetRes = breaker.checkAndRecord({
      taskId: null,
      projectId: "proj-1",
      sourceChannel: SourceChannel.HTTP,
      dedupFingerprint: "shared-fp"
    });
    assert.deepEqual(resetRes, { allowed: true, trippedScope: null });
  });

  it("caps global daemon wakes at > 20/min with CRITICAL log while exempting P0 (priority === 0)", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-21",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-21",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-p0",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-p0",
      priority: 0,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const { logger, logs } = createCapturingLogger(clock);
    const breaker = createLoopBreaker({ session, clock, logger });

    for (let i = 1; i <= 20; i++) {
      clock.advanceBy(100);
      const res = breaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: SourceChannel.CLI,
        dedupFingerprint: `unique-fp-${i}`
      });
      assert.deepEqual(res, { allowed: true, trippedScope: null });
    }
    assert.equal(logs.filter((l) => l.level === "critical").length, 0);

    // 21st non-P0 wake trips global and emits logger.critical without quarantining task-21.
    clock.advanceBy(100);
    const globalTrip = breaker.checkAndRecord({
      taskId: "task-21",
      projectId: "proj-1",
      sourceChannel: SourceChannel.CLI,
      dedupFingerprint: "fp-21",
      priority: 100
    });
    assert.deepEqual(globalTrip, { allowed: false, trippedScope: "global" });
    assert.equal(repos.tasks.getById("task-21")?.status, TaskStatus.QUEUED);

    const criticalLogs = logs.filter((l) => l.level === "critical");
    assert.equal(criticalLogs.length, 1);
    assert.equal(criticalLogs[0]?.meta?.scope, "global");

    // P0 (priority === 0) is exempt from global cap and emits no additional critical log.
    clock.advanceBy(100);
    const p0Res = breaker.checkAndRecord({
      taskId: "task-p0",
      projectId: "proj-1",
      sourceChannel: SourceChannel.CLI,
      dedupFingerprint: "fp-p0",
      priority: 0
    });
    assert.deepEqual(p0Res, { allowed: true, trippedScope: null });
    assert.equal(logs.filter((l) => l.level === "critical").length, 1);

    // After 1 minute (60_000 ms), global window resets.
    clock.advanceBy(60_000);
    const afterMinute = breaker.checkAndRecord({
      taskId: null,
      projectId: "proj-1",
      sourceChannel: SourceChannel.CLI,
      dedupFingerprint: "unique-fp-after"
    });
    assert.deepEqual(afterMinute, { allowed: true, trippedScope: null });
  });

  it("bypasses all 3 scopes without DB writes for ADR-0028 internal quota reasons", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-quota",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-quota",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const breaker = createLoopBreaker({
      session,
      clock,
      limits: { taskMax: 1, fpMax: 1, globalMax: 1 }
    });

    // Exhaust task + fp + global on first normal wake, then trip on second.
    assert.deepEqual(
      breaker.checkAndRecord({
        taskId: "task-quota",
        projectId: "proj-1",
        sourceChannel: SourceChannel.DISCORD,
        dedupFingerprint: "fp-quota"
      }),
      { allowed: true, trippedScope: null }
    );

    const beforeWindows = session.withReadTx((tx) =>
      tx.prepare("SELECT window_key, wake_count FROM loop_breaker_windows ORDER BY window_key ASC").all()
    );

    // Internal quota reasons bypass all 3 scopes and never modify loop_breaker_windows.
    for (const internalReason of ["QUOTA_ROTATE_NEXT_ACCOUNT", "QUOTA_SINGLE_SLOT_WAKEUP"] as const) {
      for (let i = 0; i < 3; i++) {
        const res = breaker.checkAndRecord({
          taskId: "task-quota",
          projectId: "proj-1",
          sourceChannel: SourceChannel.DISCORD,
          dedupFingerprint: "fp-quota",
          internalReason
        });
        assert.deepEqual(res, { allowed: true, trippedScope: null });
      }
    }

    const bypassFlagRes = checkAndRecordLoopBreaker(session, {
      taskId: "task-quota",
      projectId: "proj-1",
      sourceChannel: SourceChannel.DISCORD,
      dedupFingerprint: "fp-quota",
      bypassInternalQuota: true
    });
    assert.deepEqual(bypassFlagRes, { allowed: true, trippedScope: null });

    const afterWindows = session.withReadTx((tx) =>
      tx.prepare("SELECT window_key, wake_count FROM loop_breaker_windows ORDER BY window_key ASC").all()
    );
    assert.deepEqual(afterWindows, beforeWindows);
    assert.equal(repos.tasks.getById("task-quota")?.status, TaskStatus.QUEUED);
  });

  it("supports WriteTx rollback, resetTaskWindow, and Zod v4 input validation", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-tx",
      project_id: "proj-1",
      source_channel: SourceChannel.CRON,
      dedup_fingerprint: "fp-tx",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const breaker = createLoopBreaker({ session, clock });

    assert.throws(() => {
      session.withWriteTx((tx) => {
        checkAndRecordLoopBreaker(
          tx,
          {
            taskId: "task-tx",
            projectId: "proj-1",
            sourceChannel: SourceChannel.CRON,
            dedupFingerprint: "fp-tx"
          },
          { clock }
        );
        throw new Error("force rollback");
      });
    }, /force rollback/);

    const countAfterRollback = session.withReadTx((tx) =>
      tx.prepare("SELECT count(*) AS cnt FROM loop_breaker_windows").get()
    ) as { cnt: number };
    assert.equal(countAfterRollback.cnt, 0);

    breaker.checkAndRecord({
      taskId: "task-tx",
      projectId: "proj-1",
      sourceChannel: SourceChannel.CRON,
      dedupFingerprint: "fp-tx"
    });
    assert.equal(breaker.resetTaskWindow("task-tx"), 1);
    assert.equal(breaker.resetTaskWindow("task-tx"), 0);

    assert.throws(
      () =>
        breaker.checkAndRecord({
          taskId: "",
          projectId: "proj-1",
          sourceChannel: SourceChannel.CLI,
          dedupFingerprint: "fp"
        }),
      ValidationError
    );

    assert.throws(
      () =>
        breaker.checkAndRecord({
          taskId: null,
          projectId: "proj-1",
          sourceChannel: "invalid_channel" as SourceChannel,
          dedupFingerprint: "fp"
        }),
      ValidationError
    );
  });

  it("restricts P0 global exemption to cron/recovery/cli and isolates task/fp windows on global trip", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });

    const breaker = createLoopBreaker({
      session,
      clock,
      limits: { taskMax: 5, fpMax: 5, globalMax: 1 }
    });

    // First DISCORD call consumes global limit=1.
    assert.deepEqual(
      breaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: SourceChannel.DISCORD,
        dedupFingerprint: "fp-seed",
        priority: 1
      }),
      { allowed: true, trippedScope: null }
    );

    // P0 from untrusted DISCORD/MCP MUST still trip global cap, and MUST NOT increment innocent task/fp windows.
    repos.tasks.create({
      task_id: "task-global-innocent",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-global-innocent",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    for (const ch of [SourceChannel.DISCORD, SourceChannel.MCP]) {
      const blocked = breaker.checkAndRecord({
        taskId: "task-global-innocent",
        projectId: "proj-1",
        sourceChannel: ch,
        dedupFingerprint: "fp-global-innocent",
        priority: 0
      });
      assert.deepEqual(blocked, { allowed: false, trippedScope: "global" });
    }
    const taskFpRows = session.withReadTx((tx) =>
      tx
        .prepare(
          "SELECT window_key, wake_count FROM loop_breaker_windows WHERE window_key IN ('task:task-global-innocent', 'fp:fp-global-innocent')"
        )
        .all()
    );
    assert.equal(taskFpRows.length, 0);

    // P0 from CRON / RECOVERY / CLI remains exempt from global cap.
    for (const trusted of [SourceChannel.CRON, SourceChannel.RECOVERY, SourceChannel.CLI]) {
      const allowed = breaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: trusted,
        dedupFingerprint: `fp-trusted-${trusted}`,
        priority: 0
      });
      assert.deepEqual(allowed, { allowed: true, trippedScope: null });
    }
  });

  it("never overwrites terminal COMPLETED or FAILED tasks to QUARANTINED_MANUAL when loop breaker trips", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-completed",
      project_id: "proj-1",
      source_channel: SourceChannel.HTTP,
      dedup_fingerprint: "fp-done",
      status: TaskStatus.COMPLETED,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const breaker = createLoopBreaker({
      session,
      clock,
      limits: { taskMax: 1, fpMax: 10, globalMax: 10 }
    });
    assert.deepEqual(
      breaker.checkAndRecord({
        taskId: "task-completed",
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "fp-done"
      }),
      { allowed: true, trippedScope: null }
    );
    assert.deepEqual(
      breaker.checkAndRecord({
        taskId: "task-completed",
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "fp-done"
      }),
      { allowed: false, trippedScope: "task" }
    );
    assert.equal(repos.tasks.getById("task-completed")?.status, TaskStatus.COMPLETED);
  });

  it("clamps future window_start_ms on backward clock skew so lockouts expire within durationMs", () => {
    const clock = new TestClock(1_700_000_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    const breaker = createLoopBreaker({
      session,
      clock,
      limits: { taskMax: 5, fpMax: 10, globalMax: 2 }
    });

    assert.equal(
      breaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "fp-1"
      }).allowed,
      true
    );
    assert.equal(
      breaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "fp-2"
      }).allowed,
      true
    );
    assert.deepEqual(
      breaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "fp-3"
      }),
      { allowed: false, trippedScope: "global" }
    );

    // Step clock backward by 10 minutes: remains blocked immediately (no bypass), then expires after 60s.
    const skewedClock = new TestClock(1_700_000_000_000);
    const skewedBreaker = createLoopBreaker({
      session,
      clock: skewedClock,
      limits: { taskMax: 5, fpMax: 10, globalMax: 2 }
    });
    assert.deepEqual(
      skewedBreaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "fp-4"
      }),
      { allowed: false, trippedScope: "global" }
    );

    skewedClock.advanceBy(60_000);
    assert.deepEqual(
      skewedBreaker.checkAndRecord({
        taskId: null,
        projectId: "proj-1",
        sourceChannel: SourceChannel.HTTP,
        dedupFingerprint: "fp-5"
      }),
      { allowed: true, trippedScope: null }
    );
  });
});
