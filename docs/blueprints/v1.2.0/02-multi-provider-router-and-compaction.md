# Blueprint v1.2.0 / 02 — Multi-Provider Normalizer, 7-Class Errors, Stage-0.5 & Compaction

> **Status:** `DRAFT / NON-BINDING (Deferred until v1.0.0 + v1.1.0 ship — see ./README.md §2 Errata Gate)`
> **Provenance:** Draft Sub-Phase 4 blueprint for `v1.2.0` Slice [`02`](../../roadmap/v1.2.0/02-multi-provider-router-and-compaction.md) (`RFC-0001`). Governed by [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md`](../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md`](../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md`](../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), and [`../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md).

---

## 1. Non-Mutating Schema Normalizer & `<think>` Isolation (`04/providers/schema-normalizer.ts`)

```ts
export type NormalizedCallIdInput = { readonly rawId?: string; readonly turn: number; readonly index: number };

export function ensureCallId(input: NormalizedCallIdInput): string {
  return input.rawId && input.rawId.trim().length > 0 ? input.rawId : `call_${input.turn}_${input.index}`;
}

export function stripThinkBlocksPriorToJson(rawText: string, stripThinkBlocks: boolean): string {
  const withoutThink = stripThinkBlocks
    ? rawText.replace(new RegExp("<think>[\\s\\S]*?</think>", "gi"), "").trim()
    : rawText.trim();
  const fenced = withoutThink.match(new RegExp("^```(?:json)?\\s*([\\s\\S]*?)```$", "i"));
  return fenced ? fenced[1]!.trim() : withoutThink;
}

// Gemini native generateContent subset compiler (never mutates source z.toJSONSchema() object)
export function compileGeminiSchema(schema: Record<string, unknown>, defs?: Record<string, unknown>, seen = new Set<string>()): Record<string, unknown> {
  const localDefs = defs ?? ((schema["$defs"] as Record<string, unknown> | undefined) ?? {});
  if (typeof schema["$ref"] === "string") {
    const refName = schema["$ref"].replace("#/$defs/", "");
    if (seen.has(refName)) throw new Error(`ValidationError: cyclic $ref "${refName}" rejected for Gemini schema`);
    const target = localDefs[refName] as Record<string, unknown> | undefined;
    if (!target) throw new Error(`ValidationError: missing $ref "${refName}"`);
    const nextSeen = new Set(seen);
    nextSeen.add(refName);
    return compileGeminiSchema(target, localDefs, nextSeen);
  }

  const out: Record<string, unknown> = {};
  const SKIP_KEYS = new Set(["$schema", "$id", "default", "additionalProperties", "propertyNames", "$defs"]);
  for (const [key, val] of Object.entries(schema)) {
    if (SKIP_KEYS.has(key)) continue;
    if (key === "const") {
      out["enum"] = [val];
      continue;
    }
    if (key === "type" && Array.isArray(val)) {
      const nonNull = val.filter((item) => item !== "null");
      out["type"] = nonNull[0] ?? "string";
      if (val.includes("null")) out["nullable"] = true;
      continue;
    }
    if (key === "properties" && val && typeof val === "object") {
      const propsOut: Record<string, unknown> = {};
      for (const [pKey, pVal] of Object.entries(val as Record<string, unknown>)) {
        propsOut[pKey] = compileGeminiSchema(pVal as Record<string, unknown>, localDefs, seen);
      }
      out["properties"] = propsOut;
      continue;
    }
    if (key === "items" && val && typeof val === "object") {
      out["items"] = compileGeminiSchema(val as Record<string, unknown>, localDefs, seen);
      continue;
    }
    out[key] = val;
  }
  return out;
}

// OpenAI strict:true compiler: preserves additionalProperties:false, strips string/numeric constraint keywords,
// and ensures all properties appear in required[] (optional fields made nullable) while local Zod remains authoritative.
export function compileOpenAiStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const STRIP = new Set(["format", "pattern", "minLength", "maxLength", "minimum", "maximum", "default"]);
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(schema)) {
    if (STRIP.has(key)) continue;
    if (key === "properties" && val && typeof val === "object") {
      const reqSet = new Set(Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []);
      const propsOut: Record<string, Record<string, unknown>> = {};
      const allKeys: string[] = [];
      for (const [pKey, pVal] of Object.entries(val as Record<string, unknown>)) {
        allKeys.push(pKey);
        const compiled = compileOpenAiStrictSchema(pVal as Record<string, unknown>);
        if (!reqSet.has(pKey) && typeof compiled["type"] === "string") {
          compiled["type"] = [compiled["type"], "null"];
        }
        propsOut[pKey] = compiled;
      }
      out["properties"] = propsOut;
      out["required"] = allKeys;
      out["additionalProperties"] = false;
      continue;
    }
    if (key === "items" && val && typeof val === "object") {
      out["items"] = compileOpenAiStrictSchema(val as Record<string, unknown>);
      continue;
    }
    out[key] = val;
  }
  return out;
}
```

---

## 2. 7-Class `TypedLlmError` Classifier & Deterministic Reset Windows

```ts
import type { LlmTransportError, LlmTransportErrorKind } from "../../shared/ports.ts";

export function classifyProviderHttpFailure(input: {
  readonly providerId: string;
  readonly endpointId: string;
  readonly status: number | null;
  readonly bodyCode: string;
  readonly retryAfterHeader: string | null;
  readonly preFirstByte: boolean;
  readonly nowMs: number;
}): LlmTransportError {
  const retryAfterMs = parseRetryAfterMs(input.retryAfterHeader);
  let kind: LlmTransportErrorKind = "NETWORK_TRANSIENT";
  let resetAtMs: number | null = null;

  if (input.status === 401 || input.status === 403) {
    kind = "AUTH_INVALID";
  } else if (
    input.status === 402 ||
    input.bodyCode === "insufficient_quota" ||
    input.bodyCode === "enforced_spend_limit_reached"
  ) {
    kind = "BILLING_EXHAUSTED";
  } else if (input.bodyCode === "openrouter_free_tier_daily") {
    kind = "DAILY_QUOTA_EXHAUSTED";
    resetAtMs = nextUtcMidnightMs(input.nowMs);
  } else if (input.status === 429) {
    kind = "TRANSIENT_RATE_LIMIT";
  } else if (input.status === 529 || input.status === 502 || input.status === 503 || input.bodyCode === "upstream_provider_shared_pool") {
    kind = "PROVIDER_OVERLOADED";
  } else if (input.status === 400 || input.bodyCode === "context_length_exceeded" || input.bodyCode === "INVALID_ARGUMENT") {
    kind = "SCHEMA_OR_CONTEXT_ERROR";
  }

  return {
    kind,
    provider_id: input.providerId,
    endpoint_id: input.endpointId,
    http_status: input.status,
    retry_after_ms: retryAfterMs,
    reset_at_ms: resetAtMs,
    pre_first_byte: input.preFirstByte,
    message: `${kind}:${input.bodyCode || String(input.status ?? "net")}`
  };
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : null;
}

function nextUtcMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}
```

---

## 3. Stage-0.5 3-Pass Route Planner, Pre-First-Byte Failover & Compaction

```ts
export type RouteCandidate = {
  readonly endpointId: string;
  readonly provider: "anthropic" | "openai" | "gemini" | "openai_compat" | "openrouter";
  readonly model: string;
  readonly isFreeTier: boolean;
  readonly supportsZdr: boolean;
  readonly supportsToolCalls: boolean;
  readonly supportsStructuredJson: boolean;
  readonly minContextWindow: number;
  readonly priority: number; // direct .env keys < OpenRouter overflow (FORK-11)
};

export function planOrderedRoutes(
  candidates: readonly RouteCandidate[],
  ctx: {
    readonly tier: "fast" | "medium" | "heavy";
    readonly role: "liaison" | "dispatcher" | "auditor" | "worker";
    readonly taintedContext: boolean;
    readonly sourceChannel: string;
    readonly projectPrivacyTier: "zdr_strict" | "standard" | "public_ok";
    readonly allowFreeTier: boolean; // FORK-10 default: false
    readonly requiresTools: boolean;
    readonly requiresStructuredJson: boolean;
    readonly estimatedPromptTokens: number;
    readonly maxTokens: number;
  }
): readonly RouteCandidate[] {
  // Pass 1: Fail-Closed Privacy & Taint Gate (FORK-10 / ADR-0027 / ADR-0029)
  const effectivePrivacy =
    ctx.taintedContext || ctx.sourceChannel === "mcp" ? "zdr_strict" : ctx.projectPrivacyTier;

  const pass1 = candidates.filter((c) => {
    if (c.isFreeTier) {
      if (!ctx.allowFreeTier || effectivePrivacy !== "public_ok") return false;
      if (ctx.role === "auditor" || ctx.tier !== "fast") return false;
    }
    if (effectivePrivacy === "zdr_strict" && !c.supportsZdr) return false;
    return true;
  });
  if (pass1.length === 0) {
    throw new Error(`PrivacyPolicyError: zero eligible routes for privacyTier=${effectivePrivacy}`);
  }

  // Pass 2: Capability & Role Lock Gate
  const pass2 = pass1.filter((c) => {
    if (ctx.requiresTools && !c.supportsToolCalls) return false;
    if (ctx.requiresStructuredJson && !c.supportsStructuredJson) return false;
    if (c.minContextWindow < ctx.estimatedPromptTokens + ctx.maxTokens) return false;
    return true;
  });

  // Pass 3: Deterministic Priority Ranking (Direct .env primary -> OpenRouter overflow per FORK-11)
  return [...pass2].sort((a, b) => a.priority - b.priority);
}

// Non-destructive prompt-window compaction preserving <untrusted_external_content> delimiters and Auditor fidelity
export function compactUntrustedPromptSection(input: {
  readonly wrappedXml: string;
  readonly evidencePath: string;
  readonly maxBodyChars: number;
  readonly isAuditorOrConflictTurn: boolean;
}): string {
  if (input.isAuditorOrConflictTurn || input.wrappedXml.length <= input.maxBodyChars) {
    return input.wrappedXml;
  }
  const openEnd = input.wrappedXml.indexOf(">");
  const closeStart = input.wrappedXml.lastIndexOf("</untrusted_external_content>");
  if (openEnd === -1 || closeStart <= openEnd) return input.wrappedXml;

  const openTag = input.wrappedXml.slice(0, openEnd + 1);
  const innerBody = input.wrappedXml.slice(openEnd + 1, closeStart);
  const closeTag = input.wrappedXml.slice(closeStart);
  const kept = innerBody.slice(0, Math.max(0, input.maxBodyChars - openTag.length - closeTag.length - 120));
  const omittedLines = Math.max(1, innerBody.slice(kept.length).split("\n").length);
  return `${openTag}${kept}\n[COMPACTED: omitted ${omittedLines} lines; full evidence at ${input.evidencePath}]\n${closeTag}`;
}
```

**Pre-First-Byte Failover Invariant:** `04/llm-client.ts` iterates `planOrderedRoutes(...)` **strictly while `firstSemanticByteEmitted === false` and `outboxEffectsCommittedInStep === false`**. For OpenRouter calls when `requiresTools || requiresStructuredJson || effectivePrivacy !== "public_ok"`, the outbound payload hard-sets `provider: { zdr: effectivePrivacy === "zdr_strict", data_collection: "deny", allow_fallbacks: false, require_parameters: true }` and omits `plugins`.
