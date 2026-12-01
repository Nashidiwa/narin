import type { BudgetBreaker } from "./budget-breaker.ts";
import type { LoopBreaker } from "./loop-breaker.ts";

export { type ExecutionSlotLockPort } from "../../shared/index.ts";

export {
  ChildAllowlistRuleSchema,
  ChildAllowlistSchema,
  DEFAULT_CHILD_MAX_OLD_SPACE_MB,
  DEFAULT_CHILD_TIMEOUT_MS,
  DEFAULT_KILL_GRACE_MS,
  buildSanitizedChildEnv,
  createExecutionSlotLock,
  createLocalChildRunner,
  type ChildAllowlist,
  type ChildAllowlistRule,
  type LocalChildRunInput,
  type LocalChildRunResult,
  type LocalChildRunner,
  type LocalChildRunnerOptions
} from "./child-runner.ts";

export {
  DEFAULT_LOOP_BREAKER_LIMITS,
  LoopBreakerCheckInputSchema,
  LoopBreakerInternalReasonSchema,
  LoopBreakerLimitsSchema,
  checkAndRecordLoopBreaker,
  createLoopBreaker,
  type CheckAndRecordLoopBreakerOptions,
  type CreateLoopBreakerOptions,
  type LoopBreaker,
  type LoopBreakerCheckInput,
  type LoopBreakerCheckResult,
  type LoopBreakerInternalReason,
  type LoopBreakerLimits,
  type LoopBreakerScope
} from "./loop-breaker.ts";

export {
  ReconcileTokensInputSchema,
  ReconcileTokensOutcomeSchema,
  ReserveTokensInputSchema,
  TierHourlyLimitsSchema,
  createBudgetBreaker,
  reconcileBudgetTokens,
  reserveBudgetTokens,
  type BudgetBreaker,
  type CreateBudgetBreakerOptions,
  type ReconcileBudgetTokensOptions,
  type ReconcileTokensInput,
  type ReconcileTokensOutcome,
  type ReconcileTokensResult,
  type ReserveBudgetTokensOptions,
  type ReserveTokensInput,
  type TierHourlyLimits,
  type TokenReservation
} from "./budget-breaker.ts";

export type CircuitBreakers = {
  readonly loop: LoopBreaker;
  readonly budget: BudgetBreaker;
};

export type CreateCircuitBreakersOptions = {
  readonly loop: LoopBreaker;
  readonly budget: BudgetBreaker;
};

/**
 * Bundles the LoopBreaker and BudgetBreaker instances for downstream slices.
 */
export function createCircuitBreakers(options: CreateCircuitBreakersOptions): CircuitBreakers {
  return {
    loop: options.loop,
    budget: options.budget
  };
}

export {
  NoticeEffectKindSchema,
  OutboxEffectRowSchema,
  OutboxPayloadSchema,
  StageExecutionAndOutboxInputSchema,
  StageInitialStatusSchema,
  StageNoticeOutboxInputSchema,
  UnackedRemoteOutboxRowSchema,
  claimPendingOutbox,
  createOutboxDispatcher,
  listUnackedRemoteOutbox,
  recordOutboxAck,
  stageExecutionAndOutbox,
  stageNoticeOutbox,
  suppressUnackedNotifications,
  type DbReadTarget,
  type DbWriteTarget,
  type NoticeEffectKind,
  type OutboxDispatcher,
  type OutboxDispatcherOptions,
  type OutboxEffectRecord,
  type OutboxPayload,
  type RecordAckInput,
  type RecordOutboxAckOptions,
  type StageExecutionAndOutboxInput,
  type StageExecutionAndOutboxResult,
  type StageInitialStatus,
  type StageNoticeOutboxInput,
  type StageNoticeOutboxResult,
  type UnackedRemoteOutboxRecord
} from "./outbox.ts";

export {
  DEFAULT_RECONCILE_WINDOW_MS,
  createBootRecoveryGate,
  enforceReconcileDeadlines,
  runBootRecoveryGate,
  type BootRecoveryGate,
  type BootRecoveryOptions,
  type BootRecoveryResult,
  type EnforceReconcileDeadlinesOptions
} from "./boot-recovery.ts";

export {
  CLEAN_SHUTDOWN_FILENAME,
  DEFAULT_SHUTDOWN_DRAIN_GRACE_MS,
  createShutdownController,
  type ShutdownControllerOptions,
  type ShutdownHandler,
  type ShutdownResult
} from "./shutdown.ts";
