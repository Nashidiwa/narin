import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AccountStatus,
  ExecutionKind,
  ExecutionStatus,
  OutboxEffectKind,
  OutboxStatus,
  SourceChannel,
  TaskStatus,
  TestClock,
  ValidationError,
  createRedactingLogger,
  type DbSession
} from "../../shared/index.ts";
import {
  createCgroupTelemetry,
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import {
  checkAndRecordLoopBreaker,
  createOutboxDispatcher,
  enforceReconcileDeadlines,
  runBootRecoveryGate,
  stageExecutionAndOutbox
} from "../02-guardrails-and-recovery/index.ts";
import {
  OPAQUE_BACKOFF_STEPS_MS,
  QUOTA_COOLDOWN_BUFFER_MS,
  QUOTA_SLEEP_ALERT_META_KEY,
  clearQuotaSleepAlertIfEmpty,
  createQuotaPoolService,
  recordQuotaExhaustion,
  resetAccountOpaqueErrors,
  selectReadyAccount,
  wakeSingleSleepingTask
} from "./quota-pool.ts";

function setupDb(clock: TestClock): {
  readonly dir: string;
  readonly session: DbSession;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-quota-test-"));
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);
  return { dir, session };
}

describe("05/quota-pool rotation, opaque backoff, and LIMIT 1 wakeup", () => {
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

  it("selects highest-priority least-recently-used READY or expired COOLDOWN account filtered by provider and availableAccountIds", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);
    const repos = createStorageRepositories(session);

    repos.accounts.upsert({
      account_id: "acct-disabled",
      label: "Disabled",
      provider: "antigravity",
      profile_ref: "prof-disabled",
      status: AccountStatus.DISABLED,
      priority: 1,
      last_used_at: 0,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-other-provider",
      label: "OtherProvider",
      provider: "openai_api",
      profile_ref: "prof-other",
      status: AccountStatus.READY,
      priority: 1,
      last_used_at: 0,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-cooldown-expired",
      label: "ExpiredCooldown",
      provider: "antigravity",
      profile_ref: "prof-exp",
      status: AccountStatus.COOLDOWN,
      priority: 10,
      cooldown_until: clock.nowMs(),
      last_used_at: 100,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-ready-2",
      label: "Ready2",
      provider: "antigravity",
      profile_ref: "prof-r2",
      status: AccountStatus.READY,
      priority: 20,
      last_used_at: 50,
      updated_at: clock.nowMs()
    });

    // When availableAccountIds excludes acct-cooldown-expired, selects acct-ready-2.
    const filtered = selectReadyAccount(session, clock.nowMs(), "antigravity", ["acct-ready-2"]);
    assert.deepEqual(filtered, {
      account_id: "acct-ready-2",
      label: "Ready2",
      profile_ref: "prof-r2"
    });
    assert.equal(repos.accounts.getById("acct-ready-2")?.last_used_at, clock.nowMs());

    // Empty availableAccountIds yields null.
    assert.equal(selectReadyAccount(session, clock.nowMs(), "antigravity", []), null);

    // Selecting without filter picks acct-cooldown-expired (priority 10 < 20) and resets cooldown_until = 0.
    clock.advanceBy(1_000);
    const promoted = selectReadyAccount(session, clock.nowMs(), "antigravity");
    assert.deepEqual(promoted, {
      account_id: "acct-cooldown-expired",
      label: "ExpiredCooldown",
      profile_ref: "prof-exp"
    });
    const refreshed = repos.accounts.getById("acct-cooldown-expired");
    assert.equal(refreshed?.status, AccountStatus.READY);
    assert.equal(refreshed?.cooldown_until, 0);
    assert.equal(refreshed?.last_used_at, clock.nowMs());
  });

  it("computes relative retryAfterMs + 5000, steps opaque backoff 5m->15m->60m->4h, and preserves opaque streak until resetAccountOpaqueErrors", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);
    const repos = createStorageRepositories(session);

    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: clock.nowMs() });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "Acct 1",
      provider: "antigravity",
      profile_ref: "p1",
      status: AccountStatus.READY,
      priority: 10,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-2",
      label: "Acct 2",
      provider: "antigravity",
      profile_ref: "p2",
      status: AccountStatus.READY,
      priority: 20,
      updated_at: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-1",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-1",
      payload_json: "{}",
      status: TaskStatus.RUNNING,
      now_ms: clock.nowMs()
    });

    const createExecAndOutbox = (execId: string, outboxId: string, step: number): void => {
      repos.executions.create({
        exec_id: execId,
        task_id: "task-1",
        account_id: "acct-1",
        execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
        step,
        idempotency_key: `${execId}:${step}`,
        started_at: clock.nowMs()
      });
      session.withWriteTx((tx) => {
        tx.prepare(
          `INSERT INTO outbox_effects (
             outbox_id, exec_id, task_id, step, idempotency_key,
             effect_kind, target_channel, payload_json, status, created_at, updated_at
           ) VALUES (?, ?, 'task-1', ?, ?, ?, 'bridge', '{}', ?, ?, ?)`
        ).run(
          outboxId,
          execId,
          step,
          `outbox:${execId}`,
          OutboxEffectKind.ANTIGRAVITY_DISPATCH,
          OutboxStatus.DISPATCHING,
          clock.nowMs(),
          clock.nowMs()
        );
      });
    };

    // 1. Opaque #1 -> 300_000 + 5_000, rotates task to QUEUED (acct-2 is READY).
    createExecAndOutbox("exec-1", "ob-1", 1);
    const r1 = recordQuotaExhaustion(session, {
      accountId: "acct-1",
      execId: "exec-1",
      taskId: "task-1",
      retryAfterMs: null,
      opaqueError: true,
      errorCode: "OPAQUE_429",
      vpsNowMs: clock.nowMs()
    });
    assert.equal(r1.cooldownUntil, clock.nowMs() + OPAQUE_BACKOFF_STEPS_MS[0] + QUOTA_COOLDOWN_BUFFER_MS);
    assert.equal(r1.taskEnteredSleep, false);
    assert.equal(r1.emitCoalescedInfo, false);
    assert.equal(repos.accounts.getById("acct-1")?.consecutive_opaque_errors, 1);
    assert.equal(repos.executions.getById("exec-1")?.status, ExecutionStatus.QUOTA_EXHAUSTED);
    assert.equal(repos.tasks.getById("task-1")?.status, TaskStatus.QUEUED);
    assert.equal(repos.tasks.getById("task-1")?.status_reason, "QUOTA_ROTATE_NEXT_ACCOUNT");

    const ob1Status = session.withReadTx((tx) =>
      tx.prepare("SELECT status FROM outbox_effects WHERE outbox_id = 'ob-1'").get()
    );
    assert.equal(ob1Status?.["status"], OutboxStatus.FAILED);

    // 2. Non-opaque failure with explicit retryAfterMs preserves consecutive_opaque_errors = 1.
    clock.advanceBy(10_000);
    createExecAndOutbox("exec-2", "ob-2", 2);
    const r2 = recordQuotaExhaustion(session, {
      accountId: "acct-1",
      execId: "exec-2",
      taskId: "task-1",
      retryAfterMs: 42_000,
      opaqueError: false,
      errorCode: "RATE_LIMIT_RETRY_AFTER",
      vpsNowMs: clock.nowMs()
    });
    assert.equal(r2.cooldownUntil, clock.nowMs() + 42_000 + QUOTA_COOLDOWN_BUFFER_MS);
    assert.equal(repos.accounts.getById("acct-1")?.consecutive_opaque_errors, 1);

    // 3. Opaque #2, #3, #4, #5 step 900_000 -> 3_600_000 -> 14_400_000 -> 14_400_000.
    const expectedSteps = [900_000, 3_600_000, 14_400_000, 14_400_000];
    expectedSteps.forEach((expectedMs, i) => {
      clock.advanceBy(1_000);
      const step = i + 3;
      createExecAndOutbox(`exec-${step}`, `ob-${step}`, step);
      const res = recordQuotaExhaustion(session, {
        accountId: "acct-1",
        execId: `exec-${step}`,
        taskId: "task-1",
        retryAfterMs: 12_000,
        opaqueError: true,
        errorCode: "OPAQUE_FLAG_OVERRIDES_RETRY_AFTER",
        vpsNowMs: clock.nowMs()
      });
      assert.equal(res.cooldownUntil, clock.nowMs() + expectedMs + QUOTA_COOLDOWN_BUFFER_MS);
      assert.equal(repos.accounts.getById("acct-1")?.consecutive_opaque_errors, i + 2);
    });

    // 4. Clean completion resets opaque streak and last_error_code.
    clock.advanceBy(5_000);
    resetAccountOpaqueErrors(session, "acct-1", clock.nowMs());
    const afterReset = repos.accounts.getById("acct-1");
    assert.equal(afterReset?.consecutive_opaque_errors, 0);
    assert.equal(afterReset?.last_error_code, null);
  });

  it("isolates readyCheck strictly by provider and coalesces SLEEPING_QUOTA alerts", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);
    const repos = createStorageRepositories(session);

    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: clock.nowMs() });
    // Non-antigravity READY account must NEVER block antigravity from entering SLEEPING_QUOTA.
    repos.accounts.upsert({
      account_id: "acct-openai",
      label: "OpenAI Ready",
      provider: "openai_api",
      profile_ref: "openai-1",
      status: AccountStatus.READY,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-agy-1",
      label: "Agy 1",
      provider: "antigravity",
      profile_ref: "agy-1",
      status: AccountStatus.READY,
      updated_at: clock.nowMs()
    });

    repos.tasks.create({
      task_id: "task-a",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-a",
      payload_json: "{}",
      status: TaskStatus.RUNNING,
      now_ms: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-b",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-b",
      payload_json: "{}",
      status: TaskStatus.RUNNING,
      now_ms: clock.nowMs()
    });
    repos.executions.create({
      exec_id: "exec-a",
      task_id: "task-a",
      account_id: "acct-agy-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      started_at: clock.nowMs()
    });
    repos.executions.create({
      exec_id: "exec-b",
      task_id: "task-b",
      account_id: "acct-agy-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      started_at: clock.nowMs()
    });

    const first = recordQuotaExhaustion(session, {
      accountId: "acct-agy-1",
      provider: "antigravity",
      execId: "exec-a",
      taskId: "task-a",
      retryAfterMs: 60_000,
      opaqueError: false,
      errorCode: "QUOTA_HIT",
      vpsNowMs: clock.nowMs()
    });
    assert.equal(first.taskEnteredSleep, true);
    assert.equal(first.emitCoalescedInfo, true);
    assert.equal(repos.tasks.getById("task-a")?.status, TaskStatus.SLEEPING_QUOTA);
    assert.equal(repos.tasks.getById("task-a")?.status_reason, "ALL_ACCOUNTS_IN_COOLDOWN");
    assert.equal(repos.daemonMeta.getValue(QUOTA_SLEEP_ALERT_META_KEY), "1");

    // Second sleeping task in the same episode must coalesce emitCoalescedInfo = false.
    const second = recordQuotaExhaustion(session, {
      accountId: "acct-agy-1",
      provider: "antigravity",
      execId: "exec-b",
      taskId: "task-b",
      retryAfterMs: 60_000,
      opaqueError: false,
      errorCode: "QUOTA_HIT",
      vpsNowMs: clock.nowMs() + 500
    });
    assert.equal(second.taskEnteredSleep, true);
    assert.equal(second.emitCoalescedInfo, false);
    assert.equal(repos.tasks.getById("task-b")?.status, TaskStatus.SLEEPING_QUOTA);
  });

  it("wakes strictly 1 of 10 SLEEPING_QUOTA tasks (ORDER BY priority ASC, created_at ASC), enforces single-slot guard, quarantines poison pills, and clears alert when empty", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);
    const repos = createStorageRepositories(session);
    const logs: string[] = [];
    const logger = createRedactingLogger({
      minLevel: "debug",
      clock,
      writeLine: (line) => {
        logs.push(line);
      }
    });
    const service = createQuotaPoolService({ session, clock, logger, maxQuotaRetries: 5 });

    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: clock.nowMs() });
    repos.accounts.upsert({
      account_id: "acct-openai",
      label: "OpenAI Ready",
      provider: "openai_api",
      profile_ref: "openai-1",
      status: AccountStatus.READY,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-agy-1",
      label: "Agy 1",
      provider: "antigravity",
      profile_ref: "agy-1",
      status: AccountStatus.COOLDOWN,
      cooldown_until: clock.nowMs() + 60_000,
      updated_at: clock.nowMs()
    });

    // Create 10 SLEEPING_QUOTA tasks: task-win should win (priority 5, earliest created_at).
    for (let i = 0; i < 9; i += 1) {
      repos.tasks.create({
        task_id: `task-low-${i}`,
        project_id: "proj-1",
        source_channel: SourceChannel.CLI,
        dedup_fingerprint: `fp-${i}`,
        payload_json: "{}",
        status: TaskStatus.SLEEPING_QUOTA,
        priority: 50,
        now_ms: clock.nowMs() + i
      });
    }
    repos.tasks.create({
      task_id: "task-win",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-win",
      payload_json: "{}",
      status: TaskStatus.SLEEPING_QUOTA,
      priority: 5,
      now_ms: clock.nowMs() + 50
    });
    repos.tasks.create({
      task_id: "task-tie-later",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-tie",
      payload_json: "{}",
      status: TaskStatus.SLEEPING_QUOTA,
      priority: 5,
      now_ms: clock.nowMs() + 51
    });
    repos.daemonMeta.set(QUOTA_SLEEP_ALERT_META_KEY, "1", clock.nowMs());

    // Cannot wake while antigravity account is in cooldown (even though openai_api is READY).
    assert.equal(service.wakeSingleSleepingTask(), null);

    // Advance clock past cooldown_until -> wakes strictly 1 task ('task-win').
    clock.advanceBy(60_000);
    const wokenId = service.wakeSingleSleepingTask();
    assert.equal(wokenId, "task-win");

    const wokenTask = repos.tasks.getById("task-win");
    assert.equal(wokenTask?.status, TaskStatus.QUEUED);
    assert.equal(wokenTask?.quota_retry_count, 1);
    assert.equal(wokenTask?.status_reason, "QUOTA_SINGLE_SLOT_WAKEUP");

    // Other 10 tasks remain SLEEPING_QUOTA; alert stays '1' until woken task settles and queue empties.
    assert.equal(repos.tasks.listByStatus(TaskStatus.SLEEPING_QUOTA, 50).length, 10);
    assert.equal(repos.daemonMeta.getValue(QUOTA_SLEEP_ALERT_META_KEY), "1");
    assert.equal(service.clearQuotaSleepAlertIfEmpty(), false);

    // Second wakeup tick while task-win is QUEUED (or RUNNING) is blocked by single-slot guard.
    assert.equal(service.wakeSingleSleepingTask(), null);
    repos.tasks.transitionStatus({
      task_id: "task-win",
      status: TaskStatus.RUNNING,
      updated_at: clock.nowMs()
    });
    assert.equal(service.wakeSingleSleepingTask(), null);

    // Internal quota re-dispatches bypass LoopBreaker across all 3 scopes (task, fingerprint, global).
    for (let i = 0; i < 10; i += 1) {
      const lb = checkAndRecordLoopBreaker(session, {
        taskId: "task-win",
        projectId: "proj-1",
        sourceChannel: SourceChannel.CLI,
        dedupFingerprint: "fp-win",
        internalReason: "QUOTA_SINGLE_SLOT_WAKEUP",
        nowMs: clock.nowMs()
      });
      assert.equal(lb.allowed, true);
    }

    // Complete task-win and drain remaining tasks -> test poison-pill quarantine and alert clear.
    repos.tasks.transitionStatus({
      task_id: "task-win",
      status: TaskStatus.COMPLETED,
      updated_at: clock.nowMs()
    });
    session.withWriteTx((tx) => {
      tx.prepare("DELETE FROM tasks WHERE task_id LIKE 'task-low-%'").run();
      tx.prepare("UPDATE tasks SET quota_retry_count = 5 WHERE task_id = 'task-tie-later'").run();
    });

    // Poison-pill task-tie-later hits quota_retry_count >= maxQuotaRetries (5) -> QUARANTINED_MANUAL & alert cleared.
    assert.equal(service.wakeSingleSleepingTask(), null);
    const quarantined = repos.tasks.getById("task-tie-later");
    assert.equal(quarantined?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(quarantined?.status_reason, "QUOTA_RETRY_CAP_EXCEEDED");
    assert.equal(repos.daemonMeta.getValue(QUOTA_SLEEP_ALERT_META_KEY), "0");
    assert.equal(logs.length >= 1, true);
  });

  it("clears quota_sleep_alert_active via clearQuotaSleepAlertIfEmpty on woken success or /cancel", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);
    const repos = createStorageRepositories(session);

    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: clock.nowMs() });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "Agy 1",
      provider: "antigravity",
      profile_ref: "agy-1",
      status: AccountStatus.READY,
      updated_at: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-1",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-1",
      payload_json: "{}",
      status: TaskStatus.SLEEPING_QUOTA,
      now_ms: clock.nowMs()
    });
    repos.daemonMeta.set(QUOTA_SLEEP_ALERT_META_KEY, "1", clock.nowMs());

    assert.equal(clearQuotaSleepAlertIfEmpty(session, clock.nowMs()), false);
    assert.equal(repos.daemonMeta.getValue(QUOTA_SLEEP_ALERT_META_KEY), "1");

    // Simulate waking the last sleeping task and then succeeding (COMPLETED).
    assert.equal(wakeSingleSleepingTask(session, clock.nowMs()), "task-1");
    repos.tasks.transitionStatus({
      task_id: "task-1",
      status: TaskStatus.COMPLETED,
      updated_at: clock.nowMs() + 100
    });

    assert.equal(clearQuotaSleepAlertIfEmpty(session, clock.nowMs() + 100), true);
    assert.equal(repos.daemonMeta.getValue(QUOTA_SLEEP_ALERT_META_KEY), "0");
  });

  it("rejects invalid inputs via Zod v4 safeParse with ValidationError", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    assert.throws(() => selectReadyAccount(session, -1), ValidationError);
    assert.throws(() => resetAccountOpaqueErrors(session, "", clock.nowMs()), ValidationError);
    assert.throws(
      () =>
        recordQuotaExhaustion(session, {
          accountId: "acct-1",
          execId: "exec-1",
          taskId: "task-1",
          retryAfterMs: -5,
          opaqueError: false,
          errorCode: "ERR",
          vpsNowMs: clock.nowMs()
        }),
      ValidationError
    );
    assert.throws(() => wakeSingleSleepingTask(session, clock.nowMs(), "antigravity", 0), ValidationError);
  });

  it("caps retryAfterMs to 24h, preserves DISABLED accounts & terminal tasks, and quarantines tasks exceeding rotation retry cap", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);
    const repos = createStorageRepositories(session);

    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: clock.nowMs() });
    repos.accounts.upsert({
      account_id: "acct-disabled",
      label: "Disabled",
      provider: "antigravity",
      profile_ref: "dis-1",
      status: AccountStatus.DISABLED,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-ready",
      label: "Ready",
      provider: "antigravity",
      profile_ref: "rdy-1",
      status: AccountStatus.READY,
      updated_at: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-done",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-done",
      payload_json: "{}",
      status: TaskStatus.COMPLETED,
      now_ms: clock.nowMs()
    });
    repos.executions.create({
      exec_id: "exec-done",
      task_id: "task-done",
      account_id: "acct-disabled",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      status: ExecutionStatus.COMPLETED,
      started_at: clock.nowMs()
    });

    // 1. DISABLED account, COMPLETED task, COMPLETED execution are preserved; huge retryAfterMs is clamped to 24h.
    const resDone = recordQuotaExhaustion(session, {
      accountId: "acct-disabled",
      execId: "exec-done",
      taskId: "task-done",
      retryAfterMs: 999_999_999_999,
      opaqueError: false,
      errorCode: "QUOTA_HIT",
      vpsNowMs: clock.nowMs()
    });
    assert.equal(resDone.cooldownUntil, clock.nowMs() + 86_400_000 + QUOTA_COOLDOWN_BUFFER_MS);
    assert.equal(repos.accounts.getById("acct-disabled")?.status, AccountStatus.DISABLED);
    assert.equal(repos.tasks.getById("task-done")?.status, TaskStatus.COMPLETED);
    assert.equal(repos.executions.getById("exec-done")?.status, ExecutionStatus.COMPLETED);

    // 2. Account rotation increments quota_retry_count and quarantines at maxQuotaRetries.
    repos.tasks.create({
      task_id: "task-loop",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-loop",
      payload_json: "{}",
      status: TaskStatus.RUNNING,
      now_ms: clock.nowMs()
    });
    for (let i = 0; i < 6; i += 1) {
      const execId = `exec-loop-${i}`;
      repos.executions.create({
        exec_id: execId,
        task_id: "task-loop",
        account_id: "acct-ready",
        execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
        step: i + 1,
        idempotency_key: execId,
        started_at: clock.nowMs()
      });
      // Simulate operator or another account remaining READY while task bounces.
      repos.accounts.upsert({
        account_id: "acct-ready-2",
        label: "Ready 2",
        provider: "antigravity",
        profile_ref: "rdy-2",
        status: AccountStatus.READY,
        updated_at: clock.nowMs()
      });
      recordQuotaExhaustion(session, {
        accountId: "acct-ready",
        execId,
        taskId: "task-loop",
        retryAfterMs: 1_000,
        opaqueError: false,
        errorCode: "QUOTA_HIT",
        vpsNowMs: clock.nowMs(),
        maxQuotaRetries: 5
      });
      repos.accounts.upsert({
        account_id: "acct-ready",
        label: "Ready",
        provider: "antigravity",
        profile_ref: "rdy-1",
        status: AccountStatus.READY,
        updated_at: clock.nowMs()
      });
    }
    const looped = repos.tasks.getById("task-loop");
    assert.equal(looped?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(looped?.status_reason, "QUOTA_RETRY_CAP_EXCEEDED");
  });

  it("clears reconcile_deadline_ms when leaving RECONCILING via quota/re-stage and issues a fresh window on later crash", () => {
    const t0 = 1_700_000_000_000;
    const clock = new TestClock(t0);
    const { dir, session } = setupDb(clock);
    const repos = createStorageRepositories(session);
    const logger = createRedactingLogger({ component: "quota-reconcile-test", clock, writeLine: () => {} });
    const outbox = createOutboxDispatcher({ session, clock, logger });
    const cgroupEventsPath = path.join(dir, "memory.events");
    fs.writeFileSync(cgroupEventsPath, "oom 0\noom_kill 0\n", "utf8");
    const cgroupTelemetry = createCgroupTelemetry({ cgroupEventsPath, stateDir: dir, session, clock, logger });

    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: t0 });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "A1",
      provider: "antigravity",
      profile_ref: "p1",
      status: AccountStatus.READY,
      updated_at: t0
    });
    repos.tasks.create({
      task_id: "task-rec-cycle",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-rec-cycle",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: t0
    });
    repos.executions.create({
      exec_id: "exec-1",
      task_id: "task-rec-cycle",
      account_id: "acct-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-1:1",
      status: ExecutionStatus.RUNNING,
      started_at: t0
    });

    // Crash 1 at t0 -> RECONCILING with deadline t0 + 900_000
    runBootRecoveryGate({ session, cgroupTelemetry, outbox, stateDir: dir, clock, logger });
    assert.equal(repos.tasks.getById("task-rec-cycle")?.status, TaskStatus.RECONCILING);
    assert.equal(repos.tasks.getById("task-rec-cycle")?.reconcile_deadline_ms, t0 + 900_000);

    // Crash loop while still RECONCILING preserves the original deadline
    clock.advanceBy(10_000);
    runBootRecoveryGate({ session, cgroupTelemetry, outbox, stateDir: dir, clock, logger });
    assert.equal(repos.tasks.getById("task-rec-cycle")?.reconcile_deadline_ms, t0 + 900_000);

    // Reconnect reports QUOTA_EXHAUSTED -> transitions SLEEPING_QUOTA and clears stale deadline
    clock.setNowMs(t0 + 100_000);
    recordQuotaExhaustion(session, {
      accountId: "acct-1",
      execId: "exec-1",
      taskId: "task-rec-cycle",
      retryAfterMs: 60_000,
      opaqueError: false,
      errorCode: "QUOTA_HIT",
      vpsNowMs: clock.nowMs()
    });
    assert.equal(repos.tasks.getById("task-rec-cycle")?.status, TaskStatus.SLEEPING_QUOTA);
    assert.equal(repos.tasks.getById("task-rec-cycle")?.reconcile_deadline_ms, null);

    // Wake and re-dispatch after t0 + 900_000 -> RUNNING with reconcile_deadline_ms = null
    clock.setNowMs(t0 + 1_000_000);
    assert.equal(wakeSingleSleepingTask(session, clock.nowMs()), "task-rec-cycle");
    const staged2 = stageExecutionAndOutbox(session, {
      execId: "exec-2",
      taskId: "task-rec-cycle",
      accountId: "acct-1",
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 2,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "ws:w1",
      payload: { job_id: "job-2" },
      nowMs: clock.nowMs()
    });
    assert.equal(
      outbox.claimPendingOutbox(staged2.outboxId, OutboxEffectKind.ANTIGRAVITY_DISPATCH, undefined, clock.nowMs()),
      true
    );
    assert.equal(repos.tasks.getById("task-rec-cycle")?.status, TaskStatus.RUNNING);
    assert.equal(repos.tasks.getById("task-rec-cycle")?.reconcile_deadline_ms, null);

    // Crash 2 at t0 + 1_005_000 -> must receive fresh deadline (t0 + 1_905_000), NOT expired t0 + 900_000
    clock.setNowMs(t0 + 1_005_000);
    runBootRecoveryGate({ session, cgroupTelemetry, outbox, stateDir: dir, clock, logger });
    const afterCrash2 = repos.tasks.getById("task-rec-cycle");
    assert.equal(afterCrash2?.status, TaskStatus.RECONCILING);
    assert.equal(afterCrash2?.reconcile_deadline_ms, t0 + 1_005_000 + 900_000);

    clock.setNowMs(t0 + 1_005_001);
    const expired = enforceReconcileDeadlines({ session, clock, outbox, logger });
    assert.equal(expired, 0);
    assert.equal(repos.tasks.getById("task-rec-cycle")?.status, TaskStatus.RECONCILING);
  });

  it("quarantines cap-exhausted tasks before SLEEPING_QUOTA, skips cap-exhausted head-of-line tasks on wake, and preserves single-slot guard across account rotation", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);
    const repos = createStorageRepositories(session);
    const service = createQuotaPoolService({ session, clock, maxQuotaRetries: 3 });

    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: clock.nowMs() });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "Agy 1",
      provider: "antigravity",
      profile_ref: "agy-1",
      status: AccountStatus.READY,
      updated_at: clock.nowMs()
    });

    // 1. Task already at maxRetries=3 must quarantine immediately even when all accounts are in cooldown.
    repos.tasks.create({
      task_id: "task-cap-hit",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-cap-hit",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    session.withWriteTx((tx) => {
      tx.prepare("UPDATE tasks SET quota_retry_count = 3 WHERE task_id = 'task-cap-hit'").run();
    });
    const capRes = service.recordQuotaExhaustion({
      accountId: "acct-1",
      execId: "exec-cap-1",
      taskId: "task-cap-hit",
      retryAfterMs: 30_000,
      opaqueError: false,
      errorCode: "RATE_LIMIT"
    });
    assert.equal(capRes.taskEnteredSleep, false);
    assert.equal(capRes.taskQuarantined, true);
    assert.equal(capRes.taskDisposition, "quarantined");
    assert.equal(capRes.emitCoalescedInfo, false);
    assert.equal(repos.tasks.getById("task-cap-hit")?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(repos.tasks.getById("task-cap-hit")?.status_reason, "QUOTA_RETRY_CAP_EXCEEDED");

    // 2. Two cap-exhausted SLEEPING_QUOTA tasks ahead of a healthy SLEEPING_QUOTA task must not stall wakeSingleSleepingTask.
    clock.advanceBy(40_000);
    for (let i = 0; i < 2; i++) {
      const id = `task-hol-${i}`;
      repos.tasks.create({
        task_id: id,
        project_id: "proj-1",
        source_channel: SourceChannel.CLI,
        dedup_fingerprint: `fp-${id}`,
        status: TaskStatus.SLEEPING_QUOTA,
        priority: 1,
        payload_json: "{}",
        now_ms: clock.nowMs() + i
      });
      session.withWriteTx((tx) => {
        tx.prepare("UPDATE tasks SET quota_retry_count = 3 WHERE task_id = ?").run(id);
      });
    }
    repos.tasks.create({
      task_id: "task-healthy-sleep",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-healthy-sleep",
      status: TaskStatus.SLEEPING_QUOTA,
      priority: 50,
      payload_json: "{}",
      now_ms: clock.nowMs() + 10
    });
    repos.tasks.create({
      task_id: "task-second-sleep",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-second-sleep",
      status: TaskStatus.SLEEPING_QUOTA,
      priority: 60,
      payload_json: "{}",
      now_ms: clock.nowMs() + 11
    });

    const woken = service.wakeSingleSleepingTask();
    assert.equal(woken, "task-healthy-sleep");
    assert.equal(repos.tasks.getById("task-hol-0")?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(repos.tasks.getById("task-hol-1")?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(repos.tasks.getById("task-healthy-sleep")?.status, TaskStatus.QUEUED);

    // 3. Rotating woken probe onto account-2 must keep single-slot guard active so task-second-sleep cannot wake concurrently.
    repos.accounts.upsert({
      account_id: "acct-2",
      label: "Agy 2",
      provider: "antigravity",
      profile_ref: "agy-2",
      status: AccountStatus.READY,
      updated_at: clock.nowMs()
    });
    repos.executions.create({
      exec_id: "exec-rot-1",
      task_id: "task-healthy-sleep",
      idempotency_key: "key-rot-1",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      status: ExecutionStatus.RUNNING,
      account_id: "acct-1",
      started_at: clock.nowMs()
    });
    const rotRes = service.recordQuotaExhaustion({
      accountId: "acct-1",
      execId: "exec-rot-1",
      taskId: "task-healthy-sleep",
      retryAfterMs: 30_000,
      opaqueError: false,
      errorCode: "RATE_LIMIT"
    });
    assert.equal(rotRes.taskDisposition, "rotated");
    assert.equal(repos.tasks.getById("task-healthy-sleep")?.status_reason, "QUOTA_ROTATE_NEXT_ACCOUNT");
    assert.equal(service.wakeSingleSleepingTask(), null);
    assert.equal(repos.tasks.getById("task-second-sleep")?.status, TaskStatus.SLEEPING_QUOTA);

    // 4. Replaying recordQuotaExhaustion for already-QUOTA_EXHAUSTED exec-rot-1 must be a strict no-op
    // and must NOT double-increment opaque errors or clobber a newer RUNNING execution on acct-2.
    repos.tasks.transitionStatus({
      task_id: "task-healthy-sleep",
      status: TaskStatus.RUNNING,
      updated_at: clock.nowMs()
    });
    repos.executions.create({
      exec_id: "exec-rot-2",
      task_id: "task-healthy-sleep",
      idempotency_key: "key-rot-2",
      execution_kind: "remote_antigravity",
      status: ExecutionStatus.RUNNING,
      account_id: "acct-2",
      started_at: clock.nowMs()
    });
    const acct1Before = repos.accounts.getById("acct-1");
    const taskBefore = repos.tasks.getById("task-healthy-sleep");
    const replayRes = service.recordQuotaExhaustion({
      accountId: "acct-1",
      execId: "exec-rot-1",
      taskId: "task-healthy-sleep",
      retryAfterMs: null,
      opaqueError: true,
      errorCode: "RATE_LIMIT"
    });
    assert.equal(replayRes.taskDisposition, "unchanged");
    assert.equal(repos.accounts.getById("acct-1")?.consecutive_opaque_errors, acct1Before?.consecutive_opaque_errors);
    assert.equal(repos.tasks.getById("task-healthy-sleep")?.status, TaskStatus.RUNNING);
    assert.equal(repos.tasks.getById("task-healthy-sleep")?.quota_retry_count, taskBefore?.quota_retry_count);
    assert.equal(repos.executions.getById("exec-rot-2")?.status, ExecutionStatus.RUNNING);
  });
});
