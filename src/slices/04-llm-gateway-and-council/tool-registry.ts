import { z } from "zod/v4";
import {
  NarinError,
  SecurityError,
  ValidationError,
  type AgentTier,
  type DbSession,
  type LlmPrivacyTier,
  type Logger,
  type SourceChannel,
  type ToolExecutionContext,
  type ToolPackPort,
  type UserIntentProvenance,
  type WriteTx
} from "../../shared/index.ts";
import { FAST_LIAISON_ALLOWED_TOOLS } from "../03-governance-and-memory/index.ts";

const FAST_ALLOWED_TOOL_SET = new Set<string>(FAST_LIAISON_ALLOWED_TOOLS);
const OPEN_UNTRUSTED_TAG_RE = /<\s*untrusted_external_content/gi;
const CLOSE_UNTRUSTED_TAG_RE = /<\s*\/\s*untrusted_external_content/gi;

export type TurnSecurityContext = {
  readonly taskId: string;
  readonly tier: AgentTier;
  readonly sourceChannel: SourceChannel;
  readonly isScheduledCron: boolean;
  tainted_context: boolean;
  readonly userIntentProvenance: UserIntentProvenance | null;
};

export type RuntimeToolDescriptor = {
  readonly name: string;
  readonly mutating: boolean;
  readonly allowedWhenTainted: boolean;
};

export type BuiltinToolDescriptor<
  TIn extends z.ZodType = z.ZodType,
  TOut extends z.ZodType = z.ZodType
> = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: TIn;
  readonly outputSchema?: TOut;
  readonly mutating: boolean;
  readonly allowedWhenTainted: boolean;
  execute(ctx: ToolExecutionContext, input: z.infer<TIn>, signal: AbortSignal): Promise<z.infer<TOut>>;
};

export type CompiledLlmTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
};

export type ToolRegistryOptions = {
  readonly builtins?: readonly BuiltinToolDescriptor[];
  readonly packs?: readonly ToolPackPort[];
  readonly logger?: Logger;
};

export interface ToolRegistry {
  registerBuiltin<TIn extends z.ZodType, TOut extends z.ZodType = z.ZodType>(
    tool: BuiltinToolDescriptor<TIn, TOut>
  ): void;
  registerPack(pack: ToolPackPort): void;
  getTool(name: string): RuntimeToolDescriptor | undefined;
  listDescriptors(): readonly RuntimeToolDescriptor[];
  compileToolsForLlm(
    tier: AgentTier,
    allowedToolNames: readonly string[],
    turnState: TurnSecurityContext
  ): readonly CompiledLlmTool[];
  executeTool(
    name: string,
    rawInput: unknown,
    ctx: ToolExecutionContext,
    turnState: TurnSecurityContext,
    signal: AbortSignal
  ): Promise<unknown>;
  dispose(): Promise<void>;
}

type RegisteredToolEntry = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType | undefined;
  readonly mutating: boolean;
  readonly allowedWhenTainted: boolean;
  readonly source: "builtin" | "pack";
  readonly packId?: ToolPackPort["packId"];
  execute(ctx: ToolExecutionContext, input: unknown, signal: AbortSignal): Promise<unknown>;
};

function isWriteTx(target: DbSession | WriteTx): target is WriteTx {
  return "prepare" in target && typeof target.prepare === "function";
}

function withWrite<T>(target: DbSession | WriteTx, fn: (wtx: WriteTx) => T): T {
  if (isWriteTx(target)) {
    return fn(target);
  }
  return target.withWriteTx(fn);
}

export function isTaintedOutputPayload(value: unknown): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (rec["tainted"] === true) {
    return true;
  }
  if (
    typeof rec["canonical_path"] === "string" &&
    rec["canonical_path"].startsWith("/memory/external/")
  ) {
    return true;
  }
  if (Array.isArray(rec["results"])) {
    for (const item of rec["results"]) {
      if (
        item !== null &&
        typeof item === "object" &&
        (item as Record<string, unknown>)["tainted"] === true
      ) {
        return true;
      }
    }
  }
  return false;
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

/**
 * Monotonically latches `tainted_context = true` on the in-memory turn context and
 * persists `tasks.tainted_context = 1` inside `BEGIN IMMEDIATE`.
 */
export function latchTaintedContext(
  session: DbSession | WriteTx,
  turnState: TurnSecurityContext,
  source: string,
  nowMs: number
): void {
  if (!Number.isInteger(nowMs) || nowMs < 0) {
    throw new ValidationError(`Invalid nowMs timestamp for taint latch: ${String(nowMs)}`);
  }
  if (source.length === 0) {
    return;
  }

  turnState.tainted_context = true;
  withWrite(session, (wtx) => {
    wtx
      .prepare(
        "UPDATE tasks SET tainted_context = 1, updated_at = ? WHERE task_id = ? AND tainted_context = 0"
      )
      .run(nowMs, turnState.taskId);
  });
}

/**
 * Escapes any embedded `<untrusted_external_content>` delimiters and wraps external
 * payloads in a neutral XML envelope so prompt injection cannot close the boundary.
 */
export function wrapUntrustedExternalContent(source: string, rawContent: string): string {
  const safeSource = source
    .replaceAll("\"", "'")
    .replaceAll("<", "")
    .replaceAll(">", "")
    .replaceAll("\r", "")
    .replaceAll("\n", "");
  const escapedBody = rawContent
    .replace(OPEN_UNTRUSTED_TAG_RE, "&lt;untrusted_external_content")
    .replace(CLOSE_UNTRUSTED_TAG_RE, "&lt;/untrusted_external_content");
  return `<untrusted_external_content source="${safeSource}" tainted="true">\n${escapedBody}\n</untrusted_external_content>`;
}

/**
 * Computes outbound LLM privacy fields (`tainted_context`, `privacy_tier`),
 * forcing `"zdr_strict"` whenever the turn is tainted or sourced from MCP.
 */
export function buildTurnLlmPrivacyFields(
  turnState: TurnSecurityContext,
  configuredPrivacyTier?: LlmPrivacyTier
): { readonly tainted_context: boolean; readonly privacy_tier: LlmPrivacyTier } {
  const privacy_tier: LlmPrivacyTier =
    turnState.tainted_context || turnState.sourceChannel === "mcp"
      ? "zdr_strict"
      : (configuredPrivacyTier ?? "zdr_strict");
  return {
    tainted_context: turnState.tainted_context,
    privacy_tier
  };
}

/**
 * Filters candidate tool descriptors by tier capability lock (`fast`) and `tainted_context` policy.
 */
export function compileAuthorizedToolNames(
  tier: AgentTier,
  registeredTools: readonly RuntimeToolDescriptor[],
  turnState: TurnSecurityContext
): string[] {
  if (tier === "fast") {
    return registeredTools
      .filter(
        (tool) =>
          FAST_ALLOWED_TOOL_SET.has(tool.name) &&
          !tool.mutating &&
          (turnState.tainted_context === false || tool.allowedWhenTainted)
      )
      .map((tool) => tool.name);
  }
  return registeredTools
    .filter((tool) => turnState.tainted_context === false || !tool.mutating || tool.allowedWhenTainted)
    .map((tool) => tool.name);
}

/**
 * Enforces runtime `fast` tier capability locks and `tainted_context` mutating-tool blocks.
 */
export function assertToolExecutionAllowed(
  turnState: TurnSecurityContext,
  descriptor: RuntimeToolDescriptor
): void {
  if (turnState.tier === "fast") {
    if (!FAST_ALLOWED_TOOL_SET.has(descriptor.name) || descriptor.mutating) {
      throw new SecurityError(
        `SecurityError: tool "${descriptor.name}" is excluded from fast Liaison turns`,
        {
          code: "FAST_TIER_TOOL_LOCKED",
          details: { toolName: descriptor.name, tier: turnState.tier }
        }
      );
    }
  }
  if (
    turnState.tainted_context !== false &&
    !descriptor.allowedWhenTainted &&
    (descriptor.mutating || turnState.tier === "fast")
  ) {
    throw new SecurityError(
      `SecurityError: TAINTED_CONTEXT_BLOCKED for tool "${descriptor.name}"`,
      {
        code: "TAINTED_CONTEXT_BLOCKED",
        details: { toolName: descriptor.name, taintedContext: true, tier: turnState.tier }
      }
    );
  }
}

function toJsonSchemaRecord(schema: z.ZodType, toolName: string): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema);
  if (jsonSchema === null || typeof jsonSchema !== "object" || Array.isArray(jsonSchema)) {
    throw new ValidationError(`z.toJSONSchema() did not produce an object for tool "${toolName}"`);
  }
  return jsonSchema as Record<string, unknown>;
}

/**
 * Creates a capability-aware ToolRegistry that compiles Zod v4 JSON schemas for LLM turns
 * and enforces fast-tier capability locks and tainted-context blocks at compile and execution time.
 */
export function createToolRegistry(options: ToolRegistryOptions = {}): ToolRegistry {
  const tools = new Map<string, RegisteredToolEntry>();
  const registeredPacks: ToolPackPort[] = [];

  const registerEntry = (entry: RegisteredToolEntry): void => {
    if (entry.name.trim().length === 0) {
      throw new ValidationError("Tool name must be non-empty");
    }
    if (entry.description.trim().length === 0) {
      throw new ValidationError(`Tool "${entry.name}" description must be non-empty`);
    }
    if (tools.has(entry.name)) {
      throw new ValidationError(`Duplicate tool registration for "${entry.name}"`);
    }
    tools.set(entry.name, entry);
  };

  const registry: ToolRegistry = {
    registerBuiltin<TIn extends z.ZodType, TOut extends z.ZodType = z.ZodType>(
      tool: BuiltinToolDescriptor<TIn, TOut>
    ): void {
      registerEntry({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        mutating: tool.mutating,
        allowedWhenTainted: tool.allowedWhenTainted,
        source: "builtin",
        execute: (ctx, input, signal) => tool.execute(ctx, input as z.infer<TIn>, signal)
      });
    },

    registerPack(pack: ToolPackPort): void {
      registeredPacks.push(pack);
      for (const packTool of pack.tools()) {
        registerEntry({
          name: packTool.name,
          description: packTool.description,
          inputSchema: packTool.inputSchema,
          outputSchema: packTool.outputSchema,
          mutating: packTool.mutating,
          allowedWhenTainted: packTool.allowedWhenTainted,
          source: "pack",
          packId: pack.packId,
          execute: (ctx, input, signal) => packTool.execute(ctx, input, signal)
        });
      }
    },

    getTool(name: string): RuntimeToolDescriptor | undefined {
      const entry = tools.get(name);
      if (!entry) {
        return undefined;
      }
      return {
        name: entry.name,
        mutating: entry.mutating,
        allowedWhenTainted: entry.allowedWhenTainted
      };
    },

    listDescriptors(): readonly RuntimeToolDescriptor[] {
      return Array.from(tools.values(), (entry) => ({
        name: entry.name,
        mutating: entry.mutating,
        allowedWhenTainted: entry.allowedWhenTainted
      }));
    },

    compileToolsForLlm(
      tier: AgentTier,
      allowedToolNames: readonly string[],
      turnState: TurnSecurityContext
    ): readonly CompiledLlmTool[] {
      const candidateEntries: RegisteredToolEntry[] = [];
      const seenNames = new Set<string>();
      for (const name of allowedToolNames) {
        if (seenNames.has(name)) {
          continue;
        }
        seenNames.add(name);
        const entry = tools.get(name);
        if (!entry) {
          continue;
        }
        // ToolPackPort tools are strictly excluded from fast Liaison turns regardless of name.
        if (tier === "fast" && entry.source === "pack") {
          continue;
        }
        candidateEntries.push(entry);
      }

      const authorizedNames = new Set(
        compileAuthorizedToolNames(
          tier,
          candidateEntries.map((entry) => ({
            name: entry.name,
            mutating: entry.mutating,
            allowedWhenTainted: entry.allowedWhenTainted
          })),
          turnState
        )
      );

      const compiled: CompiledLlmTool[] = [];
      for (const entry of candidateEntries) {
        if (!authorizedNames.has(entry.name)) {
          continue;
        }
        compiled.push({
          name: entry.name,
          description: entry.description,
          inputSchema: toJsonSchemaRecord(entry.inputSchema, entry.name)
        });
      }
      return compiled;
    },

    async executeTool(
      name: string,
      rawInput: unknown,
      ctx: ToolExecutionContext,
      turnState: TurnSecurityContext,
      signal: AbortSignal
    ): Promise<unknown> {
      const effectiveTurnState: TurnSecurityContext =
        ctx.taintedContext !== false && !turnState.tainted_context
          ? { ...turnState, tainted_context: true }
          : turnState;

      const entry = tools.get(name);
      if (!entry) {
        if (effectiveTurnState.tier === "fast" && !FAST_ALLOWED_TOOL_SET.has(name)) {
          assertToolExecutionAllowed(effectiveTurnState, {
            name,
            mutating: true,
            allowedWhenTainted: false
          });
        }
        throw new ValidationError(`Unknown tool "${name}"`, {
          code: "UNKNOWN_TOOL",
          details: { toolName: name }
        });
      }

      if (effectiveTurnState.tier === "fast" && entry.source === "pack") {
        throw new SecurityError(
          `SecurityError: ToolPackPort tool "${name}" is excluded from fast Liaison turns`,
          {
            code: "FAST_TIER_TOOL_LOCKED",
            details: { toolName: name, packId: entry.packId, tier: effectiveTurnState.tier }
          }
        );
      }

      assertToolExecutionAllowed(effectiveTurnState, {
        name: entry.name,
        mutating: entry.mutating,
        allowedWhenTainted: entry.allowedWhenTainted
      });

      if (signal.aborted) {
        throw new NarinError(`Tool execution aborted for "${name}"`, {
          code: "TOOL_ABORTED",
          details: { toolName: name }
        });
      }

      const parsedInput = entry.inputSchema.safeParse(rawInput);
      if (!parsedInput.success) {
        throw new ValidationError(
          `Invalid input for tool "${name}": ${formatZodIssues(parsedInput.error.issues)}`,
          {
            details: { toolName: name, issues: parsedInput.error.issues }
          }
        );
      }

      const rawOutput = await entry.execute(ctx, parsedInput.data, signal);

      if (entry.outputSchema !== undefined) {
        const parsedOutput = entry.outputSchema.safeParse(rawOutput);
        if (!parsedOutput.success) {
          throw new ValidationError(
            `Invalid output from tool "${name}": ${formatZodIssues(parsedOutput.error.issues)}`,
            {
              details: { toolName: name, issues: parsedOutput.error.issues }
            }
          );
        }
        if (isTaintedOutputPayload(parsedOutput.data)) {
          turnState.tainted_context = true;
        }
        return parsedOutput.data;
      }

      if (isTaintedOutputPayload(rawOutput)) {
        turnState.tainted_context = true;
      }
      return rawOutput;
    },

    async dispose(): Promise<void> {
      for (const pack of registeredPacks) {
        await pack.dispose?.();
      }
    }
  };

  for (const builtin of options.builtins ?? []) {
    registry.registerBuiltin(builtin);
  }
  for (const pack of options.packs ?? []) {
    registry.registerPack(pack);
  }

  return registry;
}
