import { z } from "zod/v4";
import {
  ConfigError,
  NarinError,
  RateLimitError,
  SecurityError,
  SystemClock,
  ValidationError,
  isNarinError,
  type Clock,
  type LlmCompletionRequest,
  type LlmCompletionResult,
  type LlmTransportError,
  type LlmTransportErrorKind,
  type LlmTransportPort,
  type Logger,
  type NarinConfig,
  type SafeEgressClient,
  type SsrfEgressPolicy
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

const PRE_CONNECT_ERRNO_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ERR_INVALID_URL"
]);

function isPreConnectFailure(err: unknown, signal: AbortSignal): boolean {
  if (err instanceof SecurityError) {
    if (err.details?.["pre_first_byte"] === false) {
      return false;
    }
    if (err.code === "EGRESS_TIMEOUT" || err.code === "EGRESS_STREAM_ABORTED") {
      return false;
    }
    return true;
  }
  if (isAbortFailure(err, signal)) {
    return true;
  }
  if (err instanceof ConfigError) {
    return true;
  }
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && PRE_CONNECT_ERRNO_CODES.has(code)) {
      return true;
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && PRE_CONNECT_ERRNO_CODES.has(causeCode)) {
        return true;
      }
    }
  }
  return false;
}

export function stripOuterJsonFence(text: string): string {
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
            : isPreConnectFailure(err, effectiveSignal);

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

export type HttpLlmTransportOptions = {
  readonly config: NarinConfig["llm"];
  readonly egressClient: SafeEgressClient;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
};

const DEFAULT_HTTP_LLM_TIMEOUT_MS = 60_000;
const MAX_HTTP_LLM_BODY_BYTES = 1_048_576;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

const OpenAiChatResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z
            .array(
              z.object({
                id: z.string().optional(),
                type: z.string().optional(),
                function: z.object({
                  name: z.string().min(1),
                  arguments: z.string().default("{}")
                })
              })
            )
            .optional()
        }),
        finish_reason: z.string().nullable().optional()
      })
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().optional(),
      completion_tokens: z.number().int().nonnegative().optional()
    })
    .optional()
});

const AnthropicResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  content: z
    .array(
      z.object({
        type: z.string(),
        text: z.string().optional(),
        id: z.string().optional(),
        name: z.string().optional(),
        input: z.unknown().optional()
      })
    )
    .default([]),
  stop_reason: z.string().nullable().optional(),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional()
    })
    .optional()
});

const GeminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                  functionCall: z
                    .object({
                      name: z.string().min(1),
                      args: z.unknown().optional()
                    })
                    .optional()
                })
              )
              .default([])
          })
          .optional(),
        finishReason: z.string().optional()
      })
    )
    .min(1),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().nonnegative().optional(),
      candidatesTokenCount: z.number().int().nonnegative().optional()
    })
    .optional()
});

function resolveDefaultProviderBaseUrl(provider: string): string | null {
  switch (provider) {
    case "openai":
      return "https://api.openai.com";
    case "openrouter":
      return "https://openrouter.ai/api";
    case "anthropic":
      return "https://api.anthropic.com";
    case "gemini":
      return "https://generativelanguage.googleapis.com";
    default:
      return null;
  }
}

function joinEndpointPath(baseUrlRaw: string, suffixPath: string): string {
  const url = new URL(baseUrlRaw);
  const cleanBase = url.pathname.replace(/\/+$/, "");
  const cleanSuffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`;
  if (cleanBase.endsWith("/v1") && cleanSuffix.startsWith("/v1/")) {
    url.pathname = `${cleanBase}${cleanSuffix.slice(3)}`;
  } else if (cleanBase.endsWith("/v1beta") && cleanSuffix.startsWith("/v1beta/")) {
    url.pathname = `${cleanBase}${cleanSuffix.slice(7)}`;
  } else {
    url.pathname = `${cleanBase}${cleanSuffix}`;
  }
  return url.toString();
}

function parseRetryAfterHeaderMs(headers: Record<string, string | string[] | undefined>): number | null {
  const raw = headers["retry-after"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) {
    return null;
  }
  const seconds = Number(val.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  return null;
}

function classifyHttpErrorKind(status: number, bodyText: string): LlmTransportErrorKind {
  if (status === 429) {
    if (/daily|quota|limit exceeded/i.test(bodyText)) {
      return "DAILY_QUOTA_EXHAUSTED";
    }
    return "TRANSIENT_RATE_LIMIT";
  }
  if (status === 402) {
    return "BILLING_EXHAUSTED";
  }
  if (status === 401 || status === 403) {
    return "AUTH_INVALID";
  }
  if (status === 503 || status === 529 || status >= 500) {
    return "PROVIDER_OVERLOADED";
  }
  return "SCHEMA_OR_CONTEXT_ERROR";
}

function safeParseJsonString(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Creates a production `LlmTransportPort` backed by SSRF-hardened `SafeEgressClient`
 * (zero vendor SDKs) using `narin.yaml` `llm.tiers` bindings.
 */
export function createHttpLlmTransport(options: HttpLlmTransportOptions): LlmTransportPort {
  const clock = options.clock ?? new SystemClock();
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_LLM_TIMEOUT_MS;

  return {
    async completeTurn(request: LlmCompletionRequest, signal: AbortSignal): Promise<LlmCompletionResult> {
      const tierBinding = options.config.tiers[request.tier];
      const apiKey = env[tierBinding.secretRef]?.trim();
      if (!apiKey) {
        throw new ConfigError(
          `Missing API key env var "${tierBinding.secretRef}" for LLM tier "${request.tier}"`,
          {
            code: "LLM_API_KEY_MISSING",
            details: { tier: request.tier, secretRef: tierBinding.secretRef, pre_first_byte: true }
          }
        );
      }

      const effectivePrivacyTier =
        request.privacy_tier ?? options.config.privacyPolicy?.defaultPrivacyTier ?? "zdr_strict";
      const allowFreeTier = options.config.privacyPolicy?.allowFreeTier === true;
      const model = request.model_hint ?? tierBinding.model;
      const isFreeModel = model.trim().toLowerCase().endsWith(":free");
      const freeForbidden =
        !allowFreeTier ||
        request.tainted_context === true ||
        effectivePrivacyTier !== "public_ok" ||
        request.tier !== "fast" ||
        (request.model_hint !== undefined && !tierBinding.model.trim().toLowerCase().endsWith(":free"));
      if (isFreeModel && freeForbidden) {
        throw new ConfigError(
          `Free-tier model "${model}" is blocked for tier "${request.tier}" or non-public_ok / allowFreeTier=false policy`,
          { code: "LLM_FREE_TIER_BLOCKED", details: { tier: request.tier, model, pre_first_byte: true } }
        );
      }
      const baseUrl = tierBinding.baseUrl ?? resolveDefaultProviderBaseUrl(tierBinding.provider);
      if (!baseUrl) {
        throw new ConfigError(
          `LLM tier "${request.tier}" provider "${tierBinding.provider}" requires baseUrl`,
          {
            code: "LLM_BASE_URL_MISSING",
            details: { tier: request.tier, provider: tierBinding.provider, pre_first_byte: true }
          }
        );
      }

      const parsedBase = new URL(baseUrl);
      const normalizedHost = parsedBase.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      const isLoopback = LOOPBACK_HOSTS.has(parsedBase.hostname.toLowerCase()) || LOOPBACK_HOSTS.has(normalizedHost);
      const policy: SsrfEgressPolicy = isLoopback ? "loopback_allowlisted" : "public_https";
      const allowlistedHosts = isLoopback ? [normalizedHost] : undefined;

      const conversationMsgs =
        request.messages && request.messages.length > 0
          ? [
              ...request.messages.map((m) => ({
                role: (m.role === "tool" ? "user" : m.role) as "user" | "assistant",
                content: m.content
              })),
              ...(request.user_prompt.trim().length > 0
                ? [{ role: "user" as const, content: request.user_prompt }]
                : [])
            ]
          : [{ role: "user" as const, content: request.user_prompt }];

      let targetUrl: string;
      let headers: Record<string, string>;
      let requestBody: Record<string, unknown>;

      if (tierBinding.provider === "anthropic") {
        targetUrl = joinEndpointPath(baseUrl, "/v1/messages");
        headers = {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01"
        };
        requestBody = {
          model,
          max_tokens: Math.max(1, request.max_tokens),
          system: request.system_prompt,
          messages: conversationMsgs,
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.inputSchema
                }))
              }
            : {})
        };
      } else if (tierBinding.provider === "gemini") {
        targetUrl = joinEndpointPath(baseUrl, `/v1beta/models/${encodeURIComponent(model)}:generateContent`);
        headers = {
          "content-type": "application/json",
          "x-goog-api-key": apiKey
        };
        requestBody = {
          systemInstruction: { parts: [{ text: request.system_prompt }] },
          contents: conversationMsgs.map((m) => ({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }]
          })),
          generationConfig: {
            maxOutputTokens: Math.max(1, request.max_tokens)
          },
          ...(request.tools.length > 0
            ? {
                tools: [
                  {
                    functionDeclarations: request.tools.map((t) => ({
                      name: t.name,
                      description: t.description,
                      parameters: t.inputSchema
                    }))
                  }
                ]
              }
            : {})
        };
      } else {
        // openai, openai_compat, openrouter
        targetUrl = joinEndpointPath(baseUrl, "/v1/chat/completions");
        headers = {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        };
        requestBody = {
          model,
          max_tokens: Math.max(1, request.max_tokens),
          messages: [
            { role: "system", content: request.system_prompt },
            ...conversationMsgs
          ],
          ...(tierBinding.provider === "openrouter"
            ? {
                provider: {
                  data_collection: "deny",
                  ...(effectivePrivacyTier === "zdr_strict" || request.tainted_context === true ? { zdr: true } : {})
                }
              }
            : {}),
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((t) => ({
                  type: "function",
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.inputSchema
                  }
                }))
              }
            : {})
        };
      }

      const startedMs = clock.nowMs();
      const response = await options.egressClient.fetchSafe({
        url: targetUrl,
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        policy,
        ...(allowlistedHosts ? { allowlistedHosts } : {}),
        maxRedirects: 0,
        maxBodyBytes: MAX_HTTP_LLM_BODY_BYTES,
        maxDecompressedBytes: MAX_HTTP_LLM_BODY_BYTES,
        timeoutMs,
        signal
      });
      const latencyMs = Math.max(0, clock.nowMs() - startedMs);
      const bodyText = response.bodyBuffer.toString("utf8");

      if (response.status < 200 || response.status >= 300) {
        const err: LlmTransportError = {
          kind: classifyHttpErrorKind(response.status, bodyText),
          provider_id: tierBinding.provider,
          http_status: response.status,
          retry_after_ms: parseRetryAfterHeaderMs(response.headers),
          reset_at_ms: null,
          pre_first_byte: true,
          message: `HTTP ${response.status} from ${tierBinding.provider}: ${bodyText.slice(0, 240)}`
        };
        throw err;
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(bodyText);
      } catch (err) {
        throw new ValidationError(
          `LLM provider "${tierBinding.provider}" returned invalid JSON`,
          { cause: err }
        );
      }

      if (tierBinding.provider === "anthropic") {
        const parsed = AnthropicResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          throw new ValidationError(`Invalid Anthropic response: ${parsed.error.message}`);
        }
        const textParts: string[] = [];
        const toolCalls: Array<{ readonly call_id?: string; readonly name: string; readonly arguments: unknown }> = [];
        for (const block of parsed.data.content) {
          if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
          } else if (block.type === "tool_use" && typeof block.name === "string" && block.name.length > 0) {
            toolCalls.push({
              ...(block.id ? { call_id: block.id } : {}),
              name: block.name,
              arguments: block.input ?? {}
            });
          }
        }
        const finishReason =
          parsed.data.stop_reason === "tool_use" || toolCalls.length > 0
            ? "tool_calls"
            : parsed.data.stop_reason === "max_tokens"
              ? "length"
              : "stop";
        return {
          raw_text: textParts.join("\n"),
          parsed_json: null,
          tool_calls: toolCalls,
          provider_id: tierBinding.provider,
          model_id: parsed.data.model ?? model,
          latency_ms: latencyMs,
          input_tokens: parsed.data.usage?.input_tokens ?? null,
          output_tokens: parsed.data.usage?.output_tokens ?? null,
          finish_reason: finishReason
        };
      }

      if (tierBinding.provider === "gemini") {
        const parsed = GeminiResponseSchema.safeParse(rawJson);
        if (!parsed.success) {
          throw new ValidationError(`Invalid Gemini response: ${parsed.error.message}`);
        }
        const candidate = parsed.data.candidates[0]!;
        const textParts: string[] = [];
        const toolCalls: Array<{ readonly name: string; readonly arguments: unknown }> = [];
        for (const part of candidate.content?.parts ?? []) {
          if (typeof part.text === "string") {
            textParts.push(part.text);
          }
          if (part.functionCall) {
            toolCalls.push({
              name: part.functionCall.name,
              arguments: part.functionCall.args ?? {}
            });
          }
        }
        const finishReason =
          toolCalls.length > 0
            ? "tool_calls"
            : candidate.finishReason === "MAX_TOKENS"
              ? "length"
              : "stop";
        return {
          raw_text: textParts.join("\n"),
          parsed_json: null,
          tool_calls: toolCalls,
          provider_id: tierBinding.provider,
          model_id: model,
          latency_ms: latencyMs,
          input_tokens: parsed.data.usageMetadata?.promptTokenCount ?? null,
          output_tokens: parsed.data.usageMetadata?.candidatesTokenCount ?? null,
          finish_reason: finishReason
        };
      }

      const parsed = OpenAiChatResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new ValidationError(`Invalid OpenAI-compatible response: ${parsed.error.message}`);
      }
      const choice = parsed.data.choices[0]!;
      const toolCalls = (choice.message.tool_calls ?? []).map((tc) => ({
        ...(tc.id ? { call_id: tc.id } : {}),
        name: tc.function.name,
        arguments: safeParseJsonString(tc.function.arguments)
      }));
      const finishReason =
        choice.finish_reason === "tool_calls" || toolCalls.length > 0
          ? "tool_calls"
          : choice.finish_reason === "length"
            ? "length"
            : "stop";
      return {
        raw_text: choice.message.content ?? "",
        parsed_json: null,
        tool_calls: toolCalls,
        provider_id: tierBinding.provider,
        model_id: parsed.data.model ?? model,
        latency_ms: latencyMs,
        input_tokens: parsed.data.usage?.prompt_tokens ?? null,
        output_tokens: parsed.data.usage?.completion_tokens ?? null,
        finish_reason: finishReason
      };
    }
  };
}
