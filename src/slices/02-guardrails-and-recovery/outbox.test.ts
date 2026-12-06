import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ConflictError,
  ExecutionKind,
  ExecutionStatus,
  OutboxEffectKind,
  OutboxStatus,
  SourceChannel,
  TaskStatus,
  TestClock,
  ValidationError,
  type DbSession
} from "../../shared/index.ts";
import {
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import {
  OutboxPayloadSchema,
  claimPendingOutbox,
  createOutboxDispatcher,
  listUnackedRemoteOutbox,
  recordOutboxAck,
  stageExecutionAndOutbox,
  stageNoticeOutbox,
  suppressUnackedNotifications
} from "./outbox.ts";

describe("02/outbox transactional outbox", () => {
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

  function setupDb(initialMs = 1_700_000_000_000) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const clock = new TestClock(initialMs);
    const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
    sessions.push(session);
    runMigrations(session, clock);
    const repos = createStorageRepositories(session);
    const project = repos.projects.create({ project_id: "proj-1", name: "narin", now_ms: initialMs });
    return { dir, clock, session, repos, project };
  }

  it("validates outbox payloads with OutboxPayloadSchema and rejects malformed JSON or invalid fields", () => {
    assert.equal(OutboxPayloadSchema.safeParse({ severity: "CRITICAL", title: "Alert" }).success, true);
    assert.equal(OutboxPayloadSchema.safeParse({ message: "hello", job_id: "j1" }).success, true);
    assert.equal(OutboxPayloadSchema.safeParse("not-an-object").success, false);
    assert.equal(OutboxPayloadSchema.safeParse(null).success, false);
    assert.equal(OutboxPayloadSchema.safeParse([]).success, false);
    assert.equal(OutboxPayloadSchema.safeParse({ severity: "BOGUS" }).success, false);
    assert.equal(OutboxPayloadSchema.safeParse({ title: "" }).success, false);

    const { session, repos, clock } = setupDb();
    const task = repos.tasks.create({
      task_id: "task-bad-payload",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-bad",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    assert.throws(
      () =>
        stageExecutionAndOutbox(session, {
          execId: "exec-bad-json",
          outboxId: "ob-bad-json",
          taskId: task.task_id,
          executionKind: ExecutionKind.LOCAL_TURN,
          step: 1,
          effectKind: OutboxEffectKind.DISCORD_NOTICE,
          targetChannel: "discord:1",
          payloadJson: "{invalid-json",
          nowMs: clock.nowMs()
        }),
      ValidationError
    );

    assert.throws(
      () =>
        stageNoticeOutbox(session, {
          outboxId: "ob-bad-schema",
          effectKind: OutboxEffectKind.DISCORD_NOTICE,
          targetChannel: "discord:1",
          payloadJson: JSON.stringify({ severity: "INVALID" }),
          nowMs: clock.nowMs()
        }),
      ValidationError
    );
  });

  it("enforces deterministic idempotency_key = ${execId}:${step}, stages RUNNING exec + outbox, and prevents duplicates", () => {
    const { session, repos, clock } = setupDb();
    const outbox = createOutboxDispatcher({ session, clock });

    const task = repos.tasks.create({
      task_id: "task-stage-1",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-stage-1",
      status: TaskStatus.QUEUED,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const staged = outbox.stageEffect({
      execId: "exec-stage-1",
      outboxId: "ob-stage-1",
      taskId: task.task_id,
      executionKind: ExecutionKind.LOCAL_SCRIPT,
      step: 2,
      effectKind: OutboxEffectKind.NARIN_OPS_ACTION,
      targetChannel: "narin-ops",
      status: OutboxStatus.AWAITING_APPROVAL,
      payload: { action: "promote-prod", app_id: "web" }
    });

    assert.equal(staged.idempotencyKey, "exec-stage-1:2");
    assert.equal(staged.status, OutboxStatus.AWAITING_APPROVAL);

    const updatedTask = repos.tasks.getById(task.task_id);
    assert.equal(updatedTask?.status, TaskStatus.RUNNING);

    const exec = repos.executions.getById("exec-stage-1");
    assert.equal(exec?.status, ExecutionStatus.RUNNING);
    assert.equal(exec?.idempotency_key, "exec-stage-1:2");
    assert.equal(exec?.step, 2);

    const obRow = outbox.getById("ob-stage-1");
    assert.equal(obRow?.status, OutboxStatus.AWAITING_APPROVAL);
    assert.equal(obRow?.external_ack_at, null);
    assert.equal(obRow?.idempotency_key, "exec-stage-1:2");

    assert.throws(
      () =>
        outbox.stageEffect({
          execId: "exec-stage-1",
          outboxId: "ob-stage-dup",
          taskId: task.task_id,
          executionKind: ExecutionKind.LOCAL_SCRIPT,
          step: 2,
          effectKind: OutboxEffectKind.NARIN_OPS_ACTION,
          targetChannel: "narin-ops",
          payload: { action: "promote-prod" }
        }),
      ConflictError
    );
  });

  it("stageNoticeOutbox inserts nullable execId/taskId notices without overwriting tasks.status", () => {
    const { session, repos, clock } = setupDb();
    const outbox = createOutboxDispatcher({ session, clock });

    const task = repos.tasks.create({
      task_id: "task-queued-keep",
      project_id: "proj-1",
      source_channel: SourceChannel.HTTP,
      dedup_fingerprint: "fp-keep",
      status: TaskStatus.QUARANTINED_MANUAL,
      status_reason: "EXISTING_REASON",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const daemonNotice = outbox.stageNoticeOutbox({
      outboxId: "ob-daemon-notice",
      taskId: null,
      execId: null,
      idempotencyKey: "daemon:boot:1",
      effectKind: OutboxEffectKind.DISCORD_NOTICE,
      targetChannel: "discord:ops",
      payload: { severity: "INFO", title: "Daemon notice", body: "Started" }
    });
    assert.equal(daemonNotice.outboxId, "ob-daemon-notice");
    assert.equal(outbox.getById("ob-daemon-notice")?.task_id, null);
    assert.equal(outbox.getById("ob-daemon-notice")?.exec_id, null);

    outbox.stageNoticeOutbox({
      outboxId: "ob-task-notice",
      taskId: task.task_id,
      execId: null,
      idempotencyKey: "task:quarantine:1",
      effectKind: OutboxEffectKind.HTTP_CALLBACK,
      targetChannel: "https://example.test/hook",
      payload: { severity: "CRITICAL", title: "Quarantined" }
    });

    const reloadedTask = repos.tasks.getById(task.task_id);
    assert.equal(reloadedTask?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(reloadedTask?.status_reason, "EXISTING_REASON");
  });

  it("claims PENDING -> DISPATCHING atomically, completes Phase 1/2 ACKs properly, and never re-transitions ACKED rows", () => {
    const { session, repos, clock } = setupDb();
    const outbox = createOutboxDispatcher({ session, clock });

    const taskRemote = repos.tasks.create({
      task_id: "task-remote-1",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-remote-1",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const stagedRemote = outbox.stageEffect({
      execId: "exec-remote-1",
      outboxId: "ob-remote-1",
      taskId: taskRemote.task_id,
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "workstation:w1",
      payload: { job_id: "job-1" }
    });

    // Wrong effect kind cannot claim.
    assert.equal(outbox.claimPendingOutbox("ob-remote-1", OutboxEffectKind.DISCORD_NOTICE), false);
    // First claim transitions PENDING -> DISPATCHING.
    assert.equal(outbox.claimPendingOutbox("ob-remote-1", OutboxEffectKind.ANTIGRAVITY_DISPATCH), true);
    assert.equal(outbox.getById("ob-remote-1")?.status, OutboxStatus.DISPATCHING);
    // Second claim is rejected.
    assert.equal(outbox.claimPendingOutbox("ob-remote-1", OutboxEffectKind.ANTIGRAVITY_DISPATCH), false);

    // Phase 1 DELIVERED ACK: sets ACKED, external_ack_at, remote_ref; leaves execution & task RUNNING.
    clock.advanceBy(5_000);
    const ackTime = clock.nowMs();
    assert.equal(
      outbox.recordAck({
        idempotencyKey: stagedRemote.idempotencyKey,
        remoteRef: "worker-1:delivered",
        completeExecution: false,
        completeTask: false
      }),
      true
    );

    const ackedRow = outbox.getById("ob-remote-1");
    assert.equal(ackedRow?.status, OutboxStatus.ACKED);
    assert.equal(ackedRow?.external_ack_at, ackTime);
    assert.equal(ackedRow?.remote_ref, "worker-1:delivered");
    assert.equal(repos.executions.getById("exec-remote-1")?.status, ExecutionStatus.RUNNING);
    assert.equal(repos.tasks.getById(taskRemote.task_id)?.status, TaskStatus.RUNNING);

    // ACKED rows never transition again.
    clock.advanceBy(1_000);
    assert.equal(outbox.claimPendingOutbox("ob-remote-1", OutboxEffectKind.ANTIGRAVITY_DISPATCH), false);
    assert.equal(
      outbox.recordAck({
        idempotencyKey: stagedRemote.idempotencyKey,
        remoteRef: "overwrite-attempt",
        completeExecution: true,
        completeTask: true
      }),
      false
    );
    assert.equal(outbox.getById("ob-remote-1")?.remote_ref, "worker-1:delivered");
    assert.equal(outbox.getById("ob-remote-1")?.external_ack_at, ackTime);
    assert.equal(repos.executions.getById("exec-remote-1")?.status, ExecutionStatus.RUNNING);
    assert.equal(repos.tasks.getById(taskRemote.task_id)?.status, TaskStatus.RUNNING);

    // Explicit completeExecution + completeTask completes execution & task.
    const taskLocal = repos.tasks.create({
      task_id: "task-local-ack",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-local-ack",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    const stagedLocal = outbox.stageEffect({
      execId: "exec-local-ack",
      outboxId: "ob-local-ack",
      taskId: taskLocal.task_id,
      executionKind: ExecutionKind.LOCAL_TURN,
      step: 1,
      effectKind: OutboxEffectKind.DISCORD_NOTICE,
      targetChannel: "discord:123",
      payload: { severity: "INFO", title: "Done" }
    });
    assert.equal(
      recordOutboxAck(session, stagedLocal.idempotencyKey, "discord:msg-99", clock.nowMs(), {
        completeExecution: true,
        completeTask: true
      }),
      true
    );
    assert.equal(repos.executions.getById("exec-local-ack")?.status, ExecutionStatus.COMPLETED);
    assert.equal(repos.tasks.getById(taskLocal.task_id)?.status, TaskStatus.COMPLETED);
  });

  it("suppresses only PENDING unacked discord_notice/http_callback and lists only PENDING unacked antigravity_dispatch", () => {
    const { session, repos, clock } = setupDb();
    const outbox = createOutboxDispatcher({ session, clock });

    const tRunning = repos.tasks.create({
      task_id: "t-running",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-run",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    const tReconciling = repos.tasks.create({
      task_id: "t-reconciling",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-rec",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: clock.nowMs() + 900_000,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    const tQuarantined = repos.tasks.create({
      task_id: "t-quarantined",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-quar",
      status: TaskStatus.QUARANTINED_MANUAL,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    // PENDING discord_notice & http_callback -> should be suppressed.
    stageNoticeOutbox(session, {
      outboxId: "ob-discord-pending",
      taskId: tRunning.task_id,
      idempotencyKey: "n:discord:pending",
      effectKind: OutboxEffectKind.DISCORD_NOTICE,
      targetChannel: "discord:1",
      payload: { severity: "INFO", title: "Pending" },
      nowMs: clock.nowMs()
    });
    stageNoticeOutbox(session, {
      outboxId: "ob-http-pending",
      taskId: tRunning.task_id,
      idempotencyKey: "n:http:pending",
      effectKind: OutboxEffectKind.HTTP_CALLBACK,
      targetChannel: "https://example.test/cb",
      payload: { severity: "INFO", title: "Pending HTTP" },
      nowMs: clock.nowMs()
    });

    // ACKED discord_notice -> must NEVER be suppressed.
    stageNoticeOutbox(session, {
      outboxId: "ob-discord-acked",
      taskId: tRunning.task_id,
      idempotencyKey: "n:discord:acked",
      effectKind: OutboxEffectKind.DISCORD_NOTICE,
      targetChannel: "discord:1",
      payload: { severity: "INFO", title: "Acked" },
      nowMs: clock.nowMs()
    });
    assert.equal(claimPendingOutbox(session, "ob-discord-acked", OutboxEffectKind.DISCORD_NOTICE, clock.nowMs()), true);
    assert.equal(recordOutboxAck(session, "n:discord:acked", "msg-1", clock.nowMs()), true);

    // PENDING antigravity_dispatch on RUNNING & RECONCILING tasks -> retained and listed.
    outbox.stageEffect({
      execId: "exec-rem-run",
      outboxId: "ob-rem-run",
      taskId: tRunning.task_id,
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "ws:1",
      payload: { job_id: "job-run" }
    });

    session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO executions (exec_id, task_id, execution_kind, step, idempotency_key, status, started_at)
         VALUES ('exec-rem-rec', ?, 'remote_antigravity', 3, 'exec-rem-rec:3', 'RUNNING', ?)`
      ).run(tReconciling.task_id, clock.nowMs());
      tx.prepare(
        `INSERT INTO outbox_effects (outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, external_ack_at, created_at, updated_at)
         VALUES ('ob-rem-rec', 'exec-rem-rec', ?, 3, 'exec-rem-rec:3', 'antigravity_dispatch', 'ws:1', '{"job_id":"job-rec"}', 'PENDING', NULL, ?, ?)`
      ).run(tReconciling.task_id, clock.nowMs(), clock.nowMs());

      // PENDING antigravity_dispatch for QUARANTINED_MANUAL task -> excluded by listUnackedRemoteOutbox.
      tx.prepare(
        `INSERT INTO executions (exec_id, task_id, execution_kind, step, idempotency_key, status, started_at)
         VALUES ('exec-rem-quar', ?, 'remote_antigravity', 1, 'exec-rem-quar:1', 'FAILED', ?)`
      ).run(tQuarantined.task_id, clock.nowMs());
      tx.prepare(
        `INSERT INTO outbox_effects (outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, external_ack_at, created_at, updated_at)
         VALUES ('ob-rem-quar', 'exec-rem-quar', ?, 1, 'exec-rem-quar:1', 'antigravity_dispatch', 'ws:1', '{"job_id":"job-quar"}', 'PENDING', NULL, ?, ?)`
      ).run(tQuarantined.task_id, clock.nowMs(), clock.nowMs());
    });

    const suppressed = suppressUnackedNotifications(session, clock.nowMs());
    assert.equal(suppressed, 2);
    assert.equal(outbox.getById("ob-discord-pending")?.status, OutboxStatus.RECOVERED_SUPPRESSED);
    assert.equal(outbox.getById("ob-http-pending")?.status, OutboxStatus.RECOVERED_SUPPRESSED);
    assert.equal(outbox.getById("ob-discord-acked")?.status, OutboxStatus.ACKED);
    assert.equal(outbox.getById("ob-rem-run")?.status, OutboxStatus.PENDING);

    const unackedRemote = listUnackedRemoteOutbox(session);
    assert.deepEqual(
      unackedRemote.map((r) => r.idempotency_key),
      ["exec-rem-run:1", "exec-rem-rec:3"]
    );
  });

  it("rejects stageExecutionAndOutbox with ConflictError when task is terminal, vetoed, quarantined, or reconciling", () => {
    const { session, repos, clock } = setupDb();
    const outbox = createOutboxDispatcher({ session, clock });

    const blockedStatuses = [
      TaskStatus.FAILED,
      TaskStatus.VETO_BLOCKING,
      TaskStatus.QUARANTINED_MANUAL,
      TaskStatus.RECONCILING,
      TaskStatus.COMPLETED
    ] as const;

    for (let i = 0; i < blockedStatuses.length; i++) {
      const status = blockedStatuses[i]!;
      const taskId = `t-blocked-${i}`;
      repos.tasks.create({
        task_id: taskId,
        project_id: "proj-1",
        source_channel: SourceChannel.CLI,
        dedup_fingerprint: `fp-blocked-${i}`,
        status,
        ...(status === TaskStatus.RECONCILING ? { reconcile_deadline_ms: clock.nowMs() + 900_000 } : {}),
        payload_json: "{}",
        now_ms: clock.nowMs()
      });

      assert.throws(
        () =>
          outbox.stageEffect({
            execId: `exec-blocked-${i}`,
            outboxId: `ob-blocked-${i}`,
            taskId,
            executionKind: ExecutionKind.LOCAL_SCRIPT,
            step: 1,
            effectKind: OutboxEffectKind.NARIN_OPS_ACTION,
            targetChannel: "ops:app",
            payload: { action: "restart" }
          }),
        (err: unknown) => err instanceof Error && err.name === "ConflictError"
      );

      assert.equal(repos.executions.getById(`exec-blocked-${i}`), undefined);
      assert.equal(outbox.getById(`ob-blocked-${i}`), undefined);
      assert.equal(repos.tasks.getById(taskId)?.status, status);
    }
  });
});
