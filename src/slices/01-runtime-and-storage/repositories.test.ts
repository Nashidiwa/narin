import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AccountStatus,
  AuditorVerdictSeverity,
  ConflictError,
  ExecutionKind,
  ExecutionStatus,
  HeartbeatPhase,
  ProjectStatus,
  SourceChannel,
  TaskStatus,
  TestClock,
  ValidationError,
  type DbSession
} from "../../shared/index.ts";
import { openDbSession } from "./db.ts";
import { runMigrations } from "./migrations.ts";
import { createStorageRepositories } from "./repositories.ts";

describe("01/repositories Zod-validated storage repositories", () => {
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

  it("supports CRUD, transactions, Zod v4 validation, ConflictError, and keeps RSS < 185 MB", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-test-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "state.db");
    const clock = new TestClock(1_700_000_000_000);

    const session = openDbSession({ dbPath, clock });
    sessions.push(session);
    runMigrations(session, clock);

    const repos = createStorageRepositories(session);

    // 1. ProjectRepo
    const project = repos.projects.create({
      project_id: "proj-1",
      name: "narin-core",
      repo_path: "/var/lib/narin/repo",
      now_ms: clock.nowMs()
    });
    assert.equal(project.status, ProjectStatus.ACTIVE);
    assert.equal(project.onboarding_confirmed, true);

    assert.throws(
      () => repos.projects.create({ project_id: "proj-1", name: "dup" }),
      ConflictError
    );

    const paused = repos.projects.updateStatus("proj-1", ProjectStatus.PAUSED, clock.advanceBy(100));
    assert.equal(paused?.status, ProjectStatus.PAUSED);

    // 2. TaskRepo
    assert.throws(
      () =>
        repos.tasks.create({
          project_id: "proj-1",
          source_channel: SourceChannel.CLI,
          dedup_fingerprint: "fp-invalid",
          status: TaskStatus.RECONCILING,
          payload_json: "{}"
        }),
      ValidationError
    );

    const task = repos.tasks.create({
      task_id: "task-1",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-1",
      payload_json: '{"prompt":"hello"}',
      now_ms: clock.nowMs()
    });
    assert.equal(task.status, TaskStatus.QUEUED);
    assert.equal(task.tainted_context, false);

    const tainted = repos.tasks.markTainted("task-1", clock.advanceBy(50));
    assert.equal(tainted?.tainted_context, true);

    const reconciling = repos.tasks.transitionStatus({
      task_id: "task-1",
      status: TaskStatus.RECONCILING,
      reconcile_deadline_ms: clock.nowMs() + 900_000,
      increment_llm_turn_count: 1,
      updated_at: clock.advanceBy(50)
    });
    assert.equal(reconciling?.status, TaskStatus.RECONCILING);
    assert.equal(reconciling?.llm_turn_count, 1);

    // 3. AccountRepo
    repos.accounts.upsert({
      account_id: "acc-1",
      label: "Primary",
      profile_ref: "profile-1",
      status: AccountStatus.COOLDOWN,
      priority: 10,
      cooldown_until: clock.nowMs() - 1000,
      last_used_at: 100,
      updated_at: clock.nowMs()
    });
    repos.accounts.upsert({
      account_id: "acc-2",
      label: "Secondary",
      profile_ref: "profile-2",
      status: AccountStatus.READY,
      priority: 20,
      last_used_at: 50,
      updated_at: clock.nowMs()
    });

    const selected = repos.accounts.selectNextReady("antigravity", clock.advanceBy(100));
    assert.equal(selected?.account_id, "acc-1");
    assert.equal(selected?.status, AccountStatus.READY);
    assert.equal(selected?.last_used_at, clock.nowMs());

    // 4. ExecutionRepo (shared WriteTx)
    const exec = session.withWriteTx((tx) => {
      const created = repos.executions.create(
        {
          exec_id: "exec-1",
          task_id: "task-1",
          account_id: "acc-1",
          execution_kind: ExecutionKind.REMOTE_ANTIGRAVITY,
          step: 1,
          idempotency_key: "exec-1:1",
          started_at: clock.nowMs()
        },
        tx
      );
      repos.executions.updateHeartbeat(
        {
          exec_id: created.exec_id,
          last_heartbeat_at: clock.advanceBy(1000),
          heartbeat_phase: HeartbeatPhase.CODING,
          worker_id: "ws-1"
        },
        tx
      );
      return repos.executions.complete(
        {
          exec_id: created.exec_id,
          status: ExecutionStatus.COMPLETED,
          verdict_severity: AuditorVerdictSeverity.NONE,
          exit_code: 0,
          finished_at: clock.advanceBy(1000)
        },
        tx
      );
    });
    assert.equal(exec?.status, ExecutionStatus.COMPLETED);
    assert.equal(exec?.heartbeat_phase, HeartbeatPhase.CODING);

    assert.throws(
      () =>
        repos.executions.create({
          exec_id: "exec-2",
          task_id: "task-1",
          execution_kind: ExecutionKind.LOCAL_TURN,
          idempotency_key: "exec-1:1"
        }),
      ConflictError
    );

    // 5. DaemonMetaRepo
    repos.daemonMeta.set("last_known_good", '{"v":1}', clock.nowMs());
    assert.equal(repos.daemonMeta.getValue("last_known_good"), '{"v":1}');
    assert.equal(repos.daemonMeta.delete("last_known_good"), true);
    assert.equal(repos.daemonMeta.getValue("last_known_good"), undefined);

    assert.ok(process.memoryUsage().rss < 185 * 1024 * 1024);
  });

  it("AccountRepo.selectNextReady resets cooldown_until to 0 when promoting an expired COOLDOWN account", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-repo-acct-"));
    tempDirs.push(dir);
    const clock = new TestClock(1_700_000_000_000);
    const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
    sessions.push(session);
    runMigrations(session, clock);

    const repos = createStorageRepositories(session);
    repos.accounts.upsert({
      account_id: "acc-cd",
      label: "Cooldown Expired",
      provider: "antigravity",
      profile_ref: "prof-cd",
      status: AccountStatus.COOLDOWN,
      cooldown_until: clock.nowMs() - 1_000,
      updated_at: clock.nowMs()
    });

    const selected = repos.accounts.selectNextReady("antigravity", clock.nowMs());
    assert.equal(selected?.account_id, "acc-cd");
    assert.equal(selected?.status, AccountStatus.READY);
    assert.equal(selected?.cooldown_until, 0);
  });
});
