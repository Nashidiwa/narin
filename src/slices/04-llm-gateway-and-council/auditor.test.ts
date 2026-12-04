import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { z } from "zod/v4";
import {
  AuditorVerdictSeverity,
  SourceChannel,
  TaskKind,
  TaskStatus,
  TestClock,
  ValidationError,
  type DbSession
} from "../../shared/index.ts";
import {
  createExecutionRepo,
  createProjectRepo,
  createTaskRepo,
  openDbSession,
  runMigrations
} from "../01-runtime-and-storage/index.ts";
import {
  AuditorVerdictSchema,
  applyAuditorVerdict,
  createAuditorService,
  shouldWakeAuditor
} from "./auditor.ts";

function setupAuditorEnv(): {
  readonly dir: string;
  readonly session: DbSession;
  readonly clock: TestClock;
  readonly taskRunningA: string;
  readonly execRunningA: string;
  readonly taskQueuedSiblingB: string;
  readonly taskRunningSiblingC: string;
  readonly execRunningSiblingC: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-auditor-test-"));
  const clock = new TestClock(1_795_846_530_000);
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);

  const projectRepo = createProjectRepo(session);
  const taskRepo = createTaskRepo(session);
  const executionRepo = createExecutionRepo(session);

  const project = projectRepo.create({
    project_id: "proj-auditor",
    name: "Auditor Project",
    now_ms: clock.nowMs()
  });

  const taskA = taskRepo.create({
    task_id: "task-running-a",
    project_id: project.project_id,
    source_channel: SourceChannel.CLI,
    dedup_fingerprint: "fp-a",
    task_kind: TaskKind.STANDARD,
    status: TaskStatus.RUNNING,
    payload_json: JSON.stringify({ step: "a" }),
    now_ms: clock.nowMs()
  });

  const execA = executionRepo.create({
    exec_id: "exec-running-a",
    task_id: taskA.task_id,
    execution_kind: "local_turn",
    started_at: clock.nowMs()
  });

  const taskB = taskRepo.create({
    task_id: "task-queued-b",
    project_id: project.project_id,
    source_channel: SourceChannel.CLI,
    dedup_fingerprint: "fp-b",
    task_kind: TaskKind.STANDARD,
    status: TaskStatus.QUEUED,
    payload_json: JSON.stringify({ step: "b" }),
    now_ms: clock.nowMs()
  });

  const taskC = taskRepo.create({
    task_id: "task-running-c",
    project_id: project.project_id,
    source_channel: SourceChannel.HTTP,
    dedup_fingerprint: "fp-c",
    task_kind: TaskKind.STANDARD,
    status: TaskStatus.RUNNING,
    payload_json: JSON.stringify({ step: "c" }),
    now_ms: clock.nowMs()
  });

  const execC = executionRepo.create({
    exec_id: "exec-running-c",
    task_id: taskC.task_id,
    execution_kind: "local_turn",
    started_at: clock.nowMs()
  });

  return {
    dir,
    session,
    clock,
    taskRunningA: taskA.task_id,
    execRunningA: execA.exec_id,
    taskQueuedSiblingB: taskB.task_id,
    taskRunningSiblingC: taskC.task_id,
    execRunningSiblingC: execC.exec_id
  };
}

describe("04/auditor exception-only triggers, 10% deterministic sampler & scoped verdicts", () => {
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

  it("exports AuditorVerdictSchema with required metadata and strict JSON Schema", () => {
    const meta = AuditorVerdictSchema.meta();
    assert.equal(meta?.id, "AuditorVerdict");
    assert.equal(meta?.title, "Exception Auditor Verdict");

    const jsonSchema = z.toJSONSchema(AuditorVerdictSchema) as {
      $ref?: string;
      $defs?: {
        AuditorVerdict?: {
          type?: string;
          title?: string;
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        };
      };
    };
    assert.equal(jsonSchema.$ref, "#/$defs/AuditorVerdict");
    assert.equal(jsonSchema.$defs?.AuditorVerdict?.type, "object");
    assert.equal(jsonSchema.$defs?.AuditorVerdict?.title, "Exception Auditor Verdict");
    assert.equal(jsonSchema.$defs?.AuditorVerdict?.additionalProperties, false);

    const parsed = AuditorVerdictSchema.safeParse({
      severity: "WARN_DEGRADED",
      reason: "Evidence header verified but optional diff stat omitted."
    });
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(parsed.data.conflict_detected, false);
      assert.deepEqual(parsed.data.evidence_paths, []);
    }

    const extraField = AuditorVerdictSchema.safeParse({
      severity: "NONE",
      reason: "Ok",
      freeProse: "unexpected"
    });
    assert.equal(extraField.success, false);
  });

  it("wakes exclusively on probe_anomaly, audit_recovery, conflict_detected, or 10% deterministic sampling", () => {
    const neverHitRng = (maxExclusive: number): number => {
      assert.equal(maxExclusive, 10);
      return 9;
    };
    const alwaysHitRng = (maxExclusive: number): number => {
      assert.equal(maxExclusive, 10);
      return 0;
    };

    assert.equal(
      shouldWakeAuditor({ taskKind: TaskKind.PROBE_ANOMALY, conflictDetected: false }, neverHitRng),
      true
    );
    assert.equal(
      shouldWakeAuditor({ taskKind: TaskKind.AUDIT_RECOVERY, conflictDetected: 0 }, neverHitRng),
      true
    );
    assert.equal(
      shouldWakeAuditor({ taskKind: TaskKind.STANDARD, conflictDetected: true }, neverHitRng),
      true
    );
    assert.equal(
      shouldWakeAuditor({ taskKind: TaskKind.STANDARD, conflictDetected: 1 }, neverHitRng),
      true
    );

    // Standard non-conflict wake follows rngInt(10) === 0 (10% sampling).
    assert.equal(
      shouldWakeAuditor({ taskKind: TaskKind.STANDARD, conflictDetected: 0 }, alwaysHitRng),
      true
    );
    for (let sample = 1; sample < 10; sample++) {
      assert.equal(
        shouldWakeAuditor({ taskKind: TaskKind.STANDARD, conflictDetected: false }, () => sample),
        false
      );
    }

    // When explicitly not pre-COMPLETED, 10% sampler is not invoked.
    let rngCalled = false;
    assert.equal(
      shouldWakeAuditor(
        { taskKind: TaskKind.STANDARD, conflictDetected: false, isPreCompleted: false },
        () => {
          rngCalled = true;
          return 0;
        }
      ),
      false
    );
    assert.equal(rngCalled, false);
  });

  it("applies VETO_BLOCKING strictly to affected task_id/exec_id while leaving sibling QUEUED and RUNNING tasks untouched", () => {
    const env = setupAuditorEnv();
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const vetoTime = env.clock.advanceBy(2_500);
    const result = applyAuditorVerdict(
      env.session,
      env.taskRunningA,
      env.execRunningA,
      AuditorVerdictSeverity.VETO_BLOCKING,
      "Evidence header missing SHA-256 trailer",
      vetoTime
    );

    assert.equal(result.executionUpdated, true);
    assert.equal(result.taskVetoed, true);
    assert.equal(result.severity, AuditorVerdictSeverity.VETO_BLOCKING);

    const execA = env.session.withReadTx((tx) =>
      tx
        .prepare("SELECT status, verdict_severity, error_summary, finished_at FROM executions WHERE exec_id = ?")
        .get(env.execRunningA)
    ) as {
      readonly status: string;
      readonly verdict_severity: string;
      readonly error_summary: string;
      readonly finished_at: number;
    };
    assert.equal(execA.status, "VETOED");
    assert.equal(execA.verdict_severity, "VETO_BLOCKING");
    assert.equal(execA.error_summary, "Evidence header missing SHA-256 trailer");
    assert.equal(execA.finished_at, vetoTime);

    const taskA = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status, status_reason, updated_at FROM tasks WHERE task_id = ?").get(env.taskRunningA)
    ) as {
      readonly status: string;
      readonly status_reason: string;
      readonly updated_at: number;
    };
    assert.equal(taskA.status, "VETO_BLOCKING");
    assert.equal(taskA.status_reason, "Evidence header missing SHA-256 trailer");
    assert.equal(taskA.updated_at, vetoTime);

    // Sibling QUEUED and RUNNING tasks/executions remain untouched.
    const taskB = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status, status_reason FROM tasks WHERE task_id = ?").get(env.taskQueuedSiblingB)
    ) as { readonly status: string; readonly status_reason: string | null };
    assert.equal(taskB.status, TaskStatus.QUEUED);
    assert.equal(taskB.status_reason, null);

    const taskC = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status FROM tasks WHERE task_id = ?").get(env.taskRunningSiblingC)
    ) as { readonly status: string };
    assert.equal(taskC.status, TaskStatus.RUNNING);

    const execC = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status, verdict_severity FROM executions WHERE exec_id = ?").get(env.execRunningSiblingC)
    ) as { readonly status: string; readonly verdict_severity: string | null };
    assert.equal(execC.status, "RUNNING");
    assert.equal(execC.verdict_severity, null);
  });

  it("records WARN_DEGRADED and NONE without transitioning tasks.status to VETO_BLOCKING", () => {
    const env = setupAuditorEnv();
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const warnResult = applyAuditorVerdict(
      env.session,
      env.taskRunningA,
      env.execRunningA,
      AuditorVerdictSeverity.WARN_DEGRADED,
      "Minor drift in memory tag convention",
      env.clock.advanceBy(1_000)
    );
    assert.equal(warnResult.executionUpdated, true);
    assert.equal(warnResult.taskVetoed, false);

    const execA = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status, verdict_severity, finished_at FROM executions WHERE exec_id = ?").get(env.execRunningA)
    ) as { readonly status: string; readonly verdict_severity: string; readonly finished_at: number | null };
    assert.equal(execA.status, "RUNNING");
    assert.equal(execA.verdict_severity, "WARN_DEGRADED");
    assert.equal(execA.finished_at, null);

    const taskA = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status FROM tasks WHERE task_id = ?").get(env.taskRunningA)
    ) as { readonly status: string };
    assert.equal(taskA.status, TaskStatus.RUNNING);

    const noneResult = applyAuditorVerdict(
      env.session,
      env.taskRunningSiblingC,
      env.execRunningSiblingC,
      AuditorVerdictSeverity.NONE,
      "All invariants satisfied",
      env.clock.advanceBy(500)
    );
    assert.equal(noneResult.executionUpdated, true);
    assert.equal(noneResult.taskVetoed, false);

    const execC = env.session.withReadTx((tx) =>
      tx
        .prepare("SELECT status, verdict_severity FROM executions WHERE exec_id = ?")
        .get(env.execRunningSiblingC)
    ) as { readonly status: string; readonly verdict_severity: string };
    assert.equal(execC.status, "RUNNING");
    assert.equal(execC.verdict_severity, "NONE");
  });

  it("enforces WHERE status = 'RUNNING' guard and leaves COMPLETED or QUEUED rows unmodified", () => {
    const env = setupAuditorEnv();
    tempDirs.push(env.dir);
    sessions.push(env.session);

    env.session.withWriteTx((tx) => {
      tx.prepare("UPDATE executions SET status = 'COMPLETED', finished_at = ? WHERE exec_id = ?").run(
        env.clock.nowMs(),
        env.execRunningA
      );
      tx.prepare("UPDATE tasks SET status = 'COMPLETED', completed_at = ? WHERE task_id = ?").run(
        env.clock.nowMs(),
        env.taskRunningA
      );
    });

    const result = applyAuditorVerdict(
      env.session,
      env.taskRunningA,
      env.execRunningA,
      AuditorVerdictSeverity.VETO_BLOCKING,
      "Late veto attempt",
      env.clock.advanceBy(1_000)
    );
    assert.equal(result.executionUpdated, false);
    assert.equal(result.taskVetoed, false);

    const taskA = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status FROM tasks WHERE task_id = ?").get(env.taskRunningA)
    ) as { readonly status: string };
    assert.equal(taskA.status, TaskStatus.COMPLETED);
  });

  it("runs createAuditorService with deterministic 10% sampler, <think> stripping, conflict latching, and prose rejection", async () => {
    const env = setupAuditorEnv();
    tempDirs.push(env.dir);
    sessions.push(env.session);

    let nextSample = 4;
    let evaluateCalls = 0;

    const auditor = createAuditorService({
      session: env.session,
      clock: env.clock,
      rngInt: () => nextSample,
      evaluate: () => {
        evaluateCalls += 1;
        return `<think>checking evidence</think>${JSON.stringify({
          severity: "WARN_DEGRADED",
          reason: "Precedent mismatch detected; escalating to council.",
          conflict_detected: true,
          evidence_paths: ["/var/lib/narin/evidence/exec-running-a.log"]
        })}`;
      }
    });

    // Sampler miss (4 !== 0): evaluator is NOT called.
    const skipped = await auditor.auditExecution({
      taskId: env.taskRunningA,
      execId: env.execRunningA,
      taskKind: TaskKind.STANDARD,
      conflictDetected: 0
    });
    assert.equal(skipped.woken, false);
    assert.equal(skipped.applied, false);
    assert.equal(skipped.verdict, null);
    assert.equal(evaluateCalls, 0);

    // Sampler hit (0 === 0): evaluator runs, applies WARN_DEGRADED, and latches conflict_detected = 1.
    nextSample = 0;
    const audited = await auditor.auditExecution({
      taskId: env.taskRunningA,
      execId: env.execRunningA,
      taskKind: TaskKind.STANDARD,
      conflictDetected: 0
    });
    assert.equal(audited.woken, true);
    assert.equal(audited.applied, true);
    assert.equal(audited.taskVetoed, false);
    assert.equal(audited.verdict?.severity, "WARN_DEGRADED");
    assert.equal(evaluateCalls, 1);

    const taskRow = env.session.withReadTx((tx) =>
      tx.prepare("SELECT status, conflict_detected FROM tasks WHERE task_id = ?").get(env.taskRunningA)
    ) as { readonly status: string; readonly conflict_detected: number };
    assert.equal(taskRow.status, TaskStatus.RUNNING);
    assert.equal(taskRow.conflict_detected, 1);

    // Unstructured prose from evaluator is rejected with ValidationError.
    await assert.rejects(
      () =>
        auditor.auditExecution({
          taskId: env.taskRunningSiblingC,
          execId: env.execRunningSiblingC,
          taskKind: TaskKind.PROBE_ANOMALY,
          conflictDetected: false,
          evaluate: () => "Looks broken, please veto this task."
        }),
      ValidationError
    );

    // M8 + L2: Auditor NONE never overwrites prior WARN_DEGRADED, and <think attr> + JSON fences parse cleanly.
    const fencedAuditor = createAuditorService({
      session: env.session,
      clock: env.clock,
      rngInt: () => 0,
      evaluate: () =>
        `<think lang="en">reasoning</think>\n\`\`\`json\n${JSON.stringify({
          severity: "NONE",
          reason: "No additional issues found.",
          conflict_detected: false,
          evidence_paths: []
        })}\n\`\`\``
    });
    const postWarn = await fencedAuditor.auditExecution({
      taskId: env.taskRunningA,
      execId: env.execRunningA,
      taskKind: TaskKind.STANDARD,
      conflictDetected: 1
    });
    assert.equal(postWarn.verdict?.severity, "NONE");
    const execRow = env.session.withReadTx((tx) =>
      tx.prepare("SELECT verdict_severity FROM executions WHERE exec_id = ?").get(env.execRunningA)
    ) as { readonly verdict_severity: string };
    assert.equal(execRow.verdict_severity, AuditorVerdictSeverity.WARN_DEGRADED);
  });
});
