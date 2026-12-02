import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { z } from "zod/v4";
import {
  AbortJobFrameSchema,
  BridgeFrameJsonSchema,
  BridgeFrameSchema,
  DeliveredFrameSchema,
  ExecStartedFrameSchema,
  HeartbeatFrameSchema,
  JobDispatchFrameSchema,
  JobResultFrameSchema,
  JobResultPayloadSchema,
  PausedSleepFrameSchema,
  PingFrameSchema,
  PongFrameSchema,
  QueryJobFrameSchema,
  QueryJobResponseFrameSchema,
  QuotaExhaustedFrameSchema,
  SAFE_MODEL_HINT_PATTERN,
  SAFE_REF_PATTERN,
  WorkerHelloFrameSchema
} from "./bridge-schemas.ts";

describe("05/bridge-schemas Zod v4 frame contracts", () => {
  it("imports strictly zod/v4 with zero VPS or Node built-in imports", () => {
    const sourcePath = path.join(import.meta.dirname, "bridge-schemas.ts");
    const source = fs.readFileSync(sourcePath, "utf8");
    const importLines = source
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("import ") || line.startsWith("export ") && line.includes(" from "));
    assert.deepEqual(importLines, ['import { z } from "zod/v4";']);
    assert.equal(source.includes("node:sqlite"), false);
  });

  it("parses WORKER_HELLO with ADR-0028 default supported_harnesses=['agy']", () => {
    const parsed = BridgeFrameSchema.safeParse({
      type: "WORKER_HELLO",
      worker_id: "ws-home-01",
      session_epoch: 1,
      protocol_version: 1,
      available_accounts: ["acct-1", "acct-2"],
      multi_profile_supported: true,
      sent_at_ms: 1_700_000_000_000
    });
    assert.equal(parsed.success, true);
    if (parsed.success && parsed.data.type === "WORKER_HELLO") {
      assert.deepEqual(parsed.data.supported_harnesses, ["agy"]);
    }

    assert.equal(
      WorkerHelloFrameSchema.safeParse({
        type: "WORKER_HELLO",
        worker_id: "ws-home-01",
        session_epoch: 0,
        protocol_version: 1,
        available_accounts: [],
        multi_profile_supported: false,
        sent_at_ms: 0
      }).success,
      false
    );

    assert.equal(
      WorkerHelloFrameSchema.safeParse({
        type: "WORKER_HELLO",
        worker_id: "x".repeat(65),
        session_epoch: 1,
        protocol_version: 1,
        available_accounts: [],
        multi_profile_supported: false,
        sent_at_ms: 0
      }).success,
      false
    );
  });

  it("validates PING, PONG, ABORT_JOB, DELIVERED, EXEC_STARTED, and HEARTBEAT frames", () => {
    assert.equal(PingFrameSchema.safeParse({ type: "PING", seq: 1, sent_at_ms: 0 }).success, true);
    assert.equal(PingFrameSchema.safeParse({ type: "PING", seq: 0, sent_at_ms: 0 }).success, false);
    assert.equal(PongFrameSchema.safeParse({ type: "PONG", seq: 2, sent_at_ms: 100 }).success, true);

    assert.equal(
      AbortJobFrameSchema.safeParse({
        type: "ABORT_JOB",
        job_id: "job-1",
        exec_id: "exec-1",
        reason: "Operator /cancel",
        sent_at_ms: 100
      }).success,
      true
    );
    assert.equal(
      AbortJobFrameSchema.safeParse({
        type: "ABORT_JOB",
        job_id: "job-1",
        exec_id: "exec-1",
        reason: "r".repeat(257),
        sent_at_ms: 100
      }).success,
      false
    );

    assert.equal(
      DeliveredFrameSchema.safeParse({
        type: "DELIVERED",
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        received_at_ms: 101
      }).success,
      true
    );

    assert.equal(
      ExecStartedFrameSchema.safeParse({
        type: "EXEC_STARTED",
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        account_id: "acct-1",
        worktree_path: "/tmp/wt/job-1",
        started_at_ms: 102
      }).success,
      true
    );

    for (const phase of ["planning", "coding", "testing", "finalizing"] as const) {
      assert.equal(
        HeartbeatFrameSchema.safeParse({
          type: "HEARTBEAT",
          job_id: "job-1",
          exec_id: "exec-1",
          idempotency_key: "exec-1:1",
          phase,
          stream_events_delta: 4,
          elapsed_ms: 30_000,
          sent_at_ms: 30_100
        }).success,
        true
      );
    }

    assert.equal(
      HeartbeatFrameSchema.safeParse({
        type: "HEARTBEAT",
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        phase: "unknown",
        stream_events_delta: 0,
        elapsed_ms: 0,
        sent_at_ms: 0
      }).success,
      false
    );
  });

  it("enforces SAFE_REF_PATTERN, SAFE_MODEL_HINT_PATTERN, and harness_id default on JOB_DISPATCH", () => {
    const baseDispatch = {
      type: "JOB_DISPATCH" as const,
      job_id: "job-1",
      exec_id: "exec-1",
      task_id: "task-1",
      project_id: "proj-1",
      idempotency_key: "exec-1:1",
      account_id: "acct-1",
      prompt: "Run unit tests",
      repo_ref: "feature/slice-05",
      permissions_allow: ["Bash(npm test)"],
      timeout_ms: 60_000,
      stream_idle_timeout_ms: 30_000,
      dispatched_at_ms: 1_700_000_000_000
    };

    const parsed = JobDispatchFrameSchema.safeParse(baseDispatch);
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(parsed.data.harness_id, "agy");
      assert.equal(parsed.data.model_hint, undefined);
    }

    const withModelHint = JobDispatchFrameSchema.safeParse({
      ...baseDispatch,
      harness_id: "agy",
      model_hint: "anthropic/claude-sonnet-4:thinking"
    });
    assert.equal(withModelHint.success, true);

    assert.equal(SAFE_REF_PATTERN.test("main"), true);
    assert.equal(SAFE_REF_PATTERN.test("release/v1.0.0"), true);
    assert.equal(SAFE_MODEL_HINT_PATTERN.test("gemini-2.5-pro"), true);

    for (const badRef of ["--upload-pack=evil", "-b", "../etc/passwd", "a..b", "bad ref", "", "a".repeat(129)]) {
      assert.equal(
        JobDispatchFrameSchema.safeParse({ ...baseDispatch, repo_ref: badRef }).success,
        false,
        `expected repo_ref=${badRef} to fail`
      );
    }

    for (const badHint of ["--model=evil", "-flag", "bad hint", "", "m".repeat(129)]) {
      assert.equal(
        JobDispatchFrameSchema.safeParse({ ...baseDispatch, model_hint: badHint }).success,
        false,
        `expected model_hint=${badHint} to fail`
      );
    }
  });

  it("enforces 786_432 cap on JOB_RESULT evidence_chunk_utf8 and error_code/error_kind on QUOTA_EXHAUSTED", () => {
    const baseResult = {
      job_id: "job-1",
      exec_id: "exec-1",
      idempotency_key: "exec-1:1",
      account_id: "acct-1",
      status: "SUCCEEDED" as const,
      exit_code: 0,
      command: "agy -p -- ...",
      summary: "All tests passed",
      diff_stat: "1 file changed",
      evidence_chunk_utf8: "a".repeat(786_432),
      evidence_truncated: false,
      finished_at_ms: 2_000
    };
    assert.equal(JobResultPayloadSchema.safeParse(baseResult).success, true);
    assert.equal(JobResultFrameSchema.safeParse({ ...baseResult, type: "JOB_RESULT" }).success, true);

    assert.equal(
      JobResultFrameSchema.safeParse({
        ...baseResult,
        type: "JOB_RESULT",
        evidence_chunk_utf8: "a".repeat(786_433)
      }).success,
      false
    );

    assert.equal(
      QuotaExhaustedFrameSchema.safeParse({
        type: "QUOTA_EXHAUSTED",
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        account_id: "acct-1",
        retry_after_ms: null,
        opaque_error: true,
        error_code: "429_RESOURCE_EXHAUSTED",
        error_kind: "TRANSIENT_RATE_LIMIT",
        occurred_at_ms: 2_500
      }).success,
      true
    );

    assert.equal(
      QuotaExhaustedFrameSchema.safeParse({
        type: "QUOTA_EXHAUSTED",
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        account_id: "acct-1",
        retry_after_ms: 120_000,
        opaque_error: false,
        error_code: "e".repeat(129),
        occurred_at_ms: 2_500
      }).success,
      false
    );
  });

  it("enforces detected_jump_ms >= 15001 on PAUSED_SLEEP and all 8 states on QUERY_JOB_RESPONSE", () => {
    assert.equal(
      PausedSleepFrameSchema.safeParse({
        type: "PAUSED_SLEEP",
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        detected_jump_ms: 15_001,
        action_taken: "ABORTED_LOCAL_CHILD",
        occurred_at_ms: 3_000
      }).success,
      true
    );

    assert.equal(
      PausedSleepFrameSchema.safeParse({
        type: "PAUSED_SLEEP",
        job_id: "job-1",
        exec_id: "exec-1",
        idempotency_key: "exec-1:1",
        detected_jump_ms: 15_000,
        action_taken: "PAUSED",
        occurred_at_ms: 3_000
      }).success,
      false
    );

    assert.equal(
      QueryJobFrameSchema.safeParse({
        type: "QUERY_JOB",
        request_id: "req-1",
        idempotency_key: "exec-1:1",
        job_id: "job-1",
        sent_at_ms: 4_000
      }).success,
      true
    );

    for (const state of [
      "UNKNOWN",
      "RECEIVED",
      "RUNNING",
      "COMPLETED",
      "FAILED",
      "ABORTED",
      "QUOTA_EXHAUSTED",
      "PAUSED_SLEEP"
    ] as const) {
      assert.equal(
        QueryJobResponseFrameSchema.safeParse({
          type: "QUERY_JOB_RESPONSE",
          request_id: "req-1",
          idempotency_key: "exec-1:1",
          job_id: "job-1",
          state,
          responded_at_ms: 4_100
        }).success,
        true
      );
    }

    const withQuotaAndResult = BridgeFrameSchema.safeParse({
      type: "QUERY_JOB_RESPONSE",
      request_id: "req-2",
      idempotency_key: "exec-2:1",
      job_id: "job-2",
      state: "QUOTA_EXHAUSTED",
      quota: {
        job_id: "job-2",
        exec_id: "exec-2",
        idempotency_key: "exec-2:1",
        account_id: "acct-1",
        retry_after_ms: 60_000,
        opaque_error: false,
        error_code: "DAILY_LIMIT",
        occurred_at_ms: 4_050
      },
      responded_at_ms: 4_100
    });
    assert.equal(withQuotaAndResult.success, true);
  });

  it("exports valid JSON Schema via z.toJSONSchema(BridgeFrameSchema)", () => {
    const schemaObj = BridgeFrameJsonSchema as Record<string, unknown>;
    assert.equal(typeof schemaObj, "object");
    assert.ok(schemaObj !== null);
    assert.deepEqual(BridgeFrameJsonSchema, z.toJSONSchema(BridgeFrameSchema));

    const serialized = JSON.stringify(BridgeFrameJsonSchema);
    assert.equal(serialized.includes('"JOB_DISPATCH"'), true);
    assert.equal(serialized.includes('"ABORT_JOB"'), true);
    assert.equal(serialized.includes('"QUOTA_EXHAUSTED"'), true);
    assert.equal(serialized.includes('"PAUSED_SLEEP"'), true);
    assert.equal(serialized.includes('"QUERY_JOB_RESPONSE"'), true);
    assert.equal(serialized.includes("786432"), true);
    assert.equal(serialized.includes("15001"), true);
  });
});
