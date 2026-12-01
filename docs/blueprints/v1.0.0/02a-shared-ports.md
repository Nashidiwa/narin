# Blueprint 02a — Validation Standard & Shared Port Interfaces (`src/shared/ports.ts`)

> **Provenance:** Split from legacy `Blueprint 02` (§1, §5) into `v1.0.0` baseline ([`./README.md`](./README.md)), amended additively per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.2–§1.4, §2.4), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1.4, §2, §3.2), [`../../roadmap/v1.0.0/01-runtime-and-storage.md`](../../roadmap/v1.0.0/01-runtime-and-storage.md), [`../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md`](../../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), [`../../adr/ADR-0022-github-identity-and-bot-account.md`](../../adr/ADR-0022-github-identity-and-bot-account.md), [`../../adr/ADR-0023-companion-dashboard-v1-scope.md`](../../adr/ADR-0023-companion-dashboard-v1-scope.md), [`../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md).

---

## 1. Validation & Wire-Contract Standard (`Zod v4`)

All MCP tools, WebSocket bridge frames, and HTTP API payloads are defined once in **TypeScript using `Zod v4`** (`import { z } from "zod/v4"`) and exported to JSON Schema via native **`z.toJSONSchema(schema)`**. `zod@^3`, `zod-to-json-schema`, and `zod/v4-mini` are banned. Every trust boundary calls `.safeParse()` and maps failures deterministically to JSON-RPC `-32602` or HTTP `400` without unchecked casts.


---

## 2. `src/shared/ports.ts` TypeScript Interfaces (`FORK-1`..`FORK-9` & Runtime Ports)

All interfaces conform strictly to `erasableSyntaxOnly: true` and `verbatimModuleSyntax: true` (`as const` unions, zero `enum`, zero `namespace`). `src/shared/sqlite.ts` exports synchronous `ReadTx`, `WriteTx`, and `DbSession` (`withWriteTx` uses `SAVEPOINT` re-entrancy or explicit `tx: WriteTx` passing so composed slice calls never trigger nested `BEGIN IMMEDIATE`).

```ts
import type { IncomingMessage, ServerResponse } from "node:http";
import type { z } from "zod/v4";

export type BridgeDispatchRequest = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly task_id: string;
  readonly project_id: string;
  readonly idempotency_key: string;
  readonly account_id: string;
  readonly prompt: string;
  readonly repo_ref: string;
  readonly permissions_allow: readonly string[];
  readonly timeout_ms: number;
  readonly stream_idle_timeout_ms: number;
  readonly harness_id?: string;
  readonly model_hint?: string;
};

export type BridgeHeartbeatEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly phase: "planning" | "coding" | "testing" | "finalizing";
  readonly stream_events_delta: number;
  readonly elapsed_ms: number;
  readonly sent_at_ms: number;
};

export type BridgeCompletionEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly account_id: string;
  readonly status: "SUCCEEDED" | "FAILED" | "ABORTED";
  readonly exit_code: number;
  readonly command: string;
  readonly summary: string;
  readonly diff_stat: string;
  readonly evidence_chunk_utf8: string;
  readonly evidence_truncated: boolean;
  readonly finished_at_ms: number;
};

export type BridgeQuotaEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly account_id: string;
  readonly retry_after_ms: number | null;
  readonly opaque_error: boolean;
  readonly error_code: string;
  readonly error_kind?: string;
  readonly occurred_at_ms: number;
};

export type BridgePausedSleepEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly detected_jump_ms: number;
  readonly action_taken: "ABORTED_LOCAL_CHILD" | "PAUSED";
  readonly occurred_at_ms: number;
};

export type BridgeQueryJobResult = {
  readonly request_id: string;
  readonly idempotency_key: string;
  readonly job_id: string;
  readonly state: "UNKNOWN" | "RECEIVED" | "RUNNING" | "COMPLETED" | "FAILED" | "ABORTED" | "QUOTA_EXHAUSTED" | "PAUSED_SLEEP";
  readonly result?: BridgeCompletionEvent;
  readonly quota?: BridgeQuotaEvent;
  readonly responded_at_ms: number;
};

export type BridgeExecStartedEvent = {
  readonly job_id: string;
  readonly exec_id: string;
  readonly idempotency_key: string;
  readonly account_id: string;
  readonly worktree_path: string;
  readonly started_at_ms: number;
};

// FORK-1: VPS <-> Workstation NAT Traversal Boundary
export interface WorkerBridgePort {
  dispatchJob(req: BridgeDispatchRequest): Promise<{ readonly deliveredAtMs: number; readonly workerId: string }>;
  abortJob(jobId: string, execId: string, reason: string): Promise<void>;
  queryJob(idempotencyKey: string, jobId: string): Promise<BridgeQueryJobResult>;
  onExecStarted(cb: (event: BridgeExecStartedEvent) => void): () => void;
  onHeartbeat(cb: (event: BridgeHeartbeatEvent) => void): () => void;
  onComplete(cb: (event: BridgeCompletionEvent) => void): () => void;
  onQuotaExhausted(cb: (event: BridgeQuotaEvent) => void): () => void;
  onPausedSleep(cb: (event: BridgePausedSleepEvent) => void): () => void;
  onWorkerOffline?(cb: (workerId: string, reason: string) => void): () => void;
  isWorkerConnected(workerId?: string): boolean;
}

// FORK-2: Workstation Headless Executor & Multi-Profile Boundary
export type ExecutorCallbacks = {
  readonly onStarted: (worktreePath: string, startedAtMs: number) => void;
  readonly onHeartbeat: (event: BridgeHeartbeatEvent) => void;
  readonly onQuotaExhausted: (event: BridgeQuotaEvent) => void;
  readonly onPausedSleep: (event: BridgePausedSleepEvent) => void;
};

export interface WorkstationExecutorAdapter {
  executeJob(req: BridgeDispatchRequest, callbacks: ExecutorCallbacks): Promise<BridgeCompletionEvent>;
  abortJob(jobId: string, reason: string): Promise<void>;
  queryLocalJob(idempotencyKey: string): Promise<BridgeQueryJobResult>;
  cleanupWorktree(jobId: string): Promise<void>;
}

export interface AccountCredentialProvider {
  supportsMultiProfile(): boolean;
  getActiveProfile(): string;
  prepareProfile(accountId: string, provider?: string): Promise<{ readonly profileRef: string; readonly envOverrides: Record<string, string> }>;
  listProfiles(provider?: string): readonly string[];
}

// FORK-3: Liaison Channel Adapter Boundary
export type OutboundChannelNotice = {
  readonly severity: "INFO" | "WARN" | "CRITICAL";
  readonly title: string;
  readonly body: string;
  readonly channel_id?: string;
  readonly task_id?: string;
  readonly evidence_path?: string;
  readonly idempotency_key?: string;
};

export type InboundChannelCommand = {
  readonly channel: "cli" | "discord" | "http";
  readonly sender_id: string;
  readonly command: "status" | "run" | "approve" | "resume" | "cancel" | "quota" | "about";
  readonly args: readonly string[];
  readonly project_id?: string;
  readonly received_at_ms: number;
};

export interface ChannelAdapterPort {
  readonly channelId: "cli" | "discord" | "http";
  start(): Promise<void>;
  stop(): Promise<void>;
  sendNotice(notice: OutboundChannelNotice): Promise<{ readonly remoteRef: string }>;
  onCommand(handler: (cmd: InboundChannelCommand) => Promise<string>): void;
}

export interface ChannelAdapterRegistry {
  register(adapter: ChannelAdapterPort): void;
  get(channelId: "cli" | "discord" | "http"): ChannelAdapterPort | undefined;
  broadcastNotice(notice: OutboundChannelNotice, channels?: readonly ("cli" | "discord" | "http")[]): Promise<readonly { readonly channelId: "cli" | "discord" | "http"; readonly remoteRef: string }[]>;
  startAll(): Promise<void>;
  stopAll(): Promise<void>;
}

// FORK-4: Rolling Precedents Write Governance Boundary
export type PrecedentProposalInput = {
  readonly rule_text: string;
  readonly rationale: string;
  readonly source_task_id?: string;
  readonly source_exec_id?: string;
};

export type PrecedentRecord = {
  readonly proposal_id: string;
  readonly source_task_id: string | null;
  readonly source_exec_id: string | null;
  readonly rule_text: string;
  readonly rationale: string;
  readonly status: "PENDING" | "APPROVED" | "REJECTED";
  readonly decided_by: string | null;
  readonly decided_at: number | null;
  readonly created_at: number;
};

export interface PrecedentGovernancePort {
  readCoreRules(): string;
  readRollingPrecedents(): readonly string[];
  submitPrecedent(input: PrecedentProposalInput): PrecedentRecord;
  approvePrecedent(proposalId: string, decidedBy: string): PrecedentRecord;
  rejectPrecedent(proposalId: string, decidedBy: string): PrecedentRecord;
  listPendingPrecedents(): readonly PrecedentRecord[];
}

// Slice 04 LLM Transport Port (with ADR-0028 backward-compatible seams)
export type LlmPrivacyTier = "zdr_strict" | "standard" | "public_ok";

export type LlmTransportErrorKind =
  | "TRANSIENT_RATE_LIMIT"
  | "PROVIDER_OVERLOADED"
  | "DAILY_QUOTA_EXHAUSTED"
  | "BILLING_EXHAUSTED"
  | "AUTH_INVALID"
  | "SCHEMA_OR_CONTEXT_ERROR"
  | "NETWORK_TRANSIENT";

export type LlmTransportError = {
  readonly kind: LlmTransportErrorKind;
  readonly provider_id: string;
  readonly endpoint_id?: string;
  readonly http_status: number | null;
  readonly retry_after_ms: number | null;
  readonly reset_at_ms: number | null;
  readonly pre_first_byte: boolean;
  readonly message: string;
};

export type LlmConversationMessage = {
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly tool_call_id?: string;
  readonly provider_meta?: Record<string, unknown>;
};

export type LlmCompletionRequest = {
  readonly tier: "fast" | "medium" | "heavy";
  readonly system_prompt: string;
  readonly user_prompt: string;
  readonly messages?: readonly LlmConversationMessage[];
  readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }[];
  readonly max_tokens: number;
  readonly response_schema?: z.ZodType;
  readonly model_hint?: string;
  readonly endpoint_id?: string;
  readonly privacy_tier?: LlmPrivacyTier;
  readonly tainted_context?: boolean;
  readonly idempotency_key?: string;
};

export type LlmCompletionResult = {
  readonly raw_text: string;
  readonly parsed_json: unknown;
  readonly tool_calls: readonly {
    readonly call_id?: string;
    readonly name: string;
    readonly arguments: unknown;
    readonly provider_meta?: Record<string, unknown>;
  }[];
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

export interface LlmTransportPort {
  completeTurn(request: LlmCompletionRequest, signal: AbortSignal): Promise<LlmCompletionResult>;
}

// Slice 01 Shared SSRF-Hardened Egress Port (src/shared/ssrf.ts)
export type SsrfEgressPolicy = "public_https" | "loopback_allowlisted" | "private_lan_allowlisted";

export type SsrfHttpRequestOptions = {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly policy?: SsrfEgressPolicy;
  readonly allowlistedHosts?: readonly string[];
  readonly daemonHttpHost?: string;
  readonly daemonHttpPort?: number;
  readonly maxRedirects: number;
  readonly maxBodyBytes: number;
  readonly maxDecompressedBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
};

export type SsrfResponseStream = {
  readonly finalUrl: string;
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bodyBuffer: Buffer;
  readonly truncated: boolean;
};

export interface SafeEgressClient {
  fetchSafe(opts: SsrfHttpRequestOptions): Promise<SsrfResponseStream>;
}

// Slice 02 Mutual-Exclusion Execution Slot Lock (shared between LocalChildRunner and packs.web DOM parsing)
export interface ExecutionSlotLockPort {
  acquire(owner: "local_script" | "web_dom_parse", signal?: AbortSignal): Promise<() => void>;
  isLocked(): boolean;
  currentOwner(): "local_script" | "web_dom_parse" | null;
}

// Slice 06 / FORK-6 Allowlisted 6-Subcommand Host Operations Shim Port (narin.service hard-rejected on mutating calls)
export type HostOpsStatusResult = {
  readonly exitCode: number;
  readonly serviceName: string;
  readonly activeState: string;
  readonly subState: string;
  readonly result: string;
  readonly mainPid: number;
  readonly currentSha256: string | null;
};

export type HostOpsStageResult = {
  readonly exitCode: number;
  readonly appId: string;
  readonly artifactSha256: string;
  readonly stagedPath: string;
  readonly smokePassed: boolean;
  readonly output: string;
};

export type HostOpsPromoteResult = {
  readonly exitCode: number;
  readonly appId: string;
  readonly artifactSha256: string;
  readonly swapped: boolean;
  readonly outcome: "PROMOTED" | "ROLLED_BACK" | "FAILED";
  readonly activeSha256: string | null;
  readonly probeSeconds: number;
  readonly output: string;
};

export type HostOpsRollbackResult = {
  readonly exitCode: number;
  readonly appId: string;
  readonly activeSha256: string | null;
  readonly output: string;
};

export interface HostOpsShimPort {
  status(serviceName: string): Promise<HostOpsStatusResult>;
  readLogs(serviceName: string, tailLines: number): Promise<{ readonly exitCode: number; readonly lines: readonly string[] }>;
  restartService(serviceName: string): Promise<{ readonly exitCode: number; readonly output: string }>;
  stageDeploy(appId: string, artifactSha256: string): Promise<HostOpsStageResult>;
  promoteProd(appId: string, artifactSha256: string, probeSeconds?: number): Promise<HostOpsPromoteResult>;
  rollbackProd(appId: string): Promise<HostOpsRollbackResult>;
}

// Slice 07 Lazy-Loaded Optional ToolPackPort Boundary
export type UserIntentProvenance = {
  readonly channel: "cli" | "discord" | "http";
  readonly senderId: string;
  readonly receivedAtMs: number;
};

export type ToolExecutionContext = {
  readonly taskId: string;
  readonly execId: string;
  readonly turnId: string;
  readonly sourceChannel: "cli" | "discord" | "http" | "cron" | "mcp" | "recovery";
  readonly taintedContext: boolean;
  readonly isScheduledCron: boolean;
  readonly userIntentProvenance: UserIntentProvenance | null;
  readonly executionSlotLock: ExecutionSlotLockPort;
};

export type ToolPackDescriptor<TIn extends z.ZodType, TOut extends z.ZodType> = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: TIn;
  readonly outputSchema: TOut;
  readonly mutating: boolean;
  readonly allowedWhenTainted: boolean;
  execute(ctx: ToolExecutionContext, input: z.infer<TIn>, signal: AbortSignal): Promise<z.infer<TOut>>;
};

export type ErasedToolPackDescriptor = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly mutating: boolean;
  readonly allowedWhenTainted: boolean;
  execute(ctx: ToolExecutionContext, input: unknown, signal: AbortSignal): Promise<unknown>;
};

export interface ToolPackPort {
  readonly packId: "web" | "github" | "ops_deploy";
  tools(): readonly ErasedToolPackDescriptor[];
  dispose?(): Promise<void>;
}

// FORK-8 Stateless HTTPS Web Search Adapter Port (packs.web)
export type SearchProviderId = "tavily" | "exa" | "brave" | "remote_searxng";

export type SearchResultItem = {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
};

export interface SearchProviderPort {
  readonly providerId: SearchProviderId;
  search(
    input: { readonly query: string; readonly maxResults: number },
    signal: AbortSignal
  ): Promise<{
    readonly provider: SearchProviderId;
    readonly tainted: true;
    readonly results: readonly SearchResultItem[];
  }>;
}

// FORK-7 GitHub Automation Port (RS256 1-hr App primary + opt-in bot_account external fork/PR w/ R2-9 gates)
export type GitHubDeniedScope =
  | "workflows:write"
  | "administration:write"
  | "secrets:write"
  | "organization_administration:write";

export type GitHubInstallationToken = {
  readonly token: string;
  readonly expiresAtIso: string;
  readonly deniedScopes: readonly GitHubDeniedScope[];
};

export type GitHubThreadReadResult = {
  readonly tainted: true;
  readonly kind: "issue" | "pull_request";
  readonly title: string;
  readonly body: string;
  readonly author: string;
  readonly comments: readonly { readonly author: string; readonly body: string }[];
};

export type ExternalForkPrStageRequest = {
  readonly upstreamOwner: string;
  readonly upstreamRepo: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly title: string;
  readonly body: string;
  readonly unifiedDiff: string;
};

export interface GitHubPort {
  mintInstallationToken(owner: string, repo: string): Promise<GitHubInstallationToken>;
  searchRepositories(
    query: string,
    limit: number,
    signal: AbortSignal
  ): Promise<{
    readonly tainted: true;
    readonly items: readonly {
      readonly full_name: string;
      readonly html_url: string;
      readonly description: string | null;
      readonly stars: number;
    }[];
  }>;
  readIssueOrPr(owner: string, repo: string, number: number, signal: AbortSignal): Promise<GitHubThreadReadResult>;
  createOwnedBranchAndPr(req: {
    readonly owner: string;
    readonly repo: string;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly title: string;
    readonly body: string;
    readonly files: readonly { readonly path: string; readonly contentUtf8: string }[];
  }): Promise<{ readonly prNumber: number; readonly htmlUrl: string }>;
  mergeOwnedPr(req: {
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
    readonly mergeMethod: "squash" | "merge" | "rebase";
  }): Promise<{ readonly merged: boolean; readonly sha: string }>;
  stageExternalForkPr(req: ExternalForkPrStageRequest): Promise<{
    readonly outboxId: string;
    readonly status: "AWAITING_APPROVAL";
    readonly diffBytes: number;
    readonly secretScanPassed: boolean;
  }>;
  executeApprovedExternalForkPr(
    outboxId: string,
    idempotencyKey: string
  ): Promise<{ readonly forkFullName: string; readonly prNumber: number; readonly htmlUrl: string }>;
}

// FORK-9 Static EN/VI Companion Micro-UI & Read-Only SSE Port (v1.1.0 extends to Interactive Web Liaison)
export type DashboardTelemetryEvent = {
  readonly type: "task_state" | "quota_pool" | "wal_health" | "heartbeat";
  readonly payload: Record<string, unknown>;
  readonly emittedAtMs: number;
};

export interface DashboardUiPort {
  readonly enabled: boolean;
  mountRoutes(registerRoute: (method: "GET", path: string, handler: (req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => void) => void): void;
  publishTelemetryEvent(event: DashboardTelemetryEvent): void;
  dispose(): Promise<void>;
}
```
