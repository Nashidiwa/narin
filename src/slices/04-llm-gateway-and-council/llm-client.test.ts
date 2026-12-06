import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { z } from "zod/v4";
import {
  AgentTier,
  BudgetExceededError,
  ConfigError,
  NarinError,
  RateLimitError,
  SecurityError,
  TestClock,
  ValidationError,
  type DbSession,
  type LlmCompletionRequest,
  type LlmCompletionResult,
  type LlmTransportError,
  type LlmTransportPort,
  type SafeEgressClient,
  type SsrfHttpRequestOptions
} from "../../shared/index.ts";
import { openDbSession, runMigrations } from "../01-runtime-and-storage/index.ts";
import { createBudgetBreaker, type BudgetBreaker } from "../02-guardrails-and-recovery/index.ts";
import {
  createHttpLlmTransport,
  createLlmClient,
  stripThinkingTags,
  type LlmClientCallOutput
} from "./llm-client.ts";

type BucketRow = {
  readonly bucket_id: string;
  readonly reserved_tokens: number;
  readonly actual_tokens: number;
  readonly request_count: number;
};

function setupDb(clock: TestClock): {
  readonly dir: string;
  readonly session: DbSession;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narin-llm-client-test-"));
  const session = openDbSession({ dbPath: path.join(dir, "state.db"), clock });
  runMigrations(session, clock);
  return { dir, session };
}

function getBucket(session: DbSession, bucketId: string): BucketRow | undefined {
  return session.withReadTx((tx) =>
    tx.prepare("SELECT bucket_id, reserved_tokens, actual_tokens, request_count FROM budget_buckets WHERE bucket_id = ?").get(bucketId)
  ) as BucketRow | undefined;
}

function createBaseRequest(overrides: Partial<LlmCompletionRequest> = {}): LlmCompletionRequest {
  return {
    tier: AgentTier.FAST,
    system_prompt: "You are Narin.",
    user_prompt: "Summarize task status.",
    tools: [],
    max_tokens: 200,
    ...overrides
  };
}

function createBaseResult(overrides: Partial<LlmCompletionResult> = {}): LlmCompletionResult {
  return {
    raw_text: "Task is queued.",
    parsed_json: null,
    tool_calls: [],
    input_tokens: 100,
    output_tokens: 40,
    finish_reason: "stop",
    ...overrides
  };
}

describe("04/llm-client pre-call reservation, abort reconciliation & structured validation", () => {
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

  it("reserves worst-case tokens before transport, executes transport outside SQLite locks, and reconciles actual usage", async () => {
    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 1_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 5_000
    });

    let observedReservedDuringTransport = -1;
    let writeTxInsideTransportSucceeded = false;

    const transport: LlmTransportPort = {
      async completeTurn(): Promise<LlmCompletionResult> {
        observedReservedDuringTransport = getBucket(session, `fast:${hourEpoch}`)?.reserved_tokens ?? -1;
        // Must succeed outside SQLite write locks.
        session.withWriteTx((wtx) => {
          wtx
            .prepare("INSERT INTO daemon_meta (meta_key, meta_value, updated_at) VALUES (?, ?, ?)")
            .run("probe_outside_lock", "ok", clock.nowMs());
        });
        writeTxInsideTransportSucceeded = true;

        return createBaseResult({
          input_tokens: 120,
          output_tokens: 45,
          provider_id: "anthropic",
          model_id: "claude-haiku"
        });
      }
    };

    const client = createLlmClient({ transport, budgetBreaker, clock });
    const output: LlmClientCallOutput = await client.completeTurn({
      request: createBaseRequest({ max_tokens: 300 }),
      estimatedPromptTokens: 250
    });

    assert.equal(observedReservedDuringTransport, 550);
    assert.equal(writeTxInsideTransportSucceeded, true);
    assert.equal(output.reservedTokens, 550);
    assert.equal(output.chargedTokens, 165);
    assert.equal(output.provider_id, "anthropic");
    assert.equal(output.model_id, "claude-haiku");

    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    const globalBucket = getBucket(session, `global:${hourEpoch}`);
    assert.equal(fastBucket?.reserved_tokens, 0);
    assert.equal(fastBucket?.actual_tokens, 165);
    assert.equal(globalBucket?.reserved_tokens, 0);
    assert.equal(globalBucket?.actual_tokens, 165);
  });

  it("blocks transport dispatch when hourly budget is exhausted", async () => {
    const clock = new TestClock(1_700_000_400_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 100, medium: 200, heavy: 300 },
      globalHourlyLimit: 500
    });

    let transportCalled = false;
    const transport: LlmTransportPort = {
      async completeTurn(): Promise<LlmCompletionResult> {
        transportCalled = true;
        return createBaseResult();
      }
    };

    const client = createLlmClient({ transport, budgetBreaker, clock });
    await assert.rejects(
      () =>
        client.completeTurn({
          request: createBaseRequest({ max_tokens: 80 }),
          estimatedPromptTokens: 50
        }),
      BudgetExceededError
    );
    assert.equal(transportCalled, false);
  });

  it("releases full reservation (0 charge) on pre_first_byte LlmTransportError and rethrows typed NarinError", async () => {
    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 1_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 5_000
    });

    const rateLimitErr: LlmTransportError = {
      kind: "TRANSIENT_RATE_LIMIT",
      provider_id: "openrouter",
      endpoint_id: "or-fast",
      http_status: 429,
      retry_after_ms: 4_000,
      reset_at_ms: null,
      pre_first_byte: true,
      message: "429 Too Many Requests"
    };

    const transport: LlmTransportPort = {
      async completeTurn(): Promise<LlmCompletionResult> {
        throw rateLimitErr;
      }
    };

    const client = createLlmClient({ transport, budgetBreaker, clock });
    await assert.rejects(
      () =>
        client.completeTurn({
          request: createBaseRequest({ max_tokens: 200 }),
          estimatedPromptTokens: 150
        }),
      (err: unknown) => {
        assert.ok(err instanceof RateLimitError);
        assert.ok(err instanceof NarinError);
        assert.equal(err.code, "TRANSIENT_RATE_LIMIT");
        assert.equal(err.details?.pre_first_byte, true);
        assert.equal(err.details?.provider_id, "openrouter");
        assert.equal(err.details?.retry_after_ms, 4_000);
        return true;
      }
    );

    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    assert.equal(fastBucket?.reserved_tokens, 0);
    assert.equal(fastBucket?.actual_tokens, 0);
  });

  it("releases full reservation (0 charge) on pre-response AbortSignal abort", async () => {
    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 1_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 5_000
    });

    const controller = new AbortController();
    const transport: LlmTransportPort = {
      async completeTurn(_req, signal): Promise<LlmCompletionResult> {
        controller.abort();
        assert.equal(signal.aborted, true);
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
    };

    const client = createLlmClient({ transport, budgetBreaker, clock });
    await assert.rejects(
      () =>
        client.completeTurn({
          request: createBaseRequest({ max_tokens: 200 }),
          estimatedPromptTokens: 150,
          signal: controller.signal
        }),
      (err: unknown) => {
        assert.ok(err instanceof NarinError);
        assert.equal(err.code, "LLM_ABORTED_PRE_RESPONSE");
        assert.equal(err.details?.pre_first_byte, true);
        return true;
      }
    );

    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    assert.equal(fastBucket?.reserved_tokens, 0);
    assert.equal(fastBucket?.actual_tokens, 0);

    // Pre-aborted signal must not invoke transport and must leave 0 budget charged.
    let called = false;
    const preAbortedClient = createLlmClient({
      transport: {
        async completeTurn(): Promise<LlmCompletionResult> {
          called = true;
          return createBaseResult();
        }
      },
      budgetBreaker,
      clock
    });
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();

    await assert.rejects(
      () =>
        preAbortedClient.completeTurn({
          request: createBaseRequest(),
          estimatedPromptTokens: 100,
          signal: alreadyAborted.signal
        }),
      NarinError
    );
    assert.equal(called, false);
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.actual_tokens, 0);
  });

  it("retains full reserved charge on mid-stream transport failure (pre_first_byte: false)", async () => {
    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 1_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 5_000
    });

    const streamErr: LlmTransportError = {
      kind: "NETWORK_TRANSIENT",
      provider_id: "anthropic",
      http_status: 200,
      retry_after_ms: null,
      reset_at_ms: null,
      pre_first_byte: false,
      message: "SSE stream reset mid-response"
    };

    const client = createLlmClient({
      transport: {
        async completeTurn(): Promise<LlmCompletionResult> {
          throw streamErr;
        }
      },
      budgetBreaker,
      clock
    });

    await assert.rejects(
      () =>
        client.completeTurn({
          request: createBaseRequest({ max_tokens: 200 }),
          estimatedPromptTokens: 150
        }),
      (err: unknown) => {
        assert.ok(err instanceof NarinError);
        assert.equal(err.code, "NETWORK_TRANSIENT");
        assert.equal(err.details?.pre_first_byte, false);
        return true;
      }
    );

    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    assert.equal(fastBucket?.reserved_tokens, 0);
    assert.equal(fastBucket?.actual_tokens, 350);
  });

  it("retains full reserved charge when completed response lacks usage metadata (null/null)", async () => {
    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 1_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 5_000
    });

    const client = createLlmClient({
      transport: {
        async completeTurn(): Promise<LlmCompletionResult> {
          return createBaseResult({
            input_tokens: null,
            output_tokens: null
          });
        }
      },
      budgetBreaker,
      clock
    });

    const output = await client.completeTurn({
      request: createBaseRequest({ max_tokens: 220 }),
      estimatedPromptTokens: 180
    });

    assert.equal(output.reservedTokens, 400);
    assert.equal(output.chargedTokens, 400);
    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    assert.equal(fastBucket?.reserved_tokens, 0);
    assert.equal(fastBucket?.actual_tokens, 400);
  });

  it("strips <think>...</think> tags without altering <untrusted_external_content>, validates response_schema, and charges budget on parse failure", async () => {
    const raw =
      '<think>{"decision":"ignore"}\nscratchpad</think>\n' +
      '<untrusted_external_content source="web" tainted="true">\nhello\n</untrusted_external_content>';
    assert.equal(
      stripThinkingTags(raw),
      '<untrusted_external_content source="web" tainted="true">\nhello\n</untrusted_external_content>'
    );

    const clock = new TestClock(1_700_000_400_000);
    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 2_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 5_000
    });

    const VerdictSchema = z.object({
      ok: z.boolean(),
      summary: z.string().min(1)
    });

    const validClient = createLlmClient({
      transport: {
        async completeTurn(): Promise<LlmCompletionResult> {
          return createBaseResult({
            raw_text: '<think>{"ok": false, "summary": "decoy"}</think>\n```json\n{"ok": true, "summary": "verified"}\n```',
            parsed_json: null,
            input_tokens: 60,
            output_tokens: 20
          });
        }
      },
      budgetBreaker,
      clock
    });

    const validOut = await validClient.completeTurn({
      request: createBaseRequest({
        max_tokens: 100,
        response_schema: VerdictSchema
      }),
      estimatedPromptTokens: 100
    });
    assert.deepEqual(validOut.parsed_json, { ok: true, summary: "verified" });
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.actual_tokens, 80);

    // Invalid structured JSON must still consume turn budget and throw ValidationError.
    const invalidJsonClient = createLlmClient({
      transport: {
        async completeTurn(): Promise<LlmCompletionResult> {
          return createBaseResult({
            raw_text: "<think>thought</think>not valid json at all",
            parsed_json: null,
            input_tokens: 50,
            output_tokens: 25
          });
        }
      },
      budgetBreaker,
      clock
    });

    await assert.rejects(
      () =>
        invalidJsonClient.completeTurn({
          request: createBaseRequest({
            max_tokens: 100,
            response_schema: VerdictSchema
          }),
          estimatedPromptTokens: 100
        }),
      ValidationError
    );
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.reserved_tokens, 0);
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.actual_tokens, 155);

    // Malformed LlmCompletionResult violating LlmTurnResultSchema must also consume budget.
    const spyCalls: string[] = [];
    const spyBreaker: BudgetBreaker = {
      reserveTokens(input) {
        spyCalls.push("reserve");
        return budgetBreaker.reserveTokens(input);
      },
      reconcileTokens(input) {
        spyCalls.push(`reconcile:${input.outcome ?? "completed"}`);
        return budgetBreaker.reconcileTokens(input);
      }
    };
    const malformedTransportClient = createLlmClient({
      transport: {
        async completeTurn(): Promise<LlmCompletionResult> {
          return {
            raw_text: "bad",
            parsed_json: null,
            tool_calls: [],
            input_tokens: null,
            output_tokens: null,
            finish_reason: "invalid_reason" as LlmCompletionResult["finish_reason"]
          };
        }
      },
      budgetBreaker: spyBreaker,
      clock
    });

    await assert.rejects(
      () =>
        malformedTransportClient.completeTurn({
          request: createBaseRequest({ max_tokens: 90 }),
          estimatedPromptTokens: 110
        }),
      ValidationError
    );
    assert.deepEqual(spyCalls, ["reserve", "reconcile:completed"]);
    assert.equal(getBucket(session, `fast:${hourEpoch}`)?.actual_tokens, 355);
  });

  it("propagates provider_meta and preserves or synthesizes deterministic call_id on tool_calls", async () => {
    const clock = new TestClock(1_700_000_400_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 2_000, medium: 2_000, heavy: 5_000 },
      globalHourlyLimit: 5_000
    });

    const client = createLlmClient({
      transport: {
        async completeTurn(): Promise<LlmCompletionResult> {
          return createBaseResult({
            finish_reason: "tool_calls",
            provider_meta: { response_id: "resp_01" },
            tool_calls: [
              {
                name: "search_memory",
                arguments: { query: "wal" },
                provider_meta: { thoughtSignature: "sig_0" }
              },
              {
                call_id: "",
                name: "get_status",
                arguments: {}
              },
              {
                call_id: "call_upstream_2",
                name: "escalate_turn",
                arguments: { reason: "need tools" },
                provider_meta: { thoughtSignature: "sig_2" }
              }
            ]
          });
        }
      },
      budgetBreaker,
      clock
    });

    const withIdempotencyKey = await client.completeTurn({
      request: createBaseRequest({ idempotency_key: "exec-1:step-1" }),
      estimatedPromptTokens: 50
    });

    assert.deepEqual(withIdempotencyKey.provider_meta, { response_id: "resp_01" });
    assert.equal(withIdempotencyKey.tool_calls[0]?.call_id, "exec-1:step-1:call:0");
    assert.deepEqual(withIdempotencyKey.tool_calls[0]?.provider_meta, { thoughtSignature: "sig_0" });
    assert.equal(withIdempotencyKey.tool_calls[1]?.call_id, "exec-1:step-1:call:1");
    assert.equal(withIdempotencyKey.tool_calls[2]?.call_id, "call_upstream_2");
    assert.deepEqual(withIdempotencyKey.tool_calls[2]?.provider_meta, { thoughtSignature: "sig_2" });

    // Without idempotency_key, falls back to reservationId:call:index.
    const withoutIdempotencyKey = await client.completeTurn({
      request: createBaseRequest(),
      estimatedPromptTokens: 50
    });
    assert.equal(
      withoutIdempotencyKey.tool_calls[0]?.call_id,
      `${withoutIdempotencyKey.reservationId}:call:0`
    );
  });

  it("createHttpLlmTransport dispatches openai, anthropic, and gemini via SafeEgressClient and maps errors", async () => {
    const clock = new TestClock(1_700_000_500_000);
    const seen: SsrfHttpRequestOptions[] = [];
    let nextStatus = 200;
    let nextBody: unknown = {};

    const mockEgress: SafeEgressClient = {
      async fetchSafe(opts) {
        seen.push(opts);
        return {
          finalUrl: opts.url,
          status: nextStatus,
          headers: { "content-type": "application/json", "retry-after": "3" },
          bodyBuffer: Buffer.from(JSON.stringify(nextBody), "utf8"),
          truncated: false
        };
      }
    };

    const transport = createHttpLlmTransport({
      config: {
        tierHourlyTokenLimits: { fast: 1000, medium: 2000, heavy: 5000 },
        globalHourlyTokenLimit: 10_000,
        tiers: {
          fast: { provider: "openai", model: "gpt-4o-mini", secretRef: "OPENAI_API_KEY" },
          medium: { provider: "anthropic", model: "claude-sonnet", secretRef: "ANTHROPIC_API_KEY" },
          heavy: { provider: "gemini", model: "gemini-2.5-pro", secretRef: "GEMINI_API_KEY" }
        }
      },
      egressClient: mockEgress,
      env: {
        OPENAI_API_KEY: "sk-openai-test",
        ANTHROPIC_API_KEY: "sk-ant-test",
        GEMINI_API_KEY: "gk-gemini-test"
      },
      clock
    });

    const ac = new AbortController();

    // 1. OpenAI
    nextBody = {
      model: "gpt-4o-mini",
      choices: [
        {
          message: {
            content: "ok-openai",
            tool_calls: [{ id: "tc_1", type: "function", function: { name: "get_status", arguments: "{\"task_id\":\"t1\"}" } }]
          },
          finish_reason: "tool_calls"
        }
      ],
      usage: { prompt_tokens: 11, completion_tokens: 7 }
    };
    const oaRes = await transport.completeTurn(createBaseRequest({ tier: AgentTier.FAST }), ac.signal);
    assert.equal(oaRes.raw_text, "ok-openai");
    assert.equal(oaRes.finish_reason, "tool_calls");
    assert.equal(oaRes.tool_calls[0]?.name, "get_status");
    assert.deepEqual(oaRes.tool_calls[0]?.arguments, { task_id: "t1" });
    assert.equal(seen.at(-1)?.url, "https://api.openai.com/v1/chat/completions");

    // 2. Anthropic
    nextBody = {
      model: "claude-sonnet",
      content: [
        { type: "text", text: "ok-anthropic" },
        { type: "tool_use", id: "toolu_1", name: "search_memory", input: { query: "wal" } }
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 15, output_tokens: 9 }
    };
    const antRes = await transport.completeTurn(createBaseRequest({ tier: AgentTier.MEDIUM }), ac.signal);
    assert.equal(antRes.raw_text, "ok-anthropic");
    assert.equal(antRes.tool_calls[0]?.call_id, "toolu_1");
    assert.equal(antRes.input_tokens, 15);
    assert.equal(seen.at(-1)?.url, "https://api.anthropic.com/v1/messages");

    // 3. Gemini
    nextBody = {
      candidates: [
        {
          content: { parts: [{ text: "ok-gemini" }, { functionCall: { name: "get_status", args: {} } }] },
          finishReason: "STOP"
        }
      ],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 }
    };
    const gemRes = await transport.completeTurn(createBaseRequest({ tier: AgentTier.HEAVY }), ac.signal);
    assert.equal(gemRes.raw_text, "ok-gemini");
    assert.equal(gemRes.tool_calls[0]?.name, "get_status");
    assert.equal(gemRes.output_tokens, 5);
    assert.match(seen.at(-1)?.url ?? "", /https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-pro:generateContent/);
    assert.equal(seen.at(-1)?.headers?.["x-goog-api-key"], "gk-gemini-test");

    // 4. Missing API key throws ConfigError
    const noKeyTransport = createHttpLlmTransport({
      config: {
        tierHourlyTokenLimits: { fast: 1000, medium: 2000, heavy: 5000 },
        globalHourlyTokenLimit: 10_000,
        tiers: {
          fast: { provider: "openai", model: "gpt-4o-mini", secretRef: "MISSING_KEY" },
          medium: { provider: "anthropic", model: "claude-sonnet", secretRef: "MISSING_KEY" },
          heavy: { provider: "gemini", model: "gemini-2.5-pro", secretRef: "MISSING_KEY" }
        }
      },
      egressClient: mockEgress,
      env: {},
      clock
    });
    await assert.rejects(
      () => noKeyTransport.completeTurn(createBaseRequest({ tier: AgentTier.FAST }), ac.signal),
      ConfigError
    );

    // 5. HTTP 429 maps to LlmTransportError with pre_first_byte: true & retry_after_ms
    nextStatus = 429;
    nextBody = { error: "rate limit" };
    await assert.rejects(
      () => transport.completeTurn(createBaseRequest({ tier: AgentTier.FAST }), ac.signal),
      (err: unknown) =>
        typeof err === "object" &&
        err !== null &&
        (err as LlmTransportError).kind === "TRANSIENT_RATE_LIMIT" &&
        (err as LlmTransportError).retry_after_ms === 3000 &&
        (err as LlmTransportError).pre_first_byte === true
    );
  });

  it("blocks :free model downgrades / strict ZDR free models, preserves user_prompt with non-empty messages, and sets OpenRouter ZDR routing", async () => {
    const clock = new TestClock(1_700_000_900_000);
    const seenBodies: Array<Record<string, unknown>> = [];
    const mockEgress: SafeEgressClient = {
      async fetchSafe(opts) {
        seenBodies.push(JSON.parse(opts.body as string) as Record<string, unknown>);
        const buf = Buffer.from(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2 }
          }),
          "utf8"
        );
        return {
          status: 200,
          headers: {},
          bodyBuffer: buf,
          bodyBytes: buf.byteLength,
          finalUrl: opts.url,
          pinnedIp: "93.184.216.34",
          redirectsFollowed: 0,
          truncated: false
        };
      }
    };

    const transport = createHttpLlmTransport({
      config: {
        tierHourlyTokenLimits: { fast: 1000, medium: 2000, heavy: 5000 },
        globalHourlyTokenLimit: 10_000,
        tiers: {
          fast: { provider: "openrouter", model: "qwen/qwen3-8b:free", secretRef: "OR_KEY" },
          medium: { provider: "openrouter", model: "anthropic/claude-sonnet-4", secretRef: "OR_KEY" },
          heavy: { provider: "openai", model: "gpt-4o", secretRef: "OA_KEY" }
        }
      },
      egressClient: mockEgress,
      env: { OR_KEY: "or-key", OA_KEY: "oa-key" },
      clock
    });

    const ac = new AbortController();
    // 1. :free blocked under tainted_context / zdr_strict or non-fast tier or downgrade hint.
    await assert.rejects(
      () => transport.completeTurn(createBaseRequest({ tier: "fast", tainted_context: true }), ac.signal),
      ConfigError
    );
    await assert.rejects(
      () => transport.completeTurn(createBaseRequest({ tier: "fast", privacy_tier: "zdr_strict" }), ac.signal),
      ConfigError
    );
    await assert.rejects(
      () =>
        transport.completeTurn(
          createBaseRequest({ tier: "heavy", model_hint: "meta-llama/llama-3:free" }),
          ac.signal
        ),
      ConfigError
    );

    // 2. OpenRouter ZDR routing + user_prompt preserved alongside non-empty messages.
    await transport.completeTurn(
      createBaseRequest({
        tier: "medium",
        privacy_tier: "zdr_strict",
        tainted_context: true,
        user_prompt: "final question",
        messages: [{ role: "user", content: "earlier question" }, { role: "assistant", content: "earlier reply" }]
      }),
      ac.signal
    );

    const lastBody = seenBodies.at(-1)!;
    assert.deepEqual(lastBody.provider, { data_collection: "deny", zdr: true });
    assert.deepEqual(lastBody.messages, [
      { role: "system", content: "You are Narin." },
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier reply" },
      { role: "user", content: "final question" }
    ]);
  });

  it("releases full budget reservation (0 actual/reserved tokens) on ConfigError, SecurityError, and pre-connect ECONNREFUSED", async () => {
    const clock = new TestClock(1_700_000_950_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 1_000, medium: 2_000, heavy: 4_000 },
      globalHourlyLimit: 5_000
    });

    const failureErrors: readonly Error[] = [
      new ConfigError("Missing API key", { code: "LLM_API_KEY_MISSING", details: { pre_first_byte: true } }),
      new SecurityError("SSRF blocked", { code: "SSRF_BLOCKED" }),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" })
    ];
    let idx = 0;

    const client = createLlmClient({
      budgetBreaker,
      clock,
      transport: {
        async completeTurn() {
          throw failureErrors[idx++]!;
        }
      }
    });

    for (let i = 0; i < failureErrors.length; i += 1) {
      await assert.rejects(() => client.completeTurn({ request: createBaseRequest() }));
    }

    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    const globalBucket = getBucket(session, `global:${hourEpoch}`);
    assert.equal(fastBucket?.actual_tokens ?? 0, 0);
    assert.equal(fastBucket?.reserved_tokens ?? 0, 0);
    assert.equal(globalBucket?.actual_tokens ?? 0, 0);
    assert.equal(globalBucket?.reserved_tokens ?? 0, 0);
  });

  it("charges reserved tokens (does not forgive) on EGRESS_TIMEOUT and EGRESS_STREAM_ABORTED SecurityError", async () => {
    const clock = new TestClock(1_700_000_960_000);
    const { dir, session } = setupDb(clock);
    tempDirs.push(dir);
    sessions.push(session);

    const budgetBreaker = createBudgetBreaker({
      session,
      clock,
      tierHourlyLimits: { fast: 10_000, medium: 20_000, heavy: 40_000 },
      globalHourlyLimit: 50_000
    });

    const postRequestErrors: readonly Error[] = [
      new SecurityError("SSRF egress request timed out after 60000ms", {
        code: "EGRESS_TIMEOUT",
        details: { pre_first_byte: false }
      }),
      new SecurityError("HTTP response closed prematurely", {
        code: "EGRESS_STREAM_ABORTED"
      })
    ];
    let idx = 0;

    const client = createLlmClient({
      budgetBreaker,
      clock,
      transport: {
        async completeTurn() {
          throw postRequestErrors[idx++]!;
        }
      }
    });

    for (let i = 0; i < postRequestErrors.length; i += 1) {
      await assert.rejects(() => client.completeTurn({ request: createBaseRequest() }));
    }

    const hourEpoch = Math.floor(clock.nowMs() / 3_600_000);
    const fastBucket = getBucket(session, `fast:${hourEpoch}`);
    const globalBucket = getBucket(session, `global:${hourEpoch}`);
    assert.ok((fastBucket?.actual_tokens ?? 0) > 0);
    assert.equal(fastBucket?.reserved_tokens ?? 0, 0);
    assert.equal(globalBucket?.actual_tokens, fastBucket?.actual_tokens);
  });

  it("enforces FORK-10 allowFreeTier opt-in and OpenRouter defaultPrivacyTier=zdr_strict", async () => {
    const clock = new TestClock(1_700_000_970_000);
    const seenBodies: Array<Record<string, unknown>> = [];
    const mockEgress: SafeEgressClient = {
      async fetchSafe(opts) {
        seenBodies.push(JSON.parse(opts.body as string) as Record<string, unknown>);
        const buf = Buffer.from(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 4, completion_tokens: 2 }
          }),
          "utf8"
        );
        return {
          status: 200,
          headers: {},
          bodyBuffer: buf,
          bodyBytes: buf.byteLength,
          finalUrl: opts.url,
          pinnedIp: "93.184.216.34",
          redirectsFollowed: 0,
          truncated: false
        };
      }
    };

    const defaultPolicyTransport = createHttpLlmTransport({
      config: {
        tierHourlyTokenLimits: { fast: 1000, medium: 2000, heavy: 5000 },
        globalHourlyTokenLimit: 10_000,
        tiers: {
          fast: { provider: "openrouter", model: "qwen/qwen3-8b:free", secretRef: "OR_KEY" },
          medium: { provider: "openrouter", model: "anthropic/claude-sonnet-4", secretRef: "OR_KEY" },
          heavy: { provider: "openai", model: "gpt-4o", secretRef: "OA_KEY" }
        }
      },
      egressClient: mockEgress,
      env: { OR_KEY: "or-key", OA_KEY: "oa-key" },
      clock
    });

    const ac = new AbortController();
    // Blocked even with public_ok when allowFreeTier is omitted/false.
    await assert.rejects(
      () => defaultPolicyTransport.completeTurn(createBaseRequest({ tier: "fast", privacy_tier: "public_ok" }), ac.signal),
      ConfigError
    );

    // Direct caller omitting privacy_tier on OpenRouter still gets zdr: true from defaultPrivacyTier.
    await defaultPolicyTransport.completeTurn(createBaseRequest({ tier: "medium" }), ac.signal);
    assert.deepEqual(seenBodies.at(-1)?.provider, { data_collection: "deny", zdr: true });

    const optInTransport = createHttpLlmTransport({
      config: {
        tierHourlyTokenLimits: { fast: 1000, medium: 2000, heavy: 5000 },
        globalHourlyTokenLimit: 10_000,
        privacyPolicy: { allowFreeTier: true, defaultPrivacyTier: "zdr_strict" },
        tiers: {
          fast: { provider: "openrouter", model: "qwen/qwen3-8b:free", secretRef: "OR_KEY" },
          medium: { provider: "openrouter", model: "anthropic/claude-sonnet-4", secretRef: "OR_KEY" },
          heavy: { provider: "openai", model: "gpt-4o", secretRef: "OA_KEY" }
        }
      },
      egressClient: mockEgress,
      env: { OR_KEY: "or-key", OA_KEY: "oa-key" },
      clock
    });

    // Still blocked unless privacy_tier is explicitly public_ok.
    await assert.rejects(
      () => optInTransport.completeTurn(createBaseRequest({ tier: "fast", privacy_tier: "standard" }), ac.signal),
      ConfigError
    );
    await assert.rejects(
      () => optInTransport.completeTurn(createBaseRequest({ tier: "fast" }), ac.signal),
      ConfigError
    );

    // Allowed when allowFreeTier=true, public_ok, fast tier, untainted.
    await optInTransport.completeTurn(
      createBaseRequest({ tier: "fast", privacy_tier: "public_ok", tainted_context: false }),
      ac.signal
    );
    assert.deepEqual(seenBodies.at(-1)?.provider, { data_collection: "deny" });
  });
});
