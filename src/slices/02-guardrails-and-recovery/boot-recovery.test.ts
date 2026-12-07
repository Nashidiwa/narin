import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ExecutionKind,
  ExecutionStatus,
  OutboxEffectKind,
  OutboxStatus,
  SourceChannel,
  TaskKind,
  TaskStatus,
  TestClock,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import {
  createCgroupTelemetry,
  createStorageRepositories,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import {
  createBootRecoveryGate,
  enforceReconcileDeadlines,
  runBootRecoveryGate
} from "./boot-recovery.ts";
import { OutboxPayloadSchema, createOutboxDispatcher } from "./outbox.ts";

describe("02/boot-recovery synchronous boot gate & reconcile expiry", () => {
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

  function setupEnv(options: { readonly initialMs?: number; readonly systemdResult?: string } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const cgroupEventsPath = path.join(dir, "memory.events");
    const clock = new TestClock(options.initialMs ?? 1_700_000_000_000);

    const logs: Array<{ readonly level: string; readonly message: string; readonly meta?: Record<string, unknown> }> = [];
    const logger: Logger = {
      debug(message, meta) {
        logs.push({ level: "debug", message, meta });
      },
      info(message, meta) {
        logs.push({ level: "info", message, meta });
      },
      warn(message, meta) {
        logs.push({ level: "warn", message, meta });
      },
      error(message, meta) {
        logs.push({ level: "error", message, meta });
      },
      critical(message, meta) {
        logs.push({ level: "critical", message, meta });
      }
    };

    const session = openDbSession({ dbPath: path.join(stateDir, "state.db"), clock, logger });
    sessions.push(session);
    runMigrations(session, clock);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "narin", now_ms: clock.nowMs() });

    const outbox = createOutboxDispatcher({ session, clock, logger });
    let systemdResult = options.systemdResult ?? "success";
    const cgroupTelemetry = createCgroupTelemetry({
      cgroupEventsPath,
      stateDir,
      session,
      clock,
      logger,
      systemdResultProvider: () => systemdResult
    });

    return {
      dir,
      stateDir,
      cgroupEventsPath,
      clock,
      logs,
      logger,
      session,
      repos,
      outbox,
      cgroupTelemetry,
      setSystemdResult(val: string) {
        systemdResult = val;
      }
    };
  }

  it("handles clean boot after CLEAN_SHUTDOWN by unlinking marker, refreshing heartbeat_liveness, and logging clean startup", () => {
    const env = setupEnv();
    fs.writeFileSync(path.join(env.stateDir, "CLEAN_SHUTDOWN"), "1700000000000", "utf8");
    fs.writeFileSync(env.cgroupEventsPath, "oom 0\noom_kill 0\n", "utf8");

    const gate = createBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    const result = gate.run();
    assert.equal(result.recoveredCount, 0);
    assert.equal(result.oomDetected, false);
    assert.equal(result.cleanShutdownPresent, true);
    assert.equal(fs.existsSync(path.join(env.stateDir, "CLEAN_SHUTDOWN")), false);
    assert.equal(
      fs.readFileSync(path.join(env.stateDir, "heartbeat_liveness"), "utf8"),
      String(env.clock.nowMs())
    );
    assert.equal(
      env.logs.some((l) => l.level === "info" && l.message.includes("CLEAN_SHUTDOWN")),
      true
    );
  });

  it("detects OOM kill via cgroup v2 telemetry, clears leaked budget_buckets.reserved_tokens, and suppresses unacked notices", () => {
    const env = setupEnv({ systemdResult: "oom-kill" });
    fs.writeFileSync(env.cgroupEventsPath, "oom 2\noom_kill 1\n", "utf8");
    fs.writeFileSync(path.join(env.stateDir, "heartbeat_liveness"), "1699999995000", "utf8");

    env.session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO budget_buckets (bucket_id, tier, hour_epoch, reserved_tokens, actual_tokens, token_limit, request_count, updated_at)
         VALUES ('fast:472222', 'fast', 472222, 4096, 100, 100000, 1, ?),
                ('global:472222', 'global', 472222, 4096, 100, 500000, 1, ?)`
      ).run(env.clock.nowMs(), env.clock.nowMs());
    });

    env.outbox.stageNoticeOutbox({
      outboxId: "ob-stale-notice",
      idempotencyKey: "stale:notice:1",
      effectKind: OutboxEffectKind.DISCORD_NOTICE,
      targetChannel: "discord:general",
      payload: { severity: "INFO", title: "Stale" }
    });

    const result = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(result.recoveredCount, 0);
    assert.equal(result.oomDetected, true);
    assert.equal(result.cleanShutdownPresent, false);
    assert.equal(result.lastHeartbeatMs, 1699999995000);
    assert.equal(result.clearedBudgetBucketsCount, 2);
    assert.equal(result.suppressedNotificationsCount, 1);

    const leaked = env.session.withReadTx((tx) =>
      tx.prepare("SELECT SUM(reserved_tokens) AS total FROM budget_buckets").get()
    ) as { readonly total: number };
    assert.equal(leaked.total, 0);
    assert.equal(env.outbox.getById("ob-stale-notice")?.status, OutboxStatus.RECOVERED_SUPPRESSED);
    assert.equal(
      env.logs.some((l) => l.level === "warn" && l.message.includes("OOM")),
      true
    );
  });

  it("reconciles mid-dispatch outbox BEFORE inFlight: antigravity_dispatch -> RECONCILING, mutating -> QUARANTINED_MANUAL with 0 audit_recovery", () => {
    const env = setupEnv();
    fs.writeFileSync(env.cgroupEventsPath, "oom 0\noom_kill 0\n", "utf8");

    const tRemoteMid = env.repos.tasks.create({
      task_id: "t-remote-mid",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-rm",
      payload_json: "{}",
      now_ms: env.clock.nowMs()
    });
    env.outbox.stageEffect({
      execId: "exec-remote-mid",
      outboxId: "ob-remote-mid",
      taskId: tRemoteMid.task_id,
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "ws:1",
      payload: { job_id: "job-mid" }
    });
    assert.equal(env.outbox.claimPendingOutbox("ob-remote-mid", OutboxEffectKind.ANTIGRAVITY_DISPATCH), true);

    const tMutMid = env.repos.tasks.create({
      task_id: "t-mut-mid",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-mm",
      payload_json: "{}",
      now_ms: env.clock.nowMs()
    });
    env.outbox.stageEffect({
      execId: "exec-mut-mid",
      outboxId: "ob-mut-mid",
      taskId: tMutMid.task_id,
      executionKind: ExecutionKind.LOCAL_SCRIPT,
      step: 1,
      effectKind: OutboxEffectKind.NARIN_OPS_ACTION,
      targetChannel: "narin-ops",
      payload: { action: "promote-prod", app_id: "app1" }
    });
    assert.equal(env.outbox.claimPendingOutbox("ob-mut-mid", OutboxEffectKind.NARIN_OPS_ACTION), true);

    // Also stage an AWAITING_APPROVAL execution -> must remain untouched by boot recovery.
    const tAwaiting = env.repos.tasks.create({
      task_id: "t-awaiting",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-await",
      payload_json: "{}",
      now_ms: env.clock.nowMs()
    });
    env.outbox.stageEffect({
      execId: "exec-await",
      outboxId: "ob-await",
      taskId: tAwaiting.task_id,
      executionKind: ExecutionKind.LOCAL_TURN,
      step: 1,
      effectKind: OutboxEffectKind.GITHUB_EXTERNAL_PR,
      targetChannel: "github",
      status: OutboxStatus.AWAITING_APPROVAL,
      payload: { title: "PR" }
    });

    const result = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(result.midDispatchCount, 2);
    assert.equal(result.inFlightCount, 0);
    assert.equal(result.queuedAuditCount, 0);
    assert.equal(result.reconcilingCount, 1);
    assert.equal(result.quarantinedCount, 1);

    const remoteTask = env.repos.tasks.getById(tRemoteMid.task_id);
    assert.equal(remoteTask?.status, TaskStatus.RECONCILING);
    assert.equal(remoteTask?.reconcile_deadline_ms, env.clock.nowMs() + 900_000);
    assert.equal(env.repos.executions.getById("exec-remote-mid")?.status, ExecutionStatus.RECONCILING);

    const mutTask = env.repos.tasks.getById(tMutMid.task_id);
    assert.equal(mutTask?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(mutTask?.status_reason, "BOOT_MID_DISPATCH_AMBIGUOUS");
    assert.equal(env.repos.executions.getById("exec-mut-mid")?.status, ExecutionStatus.CRASHED_UNKNOWN);
    assert.equal(env.outbox.getById("ob-mut-mid")?.status, OutboxStatus.FAILED);

    // Zero audit_recovery tasks created for mutating mid-dispatch ambiguity.
    const auditTasks = env.session.withReadTx((tx) =>
      tx.prepare("SELECT * FROM tasks WHERE task_kind = 'audit_recovery'").all()
    );
    assert.equal(auditTasks.length, 0);

    // AWAITING_APPROVAL task & outbox remained intact.
    assert.equal(env.repos.tasks.getById(tAwaiting.task_id)?.status, TaskStatus.RUNNING);
    assert.equal(env.outbox.getById("ob-await")?.status, OutboxStatus.AWAITING_APPROVAL);
  });

  it("recovers local RUNNING execution on 1st crash (queues 1 tainted audit_recovery) and quarantines 2nd crash with 0 LLM/audit tasks", () => {
    const env = setupEnv();
    fs.writeFileSync(env.cgroupEventsPath, "oom 1\noom_kill 1\n", "utf8");

    // Parent tainted task with a RUNNING local_turn execution (no blocking outbox).
    const tLocal = env.repos.tasks.create({
      task_id: "t-local-1",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-local-1",
      status: TaskStatus.RUNNING,
      tainted_context: true,
      payload_json: "{}",
      now_ms: env.clock.nowMs()
    });
    env.repos.executions.create({
      exec_id: "exec-local-1",
      task_id: tLocal.task_id,
      execution_kind: ExecutionKind.LOCAL_TURN,
      step: 1,
      idempotency_key: "exec-local-1:1",
      status: ExecutionStatus.RUNNING,
      started_at: env.clock.nowMs()
    });

    // Orphan RUNNING task lacking any active execution.
    env.repos.tasks.create({
      task_id: "t-orphan-1",
      project_id: "proj-1",
      source_channel: SourceChannel.HTTP,
      dedup_fingerprint: "fp-orphan-1",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: env.clock.nowMs()
    });

    const firstBoot = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(firstBoot.inFlightCount, 1);
    assert.equal(firstBoot.orphanTaskCount, 1);
    assert.equal(firstBoot.queuedAuditCount, 2);
    assert.equal(firstBoot.oomDetected, true);

    const crashedExec = env.repos.executions.getById("exec-local-1");
    assert.equal(crashedExec?.status, ExecutionStatus.CRASHED_UNKNOWN);
    assert.equal(crashedExec?.error_code, "BOOT_OOM_KILL");

    const crashedTask = env.repos.tasks.getById("t-local-1");
    assert.equal(crashedTask?.status, TaskStatus.CRASHED_UNKNOWN);
    assert.equal(crashedTask?.recovery_attempts, 1);

    const auditTask = env.repos.tasks.getById("audit_exec-local-1");
    assert.equal(auditTask?.task_kind, TaskKind.AUDIT_RECOVERY);
    assert.equal(auditTask?.status, TaskStatus.QUEUED);
    assert.equal(auditTask?.parent_task_id, "t-local-1");
    assert.equal(auditTask?.tainted_context, true);

    assert.equal(env.repos.tasks.getById("t-orphan-1")?.status, TaskStatus.CRASHED_UNKNOWN);
    assert.equal(env.repos.tasks.getById("t-orphan-1")?.recovery_attempts, 1);

    const orphanAuditRow = env.session.withReadTx((tx) =>
      tx
        .prepare("SELECT task_id, status, parent_task_id FROM tasks WHERE parent_task_id = 't-orphan-1' AND task_kind = 'audit_recovery'")
        .get() as { readonly task_id?: string; readonly status?: string; readonly parent_task_id?: string } | undefined
    );
    assert.ok(orphanAuditRow?.task_id?.startsWith("audit_orphan_t-orphan-1_"));
    assert.equal(orphanAuditRow?.status, TaskStatus.QUEUED);
    assert.equal(orphanAuditRow?.parent_task_id, "t-orphan-1");

    // Simulate 2nd crash on t-local-1 (recovery_attempts = 1 -> 2) AND a crash of audit_recovery itself.
    env.clock.advanceBy(10_000);
    env.repos.tasks.transitionStatus({
      task_id: "t-local-1",
      status: TaskStatus.RUNNING,
      updated_at: env.clock.nowMs()
    });
    env.repos.executions.create({
      exec_id: "exec-local-2",
      task_id: "t-local-1",
      execution_kind: ExecutionKind.LOCAL_SCRIPT,
      step: 2,
      idempotency_key: "exec-local-2:2",
      status: ExecutionStatus.RUNNING,
      started_at: env.clock.nowMs()
    });

    env.repos.tasks.transitionStatus({
      task_id: "audit_exec-local-1",
      status: TaskStatus.RUNNING,
      updated_at: env.clock.nowMs()
    });
    env.repos.executions.create({
      exec_id: "exec-audit-crash",
      task_id: "audit_exec-local-1",
      execution_kind: ExecutionKind.AUDIT_RECOVERY,
      step: 1,
      idempotency_key: "exec-audit-crash:1",
      status: ExecutionStatus.RUNNING,
      started_at: env.clock.nowMs()
    });

    const secondBoot = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(secondBoot.inFlightCount, 2);
    assert.equal(secondBoot.queuedAuditCount, 0);
    assert.equal(secondBoot.quarantinedCount, 2);

    const repeatQuarantined = env.repos.tasks.getById("t-local-1");
    assert.equal(repeatQuarantined?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(repeatQuarantined?.recovery_attempts, 2);
    assert.equal(repeatQuarantined?.status_reason, "REPEAT_CRASH_QUARANTINE");

    const auditQuarantined = env.repos.tasks.getById("audit_exec-local-1");
    assert.equal(auditQuarantined?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(auditQuarantined?.status_reason, "AUDIT_RECOVERY_CRASH_QUARANTINE");

    const allAuditTasks = env.session.withReadTx((tx) =>
      tx.prepare("SELECT task_id FROM tasks WHERE task_kind = 'audit_recovery'").all()
    );
    assert.equal(allAuditTasks.length, 2);
  });

  it("transitions RUNNING remote_antigravity to RECONCILING (+900_000 ms) and enforces reconcile_deadline_ms expiry unconditionally to QUARANTINED_MANUAL", () => {
    const env = setupEnv({ initialMs: 1_700_000_000_000 });
    fs.writeFileSync(env.cgroupEventsPath, "oom 0\noom_kill 0\n", "utf8");

    env.repos.accounts.upsert({
      account_id: "acct-1",
      label: "primary",
      profile_ref: "/profiles/1",
      updated_at: env.clock.nowMs()
    });
    env.repos.accounts.upsert({
      account_id: "acct-2",
      label: "backup",
      profile_ref: "/profiles/2",
      updated_at: env.clock.nowMs()
    });

    const tRemote = env.repos.tasks.create({
      task_id: "t-rem-reconcile",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-rem-rec",
      payload_json: "{}",
      now_ms: env.clock.nowMs()
    });

    // Phase 1 DELIVERED (ACKED outbox, RUNNING execution & task).
    const staged = env.outbox.stageEffect({
      execId: "exec-rem-rec",
      outboxId: "ob-rem-rec",
      taskId: tRemote.task_id,
      accountId: "acct-1",
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "ws:1",
      payload: { job_id: "job-rec-1" }
    });
    assert.equal(env.outbox.claimPendingOutbox("ob-rem-rec", OutboxEffectKind.ANTIGRAVITY_DISPATCH), true);
    assert.equal(
      env.outbox.recordAck({
        idempotencyKey: staged.idempotencyKey,
        remoteRef: "ws:1:delivered",
        completeExecution: false,
        completeTask: false
      }),
      true
    );

    // Also add an unacked mid-dispatch task whose DISPATCHING outbox should turn FAILED on deadline expiry.
    const tMidExpiry = env.repos.tasks.create({
      task_id: "t-mid-expiry",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-mid-exp",
      payload_json: "{}",
      now_ms: env.clock.nowMs()
    });
    env.outbox.stageEffect({
      execId: "exec-mid-exp",
      outboxId: "ob-mid-exp",
      taskId: tMidExpiry.task_id,
      accountId: "acct-1",
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "ws:1",
      payload: { job_id: "job-mid-exp" }
    });
    assert.equal(env.outbox.claimPendingOutbox("ob-mid-exp", OutboxEffectKind.ANTIGRAVITY_DISPATCH), true);

    const bootAt = env.clock.nowMs();
    const bootRes = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      reconcileWindowMs: 900_000,
      logger: env.logger
    });

    assert.equal(bootRes.reconcilingCount, 2);
    assert.equal(env.repos.tasks.getById("t-rem-reconcile")?.status, TaskStatus.RECONCILING);
    assert.equal(env.repos.tasks.getById("t-rem-reconcile")?.reconcile_deadline_ms, bootAt + 900_000);
    assert.equal(env.repos.executions.getById("exec-rem-rec")?.idempotency_key, "exec-rem-rec:1");

    // Before deadline: 0 expired.
    env.clock.advanceBy(899_999);
    assert.equal(
      enforceReconcileDeadlines({
        session: env.session,
        clock: env.clock,
        outbox: env.outbox,
        logger: env.logger
      }),
      0
    );
    assert.equal(env.repos.tasks.getById("t-rem-reconcile")?.status, TaskStatus.RECONCILING);

    // At deadline: transitions unconditionally to QUARANTINED_MANUAL, never retries on acct-2.
    env.clock.advanceBy(1);
    const expiredCount = enforceReconcileDeadlines({
      session: env.session,
      clock: env.clock,
      outbox: env.outbox,
      logger: env.logger
    });
    assert.equal(expiredCount, 2);

    assert.equal(env.repos.tasks.getById("t-rem-reconcile")?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(env.repos.tasks.getById("t-rem-reconcile")?.status_reason, "RECONCILE_DEADLINE_EXPIRED");
    assert.equal(env.repos.executions.getById("exec-rem-rec")?.status, ExecutionStatus.FAILED);
    assert.equal(env.repos.executions.getById("exec-rem-rec")?.error_code, "RECONCILE_DEADLINE_EXPIRED");

    // ACKED outbox row stays ACKED; DISPATCHING row becomes FAILED.
    assert.equal(env.outbox.getById("ob-rem-rec")?.status, OutboxStatus.ACKED);
    assert.equal(env.outbox.getById("ob-mid-exp")?.status, OutboxStatus.FAILED);

    // CRITICAL notices staged for each expired task.
    const criticalNotices = env.session.withReadTx((tx) =>
      tx
        .prepare(
          "SELECT task_id, effect_kind, payload_json, status FROM outbox_effects WHERE effect_kind = 'discord_notice' AND status = 'PENDING'"
        )
        .all()
    ) as Array<{ task_id: string; effect_kind: string; payload_json: string; status: string }>;
    assert.equal(criticalNotices.length, 2);
    for (const notice of criticalNotices) {
      const parsed = OutboxPayloadSchema.safeParse(JSON.parse(notice.payload_json));
      assert.equal(parsed.success, true);
      if (parsed.success) {
        assert.equal(parsed.data.severity, "CRITICAL");
      }
    }

    // No new tasks or executions created on backup account acct-2.
    const allExecs = env.session.withReadTx((tx) => tx.prepare("SELECT exec_id, account_id FROM executions").all());
    assert.equal(allExecs.length, 2);

    // Idempotent on subsequent sweep.
    assert.equal(
      enforceReconcileDeadlines({
        session: env.session,
        clock: env.clock,
        outbox: env.outbox,
        logger: env.logger
      }),
      0
    );
  });

  it("recovers RUNNING executions/tasks paired with PENDING notification outbox or REJECTED outbox on first boot", () => {
    const env = setupEnv({ initialMs: 1_700_000_000_000 });
    fs.writeFileSync(env.cgroupEventsPath, "oom 0\noom_kill 0\n", "utf8");
    const now = env.clock.nowMs();

    env.repos.tasks.create({
      task_id: "t-pending-notice",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-pn",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: now
    });
    env.repos.executions.create({
      exec_id: "exec-pn",
      task_id: "t-pending-notice",
      execution_kind: ExecutionKind.LOCAL_TURN,
      step: 1,
      idempotency_key: "exec-pn:1",
      status: ExecutionStatus.RUNNING,
      started_at: now
    });
    env.session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "ob-pn",
        "exec-pn",
        "t-pending-notice",
        1,
        "ob-pn:1",
        OutboxEffectKind.DISCORD_NOTICE,
        "discord:alerts",
        JSON.stringify({ severity: "INFO", title: "Notice", body: "Pending notice" }),
        OutboxStatus.PENDING,
        now,
        now
      );
    });

    env.repos.tasks.create({
      task_id: "t-rejected-ob",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-ro",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: now
    });
    env.repos.executions.create({
      exec_id: "exec-ro",
      task_id: "t-rejected-ob",
      execution_kind: ExecutionKind.LOCAL_TURN,
      step: 1,
      idempotency_key: "exec-ro:1",
      status: ExecutionStatus.RUNNING,
      started_at: now
    });
    env.session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "ob-ro",
        "exec-ro",
        "t-rejected-ob",
        1,
        "ob-ro:1",
        OutboxEffectKind.NARIN_OPS_ACTION,
        "narin-ops",
        JSON.stringify({ app_id: "demo" }),
        OutboxStatus.REJECTED,
        now,
        now
      );
    });

    const boot = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(boot.suppressedNotificationsCount, 1);
    assert.equal(boot.inFlightCount, 2);
    assert.equal(env.outbox.getById("ob-pn")?.status, OutboxStatus.RECOVERED_SUPPRESSED);
    assert.equal(env.repos.executions.getById("exec-pn")?.status, ExecutionStatus.CRASHED_UNKNOWN);
    assert.equal(env.repos.executions.getById("exec-ro")?.status, ExecutionStatus.CRASHED_UNKNOWN);
    assert.equal(env.repos.tasks.getById("t-pending-notice")?.status, TaskStatus.CRASHED_UNKNOWN);
    assert.equal(env.repos.tasks.getById("t-rejected-ob")?.status, TaskStatus.CRASHED_UNKNOWN);
  });

  it("preserves reconcile_deadline_ms across repeated boots and never resurrects FAILED cancelled tasks", () => {
    const env = setupEnv({ initialMs: 1_700_000_000_000 });
    fs.writeFileSync(env.cgroupEventsPath, "oom 0\noom_kill 0\n", "utf8");
    const firstNow = env.clock.nowMs();

    env.repos.tasks.create({
      task_id: "t-rec-keep",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-rk",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: firstNow + 900_000,
      payload_json: "{}",
      now_ms: firstNow
    });
    env.repos.executions.create({
      exec_id: "exec-rk",
      task_id: "t-rec-keep",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-rk:1",
      status: ExecutionStatus.RECONCILING,
      started_at: firstNow
    });
    env.session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES ('ob-rk', 'exec-rk', 't-rec-keep', 1, 'ob-rk:1', 'antigravity_dispatch', 'ws:1', '{}', 'DISPATCHING', ?, ?)`
      ).run(firstNow, firstNow);
    });

    env.repos.tasks.create({
      task_id: "t-cancelled-keep",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-ck",
      status: TaskStatus.FAILED,
      status_reason: "CANCELLED_BY_OPERATOR",
      payload_json: "{}",
      now_ms: firstNow
    });
    env.repos.executions.create({
      exec_id: "exec-ck",
      task_id: "t-cancelled-keep",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-ck:1",
      status: ExecutionStatus.FAILED,
      started_at: firstNow
    });
    env.session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES ('ob-ck', 'exec-ck', 't-cancelled-keep', 1, 'ob-ck:1', 'antigravity_dispatch', 'ws:1', '{}', 'DISPATCHING', ?, ?)`
      ).run(firstNow, firstNow);
    });

    env.clock.advanceBy(300_000);
    runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(env.repos.tasks.getById("t-rec-keep")?.reconcile_deadline_ms, firstNow + 900_000);
    assert.equal(env.repos.tasks.getById("t-cancelled-keep")?.status, TaskStatus.FAILED);
    assert.equal(env.repos.tasks.getById("t-cancelled-keep")?.status_reason, "CANCELLED_BY_OPERATOR");
  });

  it("never clobbers COMPLETED or VETO_BLOCKING tasks on mid-dispatch notice crashes", () => {
    const env = setupEnv();
    const now = env.clock.nowMs();

    env.repos.tasks.create({
      task_id: "t-done-notice",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-done-notice",
      status: TaskStatus.COMPLETED,
      payload_json: "{}",
      now_ms: now
    });
    env.repos.tasks.create({
      task_id: "t-vetoed-notice",
      project_id: "proj-1",
      source_channel: SourceChannel.HTTP,
      dedup_fingerprint: "fp-vetoed-notice",
      status: TaskStatus.VETO_BLOCKING,
      status_reason: "AUDITOR_VETO",
      payload_json: "{}",
      now_ms: now
    });
    env.repos.tasks.create({
      task_id: "t-done-mut",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-done-mut",
      status: TaskStatus.COMPLETED,
      payload_json: "{}",
      now_ms: now
    });

    env.session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES
           ('ob-dn', NULL, 't-done-notice', 1, 'ob-dn:1', 'discord_notice', 'discord', '{}', 'DISPATCHING', ?, ?),
           ('ob-vn', NULL, 't-vetoed-notice', 1, 'ob-vn:1', 'http_callback', 'http', '{}', 'DISPATCHING', ?, ?),
           ('ob-dm', NULL, 't-done-mut', 1, 'ob-dm:1', 'narin_ops_action', 'narin-ops', '{}', 'DISPATCHING', ?, ?)`
      ).run(now, now, now, now, now, now);
    });

    const result = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(result.midDispatchCount, 3);
    assert.equal(result.quarantinedCount, 0);
    assert.equal(env.outbox.getById("ob-dn")?.status, OutboxStatus.FAILED);
    assert.equal(env.outbox.getById("ob-vn")?.status, OutboxStatus.FAILED);
    assert.equal(env.outbox.getById("ob-dm")?.status, OutboxStatus.FAILED);
    assert.equal(env.repos.tasks.getById("t-done-notice")?.status, TaskStatus.COMPLETED);
    assert.equal(env.repos.tasks.getById("t-vetoed-notice")?.status, TaskStatus.VETO_BLOCKING);
    assert.equal(env.repos.tasks.getById("t-vetoed-notice")?.status_reason, "AUDITOR_VETO");
    assert.equal(env.repos.tasks.getById("t-done-mut")?.status, TaskStatus.COMPLETED);
  });

  it("quarantines RUNNING tasks with execution-bound mid-dispatch http_callback outbox rows", () => {
    const env = setupEnv();
    const now = env.clock.nowMs();

    env.repos.tasks.create({
      task_id: "t-http-mid",
      project_id: "proj-1",
      source_channel: SourceChannel.HTTP,
      dedup_fingerprint: "fp-http-mid",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: now
    });
    env.repos.executions.create({
      exec_id: "exec-http-mid",
      task_id: "t-http-mid",
      execution_kind: ExecutionKind.LOCAL_TURN,
      step: 1,
      idempotency_key: "exec-http-mid:1",
      status: ExecutionStatus.RUNNING,
      started_at: now
    });
    env.session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES ('ob-http-mid', 'exec-http-mid', 't-http-mid', 1, 'ob-http-mid:1', 'http_callback', 'http', '{}', 'DISPATCHING', ?, ?)`
      ).run(now, now);
    });

    const result = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(result.midDispatchCount, 1);
    assert.equal(result.quarantinedCount, 1);
    assert.equal(env.outbox.getById("ob-http-mid")?.status, OutboxStatus.FAILED);
    assert.equal(env.repos.executions.getById("exec-http-mid")?.status, ExecutionStatus.CRASHED_UNKNOWN);
    assert.equal(env.repos.tasks.getById("t-http-mid")?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(env.repos.tasks.getById("t-http-mid")?.status_reason, "BOOT_MID_DISPATCH_AMBIGUOUS");
  });

  it("quarantines crashed audit_recovery task even when execution_kind was persisted as local_turn and recovery_attempts=0, plus orphan audit_recovery tasks", () => {
    const env = setupEnv();
    const now = env.clock.nowMs();

    env.repos.tasks.create({
      task_id: "t-parent-root",
      project_id: "proj-1",
      source_channel: SourceChannel.HTTP,
      dedup_fingerprint: "fp-parent-root",
      status: TaskStatus.CRASHED_UNKNOWN,
      payload_json: "{}",
      now_ms: now
    });
    env.repos.tasks.create({
      task_id: "t-audit-mislabelled",
      project_id: "proj-1",
      parent_task_id: "t-parent-root",
      source_channel: SourceChannel.RECOVERY,
      dedup_fingerprint: "audit_recovery:t-parent-root",
      task_kind: TaskKind.AUDIT_RECOVERY,
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: now
    });
    env.repos.executions.create({
      exec_id: "exec-audit-mislabelled",
      task_id: "t-audit-mislabelled",
      execution_kind: ExecutionKind.LOCAL_TURN,
      step: 1,
      idempotency_key: "exec-audit-mislabelled:1",
      status: ExecutionStatus.RUNNING,
      started_at: now
    });

    env.repos.tasks.create({
      task_id: "t-audit-orphan",
      project_id: "proj-1",
      parent_task_id: "t-parent-root",
      source_channel: SourceChannel.RECOVERY,
      dedup_fingerprint: "audit_recovery:t-parent-root:orphan",
      task_kind: TaskKind.AUDIT_RECOVERY,
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: now
    });

    const boot = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      logger: env.logger
    });

    assert.equal(boot.queuedAuditCount, 0);
    assert.equal(boot.quarantinedCount, 2);
    assert.equal(env.repos.tasks.getById("t-audit-mislabelled")?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(env.repos.tasks.getById("t-audit-mislabelled")?.status_reason, "AUDIT_RECOVERY_CRASH_QUARANTINE");
    assert.equal(env.repos.tasks.getById("t-audit-orphan")?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(env.repos.tasks.getById("t-audit-orphan")?.status_reason, "AUDIT_RECOVERY_CRASH_QUARANTINE");
  });

  it("reconciles pre-claim PENDING antigravity_dispatch rows on crash before claimPendingOutbox so SLEEPING_QUOTA wakeup never deadlocks", () => {
    const env = setupEnv();
    const now = env.clock.nowMs();
    env.repos.accounts.upsert({
      account_id: "acct-1",
      label: "primary",
      profile_ref: "/profiles/1",
      updated_at: now
    });

    const tPreClaim = env.repos.tasks.create({
      task_id: "t-remote-pre-claim",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-pre-claim",
      status: TaskStatus.QUEUED,
      status_reason: "QUOTA_SINGLE_SLOT_WAKEUP",
      payload_json: "{}",
      now_ms: now
    });
    env.outbox.stageEffect({
      execId: "exec-pre-claim",
      outboxId: "ob-pre-claim",
      taskId: tPreClaim.task_id,
      accountId: "acct-1",
      executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
      targetChannel: "workstation",
      payload: { job_id: "job-pre-claim" }
    });
    // Simulate crash right after stageEffect() (PENDING) and before claimPendingOutbox() (DISPATCHING).
    assert.equal(env.outbox.getById("ob-pre-claim")?.status, OutboxStatus.PENDING);

    const boot = runBootRecoveryGate({
      session: env.session,
      cgroupTelemetry: env.cgroupTelemetry,
      outbox: env.outbox,
      stateDir: env.stateDir,
      clock: env.clock,
      reconcileWindowMs: 900_000,
      logger: env.logger
    });

    assert.equal(boot.midDispatchCount, 1);
    assert.equal(boot.reconcilingCount, 1);
    assert.equal(env.repos.executions.getById("exec-pre-claim")?.status, ExecutionStatus.RECONCILING);
    assert.equal(env.repos.tasks.getById("t-remote-pre-claim")?.status, TaskStatus.RECONCILING);
    assert.equal(env.repos.tasks.getById("t-remote-pre-claim")?.reconcile_deadline_ms, now + 900_000);
  });
});
