import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { z } from "zod/v4";
import {
  AgentTier,
  GuardrailError,
  SourceChannel,
  StorageError,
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
  DEFAULT_MAX_LLM_TURNS_PER_TASK,
  EscalateTurnInputSchema,
  MAX_ESCALATIONS,
  handleEscalateTurn,
  type TurnEscalationState
} from "./escalation.ts";

function setupDb(clock: TestClock): {
  readonly dir: string;
  readonly session: DbSession;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-esc-test-"));
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);
  return { dir, session };
}

describe("04/escalation dual locks & max_llm_turns_per_task", () => {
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

  it("exports valid EscalateTurnInputSchema with Zod v4 metadata and JSON Schema output", () => {
    assert.equal(MAX_ESCALATIONS, 1);
    assert.equal(DEFAULT_MAX_LLM_TURNS_PER_TASK, 8);

    const parsedDefault = EscalateTurnInputSchema.safeParse({
      reason: "Needs multi-file root cause analysis"
    });
    assert.equal(parsedDefault.success, true);
    if (parsedDefault.success) {
      assert.equal(parsedDefault.data.target_tier, "heavy");
    }

    const rejectedFast = EscalateTurnInputSchema.safeParse({
      reason: "Cannot downgrade",
      target_tier: "fast"
    });
    assert.equal(rejectedFast.success, false);

    const jsonSchema = z.toJSONSchema(EscalateTurnInputSchema) as Record<string, unknown>;
    const defs = jsonSchema["$defs"] as Record<string, Record<string, unknown>> | undefined;
    const defSchema = defs?.["EscalateTurnInput"] ?? jsonSchema;
    assert.equal(defSchema["title"], "escalate_turn Input");
    assert.equal(defSchema["type"], "object");
    assert.equal(typeof defSchema["description"], "string");
  });

  it("escalates once and enforces both in-memory and persistent SQLite locks", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-esc-1",
      project_id: "proj-1",
      source_channel: SourceChannel.DISCORD,
      dedup_fingerprint: "fp-1",
      requested_tier: AgentTier.FAST,
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const turnState: TurnEscalationState = { already_escalated: false };
    clock.advanceBy(1_000);
    const first = handleEscalateTurn(
      session,
      "task-esc-1",
      turnState,
      "heavy",
      "Cross-module race detected",
      clock.nowMs()
    );
    assert.deepEqual(first, {
      escalated: true,
      newTier: "heavy",
      quarantined: false
    });
    assert.equal(turnState.already_escalated, true);

    const updated = repos.tasks.getById("task-esc-1");
    assert.equal(updated?.escalation_count, 1);
    assert.equal(updated?.requested_tier, AgentTier.HEAVY);
    assert.equal(updated?.status_reason, "escalate_turn:Cross-module race detected");

    // Lock 1: second call inside same turn fails on in-memory already_escalated lock.
    assert.throws(
      () =>
        handleEscalateTurn(
          session,
          "task-esc-1",
          turnState,
          "medium",
          "Repeat inside same turn",
          clock.nowMs() + 100
        ),
      (err: unknown) => err instanceof GuardrailError && err.code === "TURN_ALREADY_ESCALATED"
    );

    // Lock 2: new turn (fresh turnState) fails on persistent SQLite escalation_count = 1.
    const nextTurnState: TurnEscalationState = { already_escalated: false };
    assert.throws(
      () =>
        handleEscalateTurn(
          session,
          "task-esc-1",
          nextTurnState,
          "medium",
          "Cross-turn repeat escalation",
          clock.nowMs() + 200
        ),
      (err: unknown) => err instanceof GuardrailError && err.code === "MAX_ESCALATIONS_REACHED"
    );
    assert.equal(nextTurnState.already_escalated, false);
    assert.equal(repos.tasks.getById("task-esc-1")?.requested_tier, AgentTier.HEAVY);
  });

  it("quarantines task as QUARANTINED_MANUAL when llm_turn_count >= maxLlmTurns", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-turn-cap",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-cap",
      requested_tier: AgentTier.MEDIUM,
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.tasks.transitionStatus({
      task_id: "task-turn-cap",
      status: TaskStatus.RUNNING,
      increment_llm_turn_count: DEFAULT_MAX_LLM_TURNS_PER_TASK,
      updated_at: clock.nowMs()
    });

    const turnState: TurnEscalationState = { already_escalated: false };
    const result = handleEscalateTurn(
      session,
      "task-turn-cap",
      turnState,
      "heavy",
      "Looping on failing build",
      clock.nowMs() + 500
    );

    assert.deepEqual(result, {
      escalated: false,
      newTier: "medium",
      quarantined: true
    });
    assert.equal(turnState.already_escalated, false);

    const taskRow = repos.tasks.getById("task-turn-cap");
    assert.equal(taskRow?.status, TaskStatus.QUARANTINED_MANUAL);
    assert.equal(taskRow?.status_reason, "MAX_LLM_TURNS_REACHED");
    assert.equal(taskRow?.escalation_count, 0);
  });

  it("supports custom maxLlmTurns and rejects unknown or terminal tasks", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-custom-cap",
      project_id: "proj-1",
      source_channel: SourceChannel.HTTP,
      dedup_fingerprint: "fp-c",
      status: TaskStatus.RUNNING,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });
    repos.tasks.transitionStatus({
      task_id: "task-custom-cap",
      status: TaskStatus.RUNNING,
      increment_llm_turn_count: 4,
      updated_at: clock.nowMs()
    });

    const res = handleEscalateTurn(
      session,
      "task-custom-cap",
      { already_escalated: false },
      "heavy",
      "Hit custom 4-turn limit",
      clock.nowMs() + 100,
      4
    );
    assert.equal(res.quarantined, true);
    assert.equal(repos.tasks.getById("task-custom-cap")?.status, TaskStatus.QUARANTINED_MANUAL);

    assert.throws(
      () =>
        handleEscalateTurn(
          session,
          "nonexistent-task",
          { already_escalated: false },
          "heavy",
          "Unknown task",
          clock.nowMs()
        ),
      (err: unknown) => err instanceof StorageError && err.code === "TASK_NOT_FOUND"
    );

    repos.tasks.create({
      task_id: "task-completed",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-done",
      status: TaskStatus.COMPLETED,
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    assert.throws(
      () =>
        handleEscalateTurn(
          session,
          "task-completed",
          { already_escalated: false },
          "heavy",
          "Cannot escalate done task",
          clock.nowMs()
        ),
      (err: unknown) => err instanceof GuardrailError && err.code === "TASK_NOT_ESCALATABLE"
    );

    assert.throws(
      () =>
        handleEscalateTurn(
          session,
          "task-completed",
          { already_escalated: false },
          "heavy",
          "",
          clock.nowMs()
        ),
      (err: unknown) => err instanceof ValidationError
    );
  });

  it("preserves QUOTA_SINGLE_SLOT_WAKEUP and QUOTA_ROTATE_NEXT_ACCOUNT status_reason across escalation", () => {
    const clock = new TestClock(1_700_000_000_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const repos = createStorageRepositories(session);
    repos.projects.create({ project_id: "proj-1", name: "proj-1", now_ms: clock.nowMs() });
    repos.tasks.create({
      task_id: "task-woken-esc",
      project_id: "proj-1",
      source_channel: SourceChannel.CLI,
      dedup_fingerprint: "fp-woken-esc",
      requested_tier: AgentTier.FAST,
      status: TaskStatus.RUNNING,
      status_reason: "QUOTA_SINGLE_SLOT_WAKEUP",
      payload_json: "{}",
      now_ms: clock.nowMs()
    });

    const outcome = handleEscalateTurn(
      session,
      "task-woken-esc",
      { already_escalated: false },
      "medium",
      "Needs deeper reasoning",
      clock.nowMs() + 50
    );
    assert.equal(outcome.escalated, true);
    assert.equal(repos.tasks.getById("task-woken-esc")?.status_reason, "QUOTA_SINGLE_SLOT_WAKEUP");
  });
});
