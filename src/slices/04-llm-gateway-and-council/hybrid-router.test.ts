import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AccountStatus,
  AgentTier,
  ApprovalError,
  ConflictError,
  ExecutionKind,
  ExecutionStatus,
  OutboxEffectKind,
  OutboxStatus,
  ProjectStatus,
  RateLimitError,
  SecurityError,
  SourceChannel,
  StorageError,
  TaskKind,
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
  createLoopBreaker,
  createOutboxDispatcher
} from "../02-guardrails-and-recovery/index.ts";
import { createPrecedentGovernance } from "../03-governance-and-memory/index.ts";
import {
  createHybridRouter,
  parseDeterministicCommand
} from "./hybrid-router.ts";

function setupEnv(clock: TestClock): {
  readonly dir: string;
  readonly session: DbSession;
  readonly principlesPath: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-router-test-"));
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);

  const principlesPath = path.join(dir, "principles.md");
  fs.writeFileSync(
    principlesPath,
    "# Principles\n\n## Core Rules\n\n- Never bypass approvals.\n\n## Rolling Precedents\n\n",
    "utf8"
  );

  return { dir, session, principlesPath };
}

function seedAgent(
  session: DbSession,
  agentId: string,
  status: "active" | "disabled",
  defaultTier: "fast" | "medium" | "heavy",
  nowMs: number
): void {
  session.withWriteTx((tx) => {
    tx.prepare(
      `INSERT INTO agents_registry (
         agent_id, name, role, default_tier, allowed_tools_json, triggers_json,
         status, version, source_path, source_hash, last_good_json, synced_at, updated_at
       ) VALUES (?, ?, 'liaison', ?, '["search_memory","get_status"]', '["*"]', ?, 1, ?, ?, '{}', ?, ?)`
    ).run(
      agentId,
      agentId,
      defaultTier,
      status,
      `agents/${agentId}.md`,
      "a".repeat(64),
      nowMs,
      nowMs
    );
  });
}

describe("04/hybrid-router Stage 0 commands, gatekeepers & loop-breaker gating", () => {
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

  it("parses slash commands case-insensitively and strips @bot suffixes", () => {
    assert.deepEqual(parseDeterministicCommand("  /Status@narin_bot  "), {
      command: "status",
      args: []
    });
    assert.deepEqual(parseDeterministicCommand("/APPROVE@narin_bot precedent prop_123"), {
      command: "approve",
      args: ["precedent", "prop_123"]
    });
    assert.equal(parseDeterministicCommand("/unknown_cmd arg"), null);
    assert.equal(parseDeterministicCommand("plain user message"), null);
  });

  it("handles /status, /quota, /about, and /run deterministically with 0 LLM calls", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session, principlesPath } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-q",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-q",
      status: TaskStatus.QUEUED,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-s",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-s",
      status: TaskStatus.SLEEPING_QUOTA,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acct-1",
      label: "primary",
      provider: "antigravity",
      profile_ref: "prof-1",
      status: AccountStatus.COOLDOWN,
      cooldown_until: clock.nowMs() + 60_000,
      updated_at: clock.nowMs()
    });
    repos.daemonMeta.set("quota_sleep_alert_active", "1", clock.nowMs());

    const router = createHybridRouter({
      session,
      clock,
      precedents: createPrecedentGovernance({ principlesPath, session, clock }),
      sourceUrl: "https://example.org/narin",
      appVersion: "1.0.0-rc1"
    });

    const statusRes = router.routeIngress({
      rawText: "/Status@narin_bot",
      projectId: "proj-1"
    });
    assert.equal(statusRes.kind, "deterministic_cmd");
    if (statusRes.kind === "deterministic_cmd" && statusRes.command === "status") {
      assert.equal(statusRes.llmCalls, 0);
      assert.equal(statusRes.data.totalTasks, 2);
      assert.equal(statusRes.data.activeTasks, 2);
      assert.equal(statusRes.data.tasksByStatus.QUEUED, 1);
      assert.equal(statusRes.data.tasksByStatus.SLEEPING_QUOTA, 1);
    }

    const quotaRes = router.routeIngress({
      rawText: "/QUOTA@narin_bot",
      projectId: "proj-1"
    });
    assert.equal(quotaRes.kind, "deterministic_cmd");
    if (quotaRes.kind === "deterministic_cmd" && quotaRes.command === "quota") {
      assert.equal(quotaRes.llmCalls, 0);
      assert.equal(quotaRes.data.sleepingTaskCount, 1);
      assert.equal(quotaRes.data.quotaSleepAlertActive, true);
      assert.equal(quotaRes.data.accounts.length, 1);
      assert.equal(quotaRes.data.accounts[0]?.status, "COOLDOWN");
    }

    const aboutRes = router.routeIngress({
      rawText: "/about",
      projectId: "proj-1"
    });
    assert.equal(aboutRes.kind, "deterministic_cmd");
    if (aboutRes.kind === "deterministic_cmd" && aboutRes.command === "about") {
      assert.equal(aboutRes.llmCalls, 0);
      assert.equal(aboutRes.data.license, "AGPL-3.0-or-later");
      assert.equal(aboutRes.data.sourceUrl, "https://example.org/narin");
      assert.equal(aboutRes.data.version, "1.0.0-rc1");
    }

    const runRes = router.routeIngress({
      rawText: "/run@narin_bot health_check --fast",
      projectId: "proj-1"
    });
    assert.equal(runRes.kind, "deterministic_cmd");
    if (runRes.kind === "deterministic_cmd" && runRes.command === "run") {
      assert.equal(runRes.llmCalls, 0);
      assert.equal(runRes.data.target, "health_check");
      assert.deepEqual(runRes.data.args, ["health_check", "--fast"]);
    }
  });

  it("resets bounded counters and task loop-breaker window on /resume while preserving taint", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-quarantined",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-q",
      status: TaskStatus.QUARANTINED_MANUAL,
      tainted_context: true,
      conflict_detected: true,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.tasks.transitionStatus({
      task_id: "task-quarantined",
      status: TaskStatus.QUARANTINED_MANUAL,
      increment_llm_turn_count: 8,
      increment_escalation_count: 1,
      increment_recovery_attempts: 2,
      increment_quota_retry_count: 3,
      updated_at: clock.nowMs()
    });

    const breaker = createLoopBreaker({ session, clock });
    breaker.checkAndRecord({
      taskId: "task-quarantined",
      projectId: "proj-1",
      sourceChannel: SourceChannel.DISCORD,
      dedupFingerprint: "fp-q"
    });

    const router = createHybridRouter({ session, loopBreaker: breaker, clock });

    clock.advanceBy(5_000);
    const resumeRes = router.routeIngress({
      rawText: "/resume@narin_bot task-quarantined",
      projectId: "proj-1"
    });
    assert.equal(resumeRes.kind, "deterministic_cmd");
    if (resumeRes.kind === "deterministic_cmd" && resumeRes.command === "resume") {
      assert.equal(resumeRes.data.previousStatus, TaskStatus.QUARANTINED_MANUAL);
      assert.equal(resumeRes.data.newStatus, TaskStatus.QUEUED);
      assert.equal(resumeRes.data.resetWindows, 1);
    }

    const after = repos.tasks.getById("task-quarantined");
    assert.equal(after?.status, TaskStatus.QUEUED);
    assert.equal(after?.status_reason, "RESUMED_BY_OPERATOR");
    assert.equal(after?.llm_turn_count, 0);
    assert.equal(after?.escalation_count, 0);
    assert.equal(after?.recovery_attempts, 0);
    assert.equal(after?.quota_retry_count, 0);
    assert.equal(after?.conflict_detected, false);
    assert.equal(after?.tainted_context, true);

    const taskWin = session.withReadTx((tx) =>
      tx.prepare("SELECT 1 FROM loop_breaker_windows WHERE window_key = 'task:task-quarantined'").get()
    );
    assert.equal(taskWin, undefined);

    assert.throws(
      () => router.routeIngress({ rawText: "/resume", projectId: "proj-1" }),
      (err: unknown) => err instanceof ValidationError
    );
    assert.throws(
      () => router.routeIngress({ rawText: "/resume missing-id", projectId: "proj-1" }),
      (err: unknown) => err instanceof StorageError && err.code === "TASK_NOT_FOUND"
    );
  });

  it("cancels non-terminal tasks via /cancel and rejects terminal tasks", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-run",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-run",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.executions.create({
      exec_id: "exec-run",
      task_id: "task-run",
      execution_kind: ExecutionKind.LOCAL_TURN,
      status: ExecutionStatus.RUNNING,
      started_at: clock.nowMs()
    });

    const router = createHybridRouter({ session, clock });
    clock.advanceBy(1_000);
    const cancelRes = router.routeIngress({
      rawText: "/cancel task-run",
      projectId: "proj-1"
    });

    assert.equal(cancelRes.kind, "deterministic_cmd");
    if (cancelRes.kind === "deterministic_cmd" && cancelRes.command === "cancel") {
      assert.equal(cancelRes.data.previousStatus, TaskStatus.RUNNING);
      assert.equal(cancelRes.data.newStatus, TaskStatus.FAILED);
      assert.equal(cancelRes.data.statusReason, "CANCELLED_BY_OPERATOR");
    }

    const taskAfter = repos.tasks.getById("task-run");
    assert.equal(taskAfter?.status, TaskStatus.FAILED);
    assert.equal(taskAfter?.status_reason, "CANCELLED_BY_OPERATOR");
    assert.equal(repos.executions.getById("exec-run")?.status, ExecutionStatus.FAILED);

    assert.throws(
      () => router.routeIngress({ rawText: "/cancel task-run", projectId: "proj-1" }),
      (err: unknown) => err instanceof ConflictError && err.code === "TASK_ALREADY_TERMINAL"
    );
  });

  it("handles /approve precedent, /approve deploy, and /approve <id>", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session, principlesPath } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-ob",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-ob",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const precedents = createPrecedentGovernance({ principlesPath, session, clock });
    const prop1 = precedents.submitPrecedent({
      rule_text: "Always run smoke test before promote-prod",
      rationale: "Prevents broken cutovers",
      source_task_id: "task-ob"
    });
    const prop2 = precedents.submitPrecedent({
      rule_text: "Keep memory writes under 16 KB",
      rationale: "Protects SQLite WAL size",
      source_task_id: "task-ob"
    });

    const outbox = createOutboxDispatcher({ session, clock });
    outbox.stageEffect({
      outboxId: "ob-deploy-1",
      execId: "exec-d1",
      taskId: "task-ob",
      executionKind: ExecutionKind.LOCAL_TURN,
      effectKind: OutboxEffectKind.NARIN_OPS_ACTION,
      targetChannel: "narin-ops",
      status: OutboxStatus.AWAITING_APPROVAL,
      payload: { action: "promote-prod", app_id: "web" },
      nowMs: clock.nowMs()
    });
    outbox.stageEffect({
      outboxId: "ob-deploy-2",
      execId: "exec-d2",
      taskId: "task-ob",
      executionKind: ExecutionKind.LOCAL_TURN,
      effectKind: OutboxEffectKind.NARIN_OPS_ACTION,
      targetChannel: "narin-ops",
      status: OutboxStatus.AWAITING_APPROVAL,
      payload: { action: "promote-prod", app_id: "api" },
      nowMs: clock.nowMs()
    });

    const router = createHybridRouter({ session, precedents, clock });

    const r1 = router.routeIngress({
      rawText: `/approve precedent ${prop1.proposal_id}`,
      projectId: "proj-1",
      senderId: "admin-1"
    });
    assert.equal(r1.kind, "deterministic_cmd");
    if (r1.kind === "deterministic_cmd" && r1.command === "approve" && r1.data.targetType === "precedent") {
      assert.equal(r1.data.status, "APPROVED");
      assert.equal(r1.data.record.decided_by, "admin-1");
    }

    const r2 = router.routeIngress({
      rawText: `/approve ${prop2.proposal_id}`,
      projectId: "proj-1",
      senderId: "admin-2"
    });
    assert.equal(r2.kind, "deterministic_cmd");
    if (r2.kind === "deterministic_cmd" && r2.command === "approve" && r2.data.targetType === "precedent") {
      assert.equal(r2.data.status, "APPROVED");
    }
    assert.equal(precedents.readRollingPrecedents().length, 2);

    const r3 = router.routeIngress({
      rawText: "/approve deploy ob-deploy-1",
      projectId: "proj-1",
      senderId: "admin-1"
    });
    assert.equal(r3.kind, "deterministic_cmd");
    if (r3.kind === "deterministic_cmd" && r3.command === "approve" && r3.data.targetType === "outbox") {
      assert.equal(r3.data.previousStatus, "AWAITING_APPROVAL");
      assert.equal(r3.data.newStatus, "PENDING");
    }
    assert.equal(outbox.getById("ob-deploy-1")?.status, OutboxStatus.PENDING);

    const r4 = router.routeIngress({
      rawText: "/approve ob-deploy-2",
      projectId: "proj-1",
      senderId: "admin-2"
    });
    assert.equal(r4.kind, "deterministic_cmd");
    assert.equal(outbox.getById("ob-deploy-2")?.status, OutboxStatus.PENDING);

    // Re-approving PENDING outbox fails with ApprovalError.
    assert.throws(
      () => router.routeIngress({ rawText: "/approve deploy ob-deploy-1", projectId: "proj-1" }),
      (err: unknown) => err instanceof ApprovalError && err.code === "OUTBOX_NOT_AWAITING_APPROVAL"
    );
  });

  it("enforces Project Gatekeeper for unknown, newly confirmed, and inactive projects", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    seedAgent(session, "liaison", "active", "fast", clock.nowMs());
    const repos = createStorageRepositories(session);
    repos.projects.create({
      project_id: "proj-paused",
      name: "Paused",
      status: ProjectStatus.PAUSED,
      now_ms: clock.nowMs()
    });
    repos.projects.create({
      project_id: "proj-archived",
      name: "Archived",
      status: ProjectStatus.ARCHIVED,
      now_ms: clock.nowMs()
    });

    const router = createHybridRouter({ session, clock });

    const confirmRes = router.routeIngress({
      rawText: "Investigate outage",
      projectId: "proj-new",
      onboardingConfirmed: false,
      agentId: "liaison"
    });
    assert.equal(confirmRes.kind, "gatekeeper_confirm");
    assert.equal(confirmRes.llmCalls, 0);
    assert.equal(repos.projects.getById("proj-new"), undefined);
    assert.equal(repos.tasks.listByStatus(TaskStatus.QUEUED).length, 0);

    const pausedRes = router.routeIngress({
      rawText: "Check status",
      projectId: "proj-paused",
      onboardingConfirmed: true,
      agentId: "liaison"
    });
    assert.equal(pausedRes.kind, "project_inactive");
    if (pausedRes.kind === "project_inactive") {
      assert.equal(pausedRes.status, ProjectStatus.PAUSED);
    }

    const archivedRes = router.routeIngress({
      rawText: "Check status",
      projectId: "proj-archived",
      onboardingConfirmed: true,
      agentId: "liaison"
    });
    assert.equal(archivedRes.kind, "project_inactive");

    const onboardedRes = router.routeIngress({
      rawText: "Investigate outage",
      projectId: "proj-new",
      projectName: "New Service",
      onboardingConfirmed: true,
      agentId: "liaison"
    });
    assert.equal(onboardedRes.kind, "enqueue_turn");
    if (onboardedRes.kind === "enqueue_turn") {
      assert.equal(onboardedRes.project.status, ProjectStatus.ACTIVE);
      assert.equal(onboardedRes.project.onboarding_confirmed, true);
      assert.equal(onboardedRes.project.name, "New Service");
      assert.equal(onboardedRes.task.status, TaskStatus.QUEUED);
      assert.equal(onboardedRes.task.requested_tier, AgentTier.FAST);
    }
  });

  it("blocks missing/disabled agents while exempting audit_recovery", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    seedAgent(session, "disabled-agent", "disabled", "medium", clock.nowMs());

    const router = createHybridRouter({ session, clock });

    const missingRes = router.routeIngress({
      rawText: "Run check",
      projectId: "proj-1",
      agentId: "ghost-agent"
    });
    assert.equal(missingRes.kind, "agent_blocked");
    if (missingRes.kind === "agent_blocked") {
      assert.equal(missingRes.reason, "AGENT_NOT_FOUND");
    }

    const disabledRes = router.routeIngress({
      rawText: "Run check",
      projectId: "proj-1",
      agentId: "disabled-agent"
    });
    assert.equal(disabledRes.kind, "agent_blocked");
    if (disabledRes.kind === "agent_blocked") {
      assert.equal(disabledRes.reason, "AGENT_DISABLED");
    }

    const recoveryRes = router.routeIngress({
      rawText: "Recover crashed local execution",
      projectId: "proj-1",
      agentId: "disabled-agent",
      taskKind: TaskKind.AUDIT_RECOVERY,
      sourceChannel: SourceChannel.RECOVERY
    });
    assert.equal(recoveryRes.kind, "enqueue_turn");
    if (recoveryRes.kind === "enqueue_turn") {
      assert.equal(recoveryRes.task.task_kind, TaskKind.AUDIT_RECOVERY);
      assert.equal(recoveryRes.task.status, TaskStatus.QUEUED);
    }
  });

  it("runs pre-insert LoopBreaker without double-incrementing fp/global and blocks task insert on trip", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    seedAgent(session, "liaison", "active", "fast", clock.nowMs());

    const router = createHybridRouter({
      session,
      clock,
      loopBreakerLimits: { fpMax: 2, globalMax: 10 }
    });

    const r1 = router.routeIngress({
      rawText: "same issue",
      projectId: "proj-1",
      agentId: "liaison",
      sourceChannel: SourceChannel.DISCORD,
      dedupFingerprint: "fp-dup"
    });
    assert.equal(r1.kind, "enqueue_turn");

    const windowCountsAfterFirst = session.withReadTx((tx) =>
      tx
        .prepare("SELECT window_key, wake_count FROM loop_breaker_windows ORDER BY window_key ASC")
        .all()
    ) as Array<{ window_key: string; wake_count: number }>;

    assert.equal(windowCountsAfterFirst.length, 3);
    const mapAfterFirst = new Map(windowCountsAfterFirst.map((w) => [w.window_key, w.wake_count]));
    assert.equal(mapAfterFirst.get("fp:discord:fp-dup:proj-1"), 1);
    assert.equal(mapAfterFirst.get("global:daemon"), 1);
    if (r1.kind === "enqueue_turn") {
      assert.equal(mapAfterFirst.get(`task:${r1.task.task_id}`), 1);
      assert.equal(r1.task.llm_turn_count, 0);
      assert.equal(r1.task.escalation_count, 0);
      assert.equal(r1.task.recovery_attempts, 0);
      assert.equal(r1.task.quota_retry_count, 0);
    }

    clock.advanceBy(1_000);
    const r2 = router.routeIngress({
      rawText: "same issue",
      projectId: "proj-1",
      agentId: "liaison",
      sourceChannel: SourceChannel.DISCORD,
      dedupFingerprint: "fp-dup"
    });
    assert.equal(r2.kind, "enqueue_turn");

    // Attempt 3 exceeds fpMax=2 -> loop_blocked, NO task inserted.
    clock.advanceBy(1_000);
    const r3 = router.routeIngress({
      rawText: "same issue",
      projectId: "proj-1",
      agentId: "liaison",
      sourceChannel: SourceChannel.DISCORD,
      dedupFingerprint: "fp-dup"
    });
    assert.equal(r3.kind, "loop_blocked");
    if (r3.kind === "loop_blocked") {
      assert.equal(r3.trippedScope, "fingerprint");
      assert.equal(r3.llmCalls, 0);
    }
    assert.equal(repos.tasks.listByStatus(TaskStatus.QUEUED).length, 2);

    // Distinct fingerprint trips globalMax (configured to 3 via a new router).
    const globalRouter = createHybridRouter({
      session,
      clock,
      loopBreakerLimits: { fpMax: 10, globalMax: 2 }
    });
    const rGlobal = globalRouter.routeIngress({
      rawText: "brand new issue",
      projectId: "proj-1",
      agentId: "liaison",
      sourceChannel: SourceChannel.HTTP,
      dedupFingerprint: "fp-other"
    });
    assert.equal(rGlobal.kind, "loop_blocked");
    if (rGlobal.kind === "loop_blocked") {
      assert.equal(rGlobal.trippedScope, "global");
    }
    assert.equal(repos.tasks.listByStatus(TaskStatus.QUEUED).length, 2);
  });

  it("clears quota_sleep_alert_active when /cancel cancels the last sleeping task and enforces github_external_pr approval flags", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-sleep-1",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-sleep-1",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.daemonMeta.set("quota_sleep_alert_active", "1", clock.nowMs());
    repos.daemonMeta.set("discord_quota_sleep_alert_sent", "episode:1700000000000", clock.nowMs());

    const outbox = createOutboxDispatcher({ session, clock });
    const diffSha = "abcdef1234567890".repeat(4);
    outbox.stageEffect({
      outboxId: "ob-pr-1",
      execId: "exec-pr-1",
      taskId: "task-sleep-1",
      executionKind: ExecutionKind.LOCAL_TURN,
      effectKind: OutboxEffectKind.GITHUB_EXTERNAL_PR,
      targetChannel: "github",
      status: OutboxStatus.AWAITING_APPROVAL,
      payloadJson: JSON.stringify({
        diff_sha256: diffSha,
        staged_while_tainted: true
      }),
      nowMs: clock.nowMs()
    });

    const router = createHybridRouter({ session, clock });

    // /approve deploy must reject github_external_pr
    assert.throws(
      () => router.routeIngress({ rawText: "/approve deploy ob-pr-1", projectId: "proj-1" }),
      (err: unknown) => err instanceof ApprovalError && err.code === "EXTERNAL_PR_SUBCOMMAND_REQUIRED"
    );

    // /approve github_external_pr without --ack-tainted fails
    assert.throws(
      () => router.routeIngress({ rawText: "/approve github_external_pr ob-pr-1 abcdef12", projectId: "proj-1" }),
      (err: unknown) => err instanceof ApprovalError && err.code === "TAINT_ACK_REQUIRED"
    );

    // /approve github_external_pr with matching prefix & --ack-tainted succeeds
    const prApproved = router.routeIngress({
      rawText: "/approve github_external_pr ob-pr-1 abcdef12 --ack-tainted",
      projectId: "proj-1",
      senderId: "human-ops"
    });
    assert.equal(prApproved.kind, "deterministic_cmd");
    assert.equal(outbox.getById("ob-pr-1")?.status, OutboxStatus.PENDING);

    // Re-set task to SLEEPING_QUOTA (stageEffect moved it to RUNNING) and cancel it
    repos.tasks.transitionStatus({
      task_id: "task-sleep-1",
      status: TaskStatus.SLEEPING_QUOTA,
      updated_at: clock.nowMs()
    });
    const cancelRes = router.routeIngress({
      rawText: "/cancel task-sleep-1",
      projectId: "proj-1"
    });
    assert.equal(cancelRes.kind, "deterministic_cmd");
    assert.equal(repos.daemonMeta.getValue("quota_sleep_alert_active"), "0");
    assert.equal(repos.daemonMeta.getValue("discord_quota_sleep_alert_sent"), "0");
  });

  it("enforces rolling external PR rate limits, mandatory diff_sha256, /approve deploy effect_kind, and cancels RECONCILING/DISPATCHING rows", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupEnv(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "Proj 1", now_ms: clock.nowMs() });
    const outbox = createOutboxDispatcher({ session, clock });
    const diffSha = "deadbeef12345678".repeat(4);

    // 1. Missing diff_sha256 fails closed
    repos.tasks.create({
      task_id: "task-pr-missing-sha",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-pr-ms",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    outbox.stageEffect({
      outboxId: "ob-pr-nosha",
      execId: "exec-pr-nosha",
      taskId: "task-pr-missing-sha",
      executionKind: ExecutionKind.LOCAL_TURN,
      effectKind: OutboxEffectKind.GITHUB_EXTERNAL_PR,
      targetChannel: "github",
      status: OutboxStatus.AWAITING_APPROVAL,
      payloadJson: JSON.stringify({ staged_while_tainted: false }),
      nowMs: clock.nowMs()
    });

    // 2. Notice row must be rejected by /approve deploy
    outbox.stageEffect({
      outboxId: "ob-notice-only",
      execId: "exec-notice-only",
      taskId: "task-pr-missing-sha",
      executionKind: ExecutionKind.LOCAL_TURN,
      effectKind: OutboxEffectKind.DISCORD_NOTICE,
      targetChannel: "discord:alerts",
      status: OutboxStatus.AWAITING_APPROVAL,
      payloadJson: JSON.stringify({ severity: "INFO", title: "hi", body: "there" }),
      nowMs: clock.nowMs()
    });

    // 3. Stage 3 valid external PRs -> 2/hr limit allows first 2 and rejects 3rd
    for (let i = 1; i <= 3; i++) {
      const tid = `task-pr-lim-${i}`;
      repos.tasks.create({
        task_id: tid,
        project_id: "proj-1",
        source_channel: SourceChannel.CLI,
        dedup_fingerprint: `fp-lim-${i}`,
        status: TaskStatus.RUNNING,
        payload_json: "{}",
        now_ms: clock.nowMs()
      });
      outbox.stageEffect({
        outboxId: `ob-pr-lim-${i}`,
        execId: `exec-pr-lim-${i}`,
        taskId: tid,
        executionKind: ExecutionKind.LOCAL_TURN,
        effectKind: OutboxEffectKind.GITHUB_EXTERNAL_PR,
        targetChannel: "github",
        status: OutboxStatus.AWAITING_APPROVAL,
        payloadJson: JSON.stringify({ diff_sha256: diffSha, staged_while_tainted: false }),
        nowMs: clock.nowMs()
      });
    }

    const router = createHybridRouter({
      session,
      clock,
      externalPrRateLimits: { maxPerHour: 2, maxPerDay: 5 }
    });

    assert.throws(
      () => router.routeIngress({ rawText: "/approve github_external_pr ob-pr-nosha deadbeef", projectId: "proj-1" }),
      (err: unknown) => err instanceof ApprovalError && err.code === "DIFF_SHA_MISSING"
    );
    assert.throws(
      () => router.routeIngress({ rawText: "/approve deploy ob-notice-only", projectId: "proj-1" }),
      (err: unknown) => err instanceof ApprovalError && err.code === "OUTBOX_EFFECT_KIND_MISMATCH"
    );

    router.routeIngress({ rawText: "/approve github_external_pr ob-pr-lim-1 deadbeef", projectId: "proj-1" });
    router.routeIngress({ rawText: "/approve github_external_pr ob-pr-lim-2 deadbeef", projectId: "proj-1" });
    assert.throws(
      () => router.routeIngress({ rawText: "/approve github_external_pr ob-pr-lim-3 deadbeef", projectId: "proj-1" }),
      RateLimitError
    );

    // 4. /cancel transitions RECONCILING executions and DISPATCHING outbox rows to FAILED
    repos.tasks.create({
      task_id: "task-rec-cancel",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-rec-c",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: clock.nowMs() + 60_000,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.executions.create({
      exec_id: "exec-rec-cancel",
      task_id: "task-rec-cancel",
      execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
      step: 1,
      idempotency_key: "exec-rec-cancel:1",
      status: ExecutionStatus.RECONCILING,
      started_at: clock.nowMs()
    });
    session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "ob-rec-cancel",
        "exec-rec-cancel",
        "task-rec-cancel",
        1,
        "ob-rec-cancel:1",
        OutboxEffectKind.ANTIGRAVITY_DISPATCH,
        "ws:1",
        JSON.stringify({ job_id: "job-rec-1" }),
        OutboxStatus.DISPATCHING,
        clock.nowMs(),
        clock.nowMs()
      );
    });

    router.routeIngress({ rawText: "/cancel task-rec-cancel", projectId: "proj-1" });
    assert.equal(repos.tasks.getById("task-rec-cancel")?.status, TaskStatus.FAILED);
    assert.equal(repos.executions.getById("exec-rec-cancel")?.status, ExecutionStatus.FAILED);
    assert.equal(outbox.getById("ob-rec-cancel")?.status, OutboxStatus.FAILED);

    // 5. /approve github_external_pr rejects narin_ops_action deploy outbox rows.
    session.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO outbox_effects (
           outbox_id, exec_id, task_id, step, idempotency_key, effect_kind, target_channel, payload_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "ob-deploy-cross",
        "exec-rec-cancel",
        "task-rec-cancel",
        2,
        "ob-deploy-cross:2",
        OutboxEffectKind.NARIN_OPS_ACTION,
        "narin-ops",
        JSON.stringify({ action: "promote-prod", app_id: "demo-app", artifact_sha256: "a".repeat(64) }),
        OutboxStatus.AWAITING_APPROVAL,
        clock.nowMs(),
        clock.nowMs()
      );
    });
    assert.throws(
      () => router.routeIngress({ rawText: "/approve github_external_pr ob-deploy-cross deadbeef", projectId: "proj-1" }),
      ApprovalError
    );
    assert.equal(outbox.getById("ob-deploy-cross")?.status, OutboxStatus.AWAITING_APPROVAL);

    // 6. /resume rejects RECONCILING tasks with ConflictError (TASK_CANNOT_RESUME).
    seedAgent(session, "agent-liaison", "active", "fast", clock.nowMs());
    repos.tasks.create({
      task_id: "task-rec-no-resume",
      project_id: "proj-1",
      agent_id: "agent-liaison",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-rec-no-resume",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: clock.nowMs() + 900_000,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    assert.throws(
      () => router.routeIngress({ rawText: "/resume task-rec-no-resume", projectId: "proj-1" }),
      (err: unknown) => err instanceof ConflictError && err.code === "TASK_CANNOT_RESUME"
    );
    assert.equal(repos.tasks.getById("task-rec-no-resume")?.status, TaskStatus.RECONCILING);

    // 7. Non-human channels (mcp, cron, recovery) cannot invoke /approve, /resume, or /cancel,
    // and shorthand /approve <id> rejects non-approvable outbox effect kinds.
    for (const badChannel of [SourceChannel.MCP, SourceChannel.CRON, SourceChannel.RECOVERY]) {
      for (const cmd of ["/approve ob-deploy-cross", "/resume task-rec-no-resume", "/cancel task-rec-no-resume"]) {
        assert.throws(
          () =>
            router.routeIngress({
              rawText: cmd,
              projectId: "proj-1",
              sourceChannel: badChannel
            }),
          (err: unknown) => err instanceof SecurityError && err.code === "HUMAN_CHANNEL_REQUIRED"
        );
      }
    }
    assert.throws(
      () =>
        router.routeIngress({
          rawText: "/approve ob-notice-only",
          projectId: "proj-1",
          sourceChannel: SourceChannel.CLI
        }),
      (err: unknown) => err instanceof ApprovalError && err.code === "OUTBOX_EFFECT_KIND_MISMATCH"
    );
  });

  it("respects custom loopBreaker.limits.taskMs on ingress and resets quota_sleep_alert flags when /resume wakes the last SLEEPING_QUOTA task", () => {
    const clock = new TestClock(1_760_000_000_000);
    const { dir, session, principlesPath } = setupEnv(clock);
    afterEach(() => {
      session.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const repos = createStorageRepositories(session);
    const precedents = createPrecedentGovernance({ session, principlesPath, clock });
    const customTaskMs = 123_456;
    const loopBreaker = createLoopBreaker({
      session,
      clock,
      limits: {
        taskMax: 5,
        taskMs: customTaskMs,
        fpMax: 5,
        fpMs: 900_000,
        globalMax: 20,
        globalMs: 60_000
      }
    });
    const router = createHybridRouter({ session, loopBreaker, precedents, clock });

    repos.projects.create({ project_id: "proj-1", name: "Project One", now_ms: clock.nowMs() });
    seedAgent(session, "agent-liaison", "active", "fast", clock.nowMs());

    const routed = router.routeIngress({
      rawText: "check status",
      projectId: "proj-1",
      agentId: "agent-liaison"
    });
    assert.equal(routed.kind, "enqueue_turn");
    if (routed.kind !== "enqueue_turn") {
      throw new Error("Expected enqueue_turn");
    }
    const winRow = session.withReadTx((tx) =>
      tx
        .prepare("SELECT window_duration_ms FROM loop_breaker_windows WHERE window_key = ?")
        .get(`task:${routed.task.task_id}`)
    ) as { window_duration_ms: number } | undefined;
    assert.equal(winRow?.window_duration_ms, customTaskMs);

    // Seed two SLEEPING_QUOTA tasks and active alert flags
    repos.tasks.create({
      task_id: "task-sleep-1",
      project_id: "proj-1",
      agent_id: "agent-liaison",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-sleep-1",
      status: TaskStatus.SLEEPING_QUOTA,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.tasks.create({
      task_id: "task-sleep-2",
      project_id: "proj-1",
      agent_id: "agent-liaison",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-sleep-2",
      status: TaskStatus.SLEEPING_QUOTA,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.daemonMeta.set("quota_sleep_alert_active", "1", clock.nowMs());
    repos.daemonMeta.set("discord_quota_sleep_alert_sent", "1", clock.nowMs());

    // Resuming first sleeping task while second remains sleeping preserves alert flags = '1'
    router.routeIngress({ rawText: "/resume task-sleep-1", projectId: "proj-1", sourceChannel: SourceChannel.CLI });
    assert.equal(repos.daemonMeta.getValue("quota_sleep_alert_active"), "1");
    assert.equal(repos.daemonMeta.getValue("discord_quota_sleep_alert_sent"), "1");

    // Resuming last sleeping task resets both alert flags to '0'
    router.routeIngress({ rawText: "/resume task-sleep-2", projectId: "proj-1", sourceChannel: SourceChannel.CLI });
    assert.equal(repos.daemonMeta.getValue("quota_sleep_alert_active"), "0");
    assert.equal(repos.daemonMeta.getValue("discord_quota_sleep_alert_sent"), "0");
  });
});
