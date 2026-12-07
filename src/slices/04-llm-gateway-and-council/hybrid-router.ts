import { createHash } from "node:crypto";
import { z } from "zod/v4";
import {
  AgentTier,
  AgentTierSchema,
  ApprovalError,
  ConflictError,
  DEFAULT_SOURCE_URL,
  OutboxEffectKind,
  OutboxStatus,
  ProjectStatus,
  RateLimitError,
  SecurityError,
  SourceChannel,
  SourceChannelSchema,
  StorageError,
  SystemClock,
  TaskKind,
  TaskKindSchema,
  TaskStatus,
  ValidationError,
  generateUuidV7,
  type AgentTier as AgentTierType,
  type Clock,
  type DbSession,
  type Logger,
  type PrecedentGovernancePort,
  type PrecedentRecord,
  type ProjectStatus as ProjectStatusType,
  type TaskKind as TaskKindType,
  type WriteTx
} from "../../shared/index.ts";
import {
  createProjectRepo,
  createTaskRepo,
  type ProjectRecord,
  type TaskRecord
} from "../01-runtime-and-storage/index.ts";
import {
  DEFAULT_LOOP_BREAKER_LIMITS,
  OutboxPayloadSchema,
  createLoopBreaker,
  type LoopBreaker,
  type LoopBreakerLimits,
  type LoopBreakerScope
} from "../02-guardrails-and-recovery/index.ts";
import { AgentStatusSchema } from "../03-governance-and-memory/index.ts";

const HOUR_MS = 3_600_000;
const DEFAULT_APP_VERSION = "1.0.0";
const DEFAULT_PROVIDER = "antigravity";
const HUMAN_COMMAND_CHANNELS = new Set<string>([SourceChannel.CLI, SourceChannel.DISCORD, SourceChannel.HTTP]);

export const DETERMINISTIC_COMMAND_NAMES = [
  "status",
  "run",
  "approve",
  "resume",
  "cancel",
  "quota",
  "about"
] as const;

export const DeterministicCommandNameSchema = z.enum(DETERMINISTIC_COMMAND_NAMES);
export type DeterministicCommandName = z.infer<typeof DeterministicCommandNameSchema>;

export const ParsedDeterministicCommandSchema = z
  .object({
    command: DeterministicCommandNameSchema,
    args: z.array(z.string())
  })
  .describe("Parsed Stage 0 deterministic operator command")
  .meta({ id: "ParsedDeterministicCommand", title: "ParsedDeterministicCommand" });

export type ParsedDeterministicCommand = z.infer<typeof ParsedDeterministicCommandSchema>;

export const RouteIngressInputSchema = z
  .object({
    rawText: z.string().describe("Raw user or operator message text"),
    projectId: z.string().min(1).describe("Target project identifier"),
    projectName: z.string().min(1).optional().describe("Display name when onboarding a new project"),
    onboardingConfirmed: z
      .boolean()
      .default(false)
      .describe("Whether human operator confirmed onboarding for an unrecognized project"),
    agentId: z.string().min(1).optional().describe("Target agent identifier from agents_registry"),
    sourceChannel: SourceChannelSchema.default(SourceChannel.CLI).describe("Ingress channel name"),
    senderId: z.string().min(1).default("operator").describe("Authenticated sender identifier"),
    dedupFingerprint: z.string().min(1).optional().describe("Idempotency/loop-breaker fingerprint"),
    taskKind: TaskKindSchema.default(TaskKind.STANDARD).describe("Canonical task kind"),
    requestedTier: AgentTierSchema.optional().describe("Optional requested LLM tier override"),
    priority: z.number().int().optional().describe("Task scheduling priority (lower runs earlier)"),
    taskId: z.string().min(1).optional().describe("Optional explicit task_id override"),
    payload: z.record(z.string(), z.unknown()).optional().describe("Optional structured metadata payload"),
    nowMs: z.number().int().nonnegative().optional().describe("Optional explicit Unix epoch ms timestamp")
  })
  .describe("Ingress request routed by HybridRouter Stage 0 and gatekeepers")
  .meta({ id: "RouteIngressInput", title: "RouteIngressInput" });

export type RouteIngressInput = z.input<typeof RouteIngressInputSchema>;

export type StatusCommandData = {
  readonly totalTasks: number;
  readonly activeTasks: number;
  readonly quarantinedTasks: number;
  readonly vetoedTasks: number;
  readonly tasksByStatus: Record<TaskStatus, number>;
  readonly filterId: string | null;
  readonly task?: TaskRecord;
};

export type QuotaAccountSummary = {
  readonly account_id: string;
  readonly label: string;
  readonly provider: string;
  readonly status: string;
  readonly cooldown_until: number;
  readonly consecutive_opaque_errors: number;
  readonly last_error_code: string | null;
};

export type QuotaBucketSummary = {
  readonly bucket_id: string;
  readonly tier: string;
  readonly hour_epoch: number;
  readonly reserved_tokens: number;
  readonly actual_tokens: number;
  readonly token_limit: number;
  readonly request_count: number;
};

export type QuotaCommandData = {
  readonly provider: string;
  readonly currentHourEpoch: number;
  readonly sleepingTaskCount: number;
  readonly quotaSleepAlertActive: boolean;
  readonly accounts: readonly QuotaAccountSummary[];
  readonly budgetBuckets: readonly QuotaBucketSummary[];
};

export type AboutCommandData = {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly sourceUrl: string;
};

export type RunCommandData = {
  readonly target: string | null;
  readonly args: readonly string[];
  readonly projectId: string;
};

export type ResumeCommandData = {
  readonly taskId: string;
  readonly previousStatus: TaskStatus;
  readonly newStatus: "QUEUED";
  readonly resetWindows: number;
};

export type CancelCommandData = {
  readonly taskId: string;
  readonly previousStatus: TaskStatus;
  readonly newStatus: "FAILED";
  readonly statusReason: "CANCELLED_BY_OPERATOR";
};

export type ApproveCommandData =
  | {
      readonly targetType: "precedent";
      readonly targetId: string;
      readonly status: PrecedentRecord["status"];
      readonly record: PrecedentRecord;
    }
  | {
      readonly targetType: "outbox";
      readonly targetId: string;
      readonly effectKind: string;
      readonly previousStatus: "AWAITING_APPROVAL";
      readonly newStatus: "PENDING";
    };

export type DeterministicCommandResult =
  | {
      readonly kind: "deterministic_cmd";
      readonly command: "status";
      readonly summary: string;
      readonly data: StatusCommandData;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "deterministic_cmd";
      readonly command: "quota";
      readonly summary: string;
      readonly data: QuotaCommandData;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "deterministic_cmd";
      readonly command: "about";
      readonly summary: string;
      readonly data: AboutCommandData;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "deterministic_cmd";
      readonly command: "run";
      readonly summary: string;
      readonly data: RunCommandData;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "deterministic_cmd";
      readonly command: "resume";
      readonly summary: string;
      readonly data: ResumeCommandData;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "deterministic_cmd";
      readonly command: "cancel";
      readonly summary: string;
      readonly data: CancelCommandData;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "deterministic_cmd";
      readonly command: "approve";
      readonly summary: string;
      readonly data: ApproveCommandData;
      readonly llmCalls: 0;
    };

export type RouteIngressResult =
  | DeterministicCommandResult
  | {
      readonly kind: "gatekeeper_confirm";
      readonly projectId: string;
      readonly prompt: string;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "project_inactive";
      readonly projectId: string;
      readonly status: ProjectStatusType;
      readonly reason: string;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "agent_blocked";
      readonly agentId: string | null;
      readonly reason: "MISSING_AGENT_ID" | "AGENT_NOT_FOUND" | "AGENT_DISABLED";
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "loop_blocked";
      readonly projectId: string;
      readonly trippedScope: LoopBreakerScope;
      readonly llmCalls: 0;
    }
  | {
      readonly kind: "enqueue_turn";
      readonly task: TaskRecord;
      readonly project: ProjectRecord;
      readonly agentId: string | null;
      readonly requestedTier: AgentTierType;
      readonly llmCalls: 0;
    };

export type HybridRouterOptions = {
  readonly session: DbSession;
  readonly loopBreaker?: LoopBreaker;
  readonly precedents?: PrecedentGovernancePort;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly sourceUrl?: string;
  readonly appVersion?: string;
  readonly provider?: string;
  readonly loopBreakerLimits?: Partial<LoopBreakerLimits>;
  readonly externalPrRateLimits?: { readonly maxPerHour: number; readonly maxPerDay: number };
};

export interface HybridRouter {
  routeIngress(input: RouteIngressInput): RouteIngressResult;
  parseCommand(rawText: string): ParsedDeterministicCommand | null;
}

const StatusCountRowSchema = z.object({
  status: z.string(),
  cnt: z.number().int().nonnegative()
});

const TaskMinimalRowSchema = z.object({
  task_id: z.string().min(1),
  status: z.string()
});

const AgentLookupRowSchema = z.object({
  agent_id: z.string().min(1),
  status: AgentStatusSchema,
  default_tier: AgentTierSchema
});

const OutboxApprovalRowSchema = z.object({
  outbox_id: z.string().min(1),
  effect_kind: z.string().min(1),
  status: z.string().min(1),
  payload_json: z.string()
});

const QuotaAccountRowSchema = z.object({
  account_id: z.string().min(1),
  label: z.string().min(1),
  provider: z.string().min(1),
  status: z.string().min(1),
  cooldown_until: z.number().int().nonnegative(),
  consecutive_opaque_errors: z.number().int().nonnegative(),
  last_error_code: z.string().nullable()
});

const QuotaBucketRowSchema = z.object({
  bucket_id: z.string().min(1),
  tier: z.string().min(1),
  hour_epoch: z.number().int().nonnegative(),
  reserved_tokens: z.number().int().nonnegative(),
  actual_tokens: z.number().int().nonnegative(),
  token_limit: z.number().int().positive(),
  request_count: z.number().int().nonnegative()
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

function deriveFingerprint(projectId: string, sourceChannel: string, rawText: string): string {
  const hash = createHash("sha256")
    .update(`${projectId}\n${sourceChannel}\n${rawText.trim()}`, "utf8")
    .digest("hex");
  return `ingress:${hash.slice(0, 32)}`;
}

function emptyStatusCounts(): Record<TaskStatus, number> {
  return {
    QUEUED: 0,
    RUNNING: 0,
    SLEEPING_QUOTA: 0,
    RECONCILING: 0,
    CRASHED_UNKNOWN: 0,
    QUARANTINED_MANUAL: 0,
    VETO_BLOCKING: 0,
    COMPLETED: 0,
    FAILED: 0
  };
}

function approveOutboxRowInTx(
  tx: WriteTx,
  outboxId: string,
  senderId: string,
  nowMs: number,
  options: {
    readonly allowExternalPr: boolean;
    readonly requiredEffectKind?: string;
    readonly shaPrefix?: string;
    readonly ackTainted?: boolean;
    readonly externalPrRateLimits?: { readonly maxPerHour: number; readonly maxPerDay: number };
  }
): ApproveCommandData {
  const rawRow = tx
    .prepare("SELECT outbox_id, effect_kind, status, payload_json, external_ack_at FROM outbox_effects WHERE outbox_id = ?")
    .get(outboxId);

  if (rawRow === undefined) {
    throw new ApprovalError(`Outbox effect "${outboxId}" was not found`, {
      code: "OUTBOX_NOT_FOUND",
      details: { outboxId }
    });
  }

  const row = parseOrThrow(OutboxApprovalRowSchema, rawRow, "Invalid outbox_effects row");

  if (
    row.effect_kind !== OutboxEffectKind.NARIN_OPS_ACTION &&
    row.effect_kind !== OutboxEffectKind.GITHUB_EXTERNAL_PR
  ) {
    throw new ApprovalError(
      `Outbox effect "${outboxId}" has non-approvable effect_kind "${row.effect_kind}"`,
      {
        code: "OUTBOX_EFFECT_KIND_MISMATCH",
        details: { outboxId, effectKind: row.effect_kind }
      }
    );
  }

  if (row.effect_kind === OutboxEffectKind.GITHUB_EXTERNAL_PR && !options.allowExternalPr) {
    throw new ApprovalError(
      `Outbox effect "${outboxId}" is github_external_pr; use /approve github_external_pr <id> <sha_prefix>`,
      {
        code: "EXTERNAL_PR_SUBCOMMAND_REQUIRED",
        details: { outboxId }
      }
    );
  }

  if (options.requiredEffectKind !== undefined && row.effect_kind !== options.requiredEffectKind) {
    throw new ApprovalError(
      `Outbox effect "${outboxId}" has effect_kind "${row.effect_kind}", expected "${options.requiredEffectKind}"`,
      {
        code: "OUTBOX_EFFECT_KIND_MISMATCH",
        details: { outboxId, effectKind: row.effect_kind, expectedEffectKind: options.requiredEffectKind }
      }
    );
  }

  const rawExternalAckAt = (rawRow as Record<string, unknown>)["external_ack_at"];
  if (row.status !== OutboxStatus.AWAITING_APPROVAL || (rawExternalAckAt !== null && rawExternalAckAt !== undefined)) {
    throw new ApprovalError(
      `Outbox effect "${outboxId}" has status "${row.status}" and cannot be approved`,
      {
        code: "OUTBOX_NOT_AWAITING_APPROVAL",
        details: { outboxId, status: row.status }
      }
    );
  }

  let parsedRawPayload: unknown;
  try {
    parsedRawPayload = JSON.parse(row.payload_json);
  } catch (err) {
    throw new ValidationError(`Corrupted payload_json on outbox effect "${outboxId}"`, { cause: err });
  }
  const payload = parseOrThrow(OutboxPayloadSchema, parsedRawPayload, "Invalid outbox payload_json");

  if (row.effect_kind === OutboxEffectKind.GITHUB_EXTERNAL_PR) {
    const stagedWhileTainted = payload["staged_while_tainted"] === true;
    if (stagedWhileTainted && options.ackTainted !== true) {
      throw new ApprovalError(
        `External PR "${outboxId}" was staged while tainted and requires --ack-tainted`,
        {
          code: "TAINT_ACK_REQUIRED",
          details: { outboxId }
        }
      );
    }
    const diffSha = typeof payload["diff_sha256"] === "string" ? payload["diff_sha256"] : null;
    if (diffSha === null) {
      throw new ApprovalError(
        `External PR "${outboxId}" is missing required diff_sha256`,
        {
          code: "DIFF_SHA_MISSING",
          details: { outboxId }
        }
      );
    }
    if (!options.shaPrefix || options.shaPrefix.length < 6 || !diffSha.startsWith(options.shaPrefix)) {
      throw new ApprovalError(
        `External PR "${outboxId}" approval requires matching diff_sha256 prefix`,
        {
          code: "DIFF_SHA_MISMATCH",
          details: { outboxId }
        }
      );
    }

    const rateLimits = options.externalPrRateLimits ?? { maxPerHour: 2, maxPerDay: 5 };
    const counts = tx
      .prepare(
        "SELECT " +
          "count(*) FILTER (WHERE updated_at >= ? AND status IN ('PENDING', 'DISPATCHING', 'ACKED', 'FAILED')) AS hourly_pr_count, " +
          "count(*) FILTER (WHERE updated_at >= ? AND status IN ('PENDING', 'DISPATCHING', 'ACKED', 'FAILED')) AS daily_pr_count " +
          "FROM outbox_effects WHERE effect_kind = 'github_external_pr'"
      )
      .get(nowMs - 3_600_000, nowMs - 86_400_000) as { hourly_pr_count: number; daily_pr_count: number } | undefined;

    if (Number(counts?.hourly_pr_count ?? 0) >= rateLimits.maxPerHour) {
      throw new RateLimitError("RateLimitError: rolling hourly external PR approval cap exceeded", {
        details: { outboxId, maxPerHour: rateLimits.maxPerHour }
      });
    }
    if (Number(counts?.daily_pr_count ?? 0) >= rateLimits.maxPerDay) {
      throw new RateLimitError("RateLimitError: rolling daily external PR approval cap exceeded", {
        details: { outboxId, maxPerDay: rateLimits.maxPerDay }
      });
    }
  }

  const updatedPayloadJson = JSON.stringify({
    ...payload,
    approved_by: senderId,
    approved_at_ms: nowMs
  });

  const updateRes = tx
    .prepare(
      `UPDATE outbox_effects
       SET status = 'PENDING', payload_json = ?, updated_at = ?
       WHERE outbox_id = ?
         AND status = 'AWAITING_APPROVAL'
         AND external_ack_at IS NULL
         AND effect_kind IN ('narin_ops_action', 'github_external_pr')`
    )
    .run(updatedPayloadJson, nowMs, outboxId);

  if (Number(updateRes.changes) !== 1) {
    throw new ApprovalError(`Outbox effect "${outboxId}" is no longer AWAITING_APPROVAL`, {
      code: "OUTBOX_NOT_AWAITING_APPROVAL",
      details: { outboxId }
    });
  }

  return {
    targetType: "outbox",
    targetId: outboxId,
    effectKind: row.effect_kind,
    previousStatus: "AWAITING_APPROVAL",
    newStatus: "PENDING"
  };
}

/**
 * Parses a Stage 0 slash command (lowercased with `@bot` suffix stripped), or returns null.
 */
export function parseDeterministicCommand(rawText: string): ParsedDeterministicCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }

  const tokens = trimmed.split(/\s+/);
  const head = tokens[0];
  if (!head || head.length <= 1) {
    return null;
  }

  const normalizedHead = head.slice(1).toLowerCase();
  const atIndex = normalizedHead.indexOf("@");
  const cmdName = atIndex === -1 ? normalizedHead : normalizedHead.slice(0, atIndex);

  const parsedCmd = DeterministicCommandNameSchema.safeParse(cmdName);
  if (!parsedCmd.success) {
    return null;
  }

  return {
    command: parsedCmd.data,
    args: tokens.slice(1)
  };
}

/**
 * Creates the Stage 0 deterministic router enforcing Project Gatekeeper,
 * active agent checks, and pre-insert LoopBreaker gating with zero LLM calls.
 */
export function createHybridRouter(options: HybridRouterOptions): HybridRouter {
  const clock = options.clock ?? new SystemClock();
  const { session, logger, precedents } = options;
  const loopBreaker =
    options.loopBreaker ??
    createLoopBreaker({
      session,
      clock,
      limits: options.loopBreakerLimits,
      logger
    });
  const sourceUrl = options.sourceUrl ?? DEFAULT_SOURCE_URL;
  const appVersion = options.appVersion ?? DEFAULT_APP_VERSION;
  const provider = options.provider ?? DEFAULT_PROVIDER;
  const taskWindowMs =
    options.loopBreakerLimits?.taskMs ??
    options.loopBreaker?.limits?.taskMs ??
    DEFAULT_LOOP_BREAKER_LIMITS.taskMs;
  const externalPrRateLimits = options.externalPrRateLimits ?? { maxPerHour: 2, maxPerDay: 5 };

  const projectRepo = createProjectRepo(session);
  const taskRepo = createTaskRepo(session);

  const clearQuotaSleepAlertsIfNoneRemaining = (tx: WriteTx, timestampMs: number): void => {
    const remaining = tx.prepare("SELECT 1 FROM tasks WHERE status = 'SLEEPING_QUOTA' LIMIT 1").get();
    if (!remaining) {
      tx.prepare(
        `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
         VALUES ('quota_sleep_alert_active', '0', ?)
         ON CONFLICT(meta_key) DO UPDATE SET meta_value = '0', updated_at = excluded.updated_at`
      ).run(timestampMs);
      tx.prepare(
        `INSERT INTO daemon_meta (meta_key, meta_value, updated_at)
         VALUES ('discord_quota_sleep_alert_sent', '0', ?)
         ON CONFLICT(meta_key) DO UPDATE SET meta_value = '0', updated_at = excluded.updated_at`
      ).run(timestampMs);
    }
  };

  const handleDeterministicCommand = (
    parsedCmd: ParsedDeterministicCommand,
    input: {
      readonly projectId: string;
      readonly senderId: string;
      readonly sourceChannel: string;
      readonly nowMs: number;
    }
  ): DeterministicCommandResult => {
    const { command, args } = parsedCmd;
    const { projectId, senderId, sourceChannel, nowMs } = input;

    if (
      (command === "approve" || command === "resume" || command === "cancel") &&
      !HUMAN_COMMAND_CHANNELS.has(sourceChannel)
    ) {
      throw new SecurityError(
        `Command "/${command}" requires an authenticated human channel (cli, discord, http); rejected channel "${sourceChannel}"`,
        {
          code: "HUMAN_CHANNEL_REQUIRED",
          details: { command, sourceChannel }
        }
      );
    }

    if (command === "status") {
      const filterId = args[0] ?? null;
      return session.withReadTx((tx) => {
        const counts = emptyStatusCounts();
        const rows = filterId && !taskRepo.getById(filterId, tx)
          ? tx
              .prepare("SELECT status, COUNT(*) AS cnt FROM tasks WHERE project_id = ? GROUP BY status")
              .all(filterId)
          : tx.prepare("SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status").all();

        let totalTasks = 0;
        for (const rawRow of rows) {
          const row = parseOrThrow(StatusCountRowSchema, rawRow, "Invalid task status count row");
          if (row.status in counts) {
            counts[row.status as TaskStatus] = row.cnt;
          }
          totalTasks += row.cnt;
        }

        const matchedTask = filterId ? taskRepo.getById(filterId, tx) : undefined;
        const activeTasks =
          counts.QUEUED + counts.RUNNING + counts.RECONCILING + counts.SLEEPING_QUOTA;
        const quarantinedTasks = counts.QUARANTINED_MANUAL;
        const vetoedTasks = counts.VETO_BLOCKING;

        return {
          kind: "deterministic_cmd",
          command: "status",
          summary: `total=${totalTasks} active=${activeTasks} quarantined=${quarantinedTasks} vetoed=${vetoedTasks}`,
          data: {
            totalTasks,
            activeTasks,
            quarantinedTasks,
            vetoedTasks,
            tasksByStatus: counts,
            filterId,
            ...(matchedTask ? { task: matchedTask } : {})
          },
          llmCalls: 0
        };
      });
    }

    if (command === "quota") {
      const currentHourEpoch = Math.floor(nowMs / HOUR_MS);
      return session.withReadTx((tx) => {
        const accountRows = tx
          .prepare(
            `SELECT account_id, label, provider, status, cooldown_until, consecutive_opaque_errors, last_error_code
             FROM accounts
             WHERE provider = ?
             ORDER BY priority ASC, last_used_at ASC`
          )
          .all(provider)
          .map((row) => parseOrThrow(QuotaAccountRowSchema, row, "Invalid account row"));

        const bucketRows = tx
          .prepare(
            `SELECT bucket_id, tier, hour_epoch, reserved_tokens, actual_tokens, token_limit, request_count
             FROM budget_buckets
             WHERE hour_epoch = ?
             ORDER BY tier ASC`
          )
          .all(currentHourEpoch)
          .map((row) => parseOrThrow(QuotaBucketRowSchema, row, "Invalid budget_buckets row"));

        const sleepRow = tx
          .prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status = 'SLEEPING_QUOTA'")
          .get() as { readonly cnt?: unknown } | undefined;
        const sleepingTaskCount = Number(sleepRow?.cnt ?? 0);

        const alertRow = tx
          .prepare("SELECT meta_value FROM daemon_meta WHERE meta_key = 'quota_sleep_alert_active'")
          .get() as { readonly meta_value?: unknown } | undefined;
        const quotaSleepAlertActive = alertRow?.meta_value === "1";

        const readyCount = accountRows.filter(
          (a) => a.status === "READY" || (a.status === "COOLDOWN" && a.cooldown_until <= nowMs)
        ).length;

        return {
          kind: "deterministic_cmd",
          command: "quota",
          summary: `provider=${provider} ready_accounts=${readyCount}/${accountRows.length} sleeping_tasks=${sleepingTaskCount}`,
          data: {
            provider,
            currentHourEpoch,
            sleepingTaskCount,
            quotaSleepAlertActive,
            accounts: accountRows,
            budgetBuckets: bucketRows
          },
          llmCalls: 0
        };
      });
    }

    if (command === "about") {
      return {
        kind: "deterministic_cmd",
        command: "about",
        summary: `narin v${appVersion} (AGPL-3.0-or-later) source=${sourceUrl}`,
        data: {
          name: "narin",
          version: appVersion,
          license: "AGPL-3.0-or-later",
          sourceUrl
        },
        llmCalls: 0
      };
    }

    if (command === "run") {
      const target = args[0] ?? null;
      return {
        kind: "deterministic_cmd",
        command: "run",
        summary: target ? `Deterministic run request acknowledged for "${target}"` : "Deterministic /run acknowledged",
        data: {
          target,
          args,
          projectId
        },
        llmCalls: 0
      };
    }

    if (command === "resume") {
      const taskId = args[0];
      if (!taskId) {
        throw new ValidationError("Usage: /resume <taskId>");
      }

      const data = session.withWriteTx((tx): ResumeCommandData => {
        const rawTask = tx.prepare("SELECT task_id, status FROM tasks WHERE task_id = ?").get(taskId);
        if (rawTask === undefined) {
          throw new StorageError(`Unknown task_id: ${taskId}`, {
            code: "TASK_NOT_FOUND",
            details: { taskId }
          });
        }
        const taskRow = parseOrThrow(TaskMinimalRowSchema, rawTask, "Invalid task row");
        if (
          taskRow.status === TaskStatus.COMPLETED ||
          taskRow.status === TaskStatus.RUNNING ||
          taskRow.status === TaskStatus.RECONCILING
        ) {
          throw new ConflictError(`Cannot resume task "${taskId}" from status "${taskRow.status}"`, {
            code: "TASK_CANNOT_RESUME",
            details: { taskId, status: taskRow.status }
          });
        }

        tx.prepare(
          `UPDATE tasks
           SET status = 'QUEUED',
               status_reason = 'RESUMED_BY_OPERATOR',
               llm_turn_count = 0,
               escalation_count = 0,
               recovery_attempts = 0,
               quota_retry_count = 0,
               reconcile_deadline_ms = NULL,
               conflict_detected = 0,
               completed_at = NULL,
               updated_at = ?
           WHERE task_id = ?`
        ).run(nowMs, taskId);

        const resetWindows = loopBreaker.resetTaskWindow(taskId, tx);
        if (taskRow.status === TaskStatus.SLEEPING_QUOTA) {
          clearQuotaSleepAlertsIfNoneRemaining(tx, nowMs);
        }

        return {
          taskId,
          previousStatus: taskRow.status as TaskStatus,
          newStatus: "QUEUED",
          resetWindows
        };
      });

      logger?.info("Operator resumed task via /resume", {
        taskId: data.taskId,
        previousStatus: data.previousStatus,
        resetWindows: data.resetWindows,
        senderId
      });

      return {
        kind: "deterministic_cmd",
        command: "resume",
        summary: `Resumed task ${data.taskId} (${data.previousStatus} -> QUEUED)`,
        data,
        llmCalls: 0
      };
    }

    if (command === "cancel") {
      const taskId = args[0];
      if (!taskId) {
        throw new ValidationError("Usage: /cancel <taskId>");
      }

      const data = session.withWriteTx((tx): CancelCommandData => {
        const rawTask = tx.prepare("SELECT task_id, status FROM tasks WHERE task_id = ?").get(taskId);
        if (rawTask === undefined) {
          throw new StorageError(`Unknown task_id: ${taskId}`, {
            code: "TASK_NOT_FOUND",
            details: { taskId }
          });
        }
        const taskRow = parseOrThrow(TaskMinimalRowSchema, rawTask, "Invalid task row");
        if (taskRow.status === TaskStatus.COMPLETED || taskRow.status === TaskStatus.FAILED) {
          throw new ConflictError(`Task "${taskId}" is already in terminal status "${taskRow.status}"`, {
            code: "TASK_ALREADY_TERMINAL",
            details: { taskId, status: taskRow.status }
          });
        }

        tx.prepare(
          `UPDATE tasks
           SET status = 'FAILED',
               status_reason = 'CANCELLED_BY_OPERATOR',
               reconcile_deadline_ms = NULL,
               completed_at = COALESCE(completed_at, ?),
               updated_at = ?
           WHERE task_id = ?`
        ).run(nowMs, nowMs, taskId);

        tx.prepare(
          `UPDATE executions
           SET status = 'FAILED',
               error_code = COALESCE(error_code, 'CANCELLED_BY_OPERATOR'),
               error_summary = COALESCE(error_summary, 'Cancelled by operator'),
               finished_at = COALESCE(finished_at, ?)
           WHERE task_id = ? AND status IN ('RUNNING', 'RECONCILING')`
        ).run(nowMs, taskId);

        tx.prepare(
          `UPDATE outbox_effects
           SET status = 'FAILED',
               updated_at = ?
           WHERE task_id = ?
             AND status IN ('AWAITING_APPROVAL', 'PENDING', 'DISPATCHING')
             AND external_ack_at IS NULL`
        ).run(nowMs, taskId);

        if (taskRow.status === TaskStatus.SLEEPING_QUOTA) {
          clearQuotaSleepAlertsIfNoneRemaining(tx, nowMs);
        }

        return {
          taskId,
          previousStatus: taskRow.status as TaskStatus,
          newStatus: "FAILED",
          statusReason: "CANCELLED_BY_OPERATOR"
        };
      });

      logger?.info("Operator cancelled task via /cancel", {
        taskId: data.taskId,
        previousStatus: data.previousStatus,
        senderId
      });

      return {
        kind: "deterministic_cmd",
        command: "cancel",
        summary: `Cancelled task ${data.taskId} (${data.previousStatus} -> FAILED)`,
        data,
        llmCalls: 0
      };
    }

    // command === "approve"
    const firstArg = args[0];
    if (!firstArg) {
      throw new ValidationError("Usage: /approve [precedent|deploy|github_external_pr] <id>");
    }

    if (firstArg === "precedent") {
      const proposalId = args[1];
      if (!proposalId) {
        throw new ValidationError("Usage: /approve precedent <proposalId>");
      }
      if (!precedents) {
        throw new ApprovalError("PrecedentGovernancePort is not configured", {
          code: "PRECEDENT_PORT_MISSING"
        });
      }
      const record = precedents.approvePrecedent(proposalId, senderId);
      return {
        kind: "deterministic_cmd",
        command: "approve",
        summary: `Approved precedent ${record.proposal_id}`,
        data: {
          targetType: "precedent",
          targetId: record.proposal_id,
          status: record.status,
          record
        },
        llmCalls: 0
      };
    }

    if (firstArg === "deploy") {
      const outboxId = args[1];
      if (!outboxId) {
        throw new ValidationError("Usage: /approve deploy <outboxId>");
      }
      const data = session.withWriteTx((tx) =>
        approveOutboxRowInTx(tx, outboxId, senderId, nowMs, {
          allowExternalPr: false,
          requiredEffectKind: OutboxEffectKind.NARIN_OPS_ACTION
        })
      );
      return {
        kind: "deterministic_cmd",
        command: "approve",
        summary: `Approved outbox deploy ${outboxId} (AWAITING_APPROVAL -> PENDING)`,
        data,
        llmCalls: 0
      };
    }

    if (firstArg === "github_external_pr") {
      const outboxId = args[1];
      if (!outboxId) {
        throw new ValidationError("Usage: /approve github_external_pr <outboxId> <shaPrefix> [--ack-tainted]");
      }
      const rest = args.slice(2);
      const ackTainted = rest.includes("--ack-tainted");
      const shaPrefix = rest.find((tok) => !tok.startsWith("--"));
      const data = session.withWriteTx((tx) =>
        approveOutboxRowInTx(tx, outboxId, senderId, nowMs, {
          allowExternalPr: true,
          requiredEffectKind: OutboxEffectKind.GITHUB_EXTERNAL_PR,
          shaPrefix,
          ackTainted,
          externalPrRateLimits
        })
      );
      return {
        kind: "deterministic_cmd",
        command: "approve",
        summary: `Approved external PR outbox ${outboxId} (AWAITING_APPROVAL -> PENDING)`,
        data,
        llmCalls: 0
      };
    }

    // Shorthand: /approve <id> (check proposed_precedents first, then outbox_effects)
    const targetId = firstArg;
    const isPrecedentRow = session.withReadTx((tx) =>
      tx.prepare("SELECT 1 FROM proposed_precedents WHERE proposal_id = ?").get(targetId)
    );
    if (isPrecedentRow !== undefined) {
      if (!precedents) {
        throw new ApprovalError("PrecedentGovernancePort is not configured", {
          code: "PRECEDENT_PORT_MISSING"
        });
      }
      const record = precedents.approvePrecedent(targetId, senderId);
      return {
        kind: "deterministic_cmd",
        command: "approve",
        summary: `Approved precedent ${record.proposal_id}`,
        data: {
          targetType: "precedent",
          targetId: record.proposal_id,
          status: record.status,
          record
        },
        llmCalls: 0
      };
    }

    const outboxExists = session.withReadTx((tx) =>
      tx.prepare("SELECT 1 FROM outbox_effects WHERE outbox_id = ?").get(targetId)
    );
    if (outboxExists !== undefined) {
      const data = session.withWriteTx((tx) =>
        approveOutboxRowInTx(tx, targetId, senderId, nowMs, {
          allowExternalPr: false,
          requiredEffectKind: OutboxEffectKind.NARIN_OPS_ACTION
        })
      );
      return {
        kind: "deterministic_cmd",
        command: "approve",
        summary: `Approved outbox ${targetId} (AWAITING_APPROVAL -> PENDING)`,
        data,
        llmCalls: 0
      };
    }

    throw new ApprovalError(`No precedent proposal or outbox effect found for "${targetId}"`, {
      code: "APPROVAL_TARGET_NOT_FOUND",
      details: { targetId }
    });
  };

  return {
    parseCommand: parseDeterministicCommand,

    routeIngress(rawInput: RouteIngressInput): RouteIngressResult {
      const input = parseOrThrow(RouteIngressInputSchema, rawInput, "Invalid RouteIngressInput");
      const nowMs = input.nowMs ?? clock.nowMs();
      if (!Number.isInteger(nowMs) || nowMs < 0) {
        throw new ValidationError(`Invalid nowMs timestamp: ${String(nowMs)}`);
      }

      // Stage 0: Deterministic command routing (0 LLM tokens).
      const parsedCmd = parseDeterministicCommand(input.rawText);
      if (parsedCmd !== null) {
        return handleDeterministicCommand(parsedCmd, {
          projectId: input.projectId,
          senderId: input.senderId,
          sourceChannel: input.sourceChannel,
          nowMs
        });
      }

      // Project Gatekeeper & Agent Active Check (read-only pre-flight).
      const preflight = session.withReadTx((tx) => {
        const project = projectRepo.getById(input.projectId, tx);
        const agentRow = input.agentId
          ? tx
              .prepare("SELECT agent_id, status, default_tier FROM agents_registry WHERE agent_id = ?")
              .get(input.agentId)
          : undefined;
        return { project, agentRow };
      });

      if (preflight.project && preflight.project.status !== ProjectStatus.ACTIVE) {
        return {
          kind: "project_inactive",
          projectId: input.projectId,
          status: preflight.project.status,
          reason: `Project "${input.projectId}" is ${preflight.project.status}`,
          llmCalls: 0
        };
      }

      if ((!preflight.project || !preflight.project.onboarding_confirmed) && !input.onboardingConfirmed) {
        return {
          kind: "gatekeeper_confirm",
          projectId: input.projectId,
          prompt: `Project "${input.projectId}" is not onboarded. Confirm project onboarding before dispatching LLM turns.`,
          llmCalls: 0
        };
      }

      let resolvedAgentId: string | null = null;
      let agentDefaultTier: AgentTierType = AgentTier.FAST;

      if (input.taskKind !== TaskKind.AUDIT_RECOVERY) {
        if (!input.agentId) {
          return {
            kind: "agent_blocked",
            agentId: null,
            reason: "MISSING_AGENT_ID",
            llmCalls: 0
          };
        }
        if (preflight.agentRow === undefined) {
          return {
            kind: "agent_blocked",
            agentId: input.agentId,
            reason: "AGENT_NOT_FOUND",
            llmCalls: 0
          };
        }
        const parsedAgent = parseOrThrow(AgentLookupRowSchema, preflight.agentRow, "Invalid agents_registry row");
        if (parsedAgent.status !== "active") {
          return {
            kind: "agent_blocked",
            agentId: input.agentId,
            reason: "AGENT_DISABLED",
            llmCalls: 0
          };
        }
        resolvedAgentId = parsedAgent.agent_id;
        agentDefaultTier = parsedAgent.default_tier;
      } else if (input.agentId && preflight.agentRow !== undefined) {
        const parsedAgent = parseOrThrow(AgentLookupRowSchema, preflight.agentRow, "Invalid agents_registry row");
        resolvedAgentId = parsedAgent.agent_id;
        agentDefaultTier = parsedAgent.default_tier;
      }

      const dedupFingerprint =
        input.dedupFingerprint ?? deriveFingerprint(input.projectId, input.sourceChannel, input.rawText);
      const resolvedTier = input.requestedTier ?? agentDefaultTier;
      const taskId = input.taskId ?? generateUuidV7(nowMs);
      const payloadJson = JSON.stringify({
        rawText: input.rawText,
        senderId: input.senderId,
        ...(input.payload ?? {})
      });

      return session.withWriteTx((tx): RouteIngressResult => {
        let project = projectRepo.getById(input.projectId, tx);
        if (!project) {
          project = projectRepo.create(
            {
              project_id: input.projectId,
              name: input.projectName ?? input.projectId,
              onboarding_confirmed: true,
              status: ProjectStatus.ACTIVE,
              now_ms: nowMs
            },
            tx
          );
        } else {
          if (project.status !== ProjectStatus.ACTIVE) {
            return {
              kind: "project_inactive",
              projectId: input.projectId,
              status: project.status,
              reason: `Project "${input.projectId}" is ${project.status}`,
              llmCalls: 0
            };
          }
          if (!project.onboarding_confirmed) {
            project =
              projectRepo.confirmOnboarding(input.projectId, true, nowMs, tx) ?? project;
          }
        }

        // Pre-insert LoopBreaker check with taskId: null (fingerprint + global scopes only).
        const lbCheck = loopBreaker.checkAndRecord(
          {
            taskId: null,
            projectId: input.projectId,
            sourceChannel: input.sourceChannel,
            dedupFingerprint,
            priority: input.priority,
            nowMs
          },
          tx
        );

        if (!lbCheck.allowed) {
          return {
            kind: "loop_blocked",
            projectId: input.projectId,
            trippedScope: lbCheck.trippedScope ?? "fingerprint",
            llmCalls: 0
          };
        }

        const task = taskRepo.create(
          {
            task_id: taskId,
            project_id: input.projectId,
            agent_id: resolvedAgentId,
            source_channel: input.sourceChannel,
            dedup_fingerprint: dedupFingerprint,
            task_kind: input.taskKind,
            status: TaskStatus.QUEUED,
            priority: input.priority ?? 100,
            requested_tier: resolvedTier,
            payload_json: payloadJson,
            now_ms: nowMs
          },
          tx
        );

        // Record task-scoped loop_breaker_windows row (wake_count = 1) without double-incrementing fp/global.
        tx.prepare(
          `INSERT INTO loop_breaker_windows (
             window_key, scope_type, source_channel, dedup_fingerprint, project_id, task_id,
             window_start_ms, window_duration_ms, wake_count, tripped_at, updated_at
           ) VALUES (?, 'task', NULL, NULL, ?, ?, ?, ?, 1, NULL, ?)
           ON CONFLICT(window_key) DO UPDATE SET
             window_start_ms = excluded.window_start_ms,
             window_duration_ms = excluded.window_duration_ms,
             wake_count = 1,
             tripped_at = NULL,
             updated_at = excluded.updated_at`
        ).run(`task:${task.task_id}`, input.projectId, task.task_id, nowMs, taskWindowMs, nowMs);

        return {
          kind: "enqueue_turn",
          task,
          project,
          agentId: resolvedAgentId,
          requestedTier: resolvedTier,
          llmCalls: 0
        };
      });
    }
  };
}
