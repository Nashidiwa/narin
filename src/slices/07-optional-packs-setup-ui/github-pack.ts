import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import {
  ApprovalError,
  ConfigError,
  IdempotencyError,
  RateLimitError,
  SecurityError,
  SystemClock,
  ValidationError,
  createSafeEgressClient,
  type Clock,
  type DbSession,
  type ExternalForkPrStageRequest,
  type GitHubDeniedScope,
  type GitHubInstallationToken,
  type GitHubPort,
  type GitHubThreadReadResult,
  type Logger,
  type SafeEgressClient,
  type ToolExecutionContext,
  type ToolPackPort,
  type WriteTx
} from "../../shared/index.ts";
import {
  claimPendingOutbox,
  recordOutboxAck,
  stageExecutionAndOutbox
} from "../02-guardrails-and-recovery/index.ts";
import {
  latchTaintedContext,
  wrapUntrustedExternalContent,
  type TurnSecurityContext
} from "../04-llm-gateway-and-council/index.ts";

export const DENIED_GITHUB_SCOPES: readonly GitHubDeniedScope[] = [
  "workflows:write",
  "administration:write",
  "secrets:write",
  "organization_administration:write"
] as const;

export const DEFAULT_MAX_DIFF_BYTES = 65_536;
export const DEFAULT_MAX_EXTERNAL_PRS_PER_HOUR = 2;
export const DEFAULT_MAX_EXTERNAL_PRS_PER_DAY = 5;
export const DEFAULT_GITHUB_TIMEOUT_MS = 10_000;
export const DEFAULT_GITHUB_MAX_BODY_BYTES = 1_048_576;

const GIT_SHA_PATTERN = new RegExp("^[a-f0-9]{40}(?:[a-f0-9]{24})?$");
const GITHUB_OWNER_PATTERN = new RegExp("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$");
const GITHUB_REPO_PATTERN = new RegExp("^(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$");
const FORBIDDEN_DIFF_PATH_RE = new RegExp(
  "(?:^|/)(?:\\.env[^/]*|\\.git/|\\.github/(?:workflows|actions)/|\\.gitmodules$|\\.gitattributes$|\\.husky/|.*\\.(?:pem|key)$)",
  "i"
);
const PULL_REQUEST_TARGET_RE = /\bpull_request_target\b/;
const GIT_BRANCH_FORBIDDEN_CHAR_RE = /[\x00-\x20\x7f~^:?*[\]\\]/;

function isValidGitBranchName(branch: string): boolean {
  if (branch.length === 0 || branch.length > 128) {
    return false;
  }
  if (
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith("-") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("//") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    GIT_BRANCH_FORBIDDEN_CHAR_RE.test(branch)
  ) {
    return false;
  }
  const segments = branch.split("/");
  return !segments.some((seg) => seg.length === 0 || seg === "." || seg === ".." || seg.endsWith(".lock"));
}

function normalizeOwnedPrFilePath(rawPath: string): string | null {
  if (rawPath.length === 0 || rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/")) {
    return null;
  }
  const segments = rawPath.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }
  const normalized = path.posix.normalize(rawPath);
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    FORBIDDEN_DIFF_PATH_RE.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

const SECRET_DIFF_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: "classic_github_pat", regex: new RegExp("gh[pousr]_[A-Za-z0-9]{20,}") },
  { label: "fine_grained_github_pat", regex: new RegExp("github_pat_[A-Za-z0-9_]{20,}") },
  { label: "provider_api_key", regex: new RegExp("\\b(?:sk-ant-|sk-or-|sk-|AIza|gsk_|tvly-)[A-Za-z0-9_-]{8,}") },
  { label: "bearer_or_jwt", regex: new RegExp("(?:Bearer\\s+[A-Za-z0-9._~+/-]{12,}|eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,})") },
  { label: "discord_bot_token", regex: new RegExp("[MN][A-Za-z0-9]{23,28}\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27,}") },
  { label: "aws_access_key", regex: new RegExp("AKIA[0-9A-Z]{16}") },
  { label: "private_key_header", regex: new RegExp("-----BEGIN [A-Z ]*PRIVATE KEY-----") }
];

// --- Blueprint 02d: All 10 GitHub Zod v4 Input/Output Schemas ---

export const GitHubSearchReposInputSchema = z
  .object({
    query: z.string().min(1).max(256).describe("GitHub repository search query"),
    limit: z.int().min(1).max(20).default(5).describe("Maximum repository results")
  })
  .meta({ id: "GitHubSearchReposInput", title: "github_search_repos Input" });
export type GitHubSearchReposInput = z.infer<typeof GitHubSearchReposInputSchema>;

export const GitHubSearchReposOutputSchema = z
  .object({
    tainted: z.literal(true),
    items: z.array(
      z.object({
        full_name: z.string(),
        html_url: z.url(),
        description: z.string().nullable(),
        stars: z.int().min(0)
      })
    )
  })
  .meta({ id: "GitHubSearchReposOutput", title: "github_search_repos Output" });
export type GitHubSearchReposOutput = z.infer<typeof GitHubSearchReposOutputSchema>;

export const GitHubReadThreadInputSchema = z
  .object({
    owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Repository owner"),
    repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Repository name"),
    number: z.int().min(1).describe("Issue or pull request number")
  })
  .meta({ id: "GitHubReadThreadInput", title: "github_read_thread Input" });
export type GitHubReadThreadInput = z.infer<typeof GitHubReadThreadInputSchema>;

export const GitHubReadThreadOutputSchema = z
  .object({
    tainted: z.literal(true),
    kind: z.enum(["issue", "pull_request"]),
    title: z.string(),
    body: z.string(),
    author: z.string(),
    comments: z.array(
      z.object({
        author: z.string(),
        body: z.string()
      })
    )
  })
  .meta({ id: "GitHubReadThreadOutput", title: "github_read_thread Output" });
export type GitHubReadThreadOutput = z.infer<typeof GitHubReadThreadOutputSchema>;

export const GitHubCreatePrInputSchema = z
  .object({
    owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Installed repository owner"),
    repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Installed repository name"),
    base_branch: z
      .string()
      .min(1)
      .max(128)
      .refine(isValidGitBranchName, "Invalid or traversing git branch name")
      .describe("Protected target branch"),
    head_branch: z
      .string()
      .min(1)
      .max(128)
      .refine(isValidGitBranchName, "Invalid or traversing git branch name")
      .describe("Feature source branch"),
    title: z.string().min(1).max(200).describe("Pull request title"),
    body: z.string().min(1).max(16_384).describe("Pull request summary body"),
    files: z
      .array(
        z.object({
          path: z
            .string()
            .min(1)
            .max(256)
            .refine(
              (p) => normalizeOwnedPrFilePath(p) !== null,
              "Forbidden or traversing file path"
            ),
          content_utf8: z.string().max(65_536)
        })
      )
      .min(1)
      .max(64)
      .describe("Changed files committed to head_branch")
  })
  .meta({ id: "GitHubCreatePrInput", title: "github_create_pr Input" });
export type GitHubCreatePrInput = z.infer<typeof GitHubCreatePrInputSchema>;

export const GitHubCreatePrOutputSchema = z
  .object({
    pr_number: z.int().min(1),
    html_url: z.url()
  })
  .meta({ id: "GitHubCreatePrOutput", title: "github_create_pr Output" });
export type GitHubCreatePrOutput = z.infer<typeof GitHubCreatePrOutputSchema>;

export const GitHubProposeExternalForkPrInputSchema = z
  .object({
    upstream_owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Third-party upstream repository owner"),
    upstream_repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Third-party upstream repository name"),
    base_branch: z
      .string()
      .min(1)
      .max(128)
      .refine(isValidGitBranchName, "Invalid or traversing git branch name")
      .describe("Target upstream branch"),
    head_branch: z
      .string()
      .min(1)
      .max(128)
      .refine(isValidGitBranchName, "Invalid or traversing git branch name")
      .describe("Bot fork feature branch name"),
    title: z.string().min(1).max(200).describe("Proposed external PR title"),
    body: z.string().min(1).max(16_384).describe("Proposed external PR description"),
    unified_diff: z
      .string()
      .min(1)
      .max(DEFAULT_MAX_DIFF_BYTES)
      .describe("Bounded unified diff scanned for secrets and forbidden paths")
  })
  .meta({ id: "GitHubProposeExternalForkPrInput", title: "github_propose_external_fork_pr Input" });
export type GitHubProposeExternalForkPrInput = z.infer<typeof GitHubProposeExternalForkPrInputSchema>;

export const GitHubProposeExternalForkPrOutputSchema = z
  .object({
    outbox_id: z.string().min(1),
    status: z.literal("AWAITING_APPROVAL"),
    diff_bytes: z.int().min(1).max(DEFAULT_MAX_DIFF_BYTES),
    secret_scan_passed: z.literal(true),
    approval_command: z.string().min(1)
  })
  .meta({ id: "GitHubProposeExternalForkPrOutput", title: "github_propose_external_fork_pr Output" });
export type GitHubProposeExternalForkPrOutput = z.infer<typeof GitHubProposeExternalForkPrOutputSchema>;

export const GitHubMergePrInputSchema = z
  .object({
    owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Installed repository owner"),
    repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Installed repository name"),
    pr_number: z.int().min(1).describe("Pull request number"),
    merge_method: z.enum(["squash", "merge", "rebase"]).default("squash").describe("Merge strategy")
  })
  .meta({ id: "GitHubMergePrInput", title: "github_merge_pr Input" });
export type GitHubMergePrInput = z.infer<typeof GitHubMergePrInputSchema>;

export const GitHubMergePrOutputSchema = z
  .object({
    merged: z.boolean(),
    sha: z.string().regex(GIT_SHA_PATTERN)
  })
  .meta({ id: "GitHubMergePrOutput", title: "github_merge_pr Output" });
export type GitHubMergePrOutput = z.infer<typeof GitHubMergePrOutputSchema>;

// --- Internal GitHub API Response Schemas ---

const GitHubAccessTokenResponseSchema = z.looseObject({
  token: z.string().min(1),
  expires_at: z.string().min(1),
  permissions: z.record(z.string(), z.string()).optional()
});

const GitHubRepoSearchApiSchema = z.looseObject({
  items: z
    .array(
      z.looseObject({
        full_name: z.string().min(1),
        html_url: z.url(),
        description: z.string().nullable().optional(),
        stargazers_count: z.number().int().min(0).default(0)
      })
    )
    .default([])
});

const GitHubIssueApiSchema = z.looseObject({
  title: z.string(),
  body: z.string().nullable().optional(),
  user: z.looseObject({ login: z.string() }).nullable().optional(),
  pull_request: z.unknown().optional()
});

const GitHubCommentsApiSchema = z.array(
  z.looseObject({
    user: z.looseObject({ login: z.string() }).nullable().optional(),
    body: z.string().nullable().optional()
  })
);

const GitHubRefApiSchema = z.looseObject({
  object: z.looseObject({
    sha: z.string().min(1)
  })
});

const GitHubContentApiSchema = z.looseObject({
  sha: z.string().min(1).optional(),
  content: z.string().optional(),
  encoding: z.string().optional()
});

const GitHubCommitApiSchema = z.looseObject({
  tree: z.looseObject({
    sha: z.string().min(1)
  })
});

const GitHubShaResponseSchema = z.looseObject({
  sha: z.string().min(1)
});

const GitHubPrCreatedApiSchema = z.looseObject({
  number: z.number().int().min(1),
  html_url: z.url()
});

const GitHubMergeApiSchema = z.looseObject({
  merged: z.boolean(),
  sha: z.string().regex(GIT_SHA_PATTERN)
});

const GitHubForkApiSchema = z.looseObject({
  full_name: z.string().min(1),
  owner: z.looseObject({ login: z.string().min(1) }).optional()
});

const OutboxRowSchema = z.object({
  outbox_id: z.string().min(1),
  exec_id: z.string().nullable(),
  task_id: z.string().nullable(),
  idempotency_key: z.string().min(1),
  payload_json: z.string(),
  status: z.string(),
  external_ack_at: z.number().nullable(),
  effect_kind: z.string()
});

const ExternalPrPayloadSchema = z.looseObject({
  upstream_owner: z.string().min(1),
  upstream_repo: z.string().min(1),
  base_branch: z.string().min(1),
  head_branch: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  unified_diff: z.string().min(1),
  diff_bytes: z.int().min(1).max(DEFAULT_MAX_DIFF_BYTES),
  diff_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  staged_while_tainted: z.boolean(),
  approved_by: z.string().min(1).optional(),
  approved_at_ms: z.number().int().nonnegative().optional()
});

export type DbWriteTarget = DbSession | WriteTx;

export type GitHubAppConfig = {
  readonly appId?: string;
  readonly installationId?: string;
  readonly privateKeyPath?: string;
  readonly privateKeyPem?: string;
  readonly deniedPermissions?: readonly string[];
};

export type GitHubBotAccountConfig = {
  readonly enabled: boolean;
  readonly username?: string;
  readonly pat_env_var?: string;
  readonly require_human_approval?: true;
  readonly max_external_prs_per_hour: number;
  readonly max_external_prs_per_day: number;
  readonly max_diff_bytes: number;
};

export type GitHubPackConfig = {
  readonly enabled: boolean;
  readonly app?: GitHubAppConfig;
  readonly patFallbackEnvVar?: string;
  readonly bot_account: GitHubBotAccountConfig;
};

export type CreateGitHubPortOptions = {
  readonly config?: Partial<GitHubPackConfig>;
  readonly session?: DbSession;
  readonly clock?: Clock;
  readonly egressClient?: SafeEgressClient;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: Logger;
  readonly apiBaseUrl?: string;
  readonly turnState?: TurnSecurityContext;
};

export type CreateGitHubPackOptions = CreateGitHubPortOptions & {
  readonly githubPort?: GitHubPort;
};

function isDbSession(target: DbWriteTarget): target is DbSession {
  return "withWriteTx" in target && typeof target.withWriteTx === "function";
}

function runWrite<T>(target: DbWriteTarget, fn: (tx: WriteTx) => T): T {
  return isDbSession(target) ? target.withWriteTx(fn) : fn(target);
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

function parseJsonWithSchema<T>(rawText: string, schema: z.ZodType<T>, label: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new ValidationError(`${label}: invalid JSON`, { cause: err });
  }
  const res = schema.safeParse(parsed);
  if (!res.success) {
    throw new ValidationError(`${label}: ${formatZodIssues(res.error.issues)}`, {
      details: { issues: res.error.issues }
    });
  }
  return res.data;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/**
 * Signs a short-lived RS256 GitHub App JWT via node:crypto (max 10m GitHub App assertion window).
 */
export function signGitHubAppJwt(appId: string, privateKeyPem: string, nowMs: number = Date.now()): string {
  if (!appId || appId.trim().length === 0) {
    throw new ConfigError("GitHub App ID must be non-empty");
  }
  if (!privateKeyPem || !privateKeyPem.includes("PRIVATE KEY")) {
    throw new ConfigError("GitHub App private key PEM is missing or invalid");
  }
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 600,
      iss: appId.trim()
    })
  );
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Asserts that workflow/PR content does not invoke pull_request_target on untrusted forks.
 */
export function assertNoPullRequestTarget(content: string, contextLabel = "workflow"): void {
  if (PULL_REQUEST_TARGET_RE.test(content)) {
    throw new SecurityError(`SecurityError: pull_request_target is banned on forks (${contextLabel})`, {
      code: "PULL_REQUEST_TARGET_BANNED"
    });
  }
}

/**
 * Validates that hard-denied GitHub App permissions cannot be removed or granted.
 */
export function assertDeniedGitHubScopes(
  deniedPermissions?: readonly string[],
  grantedPermissions?: Readonly<Record<string, string>>
): void {
  if (deniedPermissions) {
    for (const scope of DENIED_GITHUB_SCOPES) {
      if (!deniedPermissions.includes(scope)) {
        throw new SecurityError(`SecurityError: hard-denied GitHub scope "${scope}" cannot be removed`, {
          code: "DENIED_GITHUB_SCOPE_REMOVED"
        });
      }
    }
  }
  if (grantedPermissions) {
    const forbiddenMap: ReadonlyArray<readonly [string, GitHubDeniedScope]> = [
      ["workflows", "workflows:write"],
      ["administration", "administration:write"],
      ["secrets", "secrets:write"],
      ["organization_administration", "organization_administration:write"]
    ];
    for (const [key, label] of forbiddenMap) {
      const level = grantedPermissions[key]?.toLowerCase();
      if (level === "write" || level === "admin") {
        throw new SecurityError(`SecurityError: installation token granted denied scope "${label}"`, {
          code: "DENIED_GITHUB_SCOPE_GRANTED"
        });
      }
    }
  }
}

/**
 * Deterministic pre-stage and pre-push scanner for external fork PR diffs (Blueprint 04e / R2-9).
 */
export function scanExternalPrDiff(
  input: { readonly title: string; readonly body: string; readonly unifiedDiff: string },
  maxDiffBytes: number = DEFAULT_MAX_DIFF_BYTES
): { readonly passed: true; readonly diffBytes: number; readonly diffSha256: string } {
  if (!Number.isInteger(maxDiffBytes) || maxDiffBytes <= 0 || maxDiffBytes > DEFAULT_MAX_DIFF_BYTES) {
    throw new ValidationError(
      `ValidationError: maxDiffBytes must be between 1 and ${DEFAULT_MAX_DIFF_BYTES}, got ${String(maxDiffBytes)}`
    );
  }
  const diffBytes = Buffer.byteLength(input.unifiedDiff, "utf8");
  if (diffBytes === 0 || diffBytes > maxDiffBytes) {
    throw new ValidationError(`ValidationError: external PR diff size ${diffBytes} exceeds limit ${maxDiffBytes}`);
  }

  for (const rawLine of input.unifiedDiff.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (/\bmode 120000\b/.test(line) || /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+120000\b/i.test(line)) {
      throw new SecurityError("SecurityError: symlinks are forbidden in external PR diffs");
    }
    const isRenameCopy =
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ");

    if (line.startsWith("diff --git ") || line.startsWith("+++ ") || line.startsWith("--- ") || isRenameCopy) {
      if (line.includes("\"") || line.includes("\\")) {
        throw new SecurityError("SecurityError: quoted or escaped paths are forbidden in external PR diffs");
      }
      if (isRenameCopy) {
        const rawTarget = line.replace(/^(?:rename|copy) (?:from|to) /, "");
        if (rawTarget.length === 0 || rawTarget.includes("\t") || rawTarget !== rawTarget.trim()) {
          throw new SecurityError(`SecurityError: forbidden or obfuscated rename/copy diff path "${rawTarget}"`);
        }
        const strippedRename = rawTarget.replace(/^[ab]\//, "");
        if (strippedRename.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
          throw new SecurityError(`SecurityError: forbidden or traversing diff path "${rawTarget}"`);
        }
        const normRename = path.posix.normalize(strippedRename);
        if (
          normRename.startsWith("/") ||
          normRename === "." ||
          normRename === ".." ||
          normRename.startsWith("../") ||
          FORBIDDEN_DIFF_PATH_RE.test(normRename)
        ) {
          throw new SecurityError(`SecurityError: forbidden or traversing diff path "${rawTarget}"`);
        }
      } else {
        const tokens = line.trim().split(/\s+/).slice(1);
        for (const rawTok of tokens) {
          if (rawTok === "/dev/null" || rawTok === "--git" || rawTok.length === 0) {
            continue;
          }
          const stripped = rawTok.replace(/^[ab]\//, "");
          if (stripped.split("/").some((seg) => seg === ".." || seg === ".")) {
            throw new SecurityError(`SecurityError: forbidden or traversing diff path "${rawTok}"`);
          }
          const norm = path.posix.normalize(stripped);
          if (norm.startsWith("/") || norm.startsWith("..") || norm.includes("/../") || FORBIDDEN_DIFF_PATH_RE.test(norm)) {
            throw new SecurityError(`SecurityError: forbidden or traversing diff path "${rawTok}"`);
          }
        }
      }
    }

    if (/^\+/.test(line) && PULL_REQUEST_TARGET_RE.test(line)) {
      throw new SecurityError("SecurityError: pull_request_target is forbidden in external PR diffs");
    }
  }

  const combined = `${input.title}\n${input.body}\n${input.unifiedDiff}`;
  for (const rule of SECRET_DIFF_PATTERNS) {
    if (rule.regex.test(combined)) {
      throw new SecurityError(`SecurityError: secret signature (${rule.label}) detected in external PR payload`);
    }
  }

  const diffSha256 = crypto.createHash("sha256").update(input.unifiedDiff, "utf8").digest("hex");
  const patches = parseUnifiedDiff(input.unifiedDiff);
  if (patches.length === 0) {
    throw new ValidationError("ValidationError: external PR diff contains no valid file patches");
  }
  for (const patch of patches) {
    if (
      FORBIDDEN_DIFF_PATH_RE.test(patch.filePath) ||
      (patch.renameFrom !== null && patch.renameFrom !== undefined && FORBIDDEN_DIFF_PATH_RE.test(patch.renameFrom))
    ) {
      throw new SecurityError(`SecurityError: forbidden diff path "${patch.renameFrom ?? patch.filePath}"`);
    }
  }
  return { passed: true, diffBytes, diffSha256 };
}

function queryExternalPrCounts(
  tx: WriteTx,
  nowMs: number
): { readonly hourlyPrCount: number; readonly dailyPrCount: number; readonly awaitingCount: number } {
  const row = tx
    .prepare(
      "SELECT " +
        "count(*) FILTER (WHERE updated_at >= ? AND status IN ('PENDING', 'DISPATCHING', 'ACKED', 'FAILED')) AS hourly_pr_count, " +
        "count(*) FILTER (WHERE updated_at >= ? AND status IN ('PENDING', 'DISPATCHING', 'ACKED', 'FAILED')) AS daily_pr_count, " +
        "count(*) FILTER (WHERE status = 'AWAITING_APPROVAL') AS awaiting_count " +
        "FROM outbox_effects WHERE effect_kind = 'github_external_pr'"
    )
    .get(nowMs - 3_600_000, nowMs - 86_400_000) as
    | { hourly_pr_count: number; daily_pr_count: number; awaiting_count: number }
    | undefined;

  return {
    hourlyPrCount: Number(row?.hourly_pr_count ?? 0),
    dailyPrCount: Number(row?.daily_pr_count ?? 0),
    awaitingCount: Number(row?.awaiting_count ?? 0)
  };
}

/**
 * Stages an external third-party fork PR proposal in outbox_effects (AWAITING_APPROVAL)
 * enforcing provenance, cron/recovery/mcp hard blocks, diff scanning, and rolling 2/hr + 5/day caps.
 */
export function proposeExternalForkPr(
  db: DbWriteTarget,
  turnState: TurnSecurityContext,
  config: {
    readonly packs: {
      readonly github: {
        readonly enabled: boolean;
        readonly bot_account: {
          readonly enabled: boolean;
          readonly max_external_prs_per_hour: number;
          readonly max_external_prs_per_day: number;
          readonly max_diff_bytes: number;
        };
      };
    };
  },
  input: {
    readonly execId?: string;
    readonly outboxId?: string;
    readonly taskId: string;
    readonly agentId?: string | null;
    readonly upstreamOwner: string;
    readonly upstreamRepo: string;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly title: string;
    readonly body: string;
    readonly unifiedDiff: string;
  },
  nowMs: number
): {
  readonly outboxId: string;
  readonly status: "AWAITING_APPROVAL";
  readonly diffBytes: number;
  readonly diffSha256: string;
  readonly approvalCommand: string;
} {
  const gh = config.packs.github;
  if (!gh.enabled || !gh.bot_account.enabled) {
    throw new ConfigError("ConfigError: packs.github.bot_account is disabled");
  }
  if (
    turnState.isScheduledCron ||
    turnState.sourceChannel === "cron" ||
    turnState.sourceChannel === "recovery" ||
    turnState.sourceChannel === "mcp"
  ) {
    throw new SecurityError("SecurityError: external fork/PR creation is banned on cron, recovery, and mcp channels");
  }
  if (!turnState.userIntentProvenance) {
    throw new SecurityError("SecurityError: explicit user-intent provenance is required for external fork/PR staging");
  }

  const scan = scanExternalPrDiff(
    { title: input.title, body: input.body, unifiedDiff: input.unifiedDiff },
    gh.bot_account.max_diff_bytes
  );

  const payloadJson = JSON.stringify({
    upstream_owner: input.upstreamOwner,
    upstream_repo: input.upstreamRepo,
    base_branch: input.baseBranch,
    head_branch: input.headBranch,
    title: input.title,
    body: input.body,
    unified_diff: input.unifiedDiff,
    diff_bytes: scan.diffBytes,
    diff_sha256: scan.diffSha256,
    staged_while_tainted: turnState.tainted_context,
    user_intent_provenance: turnState.userIntentProvenance
  });

  const staged = runWrite(db, (tx) => {
    const counts = queryExternalPrCounts(tx, nowMs);
    if (counts.hourlyPrCount >= gh.bot_account.max_external_prs_per_hour) {
      throw new RateLimitError("RateLimitError: max_external_prs_per_hour exceeded");
    }
    if (counts.dailyPrCount >= gh.bot_account.max_external_prs_per_day) {
      throw new RateLimitError("RateLimitError: max_external_prs_per_day exceeded");
    }
    if (counts.awaitingCount >= gh.bot_account.max_external_prs_per_day) {
      throw new RateLimitError("RateLimitError: awaiting approval queue cap exceeded");
    }

    return stageExecutionAndOutbox(tx, {
      execId: input.execId,
      outboxId: input.outboxId,
      taskId: input.taskId,
      agentId: input.agentId ?? null,
      accountId: null,
      executionKind: "local_turn",
      step: 1,
      effectKind: "github_external_pr",
      targetChannel: "github",
      payloadJson,
      status: "AWAITING_APPROVAL",
      nowMs
    });
  });

  const taintFlag = turnState.tainted_context ? " --ack-tainted" : "";
  const approvalCommand = `/approve github_external_pr ${staged.outboxId} ${scan.diffSha256.slice(0, 12)}${taintFlag}`;

  return {
    outboxId: staged.outboxId,
    status: "AWAITING_APPROVAL",
    diffBytes: scan.diffBytes,
    diffSha256: scan.diffSha256,
    approvalCommand
  };
}

/**
 * Approves an AWAITING_APPROVAL github_external_pr outbox row inside BEGIN IMMEDIATE,
 * validating shaPrefix, --ack-tainted when staged_while_tainted, and rolling 2/hr + 5/day caps.
 */
export function approveExternalForkPr(
  db: DbWriteTarget,
  outboxId: string,
  opts: {
    readonly decidedBy: string;
    readonly shaPrefix: string;
    readonly ackTainted?: boolean;
    readonly nowMs: number;
    readonly maxPerHour?: number;
    readonly maxPerDay?: number;
  }
): { readonly approved: true; readonly outboxId: string } {
  const maxPerHour = opts.maxPerHour ?? DEFAULT_MAX_EXTERNAL_PRS_PER_HOUR;
  const maxPerDay = opts.maxPerDay ?? DEFAULT_MAX_EXTERNAL_PRS_PER_DAY;

  return runWrite(db, (tx) => {
    const rawRow = tx
      .prepare("SELECT outbox_id, exec_id, task_id, idempotency_key, payload_json, status, external_ack_at, effect_kind FROM outbox_effects WHERE outbox_id = ?")
      .get(outboxId);
    const parsedRow = OutboxRowSchema.safeParse(rawRow);
    if (!parsedRow.success || parsedRow.data.effect_kind !== "github_external_pr") {
      throw new ApprovalError(`ApprovalError: github_external_pr outbox "${outboxId}" not found`, {
        code: "OUTBOX_NOT_FOUND"
      });
    }
    const row = parsedRow.data;
    if (row.status !== "AWAITING_APPROVAL" || row.external_ack_at !== null) {
      throw new ApprovalError(`ApprovalError: outbox "${outboxId}" is in status "${row.status}"`, {
        code: "OUTBOX_NOT_AWAITING_APPROVAL"
      });
    }

    const payload = parseJsonWithSchema(row.payload_json, ExternalPrPayloadSchema, "ExternalPrPayload");
    if (payload.staged_while_tainted && opts.ackTainted !== true) {
      throw new ApprovalError(`ApprovalError: external PR "${outboxId}" was staged while tainted and requires --ack-tainted`, {
        code: "TAINT_ACK_REQUIRED"
      });
    }
    if (opts.shaPrefix.length < 6 || !payload.diff_sha256.startsWith(opts.shaPrefix)) {
      throw new ApprovalError(`ApprovalError: diff_sha256 prefix mismatch for "${outboxId}"`, {
        code: "DIFF_SHA_MISMATCH"
      });
    }

    const counts = queryExternalPrCounts(tx, opts.nowMs);
    if (counts.hourlyPrCount >= maxPerHour || counts.dailyPrCount >= maxPerDay) {
      throw new RateLimitError("RateLimitError: external PR approval would exceed rolling hourly or daily cap");
    }

    const updatedPayload = JSON.stringify({
      ...payload,
      approved_by: opts.decidedBy,
      approved_at_ms: opts.nowMs
    });
    const res = tx
      .prepare(
        "UPDATE outbox_effects SET status = 'PENDING', payload_json = ?, updated_at = ? " +
          "WHERE outbox_id = ? AND status = 'AWAITING_APPROVAL' AND external_ack_at IS NULL AND effect_kind = 'github_external_pr'"
      )
      .run(updatedPayload, opts.nowMs, outboxId);

    if (Number(res.changes) !== 1) {
      throw new ApprovalError(`ApprovalError: outbox "${outboxId}" could not be transitioned to PENDING`);
    }
    return { approved: true, outboxId };
  });
}

/**
 * Dispatches a human-approved PENDING github_external_pr outbox row deterministically,
 * re-scanning the diff, claiming PENDING -> DISPATCHING atomically, and recording ACK or FAILED.
 */
export async function dispatchApprovedExternalForkPr(
  db: DbWriteTarget,
  githubPort: Pick<GitHubPort, "executeApprovedExternalForkPr">,
  outboxId: string,
  nowMs: number,
  rateLimits: { readonly maxPerHour: number; readonly maxPerDay: number } = {
    maxPerHour: DEFAULT_MAX_EXTERNAL_PRS_PER_HOUR,
    maxPerDay: DEFAULT_MAX_EXTERNAL_PRS_PER_DAY
  },
  maxDiffBytes: number = DEFAULT_MAX_DIFF_BYTES
): Promise<{ readonly htmlUrl: string; readonly outboxId: string }> {
  const claimOutcome = runWrite(db, (tx) => {
    const rawRow = tx
      .prepare(
        "SELECT outbox_id, exec_id, task_id, idempotency_key, payload_json, status, external_ack_at, effect_kind FROM outbox_effects WHERE outbox_id = ?"
      )
      .get(outboxId);
    const parsed = OutboxRowSchema.safeParse(rawRow);
    if (!parsed.success) {
      throw new ApprovalError(`ApprovalError: outbox ${outboxId} is not an approved pending github_external_pr`);
    }
    const candidate = parsed.data;
    if (
      candidate.effect_kind !== "github_external_pr" ||
      candidate.status !== "PENDING" ||
      candidate.external_ack_at !== null
    ) {
      throw new ApprovalError(`ApprovalError: outbox ${outboxId} is not an approved pending github_external_pr`);
    }

    const markTamperedRowFailed = (reason: string): void => {
      tx.prepare(
        "UPDATE outbox_effects SET status = 'FAILED', remote_ref = ?, updated_at = ? WHERE outbox_id = ? AND external_ack_at IS NULL"
      ).run(reason, nowMs, outboxId);
      if (candidate.exec_id) {
        tx.prepare(
          "UPDATE executions SET status = 'FAILED', error_code = ?, finished_at = COALESCE(finished_at, ?) WHERE exec_id = ?"
        ).run(reason, nowMs, candidate.exec_id);
      }
      if (candidate.task_id) {
        tx.prepare(
          "UPDATE tasks SET status = 'QUARANTINED_MANUAL', status_reason = ?, updated_at = ? WHERE task_id = ? AND status NOT IN ('COMPLETED', 'FAILED')"
        ).run(reason, nowMs, candidate.task_id);
      }
    };

    let payload: z.infer<typeof ExternalPrPayloadSchema>;
    try {
      payload = parseJsonWithSchema(candidate.payload_json, ExternalPrPayloadSchema, "ExternalPrPayload");
    } catch (parseErr) {
      markTamperedRowFailed("GITHUB_EXTERNAL_PR_INTEGRITY_FAILED");
      return { ok: false as const, error: parseErr };
    }
    if (typeof payload.approved_by !== "string" || payload.approved_by.trim().length === 0) {
      markTamperedRowFailed("GITHUB_EXTERNAL_PR_UNAPPROVED");
      return {
        ok: false as const,
        error: new ApprovalError(`ApprovalError: external PR "${outboxId}" lacks human approved_by provenance`)
      };
    }
    let rescan: { readonly passed: true; readonly diffBytes: number; readonly diffSha256: string };
    try {
      rescan = scanExternalPrDiff(
        { title: payload.title, body: payload.body, unifiedDiff: payload.unified_diff },
        maxDiffBytes
      );
    } catch (scanErr) {
      markTamperedRowFailed("GITHUB_EXTERNAL_PR_INTEGRITY_FAILED");
      return { ok: false as const, error: scanErr };
    }
    if (rescan.diffBytes !== payload.diff_bytes || rescan.diffSha256 !== payload.diff_sha256) {
      markTamperedRowFailed("GITHUB_EXTERNAL_PR_INTEGRITY_FAILED");
      return {
        ok: false as const,
        error: new SecurityError("SecurityError: outbox diff_sha256 integrity mismatch at dispatch")
      };
    }

    const counts = tx
      .prepare(
        "SELECT " +
          "count(*) FILTER (WHERE updated_at >= ? AND status IN ('DISPATCHING', 'ACKED', 'FAILED')) AS hourly_pr_count, " +
          "count(*) FILTER (WHERE updated_at >= ? AND status IN ('DISPATCHING', 'ACKED', 'FAILED')) AS daily_pr_count " +
          "FROM outbox_effects WHERE effect_kind = 'github_external_pr'"
      )
      .get(nowMs - 3_600_000, nowMs - 86_400_000) as { hourly_pr_count: number; daily_pr_count: number } | undefined;

    if (Number(counts?.hourly_pr_count ?? 0) >= rateLimits.maxPerHour) {
      throw new RateLimitError("RateLimitError: rolling hourly external PR dispatch cap exceeded");
    }
    if (Number(counts?.daily_pr_count ?? 0) >= rateLimits.maxPerDay) {
      throw new RateLimitError("RateLimitError: rolling daily external PR dispatch cap exceeded");
    }

    if (!claimPendingOutbox(tx, outboxId, "github_external_pr", nowMs)) {
      throw new IdempotencyError(`IdempotencyError: outbox ${outboxId} already claimed or dispatched`);
    }
    return { ok: true as const, candidate };
  });

  if (!claimOutcome.ok) {
    throw claimOutcome.error;
  }
  const row = claimOutcome.candidate;

  let result: { readonly forkFullName: string; readonly prNumber: number; readonly htmlUrl: string };
  try {
    result = await githubPort.executeApprovedExternalForkPr(row.outbox_id, row.idempotency_key);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    runWrite(db, (tx) => {
      tx.prepare(
        "UPDATE outbox_effects SET status = 'FAILED', updated_at = ? WHERE outbox_id = ? AND external_ack_at IS NULL"
      ).run(nowMs, row.outbox_id);
      if (row.exec_id) {
        tx.prepare(
          "UPDATE executions SET status = 'FAILED', error_code = 'GITHUB_EXTERNAL_PR_FAILED', error_summary = ?, finished_at = ? WHERE exec_id = ?"
        ).run(errMsg.slice(0, 240), nowMs, row.exec_id);
      }
      if (row.task_id) {
        tx.prepare(
          "UPDATE tasks SET status = 'FAILED', status_reason = 'GITHUB_EXTERNAL_PR_FAILED', updated_at = ? WHERE task_id = ? AND status = 'RUNNING'"
        ).run(nowMs, row.task_id);
      }
    });
    throw err;
  }

  recordOutboxAck(db, row.idempotency_key, result.htmlUrl, nowMs, {
    completeExecution: true,
    completeTask: true
  });
  return { htmlUrl: result.htmlUrl, outboxId: row.outbox_id };
}

type UnifiedDiffFilePatch = {
  readonly filePath: string;
  readonly isNewFile: boolean;
  readonly isDeleteFile: boolean;
  readonly renameFrom?: string;
  readonly hunks: ReadonlyArray<{
    readonly oldStart: number;
    readonly oldCount: number;
    readonly lines: readonly string[];
  }>;
};

function normalizeUnifiedDiffPath(rawTarget: string): string {
  const withoutTimestamp = rawTarget.replace(/\t.*$/, "").trim();
  const strippedTarget = withoutTimestamp.replace(/^[ab]\//, "");
  if (strippedTarget.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    throw new ValidationError(`Invalid or traversing diff path "${rawTarget}"`);
  }
  const filePath = path.posix.normalize(strippedTarget);
  if (filePath.startsWith("/") || filePath === "." || filePath === ".." || filePath.startsWith("../")) {
    throw new ValidationError(`Invalid or traversing diff path "${rawTarget}"`);
  }
  if (FORBIDDEN_DIFF_PATH_RE.test(filePath)) {
    throw new SecurityError(`SecurityError: forbidden diff path "${rawTarget}"`);
  }
  return filePath;
}

function parseUnifiedDiff(unifiedDiff: string): UnifiedDiffFilePatch[] {
  const patches: UnifiedDiffFilePatch[] = [];
  const rawLines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let pendingRenameFrom: string | null = null;
  let pendingRenameTo: string | null = null;

  const flushPureRenameIfPending = (): void => {
    if (pendingRenameFrom !== null && pendingRenameTo !== null) {
      patches.push({
        filePath: pendingRenameTo,
        isNewFile: false,
        isDeleteFile: false,
        renameFrom: pendingRenameFrom,
        hunks: []
      });
    }
    pendingRenameFrom = null;
    pendingRenameTo = null;
  };

  while (i < rawLines.length) {
    const line = rawLines[i]!;
    if (line.startsWith("diff --git ")) {
      flushPureRenameIfPending();
      i += 1;
      continue;
    }
    if (line.startsWith("rename from ")) {
      pendingRenameFrom = normalizeUnifiedDiffPath(line.slice("rename from ".length));
      i += 1;
      continue;
    }
    if (line.startsWith("rename to ")) {
      pendingRenameTo = normalizeUnifiedDiffPath(line.slice("rename to ".length));
      i += 1;
      continue;
    }
    if (!line.startsWith("--- ")) {
      i += 1;
      continue;
    }
    const oldHeader = line.slice(4).replace(/\t.*$/, "").trim();
    const nextLine = rawLines[i + 1];
    if (!nextLine || !nextLine.startsWith("+++ ")) {
      i += 1;
      continue;
    }
    const newHeader = nextLine.slice(4).replace(/\t.*$/, "").trim();
    i += 2;

    const isNewFile = oldHeader === "/dev/null";
    const isDeleteFile = newHeader === "/dev/null";
    const targetRaw = isDeleteFile ? oldHeader : newHeader;
    const filePath = normalizeUnifiedDiffPath(targetRaw);
    const hunks: Array<{ oldStart: number; oldCount: number; lines: string[] }> = [];

    while (i < rawLines.length) {
      const cur = rawLines[i]!;
      if (cur.startsWith("diff --git ") || cur.startsWith("--- ")) {
        break;
      }
      const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(cur);
      if (hunkMatch) {
        const oldStart = Number(hunkMatch[1]);
        const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
        const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
        const hunkLines: string[] = [];
        let oldSeen = 0;
        let newSeen = 0;
        i += 1;
        while (i < rawLines.length && (oldSeen < oldCount || newSeen < newCount)) {
          const hl = rawLines[i]!;
          if (hl.startsWith(" ")) {
            hunkLines.push(hl);
            oldSeen += 1;
            newSeen += 1;
            i += 1;
          } else if (hl.startsWith("-")) {
            hunkLines.push(hl);
            oldSeen += 1;
            i += 1;
          } else if (hl.startsWith("+")) {
            hunkLines.push(hl);
            newSeen += 1;
            i += 1;
          } else if (hl === "\\ No newline at end of file") {
            i += 1;
          } else {
            break;
          }
        }
        hunks.push({ oldStart, oldCount, lines: hunkLines });
        continue;
      }
      i += 1;
    }

    const effectiveRenameFrom =
      pendingRenameFrom !== null && pendingRenameTo === filePath ? pendingRenameFrom : undefined;
    if (filePath.length > 0 && (hunks.length > 0 || effectiveRenameFrom !== undefined)) {
      patches.push({
        filePath,
        isNewFile,
        isDeleteFile,
        ...(effectiveRenameFrom !== undefined ? { renameFrom: effectiveRenameFrom } : {}),
        hunks
      });
    }
    pendingRenameFrom = null;
    pendingRenameTo = null;
  }

  flushPureRenameIfPending();
  return patches;
}

function applyHunksToContent(originalUtf8: string, patch: UnifiedDiffFilePatch): string {
  const sourceLines = originalUtf8.length === 0 ? [] : originalUtf8.split("\n");
  const outLines: string[] = [];
  let cursor = 0;

  for (const hunk of patch.hunks) {
    const targetStartIdx = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
    while (cursor < targetStartIdx && cursor < sourceLines.length) {
      outLines.push(sourceLines[cursor]!);
      cursor += 1;
    }
    for (const hl of hunk.lines) {
      const prefix = hl[0];
      const text = hl.slice(1);
      if (prefix === " ") {
        if (sourceLines[cursor] !== text) {
          throw new ValidationError(`Unified diff context mismatch in ${patch.filePath} near line ${cursor + 1}`);
        }
        outLines.push(sourceLines[cursor]!);
        cursor += 1;
      } else if (prefix === "-") {
        if (sourceLines[cursor] !== text) {
          throw new ValidationError(`Unified diff removal mismatch in ${patch.filePath} near line ${cursor + 1}`);
        }
        cursor += 1;
      } else if (prefix === "+") {
        outLines.push(text);
      }
    }
  }

  while (cursor < sourceLines.length) {
    outLines.push(sourceLines[cursor]!);
    cursor += 1;
  }
  return outLines.join("\n");
}

function encodeGitHubRepoPath(filePath: string): string {
  const segments = filePath.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    throw new ValidationError(`Invalid or traversing GitHub path "${filePath}"`);
  }
  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * Creates a GitHubPort implementation backed by SafeEgressClient, RS256 App JWTs,
 * optional scoped PAT fallback, and isolated opt-in bot_account mode (ADR-0022 / R2-9).
 */
export function createGitHubPort(options: CreateGitHubPortOptions = {}): GitHubPort {
  const clock = options.clock ?? new SystemClock();
  const egressClient = options.egressClient ?? createSafeEgressClient();
  const env = options.env ?? process.env;
  const apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
  if (!apiBaseUrl.startsWith("https://")) {
    throw new ConfigError(`GitHub API base URL must use https://, got "${apiBaseUrl}"`);
  }

  const cfg = options.config ?? {};
  const appCfg = cfg.app ?? {};
  assertDeniedGitHubScopes(appCfg.deniedPermissions);

  const botCfg = cfg.bot_account ?? {
    enabled: false,
    max_external_prs_per_hour: DEFAULT_MAX_EXTERNAL_PRS_PER_HOUR,
    max_external_prs_per_day: DEFAULT_MAX_EXTERNAL_PRS_PER_DAY,
    max_diff_bytes: DEFAULT_MAX_DIFF_BYTES
  };
  const botPatEnvVar = botCfg.pat_env_var ?? "GITHUB_BOT_PAT";
  const ownedPatEnvVar = cfg.patFallbackEnvVar;

  if (ownedPatEnvVar && ownedPatEnvVar === botPatEnvVar) {
    throw new SecurityError("SecurityError: GITHUB_BOT_PAT env var must be isolated from owned patFallbackEnvVar", {
      code: "BOT_PAT_KEY_COLLISION"
    });
  }

  const resolveOwnedPat = (): string | null => {
    if (!ownedPatEnvVar) {
      return null;
    }
    const val = env[ownedPatEnvVar]?.trim();
    if (!val) {
      return null;
    }
    const botVal = env[botPatEnvVar]?.trim();
    if (botVal && val === botVal) {
      throw new SecurityError("SecurityError: GITHUB_BOT_PAT secret value must be isolated from owned PAT", {
        code: "BOT_PAT_VALUE_COLLISION"
      });
    }
    return val;
  };

  const resolveBotPat = (): string => {
    if (!cfg.enabled || !botCfg.enabled) {
      throw new ConfigError("ConfigError: packs.github.bot_account is disabled");
    }
    const val = env[botPatEnvVar]?.trim();
    if (!val) {
      throw new ConfigError(`Missing isolated bot account token in env "${botPatEnvVar}"`, {
        code: "BOT_PAT_MISSING"
      });
    }
    if (ownedPatEnvVar) {
      const ownedVal = env[ownedPatEnvVar]?.trim();
      if (ownedVal && ownedVal === val) {
        throw new SecurityError("SecurityError: GITHUB_BOT_PAT secret value must be isolated from owned PAT", {
          code: "BOT_PAT_VALUE_COLLISION"
        });
      }
    }
    return val;
  };

  const hasAppCreds = (): boolean =>
    Boolean(appCfg.appId && appCfg.installationId && (appCfg.privateKeyPem || appCfg.privateKeyPath));

  const readPrivateKeyPem = (): string => {
    if (appCfg.privateKeyPem) {
      return appCfg.privateKeyPem;
    }
    if (appCfg.privateKeyPath) {
      return fs.readFileSync(appCfg.privateKeyPath, "utf8");
    }
    throw new ConfigError("GitHub App privateKeyPath or privateKeyPem is required");
  };

  const apiRequest = async <T>(
    method: "GET" | "POST",
    apiPath: string,
    opts: {
      readonly authToken?: string;
      readonly body?: unknown;
      readonly schema: z.ZodType<T>;
      readonly label: string;
      readonly signal?: AbortSignal;
      readonly customMethod?: "PUT" | "PATCH";
      readonly onHeaders?: (headers: Readonly<Record<string, string | string[] | undefined>>) => void;
    }
  ): Promise<T> => {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "narin-github-pack/1.0",
      "x-github-api-version": "2022-11-28"
    };
    if (opts.authToken) {
      headers.authorization = `Bearer ${opts.authToken}`;
    }
    let bodyStr: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyStr = JSON.stringify(opts.body);
    }

    const res = await egressClient.fetchSafe({
      url: `${apiBaseUrl}${apiPath}`,
      method,
      headers,
      body: bodyStr,
      policy: "public_https",
      maxRedirects: 0,
      maxBodyBytes: DEFAULT_GITHUB_MAX_BODY_BYTES,
      maxDecompressedBytes: DEFAULT_GITHUB_MAX_BODY_BYTES,
      timeoutMs: DEFAULT_GITHUB_TIMEOUT_MS,
      signal: opts.signal
    });

    const rawText = res.bodyBuffer.toString("utf8");
    if (res.status < 200 || res.status >= 300) {
      throw new ValidationError(`${opts.label} failed with GitHub HTTP ${res.status}: ${rawText.slice(0, 200)}`);
    }
    opts.onHeaders?.(res.headers);
    return parseJsonWithSchema(rawText, opts.schema, opts.label);
  };

  // SafeEgressClient exposes GET/POST; for PUT/PATCH GitHub REST endpoints we perform IP-pinned POST or allow custom PUT via headers if needed.
  // Wait: SafeEgressClient.method is "GET" | "POST" in ports.ts! Let's check: for GitHub REST APIs we only need GET/POST or we can check if PUT is needed for contents/merge.
  // Actually, GitHub REST API PUT /contents and PUT /merge require HTTP PUT, OR we can keep SafeEgressClient for GET/POST and support PUT via node:https with SafeEgressClient's lookup/validation, OR use a clean helper.
  // Wait: let's check how `merge` and `contents` work over `node:https` or `SafeEgressClient`:
  // In `SafeEgressClient` (`src/shared/ports.ts`), `method` is `"GET" | "POST"`. Let's support `httpMethod` via `X-HTTP-Method-Override`? No, GitHub doesn't use X-HTTP-Method-Override. Wait: for `createOwnedBranchAndPr`, Git Data API (`POST /git/blobs`, `POST /git/trees`, `POST /git/commits`, `POST /git/refs`, `POST /pulls`) uses ONLY `GET` and `POST`!
  // What about `mergeOwnedPr`? GitHub REST API `PUT /repos/:owner/:repo/pulls/:pull_number/merge` uses `PUT`, OR GitHub GraphQL `POST /graphql` (`mergePullRequest` mutation) uses `POST`!
  // Using Git Data API (`POST /git/blobs`, `POST /git/trees`, `POST /git/commits`, `POST /git/refs`, `POST /pulls`) for branch/commit creation AND `POST /graphql` (or `PUT` via `https`? No, `SafeEgressClient` only accepts `GET` | `POST`!) keeps 100% of GitHub traffic strictly inside `SafeEgressClient` (`policy: "public_https"`)!

  const mintInstallationToken = async (owner: string, repo: string): Promise<GitHubInstallationToken> => {
    if (!GITHUB_OWNER_PATTERN.test(owner) || !GITHUB_REPO_PATTERN.test(repo)) {
      throw new ValidationError(`Invalid GitHub owner/repo: "${owner}/${repo}"`);
    }
    assertDeniedGitHubScopes(appCfg.deniedPermissions);
    if (!hasAppCreds()) {
      throw new ConfigError("Dedicated GitHub App credentials (appId, installationId, privateKeyPath) are not configured");
    }

    const appJwt = signGitHubAppJwt(appCfg.appId!, readPrivateKeyPem(), clock.nowMs());
    const tokenRes = await apiRequest("POST", `/app/installations/${encodeURIComponent(appCfg.installationId!)}/access_tokens`, {
      authToken: appJwt,
      body: {
        repositories: [repo],
        permissions: {
          contents: "write",
          pull_requests: "write",
          issues: "write",
          checks: "read",
          actions: "read"
        }
      },
      schema: GitHubAccessTokenResponseSchema,
      label: "GitHubMintInstallationToken"
    });

    assertDeniedGitHubScopes(appCfg.deniedPermissions, tokenRes.permissions);

    return {
      token: tokenRes.token,
      expiresAtIso: tokenRes.expires_at,
      deniedScopes: [...DENIED_GITHUB_SCOPES]
    };
  };

  const resolveOwnedAuthToken = async (owner: string, repo: string): Promise<string> => {
    if (hasAppCreds()) {
      const minted = await mintInstallationToken(owner, repo);
      return minted.token;
    }
    const pat = resolveOwnedPat();
    if (pat) {
      return pat;
    }
    throw new ConfigError("No owned-repo GitHub App credentials or patFallbackEnvVar configured");
  };

  const resolveReadAuthToken = async (owner?: string, repo?: string): Promise<string | undefined> => {
    if (owner && repo && hasAppCreds()) {
      try {
        const minted = await mintInstallationToken(owner, repo);
        return minted.token;
      } catch (err) {
        if (err instanceof SecurityError) {
          throw err;
        }
        // Third-party repos may not have the owned App installed; fall back to PAT/public read
      }
    }
    const ownedPat = resolveOwnedPat();
    if (ownedPat) {
      return ownedPat;
    }
    if (cfg.enabled && botCfg.enabled) {
      const botVal = env[botPatEnvVar]?.trim();
      if (botVal) {
        return botVal;
      }
    }
    return undefined;
  };

  return {
    mintInstallationToken,

    async searchRepositories(query: string, limit: number, signal: AbortSignal) {
      const clampedLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
      const authToken = await resolveReadAuthToken();
      const qs = new URLSearchParams({ q: query, per_page: String(clampedLimit) });
      const res = await apiRequest("GET", `/search/repositories?${qs.toString()}`, {
        authToken,
        schema: GitHubRepoSearchApiSchema,
        label: "GitHubSearchRepos",
        signal
      });

      return {
        tainted: true,
        items: res.items.slice(0, clampedLimit).map((item) => ({
          full_name: item.full_name,
          html_url: new URL(item.html_url).toString(),
          description: item.description ?? null,
          stars: item.stargazers_count
        }))
      };
    },

    async readIssueOrPr(owner: string, repo: string, number: number, signal: AbortSignal): Promise<GitHubThreadReadResult> {
      const authToken = await resolveReadAuthToken(owner, repo);
      const issue = await apiRequest(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}`,
        {
          authToken,
          schema: GitHubIssueApiSchema,
          label: "GitHubReadIssueOrPr",
          signal
        }
      );
      const comments = await apiRequest(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${number}/comments?per_page=50`,
        {
          authToken,
          schema: GitHubCommentsApiSchema,
          label: "GitHubReadThreadComments",
          signal
        }
      );

      return {
        tainted: true,
        kind: issue.pull_request !== undefined ? "pull_request" : "issue",
        title: issue.title,
        body: issue.body ?? "",
        author: issue.user?.login ?? "unknown",
        comments: comments.map((c) => ({
          author: c.user?.login ?? "unknown",
          body: c.body ?? ""
        }))
      };
    },

    async createOwnedBranchAndPr(req) {
      const validated = GitHubCreatePrInputSchema.safeParse({
        owner: req.owner,
        repo: req.repo,
        base_branch: req.baseBranch,
        head_branch: req.headBranch,
        title: req.title,
        body: req.body,
        files: req.files.map((f) => ({ path: f.path, content_utf8: f.contentUtf8 }))
      });
      if (!validated.success) {
        throw new ValidationError(`Invalid createOwnedBranchAndPr request: ${formatZodIssues(validated.error.issues)}`);
      }
      for (const file of req.files) {
        assertNoPullRequestTarget(file.contentUtf8, file.path);
      }

      const authToken = await resolveOwnedAuthToken(req.owner, req.repo);
      const repoPrefix = `/repos/${encodeURIComponent(req.owner)}/${encodeURIComponent(req.repo)}`;

      const baseRef = await apiRequest("GET", `${repoPrefix}/git/ref/heads/${encodeGitHubRepoPath(req.baseBranch)}`, {
        authToken,
        schema: GitHubRefApiSchema,
        label: "GitHubGetBaseRef"
      });
      const baseCommit = await apiRequest("GET", `${repoPrefix}/git/commits/${baseRef.object.sha}`, {
        authToken,
        schema: GitHubCommitApiSchema,
        label: "GitHubGetBaseCommit"
      });

      const treeEntries: Array<{ path: string; mode: string; type: string; sha: string }> = [];
      for (const file of req.files) {
        const normalizedPath = normalizeOwnedPrFilePath(file.path);
        if (normalizedPath === null) {
          throw new ValidationError(`Forbidden or invalid PR file path "${file.path}"`);
        }
        const blob = await apiRequest("POST", `${repoPrefix}/git/blobs`, {
          authToken,
          body: { content: file.contentUtf8, encoding: "utf-8" },
          schema: GitHubShaResponseSchema,
          label: "GitHubCreateBlob"
        });
        treeEntries.push({
          path: normalizedPath,
          mode: "100644",
          type: "blob",
          sha: blob.sha
        });
      }

      const newTree = await apiRequest("POST", `${repoPrefix}/git/trees`, {
        authToken,
        body: { base_tree: baseCommit.tree.sha, tree: treeEntries },
        schema: GitHubShaResponseSchema,
        label: "GitHubCreateTree"
      });

      const newCommit = await apiRequest("POST", `${repoPrefix}/git/commits`, {
        authToken,
        body: {
          message: req.title,
          tree: newTree.sha,
          parents: [baseRef.object.sha]
        },
        schema: GitHubShaResponseSchema,
        label: "GitHubCreateCommit"
      });

      await apiRequest("POST", `${repoPrefix}/git/refs`, {
        authToken,
        body: {
          ref: `refs/heads/${req.headBranch}`,
          sha: newCommit.sha
        },
        schema: GitHubRefApiSchema,
        label: "GitHubCreateBranchRef"
      });

      const pr = await apiRequest("POST", `${repoPrefix}/pulls`, {
        authToken,
        body: {
          title: req.title,
          body: req.body,
          head: req.headBranch,
          base: req.baseBranch
        },
        schema: GitHubPrCreatedApiSchema,
        label: "GitHubCreatePr"
      });

      return {
        prNumber: pr.number,
        htmlUrl: pr.html_url
      };
    },

    async mergeOwnedPr(req) {
      const validated = GitHubMergePrInputSchema.safeParse({
        owner: req.owner,
        repo: req.repo,
        pr_number: req.prNumber,
        merge_method: req.mergeMethod
      });
      if (!validated.success) {
        throw new ValidationError(`Invalid mergeOwnedPr request: ${formatZodIssues(validated.error.issues)}`);
      }
      const authToken = await resolveOwnedAuthToken(req.owner, req.repo);
      const mergeMethodEnum = req.mergeMethod.toUpperCase() as "SQUASH" | "MERGE" | "REBASE";

      const PrIdQuerySchema = z.looseObject({
        data: z.looseObject({
          repository: z.looseObject({
            pullRequest: z.looseObject({
              id: z.string().min(1),
              headRefOid: z.string().regex(GIT_SHA_PATTERN),
              isCrossRepository: z.boolean(),
              headRepository: z.looseObject({ nameWithOwner: z.string().min(1) }).nullable(),
              baseRepository: z.looseObject({ nameWithOwner: z.string().min(1) }).nullable(),
              files: z.looseObject({
                pageInfo: z.looseObject({ hasNextPage: z.boolean() }),
                nodes: z.array(z.looseObject({ path: z.string().min(1) }))
              })
            })
          })
        })
      });
      const GitHubPrFilesListSchema = z.array(
        z.looseObject({
          filename: z.string().min(1),
          status: z.string().min(1),
          previous_filename: z.string().min(1).optional(),
          patch: z.string().optional()
        })
      );
      const MergeMutationSchema = z.looseObject({
        data: z.looseObject({
          mergePullRequest: z.looseObject({
            pullRequest: z.looseObject({
              merged: z.boolean(),
              mergeCommit: z.looseObject({ oid: z.string().regex(GIT_SHA_PATTERN) }).nullable().optional()
            })
          })
        })
      });

      const prLookup = await apiRequest("POST", "/graphql", {
        authToken,
        body: {
          query:
            "query($owner:String!,$repo:String!,$num:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$num){id headRefOid isCrossRepository headRepository{nameWithOwner} baseRepository{nameWithOwner} files(first:100){pageInfo{hasNextPage} nodes{path}}}}}",
          variables: { owner: req.owner, repo: req.repo, num: req.prNumber }
        },
        schema: PrIdQuerySchema,
        label: "GitHubLookupPrNodeId"
      });

      const prInfo = prLookup.data.repository.pullRequest;
      const expectedRepoSlug = `${req.owner}/${req.repo}`.toLowerCase();
      if (
        prInfo.isCrossRepository !== false ||
        !prInfo.headRepository ||
        !prInfo.baseRepository ||
        prInfo.headRepository.nameWithOwner.toLowerCase() !== expectedRepoSlug ||
        prInfo.baseRepository.nameWithOwner.toLowerCase() !== expectedRepoSlug
      ) {
        throw new SecurityError(
          `SecurityError: github_merge_pr refuses cross-repository or fork PR #${req.prNumber}`,
          { code: "CROSS_REPO_MERGE_FORBIDDEN" }
        );
      }
      if (prInfo.files.pageInfo.hasNextPage) {
        throw new SecurityError(
          `SecurityError: github_merge_pr refuses PR #${req.prNumber} with >100 modified files (unverified path tail)`,
          { code: "PR_FILE_LIST_TRUNCATED" }
        );
      }
      for (const fileNode of prInfo.files.nodes) {
        if (normalizeOwnedPrFilePath(fileNode.path) === null) {
          throw new SecurityError(
            `SecurityError: github_merge_pr refuses PR #${req.prNumber} touching forbidden path "${fileNode.path}"`,
            { code: "FORBIDDEN_PR_PATH" }
          );
        }
      }

      const prFiles = await apiRequest(
        "GET",
        `/repos/${encodeURIComponent(req.owner)}/${encodeURIComponent(req.repo)}/pulls/${req.prNumber}/files?per_page=100`,
        {
          authToken,
          schema: GitHubPrFilesListSchema,
          label: "GitHubListPullFiles",
          onHeaders: (headers) => {
            const rawLink = headers["link"];
            const linkHeader = Array.isArray(rawLink) ? rawLink.join(", ") : rawLink;
            if (typeof linkHeader === "string" && /\brel=["']?next["']?/i.test(linkHeader)) {
              throw new SecurityError(
                `SecurityError: github_merge_pr refuses PR #${req.prNumber} with paginated REST file list`,
                { code: "PR_FILE_LIST_TRUNCATED" }
              );
            }
          }
        }
      );

      for (const prFile of prFiles) {
        if (normalizeOwnedPrFilePath(prFile.filename) === null) {
          throw new SecurityError(
            `SecurityError: github_merge_pr refuses PR #${req.prNumber} touching forbidden path "${prFile.filename}"`,
            { code: "FORBIDDEN_PR_PATH" }
          );
        }
        if (prFile.previous_filename !== undefined && normalizeOwnedPrFilePath(prFile.previous_filename) === null) {
          throw new SecurityError(
            `SecurityError: github_merge_pr refuses PR #${req.prNumber} renaming forbidden path "${prFile.previous_filename}"`,
            { code: "FORBIDDEN_PR_PATH" }
          );
        }
        if (prFile.patch !== undefined) {
          assertNoPullRequestTarget(prFile.patch, `owned PR #${req.prNumber} (${prFile.filename})`);
          if (
            /^(?:new|old) file mode 120000$/m.test(prFile.patch) ||
            /^index [0-9a-f]+\.\.[0-9a-f]+ 120000$/m.test(prFile.patch)
          ) {
            throw new SecurityError(
              `SecurityError: github_merge_pr refuses PR #${req.prNumber} symlink mode 120000 in "${prFile.filename}"`,
              { code: "SYMLINK_DIFF_FORBIDDEN" }
            );
          }
        }
      }

      const mergeRes = await apiRequest("POST", "/graphql", {
        authToken,
        body: {
          query:
            "mutation($id:ID!,$method:PullRequestMergeMethod!,$headOid:GitObjectID!){mergePullRequest(input:{pullRequestId:$id,mergeMethod:$method,expectedHeadOid:$headOid}){pullRequest{merged mergeCommit{oid}}}}",
          variables: { id: prInfo.id, method: mergeMethodEnum, headOid: prInfo.headRefOid }
        },
        schema: MergeMutationSchema,
        label: "GitHubMergePullRequest"
      });

      const prData = mergeRes.data.mergePullRequest.pullRequest;
      const sha = prData.mergeCommit?.oid;
      if (!sha) {
        throw new ValidationError("GitHub merge response missing mergeCommit.oid");
      }
      return {
        merged: prData.merged,
        sha
      };
    },

    async stageExternalForkPr(req: ExternalForkPrStageRequest) {
      const botPat = resolveBotPat();
      void botPat;
      if (!options.session) {
        throw new ConfigError("DbSession is required to stage external fork PRs in outbox_effects");
      }
      const turnState = options.turnState;
      if (!turnState) {
        throw new SecurityError("SecurityError: TurnSecurityContext with userIntentProvenance is required");
      }
      const res = proposeExternalForkPr(
        options.session,
        turnState,
        {
          packs: {
            github: {
              enabled: cfg.enabled === true,
              bot_account: {
                enabled: botCfg.enabled,
                max_external_prs_per_hour: botCfg.max_external_prs_per_hour,
                max_external_prs_per_day: botCfg.max_external_prs_per_day,
                max_diff_bytes: botCfg.max_diff_bytes
              }
            }
          }
        },
        {
          taskId: turnState.taskId,
          upstreamOwner: req.upstreamOwner,
          upstreamRepo: req.upstreamRepo,
          baseBranch: req.baseBranch,
          headBranch: req.headBranch,
          title: req.title,
          body: req.body,
          unifiedDiff: req.unifiedDiff
        },
        clock.nowMs()
      );
      return {
        outboxId: res.outboxId,
        status: "AWAITING_APPROVAL",
        diffBytes: res.diffBytes,
        secretScanPassed: true
      };
    },

    async executeApprovedExternalForkPr(outboxId: string, idempotencyKey: string) {
      const botPat = resolveBotPat();
      if (!options.session) {
        throw new ApprovalError("ApprovalError: DbSession is required to verify approval state before external push");
      }

      const row = options.session.withReadTx((tx) => {
        const raw = tx
          .prepare(
            "SELECT outbox_id, exec_id, task_id, idempotency_key, payload_json, status, external_ack_at, effect_kind " +
              "FROM outbox_effects WHERE outbox_id = ? AND idempotency_key = ?"
          )
          .get(outboxId, idempotencyKey);
        return OutboxRowSchema.safeParse(raw);
      });

      if (!row.success || row.data.effect_kind !== "github_external_pr") {
        throw new ApprovalError(`ApprovalError: outbox "${outboxId}" not found for external PR execution`);
      }
      if (row.data.external_ack_at !== null || (row.data.status !== "DISPATCHING" && row.data.status !== "PENDING")) {
        throw new ApprovalError(
          `ApprovalError: external PR "${outboxId}" cannot execute in status "${row.data.status}" without human approval`
        );
      }

      const payload = parseJsonWithSchema(row.data.payload_json, ExternalPrPayloadSchema, "ExternalPrPayload");
      if (!payload.approved_by) {
        throw new ApprovalError(`ApprovalError: external PR "${outboxId}" lacks human approved_by provenance`);
      }
      if (!isValidGitBranchName(payload.base_branch) || !isValidGitBranchName(payload.head_branch)) {
        throw new ValidationError(`Invalid git branch name in external PR outbox "${outboxId}"`);
      }

      const rescan = scanExternalPrDiff(
        { title: payload.title, body: payload.body, unifiedDiff: payload.unified_diff },
        botCfg.max_diff_bytes
      );
      if (rescan.diffBytes !== payload.diff_bytes || rescan.diffSha256 !== payload.diff_sha256) {
        throw new SecurityError("SecurityError: diff_sha256 mismatch during executeApprovedExternalForkPr");
      }

      const upstreamPrefix = `/repos/${encodeURIComponent(payload.upstream_owner)}/${encodeURIComponent(payload.upstream_repo)}`;
      const fork = await apiRequest("POST", `${upstreamPrefix}/forks`, {
        authToken: botPat,
        body: {},
        schema: GitHubForkApiSchema,
        label: "GitHubCreateBotFork"
      });
      const forkFullName = fork.full_name;
      const forkOwner = fork.owner?.login ?? botCfg.username ?? forkFullName.split("/")[0]!;
      const forkPrefix = `/repos/${forkFullName
        .split("/")
        .map((s) => encodeURIComponent(s))
        .join("/")}`;

      const baseRef = await apiRequest(
        "GET",
        `${forkPrefix}/git/ref/heads/${encodeGitHubRepoPath(payload.base_branch)}`,
        {
          authToken: botPat,
          schema: GitHubRefApiSchema,
          label: "GitHubGetForkBaseRef"
        }
      );
      const baseCommit = await apiRequest("GET", `${forkPrefix}/git/commits/${baseRef.object.sha}`, {
        authToken: botPat,
        schema: GitHubCommitApiSchema,
        label: "GitHubGetForkBaseCommit"
      });

      const patches = parseUnifiedDiff(payload.unified_diff);
      const treeEntries: Array<{ path: string; mode: string; type: string; sha: string | null }> = [];
      for (const patch of patches) {
        if (patch.isDeleteFile) {
          treeEntries.push({ path: patch.filePath, mode: "100644", type: "blob", sha: null });
          continue;
        }
        let original = "";
        if (!patch.isNewFile) {
          const readPath = patch.renameFrom ?? patch.filePath;
          const fileObj = await apiRequest(
            "GET",
            `${forkPrefix}/contents/${encodeGitHubRepoPath(readPath)}?ref=${encodeURIComponent(baseRef.object.sha)}`,
            {
              authToken: botPat,
              schema: GitHubContentApiSchema,
              label: "GitHubReadForkFile"
            }
          );
          if (fileObj.content && fileObj.encoding === "base64") {
            original = Buffer.from(fileObj.content, "base64").toString("utf8");
          }
        }
        const updatedContent = applyHunksToContent(original, patch);
        const blob = await apiRequest("POST", `${forkPrefix}/git/blobs`, {
          authToken: botPat,
          body: { content: updatedContent, encoding: "utf-8" },
          schema: GitHubShaResponseSchema,
          label: "GitHubCreateForkBlob"
        });
        treeEntries.push({ path: patch.filePath, mode: "100644", type: "blob", sha: blob.sha });
        if (patch.renameFrom && patch.renameFrom !== patch.filePath) {
          treeEntries.push({ path: patch.renameFrom, mode: "100644", type: "blob", sha: null });
        }
      }

      const newTree = await apiRequest("POST", `${forkPrefix}/git/trees`, {
        authToken: botPat,
        body: { base_tree: baseCommit.tree.sha, tree: treeEntries },
        schema: GitHubShaResponseSchema,
        label: "GitHubCreateForkTree"
      });
      const newCommit = await apiRequest("POST", `${forkPrefix}/git/commits`, {
        authToken: botPat,
        body: {
          message: payload.title,
          tree: newTree.sha,
          parents: [baseRef.object.sha]
        },
        schema: GitHubShaResponseSchema,
        label: "GitHubCreateForkCommit"
      });
      await apiRequest("POST", `${forkPrefix}/git/refs`, {
        authToken: botPat,
        body: {
          ref: `refs/heads/${payload.head_branch}`,
          sha: newCommit.sha
        },
        schema: GitHubRefApiSchema,
        label: "GitHubCreateForkBranchRef"
      });

      const pr = await apiRequest("POST", `${upstreamPrefix}/pulls`, {
        authToken: botPat,
        body: {
          title: payload.title,
          body: payload.body,
          head: `${forkOwner}:${payload.head_branch}`,
          base: payload.base_branch
        },
        schema: GitHubPrCreatedApiSchema,
        label: "GitHubOpenUpstreamPr"
      });

      return {
        forkFullName,
        prNumber: pr.number,
        htmlUrl: pr.html_url
      };
    }
  };
}

function isTaskTaintedInDb(session: DbSession | undefined, taskId: string): boolean {
  if (!session) {
    return false;
  }
  if (taskId.trim().length === 0) {
    return true;
  }
  return session.withReadTx((tx) => {
    const row = tx.prepare("SELECT tainted_context FROM tasks WHERE task_id = ?").get(taskId) as
      | { tainted_context?: unknown }
      | undefined;
    if (!row) {
      return true;
    }
    return row.tainted_context !== 0;
  });
}

function buildTurnStateFromContext(
  ctx: ToolExecutionContext,
  override?: TurnSecurityContext,
  session?: DbSession
): TurnSecurityContext {
  const dbTainted = isTaskTaintedInDb(session, ctx.taskId);
  const base =
    override ?? {
      taskId: ctx.taskId,
      tier: "medium",
      sourceChannel: ctx.sourceChannel,
      isScheduledCron: ctx.isScheduledCron,
      tainted_context: ctx.taintedContext !== false,
      userIntentProvenance: ctx.userIntentProvenance
    };
  if (dbTainted && !base.tainted_context) {
    return { ...base, tainted_context: true };
  }
  return base;
}

/**
 * Creates the lazy-loadable packs.github ToolPackPort with R2-9 and ADR-0022 security gates.
 */
export function createGitHubPack(options: CreateGitHubPackOptions = {}): ToolPackPort {
  const clock = options.clock ?? new SystemClock();
  const cfg: GitHubPackConfig = {
    enabled: options.config?.enabled ?? false,
    app: options.config?.app,
    patFallbackEnvVar: options.config?.patFallbackEnvVar,
    bot_account: {
      enabled: options.config?.bot_account?.enabled ?? false,
      username: options.config?.bot_account?.username,
      pat_env_var: options.config?.bot_account?.pat_env_var ?? "GITHUB_BOT_PAT",
      require_human_approval: true,
      max_external_prs_per_hour: options.config?.bot_account?.max_external_prs_per_hour ?? DEFAULT_MAX_EXTERNAL_PRS_PER_HOUR,
      max_external_prs_per_day: options.config?.bot_account?.max_external_prs_per_day ?? DEFAULT_MAX_EXTERNAL_PRS_PER_DAY,
      max_diff_bytes: options.config?.bot_account?.max_diff_bytes ?? DEFAULT_MAX_DIFF_BYTES
    }
  };
  const githubPort = options.githubPort ?? createGitHubPort({ ...options, config: cfg });

  const hasOwnedRepoAuth = Boolean(
    options.githubPort ||
      cfg.patFallbackEnvVar ||
      (cfg.app?.appId && cfg.app?.installationId && (cfg.app?.privateKeyPath || cfg.app?.privateKeyPem))
  );

  return {
    packId: "github",

    tools() {
      const ownedRepoTools = hasOwnedRepoAuth
        ? [
            {
              name: "github_create_pr",
              description: "Create a feature branch and pull request on an owned repository (blocked when tainted).",
              inputSchema: GitHubCreatePrInputSchema,
              outputSchema: GitHubCreatePrOutputSchema,
              mutating: true,
              allowedWhenTainted: false,

              async execute(ctx: ToolExecutionContext, rawInput: unknown): Promise<GitHubCreatePrOutput> {
                if (
                  ctx.taintedContext !== false ||
                  options.turnState?.tainted_context === true ||
                  isTaskTaintedInDb(options.session, ctx.taskId)
                ) {
                  throw new SecurityError(
                    "SecurityError: TAINTED_CONTEXT_BLOCKED for mutating tool \"github_create_pr\"",
                    {
                      code: "TAINTED_CONTEXT_BLOCKED"
                    }
                  );
                }
                const parsed = GitHubCreatePrInputSchema.safeParse(rawInput);
                if (!parsed.success) {
                  throw new ValidationError(`Invalid github_create_pr input: ${formatZodIssues(parsed.error.issues)}`);
                }
                for (const file of parsed.data.files) {
                  assertNoPullRequestTarget(file.content_utf8, file.path);
                }
                const created = await githubPort.createOwnedBranchAndPr({
                  owner: parsed.data.owner,
                  repo: parsed.data.repo,
                  baseBranch: parsed.data.base_branch,
                  headBranch: parsed.data.head_branch,
                  title: parsed.data.title,
                  body: parsed.data.body,
                  files: parsed.data.files.map((f) => ({ path: f.path, contentUtf8: f.content_utf8 }))
                });
                return {
                  pr_number: created.prNumber,
                  html_url: created.htmlUrl
                };
              }
            },
            {
              name: "github_merge_pr",
              description: "Merge a pull request on an owned repository (blocked when tainted).",
              inputSchema: GitHubMergePrInputSchema,
              outputSchema: GitHubMergePrOutputSchema,
              mutating: true,
              allowedWhenTainted: false,

              async execute(ctx: ToolExecutionContext, rawInput: unknown): Promise<GitHubMergePrOutput> {
                if (
                  ctx.taintedContext !== false ||
                  options.turnState?.tainted_context === true ||
                  isTaskTaintedInDb(options.session, ctx.taskId)
                ) {
                  throw new SecurityError(
                    "SecurityError: TAINTED_CONTEXT_BLOCKED for mutating tool \"github_merge_pr\"",
                    {
                      code: "TAINTED_CONTEXT_BLOCKED"
                    }
                  );
                }
                const parsed = GitHubMergePrInputSchema.safeParse(rawInput);
                if (!parsed.success) {
                  throw new ValidationError(`Invalid github_merge_pr input: ${formatZodIssues(parsed.error.issues)}`);
                }
                const merged = await githubPort.mergeOwnedPr({
                  owner: parsed.data.owner,
                  repo: parsed.data.repo,
                  prNumber: parsed.data.pr_number,
                  mergeMethod: parsed.data.merge_method
                });
                return {
                  merged: merged.merged,
                  sha: merged.sha
                };
              }
            }
          ]
        : [];

      return [
        {
          name: "github_search_repos",
          description: "Search GitHub repositories (returns tainted untrusted metadata).",
          inputSchema: GitHubSearchReposInputSchema,
          outputSchema: GitHubSearchReposOutputSchema,
          mutating: false,
          allowedWhenTainted: true,

          async execute(ctx, rawInput, signal): Promise<GitHubSearchReposOutput> {
            const parsed = GitHubSearchReposInputSchema.safeParse(rawInput);
            if (!parsed.success) {
              throw new ValidationError(`Invalid github_search_repos input: ${formatZodIssues(parsed.error.issues)}`);
            }
            const res = await githubPort.searchRepositories(parsed.data.query, parsed.data.limit, signal);
            const wrappedItems = res.items.map((item) => ({
              full_name: item.full_name,
              html_url: item.html_url,
              description:
                item.description !== null
                  ? wrapUntrustedExternalContent(`github_search:${item.full_name}`, item.description)
                  : null,
              stars: item.stars
            }));
            if (options.session) {
              latchTaintedContext(
                options.session,
                buildTurnStateFromContext(ctx, options.turnState),
                `github_search:${parsed.data.query}`,
                clock.nowMs()
              );
            }
            return {
              tainted: true,
              items: wrappedItems
            };
          }
        },
        {
          name: "github_read_thread",
          description: "Read a GitHub issue or pull request thread and comments (returns tainted untrusted text).",
          inputSchema: GitHubReadThreadInputSchema,
          outputSchema: GitHubReadThreadOutputSchema,
          mutating: false,
          allowedWhenTainted: true,

          async execute(ctx, rawInput, signal): Promise<GitHubReadThreadOutput> {
            const parsed = GitHubReadThreadInputSchema.safeParse(rawInput);
            if (!parsed.success) {
              throw new ValidationError(`Invalid github_read_thread input: ${formatZodIssues(parsed.error.issues)}`);
            }
            const { owner, repo, number } = parsed.data;
            const thread = await githubPort.readIssueOrPr(owner, repo, number, signal);
            const sourceTag = `github:${owner}/${repo}#${number}`;

            if (options.session) {
              latchTaintedContext(
                options.session,
                buildTurnStateFromContext(ctx, options.turnState),
                sourceTag,
                clock.nowMs()
              );
            }

            return {
              tainted: true,
              kind: thread.kind,
              title: wrapUntrustedExternalContent(sourceTag, thread.title),
              body: wrapUntrustedExternalContent(sourceTag, thread.body),
              author: thread.author,
              comments: thread.comments.map((c) => ({
                author: c.author,
                body: wrapUntrustedExternalContent(sourceTag, c.body)
              }))
            };
          }
        },
        ...ownedRepoTools,
        {
          name: "github_propose_external_fork_pr",
          description:
            "Stage a bounded external third-party fork PR proposal in outbox_effects (AWAITING_APPROVAL) for human /approve.",
          inputSchema: GitHubProposeExternalForkPrInputSchema,
          outputSchema: GitHubProposeExternalForkPrOutputSchema,
          mutating: false,
          allowedWhenTainted: true,

          async execute(ctx, rawInput): Promise<GitHubProposeExternalForkPrOutput> {
            const parsed = GitHubProposeExternalForkPrInputSchema.safeParse(rawInput);
            if (!parsed.success) {
              throw new ValidationError(
                `Invalid github_propose_external_fork_pr input: ${formatZodIssues(parsed.error.issues)}`
              );
            }
            const turnState = buildTurnStateFromContext(ctx, options.turnState, options.session);
            if (!options.session) {
              const staged = await githubPort.stageExternalForkPr({
                upstreamOwner: parsed.data.upstream_owner,
                upstreamRepo: parsed.data.upstream_repo,
                baseBranch: parsed.data.base_branch,
                headBranch: parsed.data.head_branch,
                title: parsed.data.title,
                body: parsed.data.body,
                unifiedDiff: parsed.data.unified_diff
              });
              return {
                outbox_id: staged.outboxId,
                status: staged.status,
                diff_bytes: staged.diffBytes,
                secret_scan_passed: true,
                approval_command: `/approve github_external_pr ${staged.outboxId}`
              };
            }

            const staged = proposeExternalForkPr(
              options.session,
              turnState,
              { packs: { github: cfg } },
              {
                taskId: ctx.taskId,
                upstreamOwner: parsed.data.upstream_owner,
                upstreamRepo: parsed.data.upstream_repo,
                baseBranch: parsed.data.base_branch,
                headBranch: parsed.data.head_branch,
                title: parsed.data.title,
                body: parsed.data.body,
                unifiedDiff: parsed.data.unified_diff
              },
              clock.nowMs()
            );

            return {
              outbox_id: staged.outboxId,
              status: staged.status,
              diff_bytes: staged.diffBytes,
              secret_scan_passed: true,
              approval_command: staged.approvalCommand
            };
          }
        }
      ];
    }
  };
}
