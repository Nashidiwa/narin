import { randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { ValidationError } from "./errors.ts";

declare const BRAND_SYMBOL: unique symbol;

export type Brand<T, B extends string> = T & { readonly [BRAND_SYMBOL]: B };

export type ProjectId = Brand<string, "ProjectId">;
export type TaskId = Brand<string, "TaskId">;
export type ExecId = Brand<string, "ExecId">;
export type AccountId = Brand<string, "AccountId">;
export type OutboxId = Brand<string, "OutboxId">;
export type AgentId = Brand<string, "AgentId">;
export type ProposalId = Brand<string, "ProposalId">;
export type ScheduleId = Brand<string, "ScheduleId">;
export type DebateId = Brand<string, "DebateId">;
export type FileId = Brand<string, "FileId">;

export function brandId<B extends string>(value: string): Brand<string, B> {
  return value as Brand<string, B>;
}

export const ProjectStatus = {
  ACTIVE: "ACTIVE",
  PAUSED: "PAUSED",
  ARCHIVED: "ARCHIVED"
} as const;
export const ProjectStatusSchema = z.enum([
  ProjectStatus.ACTIVE,
  ProjectStatus.PAUSED,
  ProjectStatus.ARCHIVED
]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

/**
 * Exact 9 canonical task states. WARN_DEGRADED is explicitly NOT a task state.
 */
export const TaskStatus = {
  QUEUED: "QUEUED",
  RUNNING: "RUNNING",
  SLEEPING_QUOTA: "SLEEPING_QUOTA",
  RECONCILING: "RECONCILING",
  CRASHED_UNKNOWN: "CRASHED_UNKNOWN",
  QUARANTINED_MANUAL: "QUARANTINED_MANUAL",
  VETO_BLOCKING: "VETO_BLOCKING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED"
} as const;
export const TaskStatusSchema = z.enum([
  TaskStatus.QUEUED,
  TaskStatus.RUNNING,
  TaskStatus.SLEEPING_QUOTA,
  TaskStatus.RECONCILING,
  TaskStatus.CRASHED_UNKNOWN,
  TaskStatus.QUARANTINED_MANUAL,
  TaskStatus.VETO_BLOCKING,
  TaskStatus.COMPLETED,
  TaskStatus.FAILED
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskKind = {
  STANDARD: "standard",
  AUDIT_RECOVERY: "audit_recovery",
  PROBE_ANOMALY: "probe_anomaly"
} as const;
export const TaskKindSchema = z.enum([
  TaskKind.STANDARD,
  TaskKind.AUDIT_RECOVERY,
  TaskKind.PROBE_ANOMALY
]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const SourceChannel = {
  CLI: "cli",
  DISCORD: "discord",
  HTTP: "http",
  CRON: "cron",
  MCP: "mcp",
  RECOVERY: "recovery"
} as const;
export const SourceChannelSchema = z.enum([
  SourceChannel.CLI,
  SourceChannel.DISCORD,
  SourceChannel.HTTP,
  SourceChannel.CRON,
  SourceChannel.MCP,
  SourceChannel.RECOVERY
]);
export type SourceChannel = z.infer<typeof SourceChannelSchema>;

export const ExecutionKind = {
  LOCAL_TURN: "local_turn",
  LOCAL_SCRIPT: "local_script",
  REMOTE_ANTIGRAVITY: "remote_antigravity",
  AUDIT_RECOVERY: "audit_recovery"
} as const;
export const ExecutionKindSchema = z.enum([
  ExecutionKind.LOCAL_TURN,
  ExecutionKind.LOCAL_SCRIPT,
  ExecutionKind.REMOTE_ANTIGRAVITY,
  ExecutionKind.AUDIT_RECOVERY
]);
export type ExecutionKind = z.infer<typeof ExecutionKindSchema>;

export const ExecutionStatus = {
  RUNNING: "RUNNING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  QUOTA_EXHAUSTED: "QUOTA_EXHAUSTED",
  VETOED: "VETOED",
  CRASHED_UNKNOWN: "CRASHED_UNKNOWN",
  RECONCILING: "RECONCILING"
} as const;
export const ExecutionStatusSchema = z.enum([
  ExecutionStatus.RUNNING,
  ExecutionStatus.COMPLETED,
  ExecutionStatus.FAILED,
  ExecutionStatus.QUOTA_EXHAUSTED,
  ExecutionStatus.VETOED,
  ExecutionStatus.CRASHED_UNKNOWN,
  ExecutionStatus.RECONCILING
]);
export type ExecutionStatus = z.infer<typeof ExecutionStatusSchema>;

export const HeartbeatPhase = {
  PLANNING: "planning",
  CODING: "coding",
  TESTING: "testing",
  FINALIZING: "finalizing"
} as const;
export const HeartbeatPhaseSchema = z.enum([
  HeartbeatPhase.PLANNING,
  HeartbeatPhase.CODING,
  HeartbeatPhase.TESTING,
  HeartbeatPhase.FINALIZING
]);
export type HeartbeatPhase = z.infer<typeof HeartbeatPhaseSchema>;

export const AgentRole = {
  LIAISON: "liaison",
  DISPATCHER: "dispatcher",
  AUDITOR: "auditor",
  WORKER: "worker"
} as const;
export const AgentRoleSchema = z.enum([
  AgentRole.LIAISON,
  AgentRole.DISPATCHER,
  AgentRole.AUDITOR,
  AgentRole.WORKER
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentTier = {
  FAST: "fast",
  MEDIUM: "medium",
  HEAVY: "heavy"
} as const;
export const AgentTierSchema = z.enum([
  AgentTier.FAST,
  AgentTier.MEDIUM,
  AgentTier.HEAVY
]);
export type AgentTier = z.infer<typeof AgentTierSchema>;

export const AccountStatus = {
  READY: "READY",
  COOLDOWN: "COOLDOWN",
  DISABLED: "DISABLED"
} as const;
export const AccountStatusSchema = z.enum([
  AccountStatus.READY,
  AccountStatus.COOLDOWN,
  AccountStatus.DISABLED
]);
export type AccountStatus = z.infer<typeof AccountStatusSchema>;

export const OutboxStatus = {
  AWAITING_APPROVAL: "AWAITING_APPROVAL",
  PENDING: "PENDING",
  DISPATCHING: "DISPATCHING",
  ACKED: "ACKED",
  RECOVERED_SUPPRESSED: "RECOVERED_SUPPRESSED",
  FAILED: "FAILED",
  REJECTED: "REJECTED"
} as const;
export const OutboxStatusSchema = z.enum([
  OutboxStatus.AWAITING_APPROVAL,
  OutboxStatus.PENDING,
  OutboxStatus.DISPATCHING,
  OutboxStatus.ACKED,
  OutboxStatus.RECOVERED_SUPPRESSED,
  OutboxStatus.FAILED,
  OutboxStatus.REJECTED
]);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

export const OutboxEffectKind = {
  DISCORD_NOTICE: "discord_notice",
  HTTP_CALLBACK: "http_callback",
  ANTIGRAVITY_DISPATCH: "antigravity_dispatch",
  NARIN_OPS_ACTION: "narin_ops_action",
  GITHUB_EXTERNAL_PR: "github_external_pr"
} as const;
export const OutboxEffectKindSchema = z.enum([
  OutboxEffectKind.DISCORD_NOTICE,
  OutboxEffectKind.HTTP_CALLBACK,
  OutboxEffectKind.ANTIGRAVITY_DISPATCH,
  OutboxEffectKind.NARIN_OPS_ACTION,
  OutboxEffectKind.GITHUB_EXTERNAL_PR
]);
export type OutboxEffectKind = z.infer<typeof OutboxEffectKindSchema>;

/**
 * Auditor verdict severity only; WARN_DEGRADED is never a task state.
 */
export const AuditorVerdictSeverity = {
  NONE: "NONE",
  WARN_DEGRADED: "WARN_DEGRADED",
  VETO_BLOCKING: "VETO_BLOCKING"
} as const;
export const AuditorVerdictSeveritySchema = z.enum([
  AuditorVerdictSeverity.NONE,
  AuditorVerdictSeverity.WARN_DEGRADED,
  AuditorVerdictSeverity.VETO_BLOCKING
]);
export type AuditorVerdictSeverity = z.infer<typeof AuditorVerdictSeveritySchema>;

const HEX_CHARS = "0123456789abcdef";

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS[(b >> 4) & 0x0f]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

/**
 * Generates an RFC 9562 time-ordered UUIDv7 string from the given Unix epoch milliseconds.
 */
export function generateUuidV7(nowMs: number = Date.now()): string {
  if (!Number.isFinite(nowMs) || nowMs < 0 || nowMs > 0xffff_ffff_ffff) {
    throw new ValidationError(`Invalid timestamp for UUIDv7: ${String(nowMs)}`);
  }
  const ts = Math.trunc(nowMs);
  const bytes = new Uint8Array(16);
  const rand = randomBytes(10);

  // 48-bit big-endian Unix timestamp in milliseconds
  bytes[0] = Math.floor(ts / 0x100_0000_0000) & 0xff;
  bytes[1] = Math.floor(ts / 0x1_0000_0000) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;

  bytes.set(rand, 6);
  // Version 7 (0111)
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  // Variant 10xx
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
