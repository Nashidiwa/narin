import { z } from "zod/v4";
import {
  NarinError,
  RateLimitError,
  SystemClock,
  ValidationError,
  isNarinError,
  type Clock,
  type LlmCompletionRequest,
  type LlmTransportError,
  type LlmTransportPort,
  type Logger
} from "../../shared/index.ts";
import type { BudgetBreaker } from "../02-guardrails-and-recovery/index.ts";

const THINK_BLOCK_RE = /<think(?:\s[^>]*)?>[\s\S]*?<\/think>/gi;
const MARKDOWN_JSON_FENCE_RE = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i;

const LlmTransportErrorSchema = z.object({
  kind: z.enum([
    "TRANSIENT_RATE_LIMIT",
    "PROVIDER_OVERLOADED",
    "DAILY_QUOTA_EXHAUSTED",
    "BILLING_EXHAUSTED",
    "AUTH_INVALID",
    "SCHEMA_OR_CONTEXT_ERROR",
    "NETWORK_TRANSIENT"
  ]),
  provider_id: z.string().min(1),
  endpoint_id: z.string().min(1).optional(),
  http_status: z.int().nullable(),
  retry_after_ms: z.number().nonnegative().nullable(),
  reset_at_ms: z.number().nonnegative().nullable(),
  pre_first_byte: z.boolean(),
  message: z.string()
});

export const LlmToolCallSchema = z
  .object({
    call_id: z.string().optional().describe("Provider or synthesized tool call identifier"),
    name: z.string().min(1).describe("Tool name invoked by the model"),
    arguments: z.unknown().describe("Raw tool call arguments payload"),
    provider_meta: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Opaque provider metadata preserved for multi-turn round-trips")
  })
  .meta({ id: "LlmToolCall", title: "LLM Tool Call" });

export type LlmToolCall = z.infer<typeof LlmToolCallSchema>;

export const LlmTurnResultSchema = z
  .object({
    raw_text: z.string().describe("Raw text output returned by the LLM transport"),
    parsed_json: z.unknown().describe("Optional pre-parsed structured JSON payload from transport"),
    tool_calls: z.array(LlmToolCallSchema).describe("Tool invocations emitted by the model"),
    provider_meta: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Top-level opaque provider metadata"),
    provider_id: z.string().min(1).optional().describe("Resolved provider identifier"),
    model_id: z.string().min(1).optional().describe("Resolved model identifier"),
    endpoint_id: z.string().min(1).optional().describe("Resolved endpoint identifier"),
    account_id: z.string().min(1).optional().describe("Resolved account identifier"),
    latency_ms: z.number().nonnegative().optional().describe("Transport round-trip latency in milliseconds"),
    cost_microusd: z.number().nonnegative().optional().describe("Estimated or reported cost in micro-USD"),
    input_tokens: z.int().nonnegative().nullable().describe("Reported input token count or null when unavailable"),
    output_tokens: z.int().nonnegative().nullable().describe("Reported output token count or null when unavailable"),
    finish_reason: z.enum(["stop", "tool_calls", "length", "aborted"]).describe("Turn termination reason")
  })
  .meta({ id: "LlmTurnResult", title: "LLM Turn Completion Result" });

export type LlmTurnResult = z.infer<typeof LlmTurnResultSchema>;

export type NormalizedLlmToolCall = {
  readonly call_id: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly provider_meta?: Record<string, unknown>;
};

export type LlmClientOptions = {
  readonly transport: LlmTransportPort;
  readonly budgetBreaker: BudgetBreaker;
  readonly clock?: Clock;
  readonly logger?: Logger;
};

export type LlmClientCallInput = {
  readonly request: LlmCompletionRequest;
  readonly estimatedPromptTokens?: number;
  readonly nowMs?: number;
  readonly signal?: AbortSignal;
};

export type LlmClientCallOutput = {
  readonly reservationId: string;
  readonly hourEpoch: number;
  readonly reservedTokens: number;
  readonly chargedTokens: number;
  readonly raw_text: string;
  readonly parsed_json: unknown;
  readonly tool_calls: readonly NormalizedLlmToolCall[];
  readonly provider_meta?: Record<string, unknown>;
  readonly provider_id?: string;
  readonly model_id?: string;
  readonly endpoint_id?: string;
  readonly account_id?: string;
  readonly latency_ms?: number;
  readonly cost_microusd?: number;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly finish_reason: "stop" | "tool_calls" | "length" | "aborted";
};

export interface LlmClient {
  completeTurn(input: LlmClientCallInput, signal?: AbortSignal): Promise<LlmClientCallOutput>;
}

/**
 * Removes closed `<think>...</think>` blocks prior to structured JSON extraction
 * while leaving `<untrusted_external_content>` and all other text untouched.
 */
export function stripThinkingTags(rawText: string): string {
  return rawText.replace(THINK_BLOCK_RE, "").trim();
}

function estimatePromptTokens(request: LlmCompletionRequest): number {
  let chars = request.system_prompt.length + request.user_prompt.length;
  if (request.messages) {
    for (const msg of request.messages) {
      chars += msg.content.length + (msg.tool_call_id?.length ?? 0);
    }
  }
  for (const tool of request.tools) {
    chars += tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length;
  }
  return Math.ceil(chars / 4);
}

function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal {
  if (a && b) {
    return AbortSignal.any([a, b]);
  }
  if (a) {
    return a;
  }
  if (b) {
    return b;
  }
  return new AbortController().signal;
}

function extractUsageTokenCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return null;
}

function extractRawUsageCounts(rawResult: unknown): {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
} {
  if (rawResult === null || typeof rawResult !== "object") {
    return { inputTokens: null, outputTokens: null };
  }
  const record = rawResult as Record<string, unknown>;
  return {
    inputTokens: extractUsageTokenCount(record.input_tokens),
    outputTokens: extractUsageTokenCount(record.output_tokens)
  };
}

function extractLlmTransportError(err: unknown): LlmTransportError | null {
  if (err === null || typeof err !== "object") {
    return null;
  }
  const candidate = err instanceof Error
    ? { ...err, message: err.message }
    : err;
  const parsed = LlmTransportErrorSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function isAbortFailure(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {
    return true;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return true;
  }
  return isNarinError(err) && err.code === "LLM_ABORTED_PRE_RESPONSE";
}

function toTypedTransportNarinError(
  err: unknown,
  transportErr: LlmTransportError | null,
  isPreResponseAbort: boolean,
  reservationId: string
): NarinError {
  if (isNarinError(err)) {
    return err;
  }
  if (transportErr !== null) {
    const details: Record<string, unknown> = {
      ...transportErr,
      reservationId
    };
    if (transportErr.kind === "TRANSIENT_RATE_LIMIT") {
      return new RateLimitError(transportErr.message, {
        code: transportErr.kind,
        cause: err,
        details
      });
    }
    return new NarinError(transportErr.message, {
      code: transportErr.kind,
      cause: err,
      details
    });
  }
  if (isPreResponseAbort) {
    const message = err instanceof Error ? err.message : "LLM request aborted prior to response";
    return new NarinError(message, {
      code: "LLM_ABORTED_PRE_RESPONSE",
      cause: err,
      details: {
        pre_first_byte: true,
        aborted: true,
        reservationId
      }
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new NarinError(message, {
    code: "LLM_TRANSPORT_ERROR",
    cause: err,
    details: {
      pre_first_byte: false,
      reservationId
    }
  });
}

function stripOuterJsonFence(text: string): string {
  const match = MARKDOWN_JSON_FENCE_RE.exec(text);
  if (!match) {
    return text;
  }
  return (match[1] ?? "").trim();
}

function parseStructuredResponse(
  rawText: string,
  preParsedJson: unknown,
  schema: z.ZodType
): unknown {
  let candidate: unknown = preParsedJson;
  if (candidate === undefined || candidate === null) {
    const withoutThink = stripThinkingTags(rawText);
    const jsonText = stripOuterJsonFence(withoutThink);
    if (jsonText.length === 0) {
      throw new ValidationError("LLM structured output is empty after stripping thinking tags");
    }
    try {
      candidate = JSON.parse(jsonText);
    } catch (err) {
      throw new ValidationError(
        `LLM structured output is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
  }

  const validated = schema.safeParse(candidate);
  if (!validated.success) {
    const summary = validated.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(`LLM structured output failed schema validation: ${summary}`, {
      details: { issues: validated.error.issues }
    });
  }
  return validated.data;
}

/**
 * Creates an abort-safe LLM gateway client wrapping `LlmTransportPort` with
 * pre-call `BudgetBreaker` reservations, abort reconciliation, and Zod v4 validation.
 */
export function createLlmClient(options: LlmClientOptions): LlmClient {
  const clock = options.clock ?? new SystemClock();

  return {
    async completeTurn(input: LlmClientCallInput, signalArg?: AbortSignal): Promise<LlmClientCallOutput> {
      const { request } = input;
      if (!Number.isInteger(request.max_tokens) || request.max_tokens < 0) {
        throw new ValidationError(`Invalid request.max_tokens: ${String(request.max_tokens)}`);
      }
      const estimatedPromptTokens = input.estimatedPromptTokens ?? estimatePromptTokens(request);
      if (!Number.isInteger(estimatedPromptTokens) || estimatedPromptTokens < 0) {
        throw new ValidationError(`Invalid estimatedPromptTokens: ${String(estimatedPromptTokens)}`);
      }

      const effectiveSignal = combineAbortSignals(input.signal, signalArg);
      const reserveNowMs = input.nowMs ?? clock.nowMs();
      const reservation = options.budgetBreaker.reserveTokens({
        tier: request.tier,
        estimatedPromptTokens,
        maxTokens: request.max_tokens,
        nowMs: reserveNowMs
      });

      let rawResult: unknown;
      try {
        if (effectiveSignal.aborted) {
          throw new NarinError("LLM request aborted prior to dispatch", {
            code: "LLM_ABORTED_PRE_RESPONSE",
            details: {
              pre_first_byte: true,
              aborted: true,
              reservationId: reservation.reservationId
            }
          });
        }
        rawResult = await options.transport.completeTurn(request, effectiveSignal);
      } catch (err) {
        const transportErr = extractLlmTransportError(err);
        const explicitPreFirstByte =
          transportErr !== null
            ? transportErr.pre_first_byte
            : isNarinError(err) && typeof err.details?.pre_first_byte === "boolean"
              ? err.details.pre_first_byte
              : null;

        const isPreResponseAbort =
          explicitPreFirstByte !== null
            ? explicitPreFirstByte
            : isAbortFailure(err, effectiveSignal);

        options.budgetBreaker.reconcileTokens({
          reservationId: reservation.reservationId,
          tier: reservation.tier,
          hourEpoch: reservation.hourEpoch,
          reservedTokens: reservation.reservedTokens,
          actualInputTokens: null,
          actualOutputTokens: null,
          outcome: isPreResponseAbort ? "aborted_pre_response" : "completed",
          nowMs: clock.nowMs()
        });

        options.logger?.warn("LLM transport call failed", {
          reservationId: reservation.reservationId,
          tier: request.tier,
          preFirstByte: isPreResponseAbort
        });

        throw toTypedTransportNarinError(err, transportErr, isPreResponseAbort, reservation.reservationId);
      }

      // Reconcile budget before schema validation so malformed LLM payloads still consume turn budget.
      const rawUsage = extractRawUsageCounts(rawResult);
      const reconcileResult = options.budgetBreaker.reconcileTokens({
        reservationId: reservation.reservationId,
        tier: reservation.tier,
        hourEpoch: reservation.hourEpoch,
        reservedTokens: reservation.reservedTokens,
        actualInputTokens: rawUsage.inputTokens,
        actualOutputTokens: rawUsage.outputTokens,
        outcome: "completed",
        nowMs: clock.nowMs()
      });

      const parsedTurn = LlmTurnResultSchema.safeParse(rawResult);
      if (!parsedTurn.success) {
        const summary = parsedTurn.error.issues
          .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
          .join("; ");
        throw new ValidationError(`Invalid LLM transport response shape: ${summary}`, {
          details: { issues: parsedTurn.error.issues, reservationId: reservation.reservationId }
        });
      }

      const turn = parsedTurn.data;
      const resolvedParsedJson =
        request.response_schema !== undefined
          ? parseStructuredResponse(turn.raw_text, turn.parsed_json, request.response_schema)
          : turn.parsed_json;

      const callIdPrefix =
        request.idempotency_key !== undefined && request.idempotency_key.length > 0
          ? request.idempotency_key
          : reservation.reservationId;

      const normalizedToolCalls: NormalizedLlmToolCall[] = turn.tool_calls.map((tc, index) => {
        const callId =
          tc.call_id !== undefined && tc.call_id.length > 0
            ? tc.call_id
            : `${callIdPrefix}:call:${index}`;
        return {
          call_id: callId,
          name: tc.name,
          arguments: tc.arguments,
          ...(tc.provider_meta !== undefined ? { provider_meta: tc.provider_meta } : {})
        };
      });

      return {
        reservationId: reservation.reservationId,
        hourEpoch: reservation.hourEpoch,
        reservedTokens: reservation.reservedTokens,
        chargedTokens: reconcileResult.chargedTokens,
        raw_text: turn.raw_text,
        parsed_json: resolvedParsedJson,
        tool_calls: normalizedToolCalls,
        ...(turn.provider_meta !== undefined ? { provider_meta: turn.provider_meta } : {}),
        ...(turn.provider_id !== undefined ? { provider_id: turn.provider_id } : {}),
        ...(turn.model_id !== undefined ? { model_id: turn.model_id } : {}),
        ...(turn.endpoint_id !== undefined ? { endpoint_id: turn.endpoint_id } : {}),
        ...(turn.account_id !== undefined ? { account_id: turn.account_id } : {}),
        ...(turn.latency_ms !== undefined ? { latency_ms: turn.latency_ms } : {}),
        ...(turn.cost_microusd !== undefined ? { cost_microusd: turn.cost_microusd } : {}),
        input_tokens: turn.input_tokens,
        output_tokens: turn.output_tokens,
        finish_reason: turn.finish_reason
      };
    }
  };
}
