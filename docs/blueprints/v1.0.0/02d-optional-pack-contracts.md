# Blueprint 02d — Optional `ToolPackPort` `Zod v4` & JSON Schema Contracts

> **Provenance:** Split from legacy `Blueprint 02` (§7) into frozen `v1.0.0` baseline ([`./README.md`](./README.md)). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), [`../../adr/ADR-0022-github-identity-and-bot-account.md`](../../adr/ADR-0022-github-identity-and-bot-account.md), [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md), [`./02a-shared-ports.md`](./02a-shared-ports.md), [`./04d-taint-and-prod-deploy.md`](./04d-taint-and-prod-deploy.md), and [`./04e-github-external-pr-gate.md`](./04e-github-external-pr-gate.md).

---

## 1. Optional `ToolPackPort` `Zod v4` & JSON Schema Contracts (`07-optional-packs-setup-ui`)

All optional pack tools below are lazy-loaded only when enabled in `narin.yaml`, excluded from `fast` Liaison turns (`FAST_LIAISON_ALLOWED_TOOLS`), validated via `.safeParse()`, and guarded by `tainted_context` (`AD-13`) plus `R2-9` external PR gates (`ADR-0022`).

### 1.1 `Zod v4` Tool Contract Definitions (`packs.web`, `packs.github`, `packs.ops_deploy`)

```ts
import { z } from "zod/v4";

const SERVICE_OR_APP_PATTERN = new RegExp("^[a-z0-9][a-z0-9_.-]{0,63}$");
const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");
const GIT_SHA_PATTERN = new RegExp("^[a-f0-9]{40}(?:[a-f0-9]{24})?$");
const GITHUB_OWNER_PATTERN = new RegExp("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$");
const GITHUB_REPO_PATTERN = new RegExp("^(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$");
const EVIDENCE_PATH_PATTERN = new RegExp("^/var/lib/narin/evidence/[a-zA-Z0-9._-]+\\.log$");
const SELF_UNIT_NAMES = new Set(["narin", "narin.service", "narin-ops", "narin-ops.service", "narin-ops.socket"]);
const FORBIDDEN_PR_FILE_PATH_RE = new RegExp("(?:^|/)(?:\\.env(?:\\.|$)|\\.github/(?:workflows|actions)/|\\.\\.)");

// --- packs.web ---
export const WebSearchInputSchema = z.object({
  query: z.string().min(1).max(400).describe("Web search query string"),
  provider: z.enum(["tavily", "exa", "brave", "remote_searxng"]).optional().describe("Optional SearchProviderPort override"),
  max_results: z.int().min(1).max(10).default(5).describe("Maximum search hits returned")
}).meta({ id: "WebSearchInput", title: "web_search Input" });

export const WebSearchOutputSchema = z.object({
  provider: z.enum(["tavily", "exa", "brave", "remote_searxng"]),
  tainted: z.literal(true),
  results: z.array(z.object({
    title: z.string(),
    url: z.url(),
    snippet: z.string()
  }))
}).meta({ id: "WebSearchOutput", title: "web_search Output" });

export const WebFetchInputSchema = z.object({
  url: z.url({ protocol: /^https?$/ }).refine((raw) => {
    const u = new URL(raw);
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return !u.username && !u.password && (port === "80" || port === "443");
  }, "Only ports 80/443 without URL credentials are permitted").describe("Public https/http URL validated via DNS pre-resolution and IP pinning"),
  max_html_bytes: z.int().min(4096).max(524_288).default(524_288).describe("Hard HTML cap before DOM readability parse")
}).meta({ id: "WebFetchInput", title: "web_fetch Input" });

export const WebFetchOutputSchema = z.object({
  final_url: z.url(),
  status: z.int().min(100).max(599),
  content_markdown: z.string(),
  truncated: z.boolean(),
  tainted: z.literal(true)
}).meta({ id: "WebFetchOutput", title: "web_fetch Output" });

// --- packs.github (App RS256 primary + opt-in bot_account external fork/PR) ---
export const GitHubSearchReposInputSchema = z.object({
  query: z.string().min(1).max(256).describe("GitHub repository search query"),
  limit: z.int().min(1).max(20).default(5).describe("Maximum repository results")
}).meta({ id: "GitHubSearchReposInput", title: "github_search_repos Input" });

export const GitHubSearchReposOutputSchema = z.object({
  tainted: z.literal(true),
  items: z.array(z.object({
    full_name: z.string(),
    html_url: z.url(),
    description: z.string().nullable(),
    stars: z.int().min(0)
  }))
}).meta({ id: "GitHubSearchReposOutput", title: "github_search_repos Output" });

export const GitHubReadThreadInputSchema = z.object({
  owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Repository owner"),
  repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Repository name"),
  number: z.int().min(1).describe("Issue or pull request number")
}).meta({ id: "GitHubReadThreadInput", title: "github_read_thread Input" });

export const GitHubReadThreadOutputSchema = z.object({
  tainted: z.literal(true),
  kind: z.enum(["issue", "pull_request"]),
  title: z.string(),
  body: z.string(),
  author: z.string(),
  comments: z.array(z.object({
    author: z.string(),
    body: z.string()
  }))
}).meta({ id: "GitHubReadThreadOutput", title: "github_read_thread Output" });

export const GitHubCreatePrInputSchema = z.object({
  owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Installed repository owner"),
  repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Installed repository name"),
  base_branch: z.string().min(1).max(128).describe("Protected target branch"),
  head_branch: z.string().min(1).max(128).describe("Feature source branch"),
  title: z.string().min(1).max(200).describe("Pull request title"),
  body: z.string().min(1).max(16_384).describe("Pull request summary body"),
  files: z.array(z.object({
    path: z.string().min(1).max(256).refine((p) => !p.startsWith("/") && !FORBIDDEN_PR_FILE_PATH_RE.test(p), "Forbidden or traversing file path"),
    content_utf8: z.string().max(65_536)
  })).min(1).max(64).describe("Changed files committed to head_branch")
}).meta({ id: "GitHubCreatePrInput", title: "github_create_pr Input" });

export const GitHubCreatePrOutputSchema = z.object({
  pr_number: z.int().min(1),
  html_url: z.url()
}).meta({ id: "GitHubCreatePrOutput", title: "github_create_pr Output" });

export const GitHubProposeExternalForkPrInputSchema = z.object({
  upstream_owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Third-party upstream repository owner"),
  upstream_repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Third-party upstream repository name"),
  base_branch: z.string().min(1).max(128).describe("Target upstream branch"),
  head_branch: z.string().min(1).max(128).describe("Bot fork feature branch name"),
  title: z.string().min(1).max(200).describe("Proposed external PR title"),
  body: z.string().min(1).max(16_384).describe("Proposed external PR description"),
  unified_diff: z.string().min(1).max(65_536).describe("Bounded unified diff scanned for secrets and forbidden paths")
}).meta({ id: "GitHubProposeExternalForkPrInput", title: "github_propose_external_fork_pr Input" });

export const GitHubProposeExternalForkPrOutputSchema = z.object({
  outbox_id: z.string().min(1),
  status: z.literal("AWAITING_APPROVAL"),
  diff_bytes: z.int().min(1).max(65_536),
  secret_scan_passed: z.literal(true),
  approval_command: z.string().min(1)
}).meta({ id: "GitHubProposeExternalForkPrOutput", title: "github_propose_external_fork_pr Output" });

export const GitHubMergePrInputSchema = z.object({
  owner: z.string().regex(GITHUB_OWNER_PATTERN).describe("Installed repository owner"),
  repo: z.string().regex(GITHUB_REPO_PATTERN).describe("Installed repository name"),
  pr_number: z.int().min(1).describe("Pull request number"),
  merge_method: z.enum(["squash", "merge", "rebase"]).default("squash").describe("Merge strategy")
}).meta({ id: "GitHubMergePrInput", title: "github_merge_pr Input" });

export const GitHubMergePrOutputSchema = z.object({
  merged: z.boolean(),
  sha: z.string().regex(GIT_SHA_PATTERN)
}).meta({ id: "GitHubMergePrOutput", title: "github_merge_pr Output" });

// --- packs.ops_deploy ---
export const OpsStatusInputSchema = z.object({
  service_name: z.string().regex(SERVICE_OR_APP_PATTERN).describe("Allowlisted systemd unit name")
}).meta({ id: "OpsStatusInput", title: "ops_status Input" });

export const OpsStatusOutputSchema = z.object({
  service_name: z.string(),
  active_state: z.string(),
  sub_state: z.string(),
  result: z.string(),
  main_pid: z.int().min(0),
  current_sha256: z.string().nullable()
}).meta({ id: "OpsStatusOutput", title: "ops_status Output" });

export const OpsLogsInputSchema = z.object({
  service_name: z.string().regex(SERVICE_OR_APP_PATTERN).describe("Allowlisted systemd unit name"),
  tail: z.int().min(1).max(200).default(100).describe("Bounded journalctl line count (1..200)")
}).meta({ id: "OpsLogsInput", title: "ops_logs Input" });

export const OpsLogsOutputSchema = z.object({
  service_name: z.string(),
  tainted: z.literal(true),
  lines: z.array(z.string())
}).meta({ id: "OpsLogsOutput", title: "ops_logs Output" });

export const OpsStageDeployInputSchema = z.object({
  app_id: z.string().regex(SERVICE_OR_APP_PATTERN).refine((v) => !SELF_UNIT_NAMES.has(v), "narin/narin-ops units cannot be autonomously deployed").describe("Allowlisted managed application ID"),
  artifact_sha256: z.string().regex(SHA256_HEX_PATTERN).describe("Immutable SHA-256 release digest"),
  evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN).describe("Verified 512-byte offset-0 release test evidence path"),
  is_patch_release: z.boolean().default(false).describe("True only for bounded patch releases eligible for auto_promote_patch")
}).meta({ id: "OpsStageDeployInput", title: "ops_stage_deploy Input" });

export const OpsStageDeployOutputSchema = z.object({
  app_id: z.string(),
  artifact_sha256: z.string().regex(SHA256_HEX_PATTERN),
  staged_path: z.string(),
  smoke_passed: z.boolean(),
  outbox_id: z.string().nullable(),
  promotion_status: z.enum(["AWAITING_APPROVAL", "PENDING", "BLOCKED"])
}).meta({ id: "OpsStageDeployOutput", title: "ops_stage_deploy Output" });

export const OpsPromoteProdInputSchema = z.object({
  app_id: z.string().regex(SERVICE_OR_APP_PATTERN).refine((v) => !SELF_UNIT_NAMES.has(v), "narin/narin-ops units cannot be autonomously promoted").describe("Allowlisted managed application ID (cross-checked against outbox_effects.payload_json)"),
  artifact_sha256: z.string().regex(SHA256_HEX_PATTERN).describe("Staged SHA-256 release digest (cross-checked against outbox_effects.payload_json)"),
  outbox_id: z.string().min(1).describe("Approved outbox_effects identifier")
}).meta({ id: "OpsPromoteProdInput", title: "ops_promote_prod Input" });

export const OpsPromoteProdOutputSchema = z.object({
  app_id: z.string(),
  artifact_sha256: z.string().regex(SHA256_HEX_PATTERN),
  outcome: z.enum(["PROMOTED", "ROLLED_BACK", "FAILED"]),
  probe_seconds: z.int().min(1).max(120)
}).meta({ id: "OpsPromoteProdOutput", title: "ops_promote_prod Output" });

export const OpsRollbackProdInputSchema = z.object({
  app_id: z.string().regex(SERVICE_OR_APP_PATTERN).refine((v) => !SELF_UNIT_NAMES.has(v), "narin/narin-ops units cannot be autonomously rolled back").describe("Allowlisted managed application ID")
}).meta({ id: "OpsRollbackProdInput", title: "ops_rollback_prod Input" });

export const OpsRollbackProdOutputSchema = z.object({
  app_id: z.string(),
  active_sha256: z.string().nullable(),
  rolled_back: z.boolean()
}).meta({ id: "OpsRollbackProdOutput", title: "ops_rollback_prod Output" });

export const StagingSmokeInputSchema = z.object({
  app_id: z.string().regex(SERVICE_OR_APP_PATTERN).describe("Allowlisted managed application ID"),
  artifact_sha256: z.string().regex(SHA256_HEX_PATTERN).describe("Staged SHA-256 release digest")
}).meta({ id: "StagingSmokeInput", title: "staging_smoke Input" });

export const StagingSmokeOutputSchema = z.object({
  app_id: z.string(),
  artifact_sha256: z.string().regex(SHA256_HEX_PATTERN),
  smoke_passed: z.boolean(),
  evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN)
}).meta({ id: "StagingSmokeOutput", title: "staging_smoke Output" });

export const VerifyReleaseInputSchema = z.object({
  app_id: z.string().regex(SERVICE_OR_APP_PATTERN).describe("Allowlisted managed application ID"),
  evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN).describe("512-byte offset-0 evidence log path")
}).meta({ id: "VerifyReleaseInput", title: "verify_release Input" });

export const VerifyReleaseOutputSchema = z.object({
  app_id: z.string(),
  evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN),
  exit_code: z.literal(0),
  verified: z.literal(true)
}).meta({ id: "VerifyReleaseOutput", title: "verify_release Output" });
```

### 1.2 Representative JSON Schemas (`z.toJSONSchema()` Validated)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "WebSearchInput",
  "title": "web_search Input",
  "type": "object",
  "additionalProperties": false,
  "required": ["query"],
  "properties": {
    "query": { "type": "string", "minLength": 1, "maxLength": 400 },
    "provider": { "type": "string", "enum": ["tavily", "exa", "brave", "remote_searxng"] },
    "max_results": { "type": "integer", "minimum": 1, "maximum": 10, "default": 5 }
  }
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "WebFetchInput",
  "title": "web_fetch Input",
  "type": "object",
  "additionalProperties": false,
  "required": ["url"],
  "properties": {
    "url": { "type": "string", "format": "uri" },
    "max_html_bytes": { "type": "integer", "minimum": 4096, "maximum": 524288, "default": 524288 }
  }
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "GitHubProposeExternalForkPrInput",
  "title": "github_propose_external_fork_pr Input",
  "type": "object",
  "additionalProperties": false,
  "required": ["upstream_owner", "upstream_repo", "base_branch", "head_branch", "title", "body", "unified_diff"],
  "properties": {
    "upstream_owner": { "type": "string", "pattern": "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$" },
    "upstream_repo": { "type": "string", "pattern": "^(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$" },
    "base_branch": { "type": "string", "minLength": 1, "maxLength": 128 },
    "head_branch": { "type": "string", "minLength": 1, "maxLength": 128 },
    "title": { "type": "string", "minLength": 1, "maxLength": 200 },
    "body": { "type": "string", "minLength": 1, "maxLength": 16384 },
    "unified_diff": { "type": "string", "minLength": 1, "maxLength": 65536 }
  }
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "OpsPromoteProdInput",
  "title": "ops_promote_prod Input",
  "type": "object",
  "additionalProperties": false,
  "required": ["app_id", "artifact_sha256", "outbox_id"],
  "properties": {
    "app_id": { "type": "string", "pattern": "^[a-z0-9][a-z0-9_.-]{0,63}$" },
    "artifact_sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
    "outbox_id": { "type": "string", "minLength": 1 }
  }
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "VerifyReleaseInput",
  "title": "verify_release Input",
  "type": "object",
  "additionalProperties": false,
  "required": ["app_id", "evidence_path"],
  "properties": {
    "app_id": { "type": "string", "pattern": "^[a-z0-9][a-z0-9_.-]{0,63}$" },
    "evidence_path": { "type": "string", "pattern": "^/var/lib/narin/evidence/[a-zA-Z0-9._-]+\\.log$" }
  }
}
```

### 1.3 Tool `mutating` & `allowedWhenTainted` Policy Matrix

| Tool Name | `mutating` | `allowedWhenTainted` | Taint / Output Effect |
|---|---|---|---|
| `web_search`, `web_fetch` | `false` | `true` | Latches `tainted_context = true` (`<untrusted_external_content>`) |
| `github_search_repos`, `github_read_thread` | `false` | `true` | Latches `tainted_context = true` (`<untrusted_external_content>`) |
| `github_propose_external_fork_pr` | `false` | `true` *(staging only)* | Stages `AWAITING_APPROVAL` (`staged_while_tainted: true`); rejects `cron`/`recovery`/`mcp` |
| `github_create_pr`, `github_merge_pr` | `true` | `false` | Blocked while `tainted_context = true` |
| `ops_status`, `verify_release` | `false` | `true` | Read-only; `verify_release` never clears `tainted_context` |
| `ops_logs` | `false` | `true` | Latches `tainted_context = true` (app logs are untrusted input) |
| `ops_stage_deploy`, `staging_smoke`, `ops_promote_prod`, `ops_rollback_prod` | `true` | `false` | Blocked while `tainted_context = true`; prod swap requires `/approve deploy` |
