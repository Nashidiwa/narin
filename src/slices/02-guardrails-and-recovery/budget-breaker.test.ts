import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AgentTier,
  BudgetExceededError,
  TestClock,
  ValidationError,
  createRedactingLogger,
  type DbSession,
  type Logger
} from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import {
  createBudgetBreaker,
  reconcileBudgetTokens,
  reserveBudgetTokens
} from "./budget-breaker.ts";

type CapturedLog = {
  readonly level: string;
  readonly message: string;
  readonly meta?: Record<string, unknown>;
};

type BucketRow = {
  readonly bucket_id: string;
  readonly tier: string;
  readonly hour_epoch: number;
  readonly reserved_tokens: number;
  readonly actual_tokens: number;
  readonly token_limit: number;
  readonly request_count: number;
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-bb-test-"));
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);
  return { dir, session };
}

function getBucket(session: DbSession, bucketId: string): BucketRow | undefined {
  return session.withReadTx((tx) =>
    tx.prepare("SELECT * FROM budget_buckets WHERE bucket_id = ?").get(bucketId)
  ) as BucketRow | undefined;
}

describe("02/budget-breaker pre-call token reservation & idempotent reconciliation", () => {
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

  it("reserves worst-case tokens in tier & global buckets and rolls back atomically on tier or global breach", () => {
    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const { logger, logs } = createCapturingLogger(clock);
    const breaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 1_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 2_200,
      logger
    });

    // Exact boundary reservation succeeds (600 + 400 = 1_000 === fast limit).
    const r1 = breaker.reserveTokens({
      tier: AgentTier.FAST,
      estimatedPromptTokens: 600,
      maxTokens: 400
    });
    assert.equal(r1.tier, AgentTier.FAST);
    assert.equal(r1.hourEpoch, hourEpoch);
    assert.equal(r1.reservedTokens, 1_000);

    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    const globalBucket = getBucket(session, `global:${hourEpoch}`);
    assert.equal(fastBucket?.reserved_tokens, 1_000);
    assert.equal(fastBucket?.request_count, 1);
    assert.equal(globalBucket?.reserved_tokens, 1_000);
    assert.equal(globalBucket?.request_count, 1);

    // Tier breach: fast bucket already at 1_000; requesting 1 more throws BudgetExceededError and emits CRITICAL.
    assert.throws(
      () =>
        breaker.reserveTokens({
          tier: AgentTier.FAST,
          estimatedPromptTokens: 1,
          maxTokens: 0
        }),
      BudgetExceededError
    );
    assert.equal(logs.filter((l) => l.level === "critical").length, 1);
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.reserved_tokens, 1_000);
    assert.equal(getBucket(session, `global:${hourEpoch}`)?.reserved_tokens, 1_000);

    // Global breach: medium tier limit (2_000) has room for 1_300, but global (1_000 + 1_300 > 2_200) rejects.
    // Must roll back cleanly without creating medium:${hourEpoch} or altering global:${hourEpoch}.
    assert.throws(
      () =>
        breaker.reserveTokens({
          tier: AgentTier.MEDIUM,
          estimatedPromptTokens: 800,
          maxTokens: 500
        }),
      BudgetExceededError
    );
    assert.equal(logs.filter((l) => l.level === "critical").length, 2);
    assert.equal(getBucket(session, `medium:${hourEpoch}`), undefined);
    assert.equal(getBucket(session, `global:${hourEpoch}`)?.reserved_tokens, 1_000);
    assert.equal(getBucket(session, `global:${hourEpoch}`)?.request_count, 1);
  });

  it("reconciles completed usage, aborted_pre_response (0 charge), and completed-missing-usage (full charge)", () => {
    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const breaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 2_000, medium: 2_000, heavy: 2_000 },
      globalHourlyLimit: 3_000
    });

    // 1. Normal completion with actual usage delta
    const r1 = breaker.reserveTokens({ tier: AgentTier.FAST, estimatedPromptTokens: 400, maxTokens: 600 });
    clock.advanceBy(1_000);
    const rec1 = breaker.reconcileTokens({
      reservationId: r1.reservationId,
      tier: r1.tier,
      hourEpoch: r1.hourEpoch,
      reservedTokens: r1.reservedTokens,
      actualInputTokens: 350,
      actualOutputTokens: 150
    });
    assert.deepEqual(rec1, { reconciled: true, chargedTokens: 500 });
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.reserved_tokens, 0);
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.actual_tokens, 500);
    assert.equal(getBucket(session, `global:${hourEpoch}`)?.actual_tokens, 500);

    // 2. Pre-response abort with null usage releases reservedTokens (0 charge)
    clock.advanceBy(1_000);
    const r2 = breaker.reserveTokens({ tier: AgentTier.FAST, estimatedPromptTokens: 700, maxTokens: 800 });
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.reserved_tokens, 1_500);

    const rec2 = breaker.reconcileTokens({
      reservationId: r2.reservationId,
      tier: r2.tier,
      hourEpoch: r2.hourEpoch,
      reservedTokens: r2.reservedTokens,
      actualInputTokens: null,
      actualOutputTokens: null,
      outcome: "aborted_pre_response"
    });
    assert.deepEqual(rec2, { reconciled: true, chargedTokens: 0 });
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.reserved_tokens, 0);
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.actual_tokens, 500);
    assert.equal(getBucket(session, `global:${hourEpoch}`)?.actual_tokens, 500);

    // Freed capacity allows another 1_500 reservation on fast (500 + 1_500 = 2_000)
    clock.advanceBy(1_000);
    const r3 = breaker.reserveTokens({ tier: AgentTier.FAST, estimatedPromptTokens: 1_000, maxTokens: 500 });

    // 3. Completed stream missing usage metadata retains full reservedTokens charge
    const rec3 = breaker.reconcileTokens({
      reservationId: r3.reservationId,
      tier: r3.tier,
      hourEpoch: r3.hourEpoch,
      reservedTokens: r3.reservedTokens,
      actualInputTokens: null,
      actualOutputTokens: null,
      outcome: "completed"
    });
    assert.deepEqual(rec3, { reconciled: true, chargedTokens: 1_500 });
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.reserved_tokens, 0);
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.actual_tokens, 2_000);
    assert.equal(getBucket(session, `global:${hourEpoch}`)?.actual_tokens, 2_000);
  });

  it("enforces idempotent reconciliation per reservationId across instances and standalone calls", () => {
    const clock = new TestClock(1_700_000_400_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const limits = { fast: 2_000, medium: 2_000, heavy: 2_000 };
    const breakerA = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: limits,
      globalHourlyLimit: 5_000
    });
    const breakerB = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: limits,
      globalHourlyLimit: 5_000
    });

    const r1 = breakerA.reserveTokens({
      tier: AgentTier.MEDIUM,
      estimatedPromptTokens: 300,
      maxTokens: 700
    });
    const r2 = breakerA.reserveTokens({
      tier: AgentTier.MEDIUM,
      estimatedPromptTokens: 200,
      maxTokens: 300
    });

    // First reconcile succeeds
    const first = breakerA.reconcileTokens({
      reservationId: r1.reservationId,
      tier: r1.tier,
      hourEpoch: r1.hourEpoch,
      reservedTokens: r1.reservedTokens,
      actualInputTokens: 250,
      actualOutputTokens: 150
    });
    assert.deepEqual(first, { reconciled: true, chargedTokens: 400 });

    // Repeat via same instance, new instance, and standalone function are all no-ops
    assert.deepEqual(
      breakerA.reconcileTokens({
        reservationId: r1.reservationId,
        tier: r1.tier,
        hourEpoch: r1.hourEpoch,
        reservedTokens: r1.reservedTokens,
        actualInputTokens: 250,
        actualOutputTokens: 150
      }),
      { reconciled: false, chargedTokens: 0 }
    );
    assert.deepEqual(
      breakerB.reconcileTokens({
        reservationId: r1.reservationId,
        tier: r1.tier,
        hourEpoch: r1.hourEpoch,
        reservedTokens: r1.reservedTokens,
        actualInputTokens: 250,
        actualOutputTokens: 150
      }),
      { reconciled: false, chargedTokens: 0 }
    );
    assert.deepEqual(
      reconcileBudgetTokens(
        session,
        {
          reservationId: r1.reservationId,
          tier: r1.tier,
          hourEpoch: r1.hourEpoch,
          reservedTokens: r1.reservedTokens,
          actualInputTokens: 250,
          actualOutputTokens: 150
        },
        { clock }
      ),
      { reconciled: false, chargedTokens: 0 }
    );

    // r2's reservedTokens (500) must remain untouched; actual_tokens must stay 400.
    const medBucket = getBucket(session, `medium:${r1.hourEpoch}`);
    assert.equal(medBucket?.reserved_tokens, 500);
    assert.equal(medBucket?.actual_tokens, 400);
    assert.equal(r2.reservedTokens, 500);
  });

  it("isolates hour epochs, supports WriteTx participation, and validates inputs with Zod v4", () => {
    const clock = new TestClock(3_600_000 * 100);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const tierHourlyLimits = { fast: 1_000, medium: 1_000, heavy: 1_000 };

    const rHour100 = reserveBudgetTokens(
      session,
      { tier: AgentTier.HEAVY, estimatedPromptTokens: 500, maxTokens: 500 },
      { clock, tierHourlyLimits, globalHourlyLimit: 1_000 }
    );
    assert.equal(rHour100.hourEpoch, 100);

    // Advance into next hour epoch: fresh capacity available
    clock.advanceBy(3_600_000);
    const rHour101 = reserveBudgetTokens(
      session,
      { tier: AgentTier.HEAVY, estimatedPromptTokens: 400, maxTokens: 400 },
      { clock, tierHourlyLimits, globalHourlyLimit: 1_000 }
    );
    assert.equal(rHour101.hourEpoch, 101);
    assert.equal(getBucket(session, "heavy:100")?.reserved_tokens, 1_000);
    assert.equal(getBucket(session, "heavy:101")?.reserved_tokens, 800);

    // Rollback inside outer WriteTx leaves idempotency marker & bucket unchanged
    assert.throws(() => {
      session.withWriteTx((tx) => {
        reconcileBudgetTokens(
          tx,
          {
            reservationId: rHour101.reservationId,
            tier: rHour101.tier,
            hourEpoch: rHour101.hourEpoch,
            reservedTokens: rHour101.reservedTokens,
            actualInputTokens: 100,
            actualOutputTokens: 50
          },
          { clock }
        );
        throw new Error("rollback reconcile");
      });
    }, /rollback reconcile/);

    const retryAfterRollback = reconcileBudgetTokens(
      session,
      {
        reservationId: rHour101.reservationId,
        tier: rHour101.tier,
        hourEpoch: rHour101.hourEpoch,
        reservedTokens: rHour101.reservedTokens,
        actualInputTokens: 100,
        actualOutputTokens: 50
      },
      { clock }
    );
    assert.deepEqual(retryAfterRollback, { reconciled: true, chargedTokens: 150 });

    // Zod validation errors
    const breaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits,
      globalHourlyLimit: 1_000
    });
    assert.throws(
      () =>
        breaker.reserveTokens({
          tier: AgentTier.FAST,
          estimatedPromptTokens: -1,
          maxTokens: 100
        }),
      ValidationError
    );
    assert.throws(
      () =>
        breaker.reserveTokens({
          tier: AgentTier.FAST,
          estimatedPromptTokens: 10.5,
          maxTokens: 100
        }),
      ValidationError
    );
    assert.throws(
      () =>
        breaker.reconcileTokens({
          reservationId: "",
          tier: AgentTier.FAST,
          hourEpoch: 101,
          reservedTokens: 100,
          actualInputTokens: 10,
          actualOutputTokens: 10
        }),
      ValidationError
    );
  });

  it("prunes stale budget_reconciled rows older than 2 hours from daemon_meta", () => {
    const clock = new TestClock(3_600_000 * 100);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const tierHourlyLimits = { fast: 2_000, medium: 2_000, heavy: 2_000 };
    const breaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits,
      globalHourlyLimit: 5_000
    });

    const rOld = breaker.reserveTokens({
      tier: AgentTier.FAST,
      estimatedPromptTokens: 50,
      maxTokens: 50
    });
    breaker.reconcileTokens({
      reservationId: rOld.reservationId,
      tier: rOld.tier,
      hourEpoch: rOld.hourEpoch,
      reservedTokens: rOld.reservedTokens,
      actualInputTokens: 20,
      actualOutputTokens: 20
    });

    // Advance 3 hours (> 2h retention window) and reconcile a new reservation.
    clock.advanceBy(3 * 3_600_000);
    const rNew = breaker.reserveTokens({
      tier: AgentTier.FAST,
      estimatedPromptTokens: 50,
      maxTokens: 50
    });
    breaker.reconcileTokens({
      reservationId: rNew.reservationId,
      tier: rNew.tier,
      hourEpoch: rNew.hourEpoch,
      reservedTokens: rNew.reservedTokens,
      actualInputTokens: 10,
      actualOutputTokens: 10
    });

    const remainingKeys = session.withReadTx((tx) =>
      tx.prepare("SELECT meta_key FROM daemon_meta WHERE meta_key LIKE 'budget_reconciled:%'").all()
    ) as Array<{ meta_key: string }>;
    assert.deepEqual(
      remainingKeys.map((r) => r.meta_key),
      [`budget_reconciled:${rNew.reservationId}`]
    );
  });

  it("fails closed to reservedTokens when provider returns only partial token usage", () => {
    const clock = new TestClock(1_700_000_400_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const breaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 10_000, medium: 10_000, heavy: 10_000 },
      globalHourlyLimit: 10_000
    });

    const r1 = breaker.reserveTokens({
      tier: AgentTier.FAST,
      estimatedPromptTokens: 100,
      maxTokens: 4_096
    });
    const rec = breaker.reconcileTokens({
      reservationId: r1.reservationId,
      tier: r1.tier,
      hourEpoch: r1.hourEpoch,
      reservedTokens: r1.reservedTokens,
      actualInputTokens: 100,
      actualOutputTokens: null,
      outcome: "completed"
    });
    assert.deepEqual(rec, { reconciled: true, chargedTokens: 4_196 });
  });
});
