import { z } from "zod/v4";
import {
  AgentTier,
  AgentTierSchema,
  ConflictError,
  EvidenceError,
  ExecutionKind,
  ExecutionKindSchema,
  ExecutionStatus,
  NarinError,
  OutboxEffectKind,
  PathTraversalError,
  SecurityError,
  SourceChannelSchema,
  StorageError,
  SystemClock,
  TaskKind,
  TaskStatus,
  ValidationError,
  generateUuidV7,
  isNarinError,
  type AgentTier as AgentTierType,
  type Clock,
  type DbSession,
  type ExecutionSlotLockPort,
  type LlmCompletionRequest,
  type LlmConversationMessage,
  type LlmPrivacyTier,
  type Logger,
  type ReadTx,
  type SourceChannel,
  type ToolExecutionContext,
  type UserIntentProvenance,
  type WorkerBridgePort,
  type WriteTx
} from "../../shared/index.ts";
import {
  createExecutionRepo,
  createTaskRepo,
  type EvidenceStore,
  type TaskRecord,
  type VerifiedEvidenceHeader
} from "../01-runtime-and-storage/index.ts";
import {
  LoopBreakerInternalReasonSchema,
  createExecutionSlotLock,
  createOutboxDispatcher,
  type LoopBreaker,
  type OutboxDispatcher
} from "../02-guardrails-and-recovery/index.ts";
import { AgentStatusSchema } from "../03-governance-and-memory/index.ts";
import {
  applyAuditorVerdict,
  createAuditorService,
  type AuditorAuditResult,
  type AuditorEvaluatorFn,
  type AuditorService
} from "./auditor.ts";
import {
  createCouncilArbiter,
  type CouncilArbiter,
  type CouncilDebateResult,
  type CouncilSpeakerRoundFn
} from "./council-debate.ts";
import {
  DEFAULT_MAX_LLM_TURNS_PER_TASK,
  EscalateTurnInputSchema,
  handleEscalateTurn,
  type TurnEscalationState
} from "./escalation.ts";
import type { LlmClient, LlmClientCallOutput } from "./llm-client.ts";
import {
  assertToolExecutionAllowed,
  buildTurnLlmPrivacyFields,
  isTaintedOutputPayload,
  latchTaintedContext,
  wrapUntrustedExternalContent,
  type BuiltinToolDescriptor,
  type TurnSecurityContext,
  type ToolRegistry
} from "./tool-registry.ts";

const DEFAULT_SYSTEM_PROMPT = "You are Narin, a deterministic autonomous engineering agent.";
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_REMOTE_TIMEOUT_MS = 300_000;
const DEFAULT_REMOTE_STREAM_IDLE_MS = 60_000;
const DEFAULT_USER_PROMPT = "Execute task.";

const LlmPrivacyTierSchema = z.enum(["zdr_strict", "standard", "public_ok"]);
const NonEmptyIdSchema = z.string().min(1).max(256);
const StringArraySchema = z.array(z.string());

export const ExternalTurnInputSchema = z
  .object({
    source: z
      .string()
      .min(1)
      .max(256)
      .describe("Origin identifier for external input (e.g., ops_logs, web_fetch, memory_external)"),
    content: z.string().describe("Raw external text content to escape and wrap"),
    tainted: z
      .boolean()
      .default(true)
      .describe("Whether this input latches tasks.tainted_context = 1")
  })
  .meta({ id: "ExternalTurnInput", title: "External Turn Input" });

export type ExternalTurnInput = z.input<typeof ExternalTurnInputSchema>;

export const MemoryHitInputSchema = z
  .object({
    path: z.string().min(1).max(512).describe("Memory document path"),
    content: z.string().describe("Memory document excerpt or body"),
    tainted: z.boolean().describe("Whether this memory document is marked tainted")
  })
  .meta({ id: "MemoryHitInput", title: "Memory Hit Input" });

export type MemoryHitInput = z.input<typeof MemoryHitInputSchema>;

export const RemoteAntigravityDispatchInputSchema = z
  .object({
    jobId: NonEmptyIdSchema.optional().describe("Optional explicit workstation job_id"),
    accountId: NonEmptyIdSchema.describe("Selected workstation account_id"),
    prompt: z.string().min(1).describe("Instruction prompt dispatched to workstation runner"),
    repoRef: z.string().min(1).describe("Repository path or git reference"),
    permissionsAllow: z.array(z.string()).default([]).describe("Workstation allowlisted permissions"),
    timeoutMs: z.number().int().positive().default(DEFAULT_REMOTE_TIMEOUT_MS),
    streamIdleTimeoutMs: z.number().int().positive().default(DEFAULT_REMOTE_STREAM_IDLE_MS),
    harnessId: z.string().min(1).optional(),
    modelHint: z.string().min(1).optional(),
    step: z.number().int().min(1).optional()
  })
  .meta({ id: "RemoteAntigravityDispatchInput", title: "Remote Antigravity Dispatch Input" });

export type RemoteAntigravityDispatchInput = z.input<typeof RemoteAntigravityDispatchInputSchema>;

export const AntigravityDispatchToolInputSchema = z
  .object({
    account_id: NonEmptyIdSchema.describe("Workstation account ID to run the remote job"),
    prompt: z.string().min(1).describe("Task instruction prompt for workstation execution"),
    repo_ref: z.string().min(1).describe("Repository reference or branch for worktree checkout"),
    permissions_allow: z.array(z.string()).default([]).describe("Explicit workstation permission allowlist"),
    timeout_ms: z.number().int().positive().default(DEFAULT_REMOTE_TIMEOUT_MS).describe("Remote execution timeout ms"),
    stream_idle_timeout_ms: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_REMOTE_STREAM_IDLE_MS)
      .describe("Remote stream idle timeout ms"),
    harness_id: z.string().min(1).optional().describe("Optional workstation CLI harness identifier"),
    model_hint: z.string().min(1).optional().describe("Optional workstation model hint"),
    job_id: NonEmptyIdSchema.optional().describe("Optional deterministic job_id")
  })
  .meta({ id: "AntigravityDispatchToolInput", title: "dispatch_antigravity Input" });

export type AntigravityDispatchToolInput = z.infer<typeof AntigravityDispatchToolInputSchema>;

export const AntigravityDispatchToolOutputSchema = z
  .object({
    remote_dispatched: z.literal(true),
    exec_id: NonEmptyIdSchema,
    outbox_id: NonEmptyIdSchema,
    idempotency_key: z.string().min(1),
    job_id: NonEmptyIdSchema,
    worker_id: NonEmptyIdSchema,
    delivered_at_ms: z.number().int().nonnegative()
  })
  .meta({ id: "AntigravityDispatchToolOutput", title: "dispatch_antigravity Output" });

export type AntigravityDispatchToolOutput = z.infer<typeof AntigravityDispatchToolOutputSchema>;

const ConversationMessageSchema = z.object({
  role: z.enum(["user", "assistant", "tool"]),
  content: z.string(),
  tool_call_id: z.string().optional(),
  provider_meta: z.record(z.string(), z.unknown()).optional()
});

const UserIntentProvenanceSchema = z.object({
  channel: z.enum(["cli", "discord", "http"]),
  senderId: z.string().min(1),
  receivedAtMs: z.number().int().nonnegative()
});

export const RunTurnInputSchema = z
  .object({
    taskId: NonEmptyIdSchema.describe("Target task identifier in SQLite tasks table"),
    execId: NonEmptyIdSchema.optional().describe("Optional explicit execution ID"),
    step: z.number().int().min(1).optional().describe("Optional execution step number"),
    agentId: NonEmptyIdSchema.optional().describe("Optional agent ID override"),
    accountId: NonEmptyIdSchema.nullable().optional().describe("Optional account ID associated with execution"),
    executionKind: ExecutionKindSchema.optional().describe("Execution kind (defaults to local_turn)"),
    tier: AgentTierSchema.optional().describe("Optional tier override"),
    systemPrompt: z.string().optional().describe("System prompt for the LLM turn"),
    userPrompt: z.string().optional().describe("User prompt for the LLM turn"),
    messages: z.array(ConversationMessageSchema).optional().describe("Optional multi-turn history"),
    allowedTools: z.array(z.string().min(1)).optional().describe("Allowed tool names override"),
    maxTokens: z.number().int().nonnegative().default(DEFAULT_MAX_TOKENS).describe("Max completion tokens"),
    estimatedPromptTokens: z.number().int().nonnegative().optional(),
    modelHint: z.string().min(1).optional(),
    endpointId: z.string().min(1).optional(),
    privacyTier: LlmPrivacyTierSchema.optional(),
    sourceChannel: SourceChannelSchema.optional(),
    isScheduledCron: z.boolean().optional(),
    userIntentProvenance: UserIntentProvenanceSchema.nullable().optional(),
    externalInputs: z.array(ExternalTurnInputSchema).optional(),
    opsLogs: z.array(z.string()).optional(),
    memoryHits: z.array(MemoryHitInputSchema).optional(),
    requiresEvidence: z.boolean().default(false),
    evidencePath: z.string().min(1).nullable().optional(),
    markCompleted: z.boolean().default(true),
    conflictDetected: z.boolean().optional(),
    conflictSummary: z.string().min(1).optional(),
    conflictTokenBudget: z.number().int().positive().optional(),
    remoteDispatch: RemoteAntigravityDispatchInputSchema.optional(),
    acquireExecutionSlot: z.enum(["local_script", "web_dom_parse"]).optional(),
    nowMs: z.number().int().nonnegative().optional()
  })
  .meta({ id: "RunTurnInput", title: "Run Turn Input" });

export type RunTurnInput = z.input<typeof RunTurnInputSchema> & {
  readonly responseSchema?: z.ZodType;
  readonly signal?: AbortSignal;
  readonly councilRunSpeakerRound?: CouncilSpeakerRoundFn;
  readonly auditorEvaluate?: AuditorEvaluatorFn;
};

export type ExecutedToolCallRecord = {
  readonly callId: string;
  readonly name: string;
  readonly status: "succeeded" | "blocked" | "failed";
  readonly output?: unknown;
  readonly errorCode?: string;
  readonly errorMessage?: string;
};

export type RemoteDispatchOutcome = {
  readonly execId: string;
  readonly outboxId: string;
  readonly idempotencyKey: string;
  readonly jobId: string;
  readonly workerId: string;
  readonly deliveredAtMs: number;
};

export type RunTurnResult = {
  readonly taskId: string;
  readonly execId: string | null;
  readonly idempotencyKey: string | null;
  readonly status: TaskStatus;
  readonly quarantined: boolean;
  readonly vetoed: boolean;
  readonly reason: string | null;
  readonly tier: AgentTierType;
  readonly taintedContext: boolean;
  readonly privacyTier: LlmPrivacyTier;
  readonly llmCalls: number;
  readonly llmResult: LlmClientCallOutput | null;
  readonly toolResults: readonly ExecutedToolCallRecord[];
  readonly escalated: boolean;
  readonly remoteDispatched: boolean;
  readonly remoteDispatch: RemoteDispatchOutcome | null;
  readonly councilResult: CouncilDebateResult | null;
  readonly auditorResult: AuditorAuditResult | null;
  readonly evidenceVerified: VerifiedEvidenceHeader | null;
};

export type TurnRunnerOptions = {
  readonly session: DbSession;
  readonly llmClient: LlmClient;
  readonly toolRegistry: ToolRegistry;
  readonly evidenceStore: EvidenceStore;
  readonly outboxDispatcher?: OutboxDispatcher;
  readonly loopBreaker?: LoopBreaker;
  readonly workerBridge?: WorkerBridgePort;
  readonly councilArbiter?: CouncilArbiter;
  readonly councilRunSpeakerRound?: CouncilSpeakerRoundFn;
  readonly auditorService?: AuditorService;
  readonly auditorEvaluate?: AuditorEvaluatorFn;
  readonly executionSlotLock?: ExecutionSlotLockPort;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly maxLlmTurnsPerTask?: number;
  readonly configuredPrivacyTier?: LlmPrivacyTier;
};

export interface TurnRunner {
  runTurn(input: RunTurnInput): Promise<RunTurnResult>;
}

const AgentRegistryTurnRowSchema = z.object({
  agent_id: NonEmptyIdSchema,
  status: AgentStatusSchema,
  default_tier: AgentTierSchema,
  allowed_tools_json: z.string()
});

const TaskStatusCheckRowSchema = z.object({
  status: z.string(),
  tainted_context: z.union([z.literal(0), z.literal(1)]),
  conflict_detected: z.union([z.literal(0), z.literal(1)])
});

function parseOrThrow<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const summary = result.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(`${label}: ${summary}`, {
      details: { issues: result.error.issues }
    });
  }
  return result.data;
}

function parseJsonObjectSafe(rawJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function extractUserPromptFromTask(task: TaskRecord): string {
  const payload = parseJsonObjectSafe(task.payload_json);
  if (payload && typeof payload["rawText"] === "string" && payload["rawText"].trim().length > 0) {
    return payload["rawText"];
  }
  return DEFAULT_USER_PROMPT;
}

function extractProvenanceFromTask(
  task: TaskRecord,
  channel: SourceChannel
): UserIntentProvenance | null {
  if (channel !== "cli" && channel !== "discord" && channel !== "http") {
    return null;
  }
  const payload = parseJsonObjectSafe(task.payload_json);
  const senderId =
    payload && typeof payload["senderId"] === "string" && payload["senderId"].length > 0
      ? payload["senderId"]
      : "operator";
  return {
    channel,
    senderId,
    receivedAtMs: task.created_at
  };
}

function parseAllowedToolsJson(allowedToolsJson: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(allowedToolsJson);
  } catch (err) {
    throw new StorageError("Corrupted agents_registry.allowed_tools_json", { cause: err });
  }
  return parseOrThrow(StringArraySchema, raw, "Invalid agents_registry.allowed_tools_json");
}

function extractEvidencePathFromValue(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record["evidencePath"] === "string" && record["evidencePath"].length > 0) {
    return record["evidencePath"];
  }
  if (typeof record["evidence_path"] === "string" && record["evidence_path"].length > 0) {
    return record["evidence_path"];
  }
  return null;
}

function hasConflictFlag(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return record["conflict_detected"] === true || record["conflict_detected"] === 1;
}

async function dispatchRemoteAntigravityWork(params: {
  readonly session: DbSession;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly workerBridge: WorkerBridgePort;
  readonly clock: Clock;
  readonly taskId: string;
  readonly projectId: string;
  readonly agentId: string | null;
  readonly dispatch: z.output<typeof RemoteAntigravityDispatchInputSchema>;
}): Promise<RemoteDispatchOutcome> {
  const stageNowMs = params.clock.nowMs();
  const jobId = params.dispatch.jobId ?? `job_${generateUuidV7(stageNowMs)}`;
  const staged = params.outboxDispatcher.stageEffect({
    taskId: params.taskId,
    agentId: params.agentId,
    accountId: params.dispatch.accountId,
    executionKind: ExecutionKind.REMOTE_ANTIGRAVITY,
    step: params.dispatch.step ?? 1,
    effectKind: OutboxEffectKind.ANTIGRAVITY_DISPATCH,
    targetChannel: "workstation",
    remoteJobId: jobId,
    payload: {
      action: "antigravity_dispatch",
      job_id: jobId,
      prompt: params.dispatch.prompt,
      repo_ref: params.dispatch.repoRef
    },
    nowMs: stageNowMs
  });

  params.outboxDispatcher.claimPendingOutbox(
    staged.outboxId,
    OutboxEffectKind.ANTIGRAVITY_DISPATCH,
    undefined,
    params.clock.nowMs()
  );

  try {
    const delivered = await params.workerBridge.dispatchJob({
      job_id: jobId,
      exec_id: staged.execId,
      task_id: params.taskId,
      project_id: params.projectId,
      idempotency_key: staged.idempotencyKey,
      account_id: params.dispatch.accountId,
      prompt: params.dispatch.prompt,
      repo_ref: params.dispatch.repoRef,
      permissions_allow: params.dispatch.permissionsAllow,
      timeout_ms: params.dispatch.timeoutMs,
      stream_idle_timeout_ms: params.dispatch.streamIdleTimeoutMs,
      ...(params.dispatch.harnessId !== undefined ? { harness_id: params.dispatch.harnessId } : {}),
      ...(params.dispatch.modelHint !== undefined ? { model_hint: params.dispatch.modelHint } : {})
    });

    params.outboxDispatcher.recordAck({
      idempotencyKey: staged.idempotencyKey,
      remoteRef: delivered.workerId,
      nowMs: delivered.deliveredAtMs,
      completeExecution: false,
      completeTask: false
    });

    return {
      execId: staged.execId,
      outboxId: staged.outboxId,
      idempotencyKey: staged.idempotencyKey,
      jobId,
      workerId: delivered.workerId,
      deliveredAtMs: delivered.deliveredAtMs
    };
  } catch (err) {
    const failMs = params.clock.nowMs();
    const errorCode = isNarinError(err) ? err.code : "REMOTE_DISPATCH_FAILED";
    const errorSummary = err instanceof Error ? err.message : String(err);
    params.session.withWriteTx((wtx) => {
      wtx
        .prepare(
          `UPDATE outbox_effects
           SET status = 'FAILED', updated_at = ?
           WHERE outbox_id = ?
             AND external_ack_at IS NULL
             AND NOT EXISTS (
               SELECT 1
               FROM executions e
               WHERE e.exec_id = outbox_effects.exec_id
                 AND e.status = 'RECONCILING'
             )`
        )
        .run(failMs, staged.outboxId);
      wtx
        .prepare(
          `UPDATE executions
           SET status = 'FAILED', error_code = ?, error_summary = ?, finished_at = ?
           WHERE exec_id = ? AND status = 'RUNNING'`
        )
        .run(errorCode, errorSummary, failMs, staged.execId);
    });
    throw err;
  }
}

/**
 * Builds a `dispatch_antigravity` builtin tool descriptor wired to `OutboxDispatcher` and `WorkerBridgePort`.
 * Enforces `fast` tier capability lock and `tainted_context` blocking via `ToolRegistry`.
 */
export function createAntigravityDispatchTool(options: {
  readonly session: DbSession;
  readonly outboxDispatcher: OutboxDispatcher;
  readonly workerBridge: WorkerBridgePort;
  readonly clock?: Clock;
}): BuiltinToolDescriptor<typeof AntigravityDispatchToolInputSchema, typeof AntigravityDispatchToolOutputSchema> {
  const clock = options.clock ?? new SystemClock();
  const taskRepo = createTaskRepo(options.session);

  return {
    name: "dispatch_antigravity",
    description: "Stage and dispatch remote coding work to the connected Antigravity workstation runner",
    inputSchema: AntigravityDispatchToolInputSchema,
    outputSchema: AntigravityDispatchToolOutputSchema,
    mutating: true,
    allowedWhenTainted: false,
    async execute(ctx: ToolExecutionContext, input: AntigravityDispatchToolInput): Promise<AntigravityDispatchToolOutput> {
      const task = options.session.withReadTx((rtx) => taskRepo.getById(ctx.taskId, rtx));
      if (!task) {
        throw new StorageError(`Unknown task_id: ${ctx.taskId}`, {
          code: "TASK_NOT_FOUND",
          details: { taskId: ctx.taskId }
        });
      }
      if (ctx.taintedContext !== false || Boolean(task.tainted_context)) {
        throw new SecurityError("dispatch_antigravity is blocked while task context is tainted", {
          code: "TAINTED_CONTEXT_BLOCKED",
          details: { taskId: ctx.taskId }
        });
      }

      const outcome = await dispatchRemoteAntigravityWork({
        session: options.session,
        outboxDispatcher: options.outboxDispatcher,
        workerBridge: options.workerBridge,
        clock,
        taskId: ctx.taskId,
        projectId: task.project_id,
        agentId: task.agent_id,
        dispatch: {
          jobId: input.job_id,
          accountId: input.account_id,
          prompt: input.prompt,
          repoRef: input.repo_ref,
          permissionsAllow: input.permissions_allow,
          timeoutMs: input.timeout_ms,
          streamIdleTimeoutMs: input.stream_idle_timeout_ms,
          harnessId: input.harness_id,
          modelHint: input.model_hint
        }
      });

      return {
        remote_dispatched: true,
        exec_id: outcome.execId,
        outbox_id: outcome.outboxId,
        idempotency_key: outcome.idempotencyKey,
        job_id: outcome.jobId,
        worker_id: outcome.workerId,
        delivered_at_ms: outcome.deliveredAtMs
      };
    }
  };
}

/**
 * Creates the Slice 04 single-turn execution coordinator (`TurnRunner`), enforcing:
 * - Pre-turn and mid-run `maxLlmTurnsPerTask` and `agents_registry.status === 'active'` quarantine guards
 * - Monotonic `tainted_context` latching, `<untrusted_external_content>` wrapping, and ZDR privacy forwarding
 * - `fast` Capability Lock + `escalate_turn` dual independent locks
 * - Transactional `OutboxDispatcher` + `WorkerBridgePort` remote Antigravity offload
 * - Evidence Gate (`EvidenceStore.verifyEvidenceHeader`) + Conflict Council + 10% pre-`COMPLETED` Auditor hook
 */
export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const clock = options.clock ?? new SystemClock();
  const { session, llmClient, toolRegistry, evidenceStore, logger } = options;
  const maxLlmTurnsPerTask = options.maxLlmTurnsPerTask ?? DEFAULT_MAX_LLM_TURNS_PER_TASK;
  if (!Number.isInteger(maxLlmTurnsPerTask) || maxLlmTurnsPerTask <= 0) {
    throw new ValidationError(`Invalid maxLlmTurnsPerTask: ${String(maxLlmTurnsPerTask)}`);
  }

  const outboxDispatcher =
    options.outboxDispatcher ?? createOutboxDispatcher({ session, clock, logger });
  const executionSlotLock = options.executionSlotLock ?? createExecutionSlotLock();
  const councilArbiter =
    options.councilArbiter ??
    createCouncilArbiter({
      session,
      clock,
      logger,
      ...(options.councilRunSpeakerRound ? { runSpeakerRound: options.councilRunSpeakerRound } : {})
    });
  const hasExplicitCouncilSpeaker =
    options.councilArbiter !== undefined || options.councilRunSpeakerRound !== undefined;

  const auditorService =
    options.auditorService ??
    (options.auditorEvaluate
      ? createAuditorService({
          session,
          clock,
          logger,
          evaluate: options.auditorEvaluate
        })
      : null);

  const taskRepo = createTaskRepo(session);
  const executionRepo = createExecutionRepo(session);

  return {
    async runTurn(rawInput: RunTurnInput): Promise<RunTurnResult> {
      const parsedInput = parseOrThrow(RunTurnInputSchema, rawInput, "Invalid RunTurnInput");
      const nowMs = parsedInput.nowMs ?? clock.nowMs();
      const signal = rawInput.signal ?? new AbortController().signal;

      // Assemble wrapped external context outside SQLite transactions.
      const wrappedExternalBlocks: string[] = [];
      let externalFeedTainted = false;
      let firstExternalSource = "";

      for (const ext of parsedInput.externalInputs ?? []) {
        wrappedExternalBlocks.push(wrapUntrustedExternalContent(ext.source, ext.content));
        if (ext.tainted !== false) {
          externalFeedTainted = true;
          if (firstExternalSource.length === 0) {
            firstExternalSource = ext.source;
          }
        }
      }

      for (const logText of parsedInput.opsLogs ?? []) {
        wrappedExternalBlocks.push(wrapUntrustedExternalContent("ops_logs", logText));
        externalFeedTainted = true;
        if (firstExternalSource.length === 0) {
          firstExternalSource = "ops_logs";
        }
      }

      for (const hit of parsedInput.memoryHits ?? []) {
        if (hit.tainted) {
          wrappedExternalBlocks.push(wrapUntrustedExternalContent(`memory:${hit.path}`, hit.content));
          externalFeedTainted = true;
          if (firstExternalSource.length === 0) {
            firstExternalSource = `memory:${hit.path}`;
          }
        } else {
          wrappedExternalBlocks.push(`[memory:${hit.path}]\n${hit.content}`);
        }
      }

      type PreTurnOutcome =
        | {
            readonly kind: "quarantined";
            readonly task: TaskRecord;
            readonly reason: string;
            readonly tier: AgentTierType;
          }
        | {
            readonly kind: "ready";
            readonly task: TaskRecord;
            readonly execId: string;
            readonly step: number;
            readonly idempotencyKey: string;
            readonly resolvedAgentId: string | null;
            readonly effectiveTier: AgentTierType;
            readonly hasExplicitAllowlist: boolean;
            readonly allowedTools: readonly string[];
            readonly initialTainted: boolean;
            readonly initialConflict: boolean;
            readonly sourceChannel: SourceChannel;
          };

      const preTurn: PreTurnOutcome = session.withWriteTx((wtx): PreTurnOutcome => {
        const task = taskRepo.getById(parsedInput.taskId, wtx);
        if (!task) {
          throw new StorageError(`Unknown task_id: ${parsedInput.taskId}`, {
            code: "TASK_NOT_FOUND",
            details: { taskId: parsedInput.taskId }
          });
        }

        if (task.status !== TaskStatus.QUEUED && task.status !== TaskStatus.RUNNING) {
          throw new ConflictError(`Task "${task.task_id}" cannot run turn from status "${task.status}"`, {
            code: "TASK_NOT_RUNNABLE",
            details: { taskId: task.task_id, status: task.status }
          });
        }

        if (task.llm_turn_count >= maxLlmTurnsPerTask) {
          taskRepo.transitionStatus(
            {
              task_id: task.task_id,
              status: TaskStatus.QUARANTINED_MANUAL,
              status_reason: "MAX_LLM_TURNS_REACHED",
              updated_at: nowMs
            },
            wtx
          );
          return {
            kind: "quarantined",
            task,
            reason: "MAX_LLM_TURNS_REACHED",
            tier: parsedInput.tier ?? task.requested_tier
          };
        }

        if (options.loopBreaker && task.llm_turn_count > 0) {
          const parsedInternal = LoopBreakerInternalReasonSchema.safeParse(task.status_reason);
          const lb = options.loopBreaker.checkAndRecord(
            {
              taskId: task.task_id,
              projectId: task.project_id,
              sourceChannel: task.source_channel as SourceChannel,
              dedupFingerprint: task.dedup_fingerprint,
              priority: task.priority,
              internalReason: parsedInternal.success ? parsedInternal.data : null,
              nowMs
            },
            wtx
          );
          if (!lb.allowed) {
            const lbReason = `LOOP_BREAKER_${(lb.trippedScope ?? "task").toUpperCase()}`;
            taskRepo.transitionStatus(
              {
                task_id: task.task_id,
                status: TaskStatus.QUARANTINED_MANUAL,
                status_reason: lbReason,
                updated_at: nowMs
              },
              wtx
            );
            return {
              kind: "quarantined",
              task,
              reason: lbReason,
              tier: parsedInput.tier ?? task.requested_tier
            };
          }
        }

        const candidateAgentId = parsedInput.agentId ?? task.agent_id;
        let resolvedAgentId: string | null = candidateAgentId;
        let agentDefaultTier: AgentTierType = task.requested_tier;
        let agentAllowedTools: readonly string[] | null = null;

        if (task.task_kind !== TaskKind.AUDIT_RECOVERY) {
          if (!candidateAgentId) {
            taskRepo.transitionStatus(
              {
                task_id: task.task_id,
                status: TaskStatus.QUARANTINED_MANUAL,
                status_reason: "MISSING_AGENT_ID",
                updated_at: nowMs
              },
              wtx
            );
            return {
              kind: "quarantined",
              task,
              reason: "MISSING_AGENT_ID",
              tier: parsedInput.tier ?? task.requested_tier
            };
          }

          const rawAgent = wtx
            .prepare(
              "SELECT agent_id, status, default_tier, allowed_tools_json FROM agents_registry WHERE agent_id = ?"
            )
            .get(candidateAgentId);

          if (rawAgent === undefined) {
            taskRepo.transitionStatus(
              {
                task_id: task.task_id,
                status: TaskStatus.QUARANTINED_MANUAL,
                status_reason: "AGENT_NOT_FOUND",
                updated_at: nowMs
              },
              wtx
            );
            return {
              kind: "quarantined",
              task,
              reason: "AGENT_NOT_FOUND",
              tier: parsedInput.tier ?? task.requested_tier
            };
          }

          const agent = parseOrThrow(AgentRegistryTurnRowSchema, rawAgent, "Invalid agents_registry row");
          if (agent.status !== "active") {
            taskRepo.transitionStatus(
              {
                task_id: task.task_id,
                status: TaskStatus.QUARANTINED_MANUAL,
                status_reason: "AGENT_DISABLED",
                updated_at: nowMs
              },
              wtx
            );
            return {
              kind: "quarantined",
              task,
              reason: "AGENT_DISABLED",
              tier: parsedInput.tier ?? task.requested_tier
            };
          }

          resolvedAgentId = agent.agent_id;
          agentDefaultTier = agent.default_tier;
          agentAllowedTools = parseAllowedToolsJson(agent.allowed_tools_json);
        } else if (candidateAgentId) {
          const rawAgent = wtx
            .prepare(
              "SELECT agent_id, status, default_tier, allowed_tools_json FROM agents_registry WHERE agent_id = ?"
            )
            .get(candidateAgentId);
          if (rawAgent !== undefined) {
            const agent = parseOrThrow(AgentRegistryTurnRowSchema, rawAgent, "Invalid agents_registry row");
            resolvedAgentId = agent.agent_id;
            agentDefaultTier = agent.default_tier;
            agentAllowedTools = parseAllowedToolsJson(agent.allowed_tools_json);
          }
        }

        const effectiveTier = parsedInput.tier ?? task.requested_tier ?? agentDefaultTier;
        const step = parsedInput.step ?? task.llm_turn_count + 1;
        const execId = parsedInput.execId ?? generateUuidV7(nowMs);
        const idempotencyKey = `${execId}:${step}`;
        const sourceChannel = parsedInput.sourceChannel ?? task.source_channel;
        const initialTainted = task.tainted_context || externalFeedTainted;
        const initialConflict = task.conflict_detected || (parsedInput.conflictDetected ?? false);

        const executionKind =
          parsedInput.executionKind ??
          (task.task_kind === TaskKind.AUDIT_RECOVERY ? ExecutionKind.AUDIT_RECOVERY : ExecutionKind.LOCAL_TURN);

        const createdExec = executionRepo.create(
          {
            exec_id: execId,
            task_id: task.task_id,
            agent_id: resolvedAgentId,
            account_id: parsedInput.accountId ?? null,
            execution_kind: executionKind,
            step,
            idempotency_key: idempotencyKey,
            status: ExecutionStatus.RUNNING,
            evidence_path: parsedInput.evidencePath ?? null,
            started_at: nowMs
          },
          wtx
        );

        taskRepo.transitionStatus(
          {
            task_id: task.task_id,
            status: TaskStatus.RUNNING,
            increment_llm_turn_count: 1,
            ...(initialTainted ? { tainted_context: true } : {}),
            ...(initialConflict ? { conflict_detected: true } : {}),
            updated_at: nowMs
          },
          wtx
        );

        const isAgentlessAuditRecovery =
          parsedInput.allowedTools === undefined &&
          agentAllowedTools === null &&
          task.task_kind === TaskKind.AUDIT_RECOVERY;
        const hasExplicitAllowlist =
          parsedInput.allowedTools !== undefined || agentAllowedTools !== null || isAgentlessAuditRecovery;
        const allowedTools =
          parsedInput.allowedTools ??
          agentAllowedTools ??
          (isAgentlessAuditRecovery
            ? [
                ...toolRegistry
                  .listDescriptors()
                  .filter((descriptor) => !descriptor.mutating)
                  .map((descriptor) => descriptor.name),
                "escalate_turn"
              ]
            : [...toolRegistry.listDescriptors().map((descriptor) => descriptor.name), "escalate_turn"]);

        return {
          kind: "ready",
          task,
          execId: createdExec.exec_id,
          step: createdExec.step,
          idempotencyKey: createdExec.idempotency_key,
          resolvedAgentId,
          effectiveTier,
          hasExplicitAllowlist,
          allowedTools,
          initialTainted,
          initialConflict,
          sourceChannel
        };
      });

      if (preTurn.kind === "quarantined") {
        const quarantinedPrivacy = buildTurnLlmPrivacyFields(
          {
            taskId: preTurn.task.task_id,
            tier: preTurn.tier,
            sourceChannel: parsedInput.sourceChannel ?? preTurn.task.source_channel,
            isScheduledCron:
              parsedInput.isScheduledCron ??
              (parsedInput.sourceChannel ?? preTurn.task.source_channel) === "cron",
            tainted_context: preTurn.task.tainted_context || externalFeedTainted,
            userIntentProvenance:
              parsedInput.userIntentProvenance ??
              extractProvenanceFromTask(
                preTurn.task,
                parsedInput.sourceChannel ?? preTurn.task.source_channel
              )
          },
          parsedInput.privacyTier ?? options.configuredPrivacyTier
        );

        logger?.warn("Pre-turn guard quarantined task before LLM invocation", {
          task_id: preTurn.task.task_id,
          reason: preTurn.reason
        });

        return {
          taskId: preTurn.task.task_id,
          execId: null,
          idempotencyKey: null,
          status: TaskStatus.QUARANTINED_MANUAL,
          quarantined: true,
          vetoed: false,
          reason: preTurn.reason,
          tier: preTurn.tier,
          taintedContext: quarantinedPrivacy.tainted_context,
          privacyTier: quarantinedPrivacy.privacy_tier,
          llmCalls: 0,
          llmResult: null,
          toolResults: [],
          escalated: false,
          remoteDispatched: false,
          remoteDispatch: null,
          councilResult: null,
          auditorResult: null,
          evidenceVerified: null
        };
      }

      const turnState: TurnSecurityContext = {
        taskId: preTurn.task.task_id,
        tier: preTurn.effectiveTier,
        sourceChannel: preTurn.sourceChannel,
        isScheduledCron: parsedInput.isScheduledCron ?? preTurn.sourceChannel === "cron",
        tainted_context: preTurn.initialTainted,
        userIntentProvenance:
          parsedInput.userIntentProvenance ??
          extractProvenanceFromTask(preTurn.task, preTurn.sourceChannel)
      };

      const privacyFields = buildTurnLlmPrivacyFields(
        turnState,
        parsedInput.privacyTier ?? options.configuredPrivacyTier
      );

      const compiledTools = toolRegistry.compileToolsForLlm(
        preTurn.effectiveTier,
        preTurn.allowedTools,
        turnState
      );

      const baseUserPrompt = parsedInput.userPrompt ?? extractUserPromptFromTask(preTurn.task);
      const effectiveUserPrompt =
        wrappedExternalBlocks.length > 0
          ? `${baseUserPrompt}\n\n${wrappedExternalBlocks.join("\n\n")}`
          : baseUserPrompt;

      const llmRequest: LlmCompletionRequest = {
        tier: preTurn.effectiveTier,
        system_prompt: parsedInput.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        user_prompt: effectiveUserPrompt,
        ...(parsedInput.messages !== undefined
          ? { messages: parsedInput.messages as readonly LlmConversationMessage[] }
          : {}),
        tools: compiledTools,
        max_tokens: parsedInput.maxTokens,
        ...(rawInput.responseSchema !== undefined ? { response_schema: rawInput.responseSchema } : {}),
        ...(parsedInput.modelHint !== undefined ? { model_hint: parsedInput.modelHint } : {}),
        ...(parsedInput.endpointId !== undefined ? { endpoint_id: parsedInput.endpointId } : {}),
        privacy_tier: privacyFields.privacy_tier,
        tainted_context: privacyFields.tainted_context,
        idempotency_key: preTurn.idempotencyKey
      };

      let releaseSlot: (() => void) | null = null;

      const markExecutionFailed = (
        errorCode: string,
        errorSummary: string,
        failMs: number,
        evidencePathOverride?: string | null
      ): void => {
        session.withWriteTx((wtx) => {
          const cur = executionRepo.getById(preTurn.execId, wtx);
          if (!cur || cur.status !== ExecutionStatus.RUNNING) {
            return;
          }
          executionRepo.complete(
            {
              exec_id: preTurn.execId,
              status: ExecutionStatus.FAILED,
              error_code: errorCode,
              error_summary: errorSummary,
              ...(evidencePathOverride !== undefined ? { evidence_path: evidencePathOverride } : {}),
              finished_at: failMs
            },
            wtx
          );
          wtx
            .prepare(
              `UPDATE tasks
               SET status = 'FAILED',
                   status_reason = ?,
                   completed_at = COALESCE(completed_at, ?),
                   updated_at = ?
               WHERE task_id = ?
                 AND status = 'RUNNING'
                 AND NOT EXISTS (
                   SELECT 1 FROM executions e
                   WHERE e.task_id = tasks.task_id AND e.status IN ('RUNNING', 'RECONCILING')
                 )`
            )
            .run(errorCode, failMs, failMs, preTurn.task.task_id);
        });
      };

      try {
        if (parsedInput.acquireExecutionSlot !== undefined) {
          releaseSlot = await executionSlotLock.acquire(parsedInput.acquireExecutionSlot, signal);
        }

        let llmResult: LlmClientCallOutput;
        try {
          llmResult = await llmClient.completeTurn(
            {
              request: llmRequest,
              ...(parsedInput.estimatedPromptTokens !== undefined
                ? { estimatedPromptTokens: parsedInput.estimatedPromptTokens }
                : {}),
              nowMs,
              signal
            },
            signal
          );
        } catch (err) {
          markExecutionFailed(
            isNarinError(err) ? err.code : "LLM_CALL_FAILED",
            err instanceof Error ? err.message : String(err),
            clock.nowMs()
          );
          throw err;
        }

        const toolResults: ExecutedToolCallRecord[] = [];
        const escalationState: TurnEscalationState = { already_escalated: false };
        let escalatedThisTurn = false;
        let currentTier: AgentTierType = preTurn.effectiveTier;
        let conflictDetected = preTurn.initialConflict || hasConflictFlag(llmResult.parsed_json);
        let resolvedEvidencePath: string | null =
          parsedInput.evidencePath ?? extractEvidencePathFromValue(llmResult.parsed_json);
        let remoteDispatched = false;
        let remoteDispatchOutcome: RemoteDispatchOutcome | null = null;

        const readActiveState = (
          tx: ReadTx | WriteTx
        ): { readonly taskStatus: TaskStatus; readonly execStatus: ExecutionStatus } => {
          const rowTask = taskRepo.getById(preTurn.task.task_id, tx);
          const rowExec = executionRepo.getById(preTurn.execId, tx);
          return {
            taskStatus: (rowTask?.status ?? TaskStatus.FAILED) as TaskStatus,
            execStatus: (rowExec?.status ?? ExecutionStatus.FAILED) as ExecutionStatus
          };
        };

        const buildAbortedExternallyResult = (
          currentTaskStatus: TaskStatus,
          verifiedHeader: VerifiedEvidenceHeader | null = null
        ): RunTurnResult => {
          const privacyTierNow = buildTurnLlmPrivacyFields(
            turnState,
            parsedInput.privacyTier ?? options.configuredPrivacyTier
          ).privacy_tier;
          return {
            taskId: preTurn.task.task_id,
            execId: preTurn.execId,
            idempotencyKey: preTurn.idempotencyKey,
            status: currentTaskStatus,
            quarantined: currentTaskStatus === TaskStatus.QUARANTINED_MANUAL,
            vetoed: currentTaskStatus === TaskStatus.VETO_BLOCKING,
            reason: "ABORTED_EXTERNALLY",
            tier: currentTier,
            taintedContext: turnState.tainted_context,
            privacyTier: privacyTierNow,
            llmCalls: 1,
            llmResult,
            toolResults,
            escalated: escalatedThisTurn,
            remoteDispatched,
            remoteDispatch: remoteDispatchOutcome,
            councilResult: null,
            auditorResult: null,
            evidenceVerified: verifiedHeader
          };
        };

        const initialActive = session.withReadTx(readActiveState);
        if (
          initialActive.taskStatus !== TaskStatus.RUNNING ||
          initialActive.execStatus !== ExecutionStatus.RUNNING
        ) {
          return buildAbortedExternallyResult(initialActive.taskStatus);
        }

        const allowedToolSet = new Set(preTurn.allowedTools);
        for (const toolCall of llmResult.tool_calls) {
          const loopActive = session.withReadTx(readActiveState);
          if (
            loopActive.taskStatus !== TaskStatus.RUNNING ||
            loopActive.execStatus !== ExecutionStatus.RUNNING
          ) {
            return buildAbortedExternallyResult(loopActive.taskStatus);
          }

          if (preTurn.hasExplicitAllowlist && !allowedToolSet.has(toolCall.name)) {
            throw new SecurityError(
              `Agent "${preTurn.resolvedAgentId ?? "unknown"}" is not permitted to invoke tool "${toolCall.name}"`,
              {
                code: "AGENT_TOOL_NOT_ALLOWED",
                details: { agentId: preTurn.resolvedAgentId, toolName: toolCall.name }
              }
            );
          }

          const toolCtx: ToolExecutionContext = {
            taskId: preTurn.task.task_id,
            execId: preTurn.execId,
            turnId: preTurn.idempotencyKey,
            sourceChannel: preTurn.sourceChannel,
            taintedContext: turnState.tainted_context,
            isScheduledCron: turnState.isScheduledCron,
            userIntentProvenance: turnState.userIntentProvenance,
            executionSlotLock
          };

          if (toolCall.name === "escalate_turn") {
            let registeredOutput: unknown = undefined;
            if (toolRegistry.getTool("escalate_turn") !== undefined) {
              registeredOutput = await toolRegistry.executeTool(
                "escalate_turn",
                toolCall.arguments,
                toolCtx,
                turnState,
                signal
              );
            } else {
              assertToolExecutionAllowed(turnState, {
                name: "escalate_turn",
                mutating: false,
                allowedWhenTainted: true
              });
            }

            const escArgs = parseOrThrow(
              EscalateTurnInputSchema,
              toolCall.arguments,
              "Invalid escalate_turn arguments"
            );
            const escOutcome = handleEscalateTurn(
              session,
              preTurn.task.task_id,
              escalationState,
              escArgs.target_tier,
              escArgs.reason,
              clock.nowMs(),
              maxLlmTurnsPerTask
            );

            if (escOutcome.quarantined) {
              markExecutionFailed(
                "MAX_LLM_TURNS_REACHED",
                "Task quarantined during escalate_turn due to maxLlmTurnsPerTask",
                clock.nowMs()
              );
              return {
                taskId: preTurn.task.task_id,
                execId: preTurn.execId,
                idempotencyKey: preTurn.idempotencyKey,
                status: TaskStatus.QUARANTINED_MANUAL,
                quarantined: true,
                vetoed: false,
                reason: "MAX_LLM_TURNS_REACHED",
                tier: currentTier,
                taintedContext: turnState.tainted_context,
                privacyTier: buildTurnLlmPrivacyFields(
                  turnState,
                  parsedInput.privacyTier ?? options.configuredPrivacyTier
                ).privacy_tier,
                llmCalls: 1,
                llmResult,
                toolResults,
                escalated: false,
                remoteDispatched,
                remoteDispatch: remoteDispatchOutcome,
                councilResult: null,
                auditorResult: null,
                evidenceVerified: null
              };
            }

            escalatedThisTurn = true;
            currentTier = escOutcome.newTier;
            toolResults.push({
              callId: toolCall.call_id,
              name: toolCall.name,
              status: "succeeded",
              output: registeredOutput ?? escOutcome
            });
            continue;
          }

          const wasTaintedBeforeTool = turnState.tainted_context;
          const toolOutput = await toolRegistry.executeTool(
            toolCall.name,
            toolCall.arguments,
            toolCtx,
            turnState,
            signal
          );

          if (turnState.tainted_context && !wasTaintedBeforeTool) {
            latchTaintedContext(session, turnState, `tool:${toolCall.name}`, clock.nowMs());
          } else if (isTaintedOutputPayload(toolOutput)) {
            latchTaintedContext(session, turnState, `tool:${toolCall.name}`, clock.nowMs());
          }

          if (hasConflictFlag(toolOutput)) {
            conflictDetected = true;
          }

          const toolEvidencePath = extractEvidencePathFromValue(toolOutput);
          if (toolEvidencePath !== null && resolvedEvidencePath === null) {
            resolvedEvidencePath = toolEvidencePath;
          }

          if (
            toolOutput !== null &&
            typeof toolOutput === "object" &&
            (toolOutput as Record<string, unknown>)["remote_dispatched"] === true
          ) {
            remoteDispatched = true;
            const outRec = toolOutput as Record<string, unknown>;
            if (
              typeof outRec["exec_id"] === "string" &&
              typeof outRec["outbox_id"] === "string" &&
              typeof outRec["idempotency_key"] === "string" &&
              typeof outRec["job_id"] === "string" &&
              typeof outRec["worker_id"] === "string" &&
              typeof outRec["delivered_at_ms"] === "number"
            ) {
              remoteDispatchOutcome = {
                execId: outRec["exec_id"],
                outboxId: outRec["outbox_id"],
                idempotencyKey: outRec["idempotency_key"],
                jobId: outRec["job_id"],
                workerId: outRec["worker_id"],
                deliveredAtMs: outRec["delivered_at_ms"]
              };
            }
          }

          toolResults.push({
            callId: toolCall.call_id,
            name: toolCall.name,
            status: "succeeded",
            output: toolOutput
          });
        }

        // Handle explicit remote Antigravity dispatch request attached to this turn.
        if (parsedInput.remoteDispatch !== undefined) {
          const dispatchActive = session.withReadTx(readActiveState);
          if (
            dispatchActive.taskStatus !== TaskStatus.RUNNING ||
            dispatchActive.execStatus !== ExecutionStatus.RUNNING
          ) {
            return buildAbortedExternallyResult(dispatchActive.taskStatus);
          }
          assertToolExecutionAllowed(turnState, {
            name: "dispatch_antigravity",
            mutating: true,
            allowedWhenTainted: false
          });
          if (!options.workerBridge) {
            throw new ValidationError(
              "WorkerBridgePort is required to dispatch remote Antigravity work"
            );
          }
          remoteDispatchOutcome = await dispatchRemoteAntigravityWork({
            session,
            outboxDispatcher,
            workerBridge: options.workerBridge,
            clock,
            taskId: preTurn.task.task_id,
            projectId: preTurn.task.project_id,
            agentId: preTurn.resolvedAgentId,
            dispatch: parsedInput.remoteDispatch
          });
          remoteDispatched = true;
        }

        if (conflictDetected) {
          const conflictNowMs = clock.nowMs();
          session.withWriteTx((wtx) => {
            wtx
              .prepare("UPDATE tasks SET conflict_detected = 1, updated_at = ? WHERE task_id = ?")
              .run(conflictNowMs, preTurn.task.task_id);
          });
        }

        const effectivePrivacyTier = buildTurnLlmPrivacyFields(
          turnState,
          parsedInput.privacyTier ?? options.configuredPrivacyTier
        ).privacy_tier;

        // If turn escalated, dispatched remote async work, or caller disabled auto-completion,
        // complete this local_turn execution while keeping the task in RUNNING.
        if (remoteDispatched || (escalatedThisTurn && rawInput.markCompleted !== true) || !parsedInput.markCompleted) {
          const finishMs = clock.nowMs();
          const earlyActive = session.withWriteTx((wtx) => {
            const active = readActiveState(wtx);
            if (active.taskStatus !== TaskStatus.RUNNING || active.execStatus !== ExecutionStatus.RUNNING) {
              return active;
            }
            executionRepo.complete(
              {
                exec_id: preTurn.execId,
                status: ExecutionStatus.COMPLETED,
                ...(resolvedEvidencePath !== null ? { evidence_path: resolvedEvidencePath } : {}),
                finished_at: finishMs
              },
              wtx
            );
            return active;
          });
          if (earlyActive.taskStatus !== TaskStatus.RUNNING || earlyActive.execStatus !== ExecutionStatus.RUNNING) {
            return buildAbortedExternallyResult(earlyActive.taskStatus);
          }

          return {
            taskId: preTurn.task.task_id,
            execId: preTurn.execId,
            idempotencyKey: preTurn.idempotencyKey,
            status: TaskStatus.RUNNING,
            quarantined: false,
            vetoed: false,
            reason: escalatedThisTurn
              ? `Escalated to ${currentTier}`
              : remoteDispatched
                ? "Remote Antigravity job dispatched"
                : null,
            tier: currentTier,
            taintedContext: turnState.tainted_context,
            privacyTier: effectivePrivacyTier,
            llmCalls: 1,
            llmResult,
            toolResults,
            escalated: escalatedThisTurn,
            remoteDispatched,
            remoteDispatch: remoteDispatchOutcome,
            councilResult: null,
            auditorResult: null,
            evidenceVerified: null
          };
        }

        // Mid-run agent status check before attempting completion.
        if (preTurn.task.task_kind !== TaskKind.AUDIT_RECOVERY && preTurn.resolvedAgentId !== null) {
          const midRunAgent = session.withReadTx((rtx) =>
            rtx
              .prepare("SELECT status FROM agents_registry WHERE agent_id = ?")
              .get(preTurn.resolvedAgentId)
          ) as { readonly status?: unknown } | undefined;

          if (!midRunAgent || midRunAgent.status !== "active") {
            const failMs = clock.nowMs();
            const quarantineReason =
              midRunAgent?.status === "disabled" ? "AGENT_DISABLED" : "AGENT_NOT_FOUND";
            const midRunActive = session.withWriteTx((wtx) => {
              const active = readActiveState(wtx);
              if (active.taskStatus !== TaskStatus.RUNNING || active.execStatus !== ExecutionStatus.RUNNING) {
                return active;
              }
              executionRepo.complete(
                {
                  exec_id: preTurn.execId,
                  status: ExecutionStatus.FAILED,
                  error_code: quarantineReason,
                  error_summary: `Agent became ${quarantineReason} mid-run`,
                  finished_at: failMs
                },
                wtx
              );
              taskRepo.transitionStatus(
                {
                  task_id: preTurn.task.task_id,
                  status: TaskStatus.QUARANTINED_MANUAL,
                  status_reason: quarantineReason,
                  updated_at: failMs
                },
                wtx
              );
              return active;
            });
            if (midRunActive.taskStatus !== TaskStatus.RUNNING || midRunActive.execStatus !== ExecutionStatus.RUNNING) {
              return buildAbortedExternallyResult(midRunActive.taskStatus);
            }

            return {
              taskId: preTurn.task.task_id,
              execId: preTurn.execId,
              idempotencyKey: preTurn.idempotencyKey,
              status: TaskStatus.QUARANTINED_MANUAL,
              quarantined: true,
              vetoed: false,
              reason: quarantineReason,
              tier: currentTier,
              taintedContext: turnState.tainted_context,
              privacyTier: effectivePrivacyTier,
              llmCalls: 1,
              llmResult,
              toolResults,
              escalated: escalatedThisTurn,
              remoteDispatched: false,
              remoteDispatch: null,
              councilResult: null,
              auditorResult: null,
              evidenceVerified: null
            };
          }
        }

        // Evidence Gate before allowing RUNNING -> COMPLETED.
        let evidenceVerified: VerifiedEvidenceHeader | null = null;
        if (parsedInput.requiresEvidence || resolvedEvidencePath !== null) {
          if (resolvedEvidencePath === null) {
            const failMs = clock.nowMs();
            const msg = "Evidence Gate blocked completion: evidencePath is required";
            const missingEvActive = session.withWriteTx((wtx) => {
              const active = readActiveState(wtx);
              if (active.taskStatus !== TaskStatus.RUNNING || active.execStatus !== ExecutionStatus.RUNNING) {
                return active;
              }
              executionRepo.complete(
                {
                  exec_id: preTurn.execId,
                  status: ExecutionStatus.FAILED,
                  error_code: "EVIDENCE_MISSING",
                  error_summary: msg,
                  finished_at: failMs
                },
                wtx
              );
              taskRepo.transitionStatus(
                {
                  task_id: preTurn.task.task_id,
                  status: TaskStatus.FAILED,
                  status_reason: "EVIDENCE_MISSING",
                  updated_at: failMs
                },
                wtx
              );
              return active;
            });
            if (missingEvActive.taskStatus !== TaskStatus.RUNNING || missingEvActive.execStatus !== ExecutionStatus.RUNNING) {
              return buildAbortedExternallyResult(missingEvActive.taskStatus);
            }

            return {
              taskId: preTurn.task.task_id,
              execId: preTurn.execId,
              idempotencyKey: preTurn.idempotencyKey,
              status: TaskStatus.FAILED,
              quarantined: false,
              vetoed: false,
              reason: msg,
              tier: currentTier,
              taintedContext: turnState.tainted_context,
              privacyTier: effectivePrivacyTier,
              llmCalls: 1,
              llmResult,
              toolResults,
              escalated: escalatedThisTurn,
              remoteDispatched: false,
              remoteDispatch: null,
              councilResult: null,
              auditorResult: null,
              evidenceVerified: null
            };
          }

          try {
            evidenceVerified = evidenceStore.verifyEvidenceHeader(resolvedEvidencePath);
          } catch (err) {
            const failMs = clock.nowMs();
            const errorCode =
              err instanceof PathTraversalError
                ? "PATH_TRAVERSAL_ERROR"
                : err instanceof EvidenceError
                  ? "EVIDENCE_GATE_FAILED"
                  : "EVIDENCE_VERIFY_ERROR";
            const msg = err instanceof Error ? err.message : String(err);

            const verifyActive = session.withWriteTx((wtx) => {
              const active = readActiveState(wtx);
              if (active.taskStatus !== TaskStatus.RUNNING || active.execStatus !== ExecutionStatus.RUNNING) {
                return active;
              }
              executionRepo.complete(
                {
                  exec_id: preTurn.execId,
                  status: ExecutionStatus.FAILED,
                  evidence_path: resolvedEvidencePath,
                  error_code: errorCode,
                  error_summary: msg,
                  finished_at: failMs
                },
                wtx
              );
              taskRepo.transitionStatus(
                {
                  task_id: preTurn.task.task_id,
                  status: TaskStatus.FAILED,
                  status_reason: errorCode,
                  updated_at: failMs
                },
                wtx
              );
              return active;
            });
            if (verifyActive.taskStatus !== TaskStatus.RUNNING || verifyActive.execStatus !== ExecutionStatus.RUNNING) {
              return buildAbortedExternallyResult(verifyActive.taskStatus);
            }

            return {
              taskId: preTurn.task.task_id,
              execId: preTurn.execId,
              idempotencyKey: preTurn.idempotencyKey,
              status: TaskStatus.FAILED,
              quarantined: false,
              vetoed: false,
              reason: msg,
              tier: currentTier,
              taintedContext: turnState.tainted_context,
              privacyTier: effectivePrivacyTier,
              llmCalls: 1,
              llmResult,
              toolResults,
              escalated: escalatedThisTurn,
              remoteDispatched: false,
              remoteDispatch: null,
              councilResult: null,
              auditorResult: null,
              evidenceVerified: null
            };
          }

          if (evidenceVerified.exitCode !== 0) {
            const failMs = clock.nowMs();
            const nonZeroExitCode = evidenceVerified.exitCode;
            const errorCode = "EVIDENCE_NONZERO_EXIT";
            const msg = `Evidence header reported non-zero exit_code=${nonZeroExitCode}`;

            const nonZeroActive = session.withWriteTx((wtx) => {
              const active = readActiveState(wtx);
              if (active.taskStatus !== TaskStatus.RUNNING || active.execStatus !== ExecutionStatus.RUNNING) {
                return active;
              }
              executionRepo.complete(
                {
                  exec_id: preTurn.execId,
                  status: ExecutionStatus.FAILED,
                  evidence_path: resolvedEvidencePath,
                  exit_code: nonZeroExitCode,
                  error_code: errorCode,
                  error_summary: msg,
                  finished_at: failMs
                },
                wtx
              );
              taskRepo.transitionStatus(
                {
                  task_id: preTurn.task.task_id,
                  status: TaskStatus.FAILED,
                  status_reason: errorCode,
                  updated_at: failMs
                },
                wtx
              );
              return active;
            });
            if (nonZeroActive.taskStatus !== TaskStatus.RUNNING || nonZeroActive.execStatus !== ExecutionStatus.RUNNING) {
              return buildAbortedExternallyResult(nonZeroActive.taskStatus, evidenceVerified);
            }

            return {
              taskId: preTurn.task.task_id,
              execId: preTurn.execId,
              idempotencyKey: preTurn.idempotencyKey,
              status: TaskStatus.FAILED,
              quarantined: false,
              vetoed: false,
              reason: errorCode,
              tier: currentTier,
              taintedContext: turnState.tainted_context,
              privacyTier: effectivePrivacyTier,
              llmCalls: 1,
              llmResult,
              toolResults,
              escalated: escalatedThisTurn,
              remoteDispatched: false,
              remoteDispatch: null,
              councilResult: null,
              auditorResult: null,
              evidenceVerified
            };
          }
        }

        const failClosedQuarantine = (errorCode: string, errorSummary: string): RunTurnResult => {
          const failMs = clock.nowMs();
          const verifiedHeader = evidenceVerified;
          const quarantineActive = session.withWriteTx((wtx) => {
            const active = readActiveState(wtx);
            if (active.taskStatus !== TaskStatus.RUNNING || active.execStatus !== ExecutionStatus.RUNNING) {
              return active;
            }
            executionRepo.complete(
              {
                exec_id: preTurn.execId,
                status: ExecutionStatus.FAILED,
                ...(resolvedEvidencePath !== null ? { evidence_path: resolvedEvidencePath } : {}),
                ...(verifiedHeader !== null ? { exit_code: verifiedHeader.exitCode } : {}),
                error_code: errorCode,
                error_summary: errorSummary,
                finished_at: failMs
              },
              wtx
            );
            taskRepo.transitionStatus(
              {
                task_id: preTurn.task.task_id,
                status: TaskStatus.QUARANTINED_MANUAL,
                status_reason: errorCode,
                updated_at: failMs
              },
              wtx
            );
            return active;
          });
          if (
            quarantineActive.taskStatus !== TaskStatus.RUNNING ||
            quarantineActive.execStatus !== ExecutionStatus.RUNNING
          ) {
            return buildAbortedExternallyResult(quarantineActive.taskStatus, verifiedHeader);
          }
          return {
            taskId: preTurn.task.task_id,
            execId: preTurn.execId,
            idempotencyKey: preTurn.idempotencyKey,
            status: TaskStatus.QUARANTINED_MANUAL,
            quarantined: true,
            vetoed: false,
            reason: errorCode,
            tier: currentTier,
            taintedContext: turnState.tainted_context,
            privacyTier: effectivePrivacyTier,
            llmCalls: 1,
            llmResult,
            toolResults,
            escalated: escalatedThisTurn,
            remoteDispatched: false,
            remoteDispatch: null,
            councilResult: null,
            auditorResult: null,
            evidenceVerified
          };
        };

        // Conflict-Only Council arbitration if conflictDetected === true.
        let councilResult: CouncilDebateResult | null = null;
        const speakerRoundFn = rawInput.councilRunSpeakerRound ?? options.councilRunSpeakerRound;
        if (conflictDetected) {
          if (!(hasExplicitCouncilSpeaker || speakerRoundFn !== undefined)) {
            return failClosedQuarantine(
              "COUNCIL_UNAVAILABLE_CONFLICT",
              "Conflict detected but CouncilArbiter has no runSpeakerRound callback configured"
            );
          }
          const wrappedConflictSummary =
            parsedInput.conflictSummary !== undefined
              ? turnState.tainted_context
                ? wrapUntrustedExternalContent("conflict_summary", parsedInput.conflictSummary)
                : parsedInput.conflictSummary
              : undefined;
          councilResult = await councilArbiter.arbitrate({
            taskId: preTurn.task.task_id,
            execId: preTurn.execId,
            attempt: preTurn.step,
            taintedContext: turnState.tainted_context,
            signal,
            ...(wrappedConflictSummary !== undefined
              ? { conflictSummary: wrappedConflictSummary }
              : {}),
            ...(speakerRoundFn !== undefined ? { runSpeakerRound: speakerRoundFn } : {}),
            ...(parsedInput.conflictTokenBudget !== undefined
              ? { conflictTokenBudget: parsedInput.conflictTokenBudget }
              : {})
          });

          if (councilResult.resolution === "VETO_BLOCKING") {
            const vetoMs = clock.nowMs();
            const verdictApplied = applyAuditorVerdict(
              session,
              preTurn.task.task_id,
              preTurn.execId,
              "VETO_BLOCKING",
              "Council resolution VETO_BLOCKING",
              vetoMs
            );
            if (!verdictApplied.taskVetoed) {
              const active = session.withReadTx(readActiveState);
              if (active.taskStatus !== TaskStatus.VETO_BLOCKING) {
                return buildAbortedExternallyResult(active.taskStatus, evidenceVerified);
              }
            }
            return {
              taskId: preTurn.task.task_id,
              execId: preTurn.execId,
              idempotencyKey: preTurn.idempotencyKey,
              status: TaskStatus.VETO_BLOCKING,
              quarantined: false,
              vetoed: true,
              reason: "Council resolution VETO_BLOCKING",
              tier: currentTier,
              taintedContext: turnState.tainted_context,
              privacyTier: effectivePrivacyTier,
              llmCalls: 1,
              llmResult,
              toolResults,
              escalated: escalatedThisTurn,
              remoteDispatched: false,
              remoteDispatch: null,
              councilResult,
              auditorResult: null,
              evidenceVerified
            };
          }

          if (councilResult.resolution === "WARN_DEGRADED") {
            applyAuditorVerdict(
              session,
              preTurn.task.task_id,
              preTurn.execId,
              "WARN_DEGRADED",
              "Council resolution WARN_DEGRADED",
              clock.nowMs()
            );
          }
        }

        // Pre-COMPLETED Exception-Only Auditor & 10% deterministic sampler hook.
        let auditorResult: AuditorAuditResult | null = null;
        const activeAuditor =
          auditorService ??
          (rawInput.auditorEvaluate
            ? createAuditorService({ session, clock, logger, evaluate: rawInput.auditorEvaluate })
            : null);

        if (activeAuditor === null) {
          if (
            conflictDetected ||
            preTurn.task.task_kind === TaskKind.AUDIT_RECOVERY ||
            preTurn.task.task_kind === TaskKind.PROBE_ANOMALY
          ) {
            return failClosedQuarantine(
              "AUDITOR_UNAVAILABLE",
              `Mandatory auditor missing for task_kind="${preTurn.task.task_kind}" (conflictDetected=${String(conflictDetected)})`
            );
          }
        } else {
          const rawAuditSummary = llmResult.raw_text.slice(0, 500);
          const auditSummary = turnState.tainted_context
            ? wrapUntrustedExternalContent("llm_output", rawAuditSummary)
            : rawAuditSummary;
          auditorResult = await activeAuditor.auditExecution({
            taskId: preTurn.task.task_id,
            execId: preTurn.execId,
            taskKind: preTurn.task.task_kind,
            conflictDetected,
            isPreCompleted: true,
            evidencePath: resolvedEvidencePath,
            summary: auditSummary,
            taintedContext: turnState.tainted_context,
            signal,
            nowMs: clock.nowMs(),
            ...(rawInput.auditorEvaluate !== undefined ? { evaluate: rawInput.auditorEvaluate } : {})
          });

          if (auditorResult.verdict?.severity === "VETO_BLOCKING" || auditorResult.taskVetoed) {
            if (!auditorResult.taskVetoed) {
              const active = session.withReadTx(readActiveState);
              if (active.taskStatus !== TaskStatus.VETO_BLOCKING) {
                return buildAbortedExternallyResult(active.taskStatus, evidenceVerified);
              }
            }
            return {
              taskId: preTurn.task.task_id,
              execId: preTurn.execId,
              idempotencyKey: preTurn.idempotencyKey,
              status: TaskStatus.VETO_BLOCKING,
              quarantined: false,
              vetoed: true,
              reason: auditorResult.verdict?.reason ?? "VETO_BLOCKING",
              tier: currentTier,
              taintedContext: turnState.tainted_context,
              privacyTier: effectivePrivacyTier,
              llmCalls: 1,
              llmResult,
              toolResults,
              escalated: escalatedThisTurn,
              remoteDispatched: false,
              remoteDispatch: null,
              councilResult,
              auditorResult,
              evidenceVerified
            };
          }

          if (auditorResult.verdict?.severity === "WARN_DEGRADED") {
            logger?.warn("Auditor issued non-blocking WARN_DEGRADED verdict", {
              task_id: preTurn.task.task_id,
              exec_id: preTurn.execId,
              reason: auditorResult.verdict.reason
            });
          }

          // If Auditor newly latched conflict_detected = 1 and Council has not run yet, run Council now (or fail closed).
          if (auditorResult.verdict?.conflict_detected === true && councilResult === null) {
            if (!(hasExplicitCouncilSpeaker || speakerRoundFn !== undefined)) {
              return failClosedQuarantine(
                "COUNCIL_UNAVAILABLE_CONFLICT",
                "Auditor latched conflict_detected=true but CouncilArbiter has no runSpeakerRound callback configured"
              );
            }
            const wrappedAuditorConflictSummary = turnState.tainted_context
              ? wrapUntrustedExternalContent("auditor_verdict_reason", auditorResult.verdict.reason)
              : auditorResult.verdict.reason;
            councilResult = await councilArbiter.arbitrate({
              taskId: preTurn.task.task_id,
              execId: preTurn.execId,
              attempt: preTurn.step,
              taintedContext: turnState.tainted_context,
              signal,
              conflictSummary: wrappedAuditorConflictSummary,
              ...(speakerRoundFn !== undefined ? { runSpeakerRound: speakerRoundFn } : {}),
              ...(parsedInput.conflictTokenBudget !== undefined
                ? { conflictTokenBudget: parsedInput.conflictTokenBudget }
                : {})
            });

            if (councilResult.resolution === "VETO_BLOCKING") {
              const verdictApplied = applyAuditorVerdict(
                session,
                preTurn.task.task_id,
                preTurn.execId,
                "VETO_BLOCKING",
                "Council resolution VETO_BLOCKING",
                clock.nowMs()
              );
              if (!verdictApplied.taskVetoed) {
                const active = session.withReadTx(readActiveState);
                if (active.taskStatus !== TaskStatus.VETO_BLOCKING) {
                  return buildAbortedExternallyResult(active.taskStatus, evidenceVerified);
                }
              }
              return {
                taskId: preTurn.task.task_id,
                execId: preTurn.execId,
                idempotencyKey: preTurn.idempotencyKey,
                status: TaskStatus.VETO_BLOCKING,
                quarantined: false,
                vetoed: true,
                reason: "Council resolution VETO_BLOCKING",
                tier: currentTier,
                taintedContext: turnState.tainted_context,
                privacyTier: effectivePrivacyTier,
                llmCalls: 1,
                llmResult,
                toolResults,
                escalated: escalatedThisTurn,
                remoteDispatched: false,
                remoteDispatch: null,
                councilResult,
                auditorResult,
                evidenceVerified
              };
            }

            if (councilResult.resolution === "WARN_DEGRADED") {
              applyAuditorVerdict(
                session,
                preTurn.task.task_id,
                preTurn.execId,
                "WARN_DEGRADED",
                "Council resolution WARN_DEGRADED",
                clock.nowMs()
              );
              logger?.warn("Post-auditor Council issued WARN_DEGRADED verdict", {
                task_id: preTurn.task.task_id,
                exec_id: preTurn.execId
              });
            }
          }
        }

        // Post-turn synchronous commit: RUNNING -> COMPLETED.
        const completedAtMs = clock.nowMs();
        const finalTaskStatus = session.withWriteTx((wtx): TaskStatus => {
          const rawCheck = wtx
            .prepare("SELECT status, tainted_context, conflict_detected FROM tasks WHERE task_id = ?")
            .get(preTurn.task.task_id);
          const currentCheck = parseOrThrow(
            TaskStatusCheckRowSchema,
            rawCheck,
            "Invalid task state before completion"
          );

          if (currentCheck.status !== TaskStatus.RUNNING) {
            return currentCheck.status as TaskStatus;
          }

          executionRepo.complete(
            {
              exec_id: preTurn.execId,
              status: ExecutionStatus.COMPLETED,
              ...(resolvedEvidencePath !== null ? { evidence_path: resolvedEvidencePath } : {}),
              ...(evidenceVerified !== null ? { exit_code: evidenceVerified.exitCode } : {}),
              finished_at: completedAtMs
            },
            wtx
          );

          const pendingActionOutbox = wtx
            .prepare(
              `SELECT 1
               FROM outbox_effects
               WHERE task_id = ?
                 AND effect_kind NOT IN ('discord_notice', 'http_callback')
                 AND status IN ('AWAITING_APPROVAL', 'PENDING', 'DISPATCHING')
               LIMIT 1`
            )
            .get(preTurn.task.task_id);
          const activeSiblingExecution = wtx
            .prepare(
              `SELECT 1
               FROM executions
               WHERE task_id = ?
                 AND exec_id != ?
                 AND status IN ('RUNNING', 'RECONCILING')
               LIMIT 1`
            )
            .get(preTurn.task.task_id, preTurn.execId);

          if (pendingActionOutbox !== undefined || activeSiblingExecution !== undefined) {
            return TaskStatus.RUNNING;
          }

          taskRepo.transitionStatus(
            {
              task_id: preTurn.task.task_id,
              status: TaskStatus.COMPLETED,
              completed_at: completedAtMs,
              updated_at: completedAtMs
            },
            wtx
          );

          return TaskStatus.COMPLETED;
        });

        return {
          taskId: preTurn.task.task_id,
          execId: preTurn.execId,
          idempotencyKey: preTurn.idempotencyKey,
          status: finalTaskStatus,
          quarantined: finalTaskStatus === TaskStatus.QUARANTINED_MANUAL,
          vetoed: finalTaskStatus === TaskStatus.VETO_BLOCKING,
          reason: null,
          tier: currentTier,
          taintedContext: turnState.tainted_context,
          privacyTier: effectivePrivacyTier,
          llmCalls: 1,
          llmResult,
          toolResults,
          escalated: escalatedThisTurn,
          remoteDispatched: false,
          remoteDispatch: null,
          councilResult,
          auditorResult,
          evidenceVerified
        };
      } catch (err) {
        // Ensure execution row does not remain RUNNING if a tool/guardrail error escaped.
        const currentExec = session.withReadTx((rtx) => executionRepo.getById(preTurn.execId, rtx));
        if (currentExec?.status === ExecutionStatus.RUNNING) {
          markExecutionFailed(
            isNarinError(err) ? err.code : "TURN_ERROR",
            err instanceof Error ? err.message : String(err),
            clock.nowMs()
          );
        }
        throw err;
      } finally {
        releaseSlot?.();
      }
    }
  };
}
