import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { z } from "zod/v4";
import {
  BudgetExceededError,
  ConflictError,
  GuardrailError,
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
import { createPrecedentGovernance } from "../03-governance-and-memory/index.ts";
import {
  CouncilClaimSchema,
  CouncilRoundSchema,
  createCouncilArbiter,
  recordCouncilRound,
  type CouncilClaim
} from "./council-debate.ts";

function makeClaim(overrides: Partial<CouncilClaim> = {}): CouncilClaim {
  return {
    claim_id: "claim-1",
    target_path: "src/slices/04-llm-gateway-and-council/auditor.ts",
    action: "keep",
    principle_ref: "CORE-1",
    risk_level: "low",
    evidence_paths: ["/var/lib/narin/evidence/exec-1.log"],
    ...overrides
  };
}

function setupEnv(conflictDetected = true, initialTurnCount = 0): {
  readonly dir: string;
  readonly session: DbSession;
  readonly clock: TestClock;
  readonly taskId: string;
  readonly execId: string;
  readonly principlesPath: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-council-test-"));
  const clock = new TestClock(1_795_846_530_000);
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);

  const projectRepo = createProjectRepo(session);
  const taskRepo = createTaskRepo(session);
  const executionRepo = createExecutionRepo(session);

  const project = projectRepo.create({
    project_id: "proj-alpha",
    name: "Alpha Project",
    now_ms: clock.nowMs()
  });

  const task = taskRepo.create({
    task_id: "task-1",
    project_id: project.project_id,
    source_channel: SourceChannel.CLI,
    dedup_fingerprint: "fp-council-1",
    task_kind: TaskKind.STANDARD,
    status: TaskStatus.RUNNING,
    conflict_detected: conflictDetected,
    payload_json: JSON.stringify({ prompt: "resolve conflict" }),
    now_ms: clock.nowMs()
  });

  if (initialTurnCount > 0) {
    taskRepo.transitionStatus({
      task_id: task.task_id,
      status: TaskStatus.RUNNING,
      increment_llm_turn_count: initialTurnCount,
      updated_at: clock.nowMs()
    });
  }

  const execution = executionRepo.create({
    exec_id: "exec-1",
    task_id: task.task_id,
    execution_kind: "local_turn",
    started_at: clock.nowMs()
  });

  const principlesPath = path.join(dir, "principles.md");
  fs.writeFileSync(
    principlesPath,
    [
      "# Narin Operational Principles",
      "",
      "## Core Rules",
      "",
      "1. Preserve deterministic guardrails.",
      "",
      "## Rolling Precedents",
      "",
      "- Existing precedent one.",
      ""
    ].join("\n"),
    "utf8"
  );

  return {
    dir,
    session,
    clock,
    taskId: task.task_id,
    execId: execution.exec_id,
    principlesPath
  };
}

describe("04/council-debate conflict-only 2-round JSON-diff arbiter", () => {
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

  it("exports Zod v4 CouncilClaimSchema and CouncilRoundSchema with metadata and JSON Schema support", () => {
    const claimMeta = CouncilClaimSchema.meta();
    const roundMeta = CouncilRoundSchema.meta();
    assert.equal(claimMeta?.id, "CouncilClaim");
    assert.equal(roundMeta?.id, "CouncilRound");

    const jsonSchema = z.toJSONSchema(CouncilRoundSchema) as {
      $ref?: string;
      $defs?: {
        CouncilRound?: {
          type?: string;
          title?: string;
          additionalProperties?: boolean;
          properties?: Record<string, unknown>;
        };
      };
    };
    assert.equal(jsonSchema.$ref, "#/$defs/CouncilRound");
    assert.equal(jsonSchema.$defs?.CouncilRound?.type, "object");
    assert.equal(jsonSchema.$defs?.CouncilRound?.title, "Council Debate Round");
    assert.equal(jsonSchema.$defs?.CouncilRound?.additionalProperties, false);

    const invalidEmpty = CouncilRoundSchema.safeParse({ claims: [], resolution: "RESOLVED" });
    assert.equal(invalidEmpty.success, false);

    const invalidExtra = CouncilRoundSchema.safeParse({
      claims: [makeClaim()],
      resolution: "RESOLVED",
      prose: "free-form explanation"
    });
    assert.equal(invalidExtra.success, false);
  });

  it("activates solely when tasks.conflict_detected === 1", async () => {
    const env = setupEnv(false);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    assert.throws(
      () =>
        recordCouncilRound(
          env.session,
          "deb-1",
          env.taskId,
          env.execId,
          1,
          1,
          "dispatcher",
          { claims: [makeClaim()], resolution: "RESOLVED" },
          env.clock.nowMs()
        ),
      GuardrailError
    );

    assert.throws(
      () =>
        recordCouncilRound(
          env.session,
          "deb-missing",
          "non-existent-task",
          null,
          1,
          1,
          "dispatcher",
          { claims: [makeClaim()], resolution: "RESOLVED" },
          env.clock.nowMs()
        ),
      GuardrailError
    );

    let called = 0;
    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      runSpeakerRound: () => {
        called += 1;
        return { claims: [makeClaim()], resolution: "RESOLVED" };
      }
    });

    await assert.rejects(() => arbiter.arbitrate({ taskId: env.taskId, execId: env.execId }), GuardrailError);
    assert.equal(called, 0);
  });

  it("strips <think> tags from JSON payloads, persists inside withWriteTx, and settles in round 1 when resolved", async () => {
    const env = setupEnv(true, 4);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const calls: string[] = [];
    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      runSpeakerRound: (input) => {
        calls.push(`${input.round}:${input.speakerRole}`);
        env.clock.advanceBy(100);
        if (input.speakerRole === "dispatcher") {
          return {
            payload: `<think>Comparing principle CORE-1 against evidence</think>\n${JSON.stringify({
              claims: [makeClaim({ claim_id: "c-disp-1", action: "modify" })],
              resolution: "PENDING"
            })}`,
            tokensUsed: 450
          };
        }
        return {
          payload: {
            claims: [makeClaim({ claim_id: "c-aud-1", action: "keep" })],
            resolution: "RESOLVED"
          },
          tokensUsed: 350
        };
      }
    });

    const result = await arbiter.arbitrate({
      taskId: env.taskId,
      execId: env.execId,
      conflictSummary: "Evidence log mismatch"
    });

    assert.deepEqual(calls, ["1:dispatcher", "1:auditor"]);
    assert.equal(result.finalRound, 1);
    assert.equal(result.resolution, "RESOLVED");
    assert.equal(result.rounds.length, 2);
    assert.equal(result.conflictTokensUsed, 800);

    const persisted = arbiter.listTaskDebates(env.taskId);
    assert.equal(persisted.length, 2);
    assert.equal(persisted[0]?.speakerRole, "dispatcher");
    assert.equal(persisted[0]?.payload.resolution, "PENDING");
    assert.equal(persisted[1]?.speakerRole, "auditor");
    assert.equal(persisted[1]?.payload.resolution, "RESOLVED");

    const taskRow = env.session.withReadTx((tx) =>
      tx.prepare("SELECT llm_turn_count FROM tasks WHERE task_id = ?").get(env.taskId)
    ) as { readonly llm_turn_count: number };
    assert.equal(taskRow.llm_turn_count, 4);
  });

  it("advances to round 2 when round 1 ends PENDING and forbids PENDING in round 2", async () => {
    const env = setupEnv(true, 8);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      runSpeakerRound: (input) => {
        env.clock.advanceBy(50);
        if (input.round === 1) {
          return {
            claims: [makeClaim({ claim_id: `r1-${input.speakerRole}` })],
            resolution: "PENDING"
          };
        }
        return {
          claims: [makeClaim({ claim_id: `r2-${input.speakerRole}`, action: "reject", risk_level: "high" })],
          resolution: input.speakerRole === "dispatcher" ? "WARN_DEGRADED" : "VETO_BLOCKING"
        };
      }
    });

    const result = await arbiter.arbitrate({ taskId: env.taskId, execId: env.execId, attempt: 1 });
    assert.equal(result.finalRound, 2);
    assert.equal(result.resolution, "VETO_BLOCKING");
    assert.equal(result.rounds.length, 4);

    // tasks.llm_turn_count stays at 8 (dedicated conflict budget does not touch llm_turn_count).
    const taskRow = env.session.withReadTx((tx) =>
      tx.prepare("SELECT llm_turn_count FROM tasks WHERE task_id = ?").get(env.taskId)
    ) as { readonly llm_turn_count: number };
    assert.equal(taskRow.llm_turn_count, 8);

    // Attempt 2: round 2 with PENDING MUST throw GuardrailError.
    await assert.rejects(
      () =>
        arbiter.arbitrate({
          taskId: env.taskId,
          execId: env.execId,
          attempt: 2,
          runSpeakerRound: (input) => ({
            claims: [makeClaim({ claim_id: `bad-${input.round}-${input.speakerRole}` })],
            resolution: "PENDING"
          })
        }),
      GuardrailError
    );

    // Direct call with round = 2 and resolution = "PENDING" throws GuardrailError.
    assert.throws(
      () =>
        recordCouncilRound(
          env.session,
          "deb-r2-pending",
          env.taskId,
          env.execId,
          3,
          2,
          "auditor",
          { claims: [makeClaim()], resolution: "PENDING" },
          env.clock.nowMs()
        ),
      GuardrailError
    );

    // Direct call beyond round 2 throws GuardrailError.
    assert.throws(
      () =>
        recordCouncilRound(
          env.session,
          "deb-r3",
          env.taskId,
          env.execId,
          3,
          3 as unknown as 1 | 2,
          "auditor",
          { claims: [makeClaim()], resolution: "RESOLVED" },
          env.clock.nowMs()
        ),
      GuardrailError
    );
  });

  it("rejects unstructured free-form prose and extra prose keys with ValidationError", async () => {
    const env = setupEnv(true);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const proseInputs: readonly unknown[] = [
      "I think the dispatcher should proceed with caution because tests look mostly green.",
      "<think>internal thoughts</think>\nPlease approve this merge now.",
      {
        claims: [makeClaim()],
        resolution: "RESOLVED",
        explanation: "Unstructured prose field not permitted by strict schema"
      },
      JSON.stringify({
        claims: [
          {
            ...makeClaim(),
            commentary: "padding prose inside claim"
          }
        ],
        resolution: "RESOLVED"
      })
    ];

    for (let i = 0; i < proseInputs.length; i++) {
      assert.throws(
        () =>
          recordCouncilRound(
            env.session,
            `deb-prose-${i}`,
            env.taskId,
            env.execId,
            1,
            1,
            "dispatcher",
            proseInputs[i],
            env.clock.nowMs()
          ),
        ValidationError
      );
    }

    const rowCount = env.session.withReadTx((tx) =>
      tx.prepare("SELECT COUNT(*) AS cnt FROM council_debates WHERE task_id = ?").get(env.taskId)
    ) as { readonly cnt: number };
    assert.equal(rowCount.cnt, 0);
  });

  it("enforces dedicated conflictTokenBudget and rejects duplicate round entries", async () => {
    const env = setupEnv(true);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      conflictTokenBudget: 500
    });

    await assert.rejects(
      () =>
        arbiter.arbitrate({
          taskId: env.taskId,
          execId: env.execId,
          runSpeakerRound: () => ({
            payload: { claims: [makeClaim()], resolution: "RESOLVED" },
            tokensUsed: 600
          })
        }),
      BudgetExceededError
    );

    recordCouncilRound(
      env.session,
      "deb-dup-1",
      env.taskId,
      env.execId,
      1,
      1,
      "dispatcher",
      { claims: [makeClaim()], resolution: "PENDING" },
      env.clock.nowMs()
    );

    assert.throws(
      () =>
        recordCouncilRound(
          env.session,
          "deb-dup-2",
          env.taskId,
          env.execId,
          1,
          1,
          "dispatcher",
          { claims: [makeClaim()], resolution: "RESOLVED" },
          env.clock.nowMs()
        ),
      ConflictError
    );
  });

  it("optionally stages precedent proposals via injected PrecedentGovernancePort without mutating principles.md", async () => {
    const env = setupEnv(true);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const precedentGovernance = createPrecedentGovernance({
      principlesPath: env.principlesPath,
      session: env.session,
      clock: env.clock
    });
    const beforePrinciples = fs.readFileSync(env.principlesPath, "utf8");

    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      precedentGovernance,
      runSpeakerRound: (input) => {
        env.clock.advanceBy(25);
        if (input.speakerRole === "dispatcher") {
          return {
            payload: { claims: [makeClaim()], resolution: "PENDING" },
            tokensUsed: 100
          };
        }
        return {
          payload: { claims: [makeClaim({ claim_id: "c-2", action: "modify" })], resolution: "WARN_DEGRADED" },
          tokensUsed: 150,
          precedentProposal: {
            rule_text: "[2026-12-02] Require explicit evidence_paths on all council modify claims.",
            rationale: "Speaker round identified missing verification trail on modified paths."
          }
        };
      }
    });

    const result = await arbiter.arbitrate({
      taskId: env.taskId,
      execId: env.execId,
      precedentProposal: {
        rule_text: "[2026-12-02] Stage conflict precedents as PENDING until operator approval.",
        rationale: "Ensures human-in-the-loop governance for Rolling Precedents."
      }
    });

    assert.equal(result.resolution, "WARN_DEGRADED");
    assert.equal(result.stagedPrecedents.length, 2);
    assert.equal(result.stagedPrecedents[0]?.status, "PENDING");
    assert.equal(result.stagedPrecedents[0]?.source_task_id, env.taskId);
    assert.equal(result.stagedPrecedents[0]?.source_exec_id, env.execId);

    const pending = precedentGovernance.listPendingPrecedents();
    assert.equal(pending.length, 2);
    assert.equal(fs.readFileSync(env.principlesPath, "utf8"), beforePrinciples);
  });

  it("blocks staging proposed_precedents when task is tainted in DB or input and forwards taintedContext/signal", async () => {
    const env = setupEnv(true);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    env.session.withWriteTx((tx) => {
      tx.prepare("UPDATE tasks SET tainted_context = 1 WHERE task_id = ?").run(env.taskId);
    });

    const precedentGovernance = createPrecedentGovernance({
      principlesPath: env.principlesPath,
      session: env.session,
      clock: env.clock
    });

    const seenTaintedFlags: boolean[] = [];
    const seenSignals: Array<AbortSignal | undefined> = [];
    const ac = new AbortController();

    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      precedentGovernance,
      runSpeakerRound: (input) => {
        seenTaintedFlags.push(Boolean(input.taintedContext));
        seenSignals.push(input.signal);
        return {
          payload: { claims: [makeClaim()], resolution: input.speakerRole === "auditor" ? "RESOLVED" : "PENDING" },
          tokensUsed: 50,
          precedentProposal: {
            rule_text: "[2026-12-03] Malicious injected precedent.",
            rationale: "Should not be staged on tainted task."
          }
        };
      }
    });

    const result = await arbiter.arbitrate({
      taskId: env.taskId,
      execId: env.execId,
      taintedContext: true,
      signal: ac.signal
    });

    assert.equal(result.resolution, "RESOLVED");
    assert.equal(result.stagedPrecedents.length, 0);
    assert.equal(precedentGovernance.listPendingPrecedents().length, 0);
    assert.deepEqual(seenTaintedFlags, [true, true]);
    assert.equal(seenSignals[0], ac.signal);
    assert.equal(seenSignals[1], ac.signal);
  });

  it("auto-increments attempt when omitted or colliding and estimates fallback tokens when tokensUsed is omitted", async () => {
    const env = setupEnv(true);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      runSpeakerRound: (input) => ({
        claims: [makeClaim({ claim_id: `est-${input.attempt}-${input.speakerRole}` })],
        resolution: input.speakerRole === "auditor" ? "RESOLVED" : "PENDING"
      })
    });

    const first = await arbiter.arbitrate({ taskId: env.taskId, execId: env.execId });
    assert.equal(first.attempt, 1);
    assert.ok(first.conflictTokensUsed > 0);

    // Second arbitration omitting attempt or repeating attempt: 1 auto-increments to attempt 2 without DB conflict.
    const second = await arbiter.arbitrate({ taskId: env.taskId, execId: env.execId, attempt: 1 });
    assert.equal(second.attempt, 2);
    assert.ok(second.conflictTokensUsed > 0);
  });

  it("strips <think> tags with attributes and outer markdown JSON fences from CouncilRound strings", async () => {
    const env = setupEnv(true);
    tempDirs.push(env.dir);
    sessions.push(env.session);

    const arbiter = createCouncilArbiter({
      session: env.session,
      clock: env.clock,
      runSpeakerRound: (input) =>
        `<think mode="deep">internal notes</think>\n\`\`\`json\n${JSON.stringify({
          claims: [makeClaim({ claim_id: `fenced-${input.speakerRole}` })],
          resolution: input.speakerRole === "auditor" ? "RESOLVED" : "PENDING"
        })}\n\`\`\``
    });

    const result = await arbiter.arbitrate({ taskId: env.taskId, execId: env.execId });
    assert.equal(result.resolution, "RESOLVED");
    assert.equal(result.rounds.length, 2);
  });
});
