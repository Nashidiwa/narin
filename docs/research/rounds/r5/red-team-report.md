# Adversarial Red-Team Dossier -- Round 5 (Multi-Provider Router, Smart Routing & Quota Architecture)

> **Scope & Cross-References:** Round 5 adversarial audit (`R5-1`-`R5-12` and `VETO-1`-`VETO-5`) stress-testing the `v1.0.0` baseline contracts and proposed `RFC-0001` multi-provider router, OpenRouter integration, multi-account quota ledger, and workstation multi-CLI bridge across all 8 mandatory attack surfaces. Related artifacts: [`./README.md`](./README.md), [`./multi-provider-router-research.md`](./multi-provider-router-research.md), [`./quota-and-smart-routing-design.md`](./quota-and-smart-routing-design.md), [`RFC-0001`](../../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md), [`ADR-0025`](../../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`ADR-0026`](../../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`ADR-0027`](../../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`ADR-0028`](../../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), and [`DECISION_FORKS.md`](../../DECISION_FORKS.md).

---

## 1. Empirical Runtime & SQLite Probe Evidence (Node `v24.15.0`)

Probes executed in an isolated temporary directory (removed after measurement) under `narin`'s production V8 flags (`node --max-old-space-size=128 --optimize-for-size`, [`CONVENTIONS.md`](../../../../CONVENTIONS.md) Section 1.1 and [`03c-systemd-and-narin-ops.md`](../../../blueprints/v1.0.0/03c-systemd-and-narin-ops.md) line `25`):

1. **V8 Heap Ceiling:** `v8.getHeapStatistics().heap_size_limit = 131.00 MB`; bare process baseline measured `rss = 32.57 MB`, `heapUsed = 4.73 MB`, `heapTotal = 6.44 MB`.
2. **In-Memory Model Catalog Inflation:** Generating and retaining a synthetic `0.60 MB` (`626,190 B`) 400-model `/api/v1/models`-style JSON payload increased `rss` by **`+3.89 MB`** (`32.57 -> 36.46 MB`) and `heapUsed` by **`+1.83 MB`** (`~3.05x` raw JSON byte inflation before Zod validation or concurrent SSE streams).
3. **SQLite `WAL` + `synchronous=FULL` Write Amplification:** Using `node:sqlite` `DatabaseSync` with all 8 canonical [`01-database-schema.md`](../../../blueprints/v1.0.0/01-database-schema.md) PRAGMAs (`WAL`, `synchronous=FULL`, `busy_timeout=5000`, `cache_size=-2000`, `temp_store=FILE`, `mmap_size=0`, `journal_size_limit=16777216`, `foreign_keys=ON`), `100` sequential `BEGIN IMMEDIATE ... COMMIT` writes (simulating per-SSE-chunk quota telemetry) required **`23.62 ms`** on fast local NVMe vs. **`0.23 ms`** for `1` end-of-turn commit (**`102.7x` write-amplification factor**; on VPS block storage with `fsync`, `100` commits stall the single Node event loop for hundreds of milliseconds).

---

## 2. Round 5 Adversarial Risk Matrix (`R5-1`-`R5-12`)

| ID | Attack Surface | Target | Severity | Core Failure Mode & Mandatory Mitigation |
|---|---|---|---|---|
| **R5-1** | `< 1 GB` RAM Budget | `9router`, `LiteLLM`, `OneAPI`, vendor SDKs, `/api/v1/models` cache | **CRITICAL** | External routers (`9router` `150-300 MB`, `LiteLLM` `500+ MB`, `OneAPI` `AD-10` sidecar), multi-SDK heap bloat, or full JSON model catalogs + concurrent SSE buffers exhaust `131.00 MB` V8 heap / `MemoryMax=256M` -> **Ban VPS router sidecars & vendor SDKs; native `fetch` in-process (`0 MB` idle); stream-parse SSE & discard raw catalogs keeping compact allowlisted metadata (`<= 256 KB`)** |
| **R5-2** | `AGPL-3.0` Section 13 & Licenses | `LiteLLM`, transitive deps, proxy routes, `HTTP-Referer` | **MEDIUM** | `LITELLM_LICENSE` fails allowlist; exposing network proxy routes without Section 13 offer violates `AGPL-3.0`; `HTTP-Referer` leaks private Tailscale/VPS hostnames -> **Enforce CI license allowlist; keep router internal or wire `/source` on new HTTP endpoints; pin `HTTP-Referer` to public `NarinConfig.mcp.sourceUrl` or omit** |
| **R5-3** | OAuth ToS & Bridge Isolation | `9router`/`CLIProxyAPI`, `AccountCredentialProvider`, `/bridge/ws` | **CRITICAL** | VPS OAuth proxying causes consumer account bans; CLI crash stdout/stderr (`401` dumps) leaks `~/.claude`/`~/.codex` tokens across `/bridge/ws` into `/var/lib/narin/evidence/` & SQLite -> **Hard ban VPS OAuth custody; scrub `summary`, `diff_stat`, `command`, `error_code`, dynamic `envOverrides` tokens, and line-buffered stdout/stderr before `evidence_chunk_utf8` chunking; opaque `account_id` aliases in `WORKER_HELLO`** |
| **R5-4** | OAuth / Stateless Boundary | Disguising `claude -p`/`codex exec`/`agy -p` as `LlmTransportPort` | **HIGH** | Coding CLIs run implicit filesystem/shell/tool loops (`CLAUDE.md`, Bash/Edit) that bypass `tainted_context` locks (`04d`), ignore `response_schema`, and block on workstation sleep -> **Strictly separate `LlmTransportPort` (stateless VPS HTTPS APIs) from `WorkerBridgePort` (`coding_harness` executions); never route `fast`/Council/Auditor turns to coding CLIs** |
| **R5-5** | `tainted_context` & `:free` Exfiltration | `LlmTransportPort`, OpenRouter `:free`, server-side plugins | **CRITICAL** | Tainted or `/memory`-enriched turns falling back on `429` to `:free` / non-ZDR endpoints exfiltrate private repo code/secrets to third-party training/logging hosts; OpenRouter `allow_fallbacks: true` default & server plugins bypass ZDR & `AD-12` SSRF -> **Propagate `privacyTier` / `taintedContext` into `LlmCompletionRequest`; force `{ zdr: true, data_collection: "deny", allow_fallbacks: false }` for private/tainted contexts; ban OpenRouter server plugins; fail closed if `0` ZDR providers exist** |
| **R5-6** | Schema & Tool-Calling Drift | `z.toJSONSchema()`, Gemini `functionDeclarations`, OpenAI `strict: true` | **HIGH** | `z.toJSONSchema()` emits `$schema`, `$id`, `default`, `const`, `type: [T, "null"]`, constraint keywords, and `additionalProperties: false` while omitting `.optional()` keys from `required` -- breaking Gemini (`400 INVALID_ARGUMENT`) & OpenAI `strict: true`; `02a:199` omits `call_id?` and `provider_meta?` -> **Standardize `tool_calls[].call_id?` + `tool_calls[].provider_meta?` (plus optional top-level `provider_meta?`); compile per-provider schemas while keeping Zod `.safeParse()` authoritative** |
| **R5-7** | Reasoning & Weak-Model Drift | DeepSeek `<think>`, `:free` models, `CouncilRoundSchema` | **HIGH** | `<think>` blocks or markdown fences break `JSON.parse()` -> `MAX_LLM_TURNS_PER_TASK=4` `QUARANTINED_MANUAL`; naive `{...}` regex extracts scratchpad JSON inside `<think>`; `:free` hallucinated tool args trigger execution loops -> **Strip `<think>...</think>` / `reasoning_content` before JSON extraction; ban `:free`/sub-frontier models from Council, Auditor, and mutating tool turns** |
| **R5-8** | Mid-Turn Fallback & Budget Drain | `completeTurn`, `reconcileBudgetTokens` (`04a:437`), RTK truncation | **CRITICAL** | Mid-stream failover after partial `tool_use` delta risks split-brain state; `reconcileBudgetTokens(..., null)` charges full worst-case `reservedTokens` on `429`/`529` failures; naive RTK strips `</untrusted_external_content>` or corrupts `verify_release` -> **Allow fallback strictly pre-first-byte / pre-`outbox_effects`; fix `04a:437` for pre-response errors (`0` charge); ban lossy compression on tainted/evidence payloads** |
| **R5-9** | Shared-Quota Storm & `402` Loop | `recordQuotaExhaustion` (`04c:251`) + `LoopBreaker` (`04a:328-375`) | **CRITICAL** | Rotating keys sharing one upstream quota (Gemini GCP Project, OpenRouter `:free` account) or retrying `402`/`insufficient_quota`/`0`-limit Mistral trips `LOOP_BREAKER_TASK` (`5`/`10m`), `LOOP_BREAKER_FINGERPRINT` (`5`/`15m`), or `global:daemon` (`20`/`1m`) -> **permanently quarantining healthy tasks** -> **Separate `BILLING_EXHAUSTED`/`AUTH_INVALID` (`DISABLED`) from `RATE_LIMITED` (`COOLDOWN` by `quota_group_id`); `QUOTA_ROTATE_NEXT_ACCOUNT` & `QUOTA_SINGLE_SLOT_WAKEUP` bypass `LoopBreaker` across all 3 scopes** |
| **R5-10** | Secret Blast Radius & Env Leak | Multi-provider `.env`, `LocalChildRunner`, `daemon_meta` | **CRITICAL** | `LocalChildRunner` (`local_script`) inheriting `process.env` exposes all LLM API keys + `GITHUB_BOT_PAT` to repo test scripts; raw keys in `narin.yaml` leak into SQLite `daemon_meta` snapshots -> **Enforce minimal env allowlist on `spawn()`; `NarinConfigSchema` rejects literal key prefixes in `superRefine` (`*EnvVar` only); expand `logger.ts` redaction** |
| **R5-11** | Custom `baseUrl` SSRF & SQLite Lock | Slice `04` `fetch(baseUrl)`, `state.db` `WAL`, `wakeSingleSleepingTask` | **CRITICAL** | Custom `baseUrl` in Slice `04` bypasses Slice `07` SSRF guard, risking `169.254.169.254`, `::ffff:127.0.0.1`, or `cfg.http.port`; per-chunk SQLite writes amplify `fsync` `102.7x`; `wakeSingleSleepingTask` (`04c:328`) lacks `provider`/`sleep_scope_key` isolation -> **Extract `safeExternalFetch` (`node:http`/`node:https` `request({ lookup })`, `maxRedirects: 0`) to `src/shared/ssrf.ts`; commit once per turn; isolate `tasks.sleep_scope_key` & scoped alert keys** |
| **R5-12** | Frozen `v1.0.0` Blueprint Drift | `02a`, `02c`, `04a`, `04c`, `01` (`PRAGMA user_version = 1`) | **HIGH** | Importing `05/quota-pool.ts` from `04` breaks `04 -> 05` DAG; pulling smart routing into `v1.0.0` delays Slices `01-07`; freezing `02c` `additionalProperties: false` & `02a` without `call_id?` forces breaking `v1.1` rewrites -> **Defer smart routing & multi-CLI orchestration to `RFC-0001` (`v1.1+`); authorize minimal additive interface seams via `ADR-0028`** |

---

## 3. Concrete Failure Chains (All 8 Mandatory Attack Surfaces)

### Surface 1 -- VPS `< 1 GB RAM` Budget (`MemoryHigh=200M`, `MemoryMax=256M`, `--max-old-space-size=128 --optimize-for-size`)

#### [CRITICAL] R5-1 -- External Router Sidecars, SDK Bloat & Catalog/SSE Buffering Exhaust `131 MB` V8 Heap
- **Target:** `narin.service` ([`03c-systemd-and-narin-ops.md`](../../../blueprints/v1.0.0/03c-systemd-and-narin-ops.md):25-44), `04-llm-gateway-and-council`, candidate external routers (`9router`, `LiteLLM`, `OneAPI`), official vendor SDKs.
- **Failure Chain:**
  1. Deploying `9router` (`Next.js ^16.4.6` + `monaco-editor ^0.57.0` + `sql.js` WASM, `~150-300 MB` RSS) or `LiteLLM` (`Python/FastAPI/Prisma`, `~500 MB+` RSS) on the `< 1 GB` VPS alongside `narin.service` (`65-105 MB` steady, `130-185 MB` burst) immediately breaches the VPS RAM envelope / `MemoryMax=256M`; even `OneAPI` (`20-50 MB`) violates `AD-10` zero-sidecar custody.
  2. Even in-process, bundling `@anthropic-ai/sdk` + `openai` + `@google/genai`, retaining OpenRouter's full `/api/v1/models` catalog (`~3.05x` V8 object inflation empirically verified: `+3.89 MB` RSS for `0.60 MB` JSON), and buffering SSE chunks (`chunks.push()`) concurrently with `LocalChildRunner` (`40 MB`) pushes V8 past its empirically observed **`131.00 MB` `heap_size_limit`** or cgroup `200M` `MemoryHigh`.
- **Blast Radius:** Repeated `BOOT_OOM_KILL` crash loops (`04a:128`) quarantining active tasks into `QUARANTINED_MANUAL` (`REPEAT_CRASH_QUARANTINE`).
- **Deterministic Mitigation:**
  1. **VETO external router sidecars (`9router`, `LiteLLM`, `OneAPI`, `CLIProxyAPI`) and bundled vendor LLM SDKs** on the VPS; implement in-process HTTPS adapters over Node 24 native `fetch` (`~0-2 MB` incremental RSS).
  2. **Never retain raw `/api/v1/models` catalogs in heap:** stream-parse or project strictly configured/allowlisted model capability structs (`<= 256 KB` cap), and process SSE responses line-by-line via `ReadableStream`.

### Surface 2 -- `AGPL-3.0` Section 13 & Dependency License Allowlist

#### [MEDIUM] R5-2 -- Commercial License Violation, Unattributed Network Endpoints & `HTTP-Referer` Hostname Leak
- **Target:** [`LICENSE`](../../../../LICENSE) (`AGPL-3.0` Section 13), [`MCP_AND_SKILLS_CATALOG.md`](../../../catalogs/MCP_AND_SKILLS_CATALOG.md):18-22, OpenRouter attribution headers, future HTTP routes.
- **Failure Chain:**
  1. Adopting `LiteLLM` enterprise features introduces commercial `LITELLM_LICENSE` (rejected by CI allowlist); adopting `9router` imports a massive transitive dependency graph (`next`, `monaco-editor`, `@aws-sdk/*`).
  2. Exposing an OpenAI-compatible HTTP endpoint on `narin` for external clients without wiring `AGPL-3.0` Section 13 `GET /source` links violates remote-network source disclosure, while setting OpenRouter `HTTP-Referer` to a private Tailscale/VPS hostname leaks internal topology to upstream providers.
- **Blast Radius:** Legal license non-compliance (`AGPL-3.0` Section 13 / CI gate failure) and internal VPS hostname disclosure.
- **Deterministic Mitigation:** Maintain zero external router/SDK npm packages for LLM transport, enforce CI SPDX checks, pin `HTTP-Referer` strictly to public `NarinConfig.mcp.sourceUrl` (or omit), and expose `/source` metadata on any network-accessible HTTP endpoint.

### Surface 3 -- Subscription OAuth ToS & VPS Isolation

#### [CRITICAL] R5-3 -- Workstation OAuth Credential Exfiltration Across `/bridge/ws` & Ban via Token Proxying
- **Target:** `AccountCredentialProvider` ([`02a-shared-ports.md`](../../../blueprints/v1.0.0/02a-shared-ports.md):115-120), `BridgeFrameSchema` ([`02c-outbound-bridge-and-workstation.md`](../../../blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md):31-115), `runner-client.ts`, VPS `evidence-store.ts`.
- **Failure Chain:**
  1. Scraping/proxying consumer OAuth tokens (`9router`, `CLIProxyAPI`) on the VPS violates Anthropic, Google Antigravity Clause 6, and OpenAI ToS -> permanent account suspension, and violates zero-raw-secrets-in-SQLite.
  2. When generalizing `AccountCredentialProvider.prepareProfile()` to `claude`/`codex`/`gemini` CLIs on the Workstation, verbose `401`/`403` debug traces printing `~/.claude/.credentials.json`, `~/.codex/auth.json`, or `Authorization: Bearer ...` into stdout/stderr get packaged into `BridgeCompletionEvent` (`summary`, `evidence_chunk_utf8`, `02a:53-55`) and persisted into VPS `/var/lib/narin/evidence/` and `executions.error_summary`. Likewise, `WORKER_HELLO.available_accounts` (`02c:36`) could expose OS usernames/paths if local filesystem paths are used as IDs.
- **Blast Radius:** Consumer subscription bans and persistent plaintext storage of workstation OAuth credentials inside VPS evidence logs and SQLite.
- **Deterministic Mitigation:** Hard-ban VPS OAuth token custody; enforce a deterministic secret-redaction filter inside workstation `runner-client.ts` on `summary`, `diff_stat`, `command`, `QuotaExhaustedFrameSchema.error_code` (`02c:125`, bounded and scrubbed), and line-buffered stdout/stderr *before* chunking `evidence_chunk_utf8` (preventing cross-chunk secret splits), while dynamically scrubbing active `envOverrides` token values from `AccountCredentialProvider`; mirror `error_kind?: string` onto `02a` `BridgeQuotaEvent`; send only opaque `account_id` slugs in `WORKER_HELLO`.

#### [HIGH] R5-4 -- Disguising Stateful Coding CLIs as Stateless `LlmTransportPort` Turns Bypasses `tainted_context`
- **Target:** `LlmTransportPort` (`02a:186-207`), `04/tool-registry.ts`, `04d` taint lock, Workstation CLIs (`claude -p`, `codex exec`, `agy -p`).
- **Failure Chain:** Routing `LlmTransportPort.completeTurn()` over `/bridge/ws` to coding CLIs exposes turns to implicit workstation `CLAUDE.md`/`AGENTS.md` loading, built-in Bash/Edit tools, ignored `response_schema`, and `PAUSED_SLEEP` stalls -- bypassing `FAST_LIAISON_ALLOWED_TOOLS` (`04d:12-16`) and `assertToolExecutionAllowed` (`04d:115-130`) on `tainted_context = true` turns.
- **Blast Radius:** Complete bypass of `narin`'s `fast`-tier read-only lock and `tainted_context` mutation firewall on the developer workstation.
- **Deterministic Mitigation:** Keep `LlmTransportPort` strictly for stateless VPS HTTPS APIs and `WorkerBridgePort` strictly for explicit `coding_harness` executions with `permissions_allow`.

### Surface 4 -- `tainted_context` & `:free` Endpoint Exfiltration

#### [CRITICAL] R5-5 -- Tainted / Confidential Context Exfiltration to `:free` & Non-ZDR Endpoints via Fallback or Injection
- **Target:** `TurnSecurityContext` ([`04d-taint-and-prod-deploy.md`](../../../blueprints/v1.0.0/04d-taint-and-prod-deploy.md):37-49), `LlmTransportPort` (`02a:187-194`), OpenRouter `provider` routing & `:free` endpoints.
- **Failure Chain:**
  1. Turn 1 reads private codebase docs or `/memory` (`search_memory`). Turn 2 ingests an untrusted webpage (`packs.web`) or GitHub issue (`packs.github`), latching `tainted_context = true` (`04d:77-81`).
  2. `LlmCompletionRequest` (`02a:187`) lacks `taintedContext` / `privacyTier`. On a `429` or cost-saving fallback -- or with OpenRouter's default `allow_fallbacks: true` -- the prompt containing private `/memory` hits or repo code plus `<untrusted_external_content>` routes to an OpenRouter `:free` host with Safety/Training retention or triggers OpenRouter server-side `web`/file plugins that bypass `AD-12` SSRF controls.
- **Blast Radius:** Irreversible third-party leakage of private source code, incident logs, and internal prompts into external training/logging pipelines.
- **Deterministic Mitigation:** Add `privacy_tier` and `tainted_context` to `LlmCompletionRequest`; force `{ zdr: true, data_collection: "deny", allow_fallbacks: false }` on OpenRouter for `zdr_strict` / tainted / private turns; hard-ban `:free` fallback when tainted (`allowFreeWhenTainted: false` default) and ban OpenRouter server-side `plugins[]`; fail closed if `0` ZDR endpoints qualify.

### Surface 5 -- Schema, Tool-Calling & Reasoning Drift Across Providers

#### [HIGH] R5-6 -- `z.toJSONSchema()` Dual-Incompatibility (Gemini vs. OpenAI `strict: true`) & Missing `call_id` / `thoughtSignature`
- **Target:** `02a:9,191-199`, `02b:164-223`, `02c:177-266`, `04c:21-33` (`CouncilRoundSchema`).
- **Failure Chain:** `Zod v4` `z.toJSONSchema()` emits `"$schema": "https://json-schema.org/draft/2020-12/schema"`, `"$id"`, `"const"`, `"default"`, `"type": ["integer", "null"]` (`02c:228`), `"format"`, `"pattern"`, `"minLength"`, `"minimum"`, and `"additionalProperties": false` while omitting `.optional()` keys from `"required"` (`02b:166-174`). Gemini OpenAPI 3.0 `functionDeclarations` rejects `$schema`, `$id`, `default`, `additionalProperties`, `$ref`, `$defs`, `propertyNames`, `const`, and `["T", "null"]` type arrays with `400 INVALID_ARGUMENT`, whereas stripping `additionalProperties: false`, keeping unsupported string/numeric constraints, or leaving optional properties outside `required` breaks OpenAI `strict: true`. Furthermore, `LlmCompletionResult.tool_calls` (`02a:199`) lacks `call_id?` (breaking Anthropic/OpenAI tool-result pairing), while Gemini `/v1beta/openai/` emits `tool_call_id: ""` and fails turn `N+1` with `BadRequestError` if `thoughtSignature` metadata is dropped.
- **Blast Radius:** Deterministic `400` failures across multi-provider tool/Council loops, exhausting `MAX_LLM_TURNS_PER_TASK = 4` into `QUARANTINED_MANUAL`.
- **Deterministic Mitigation:** Standardize `LlmCompletionResult` additive seams on `tool_calls[].call_id?` (synthesizing non-empty deterministic IDs when upstream omits or returns `""`) and `tool_calls[].provider_meta?` (plus optional top-level `provider_meta?` for response-level opaque tokens); implement per-provider non-mutating `z.toJSONSchema()` compilation inside Slice `04` (Gemini strips `$id`/`default`/`$schema`/`additionalProperties`, converts `const: X` -> `enum: [X]`, and converts `type: [T, "null"]` -> `{ type: T, nullable: true }`; OpenAI `strict: true` strips `format`, `pattern`, `minLength`, `maxLength`, `minimum`, `maximum`, and `default` while keeping local Zod `.safeParse()` as the authoritative validator).

#### [HIGH] R5-7 -- `<think>` Collision, Fence-Wrapped JSON & Weak-Model Hallucination Loops
- **Target:** `04c:146` (`CouncilRoundSchema.safeParse`), `LlmCompletionResult.parsed_json` (`02a:198`), `MAX_LLM_TURNS_PER_TASK = 4`.
- **Failure Chain:** DeepSeek R1 / reasoning models emit `<think>...</think>` preambles (often containing draft JSON) and small/`:free` models wrap JSON in ```` ```json ```` fences or hallucinate tool arguments. Naive `JSON.parse()` fails, naive `{...}` regex extracts scratchpad JSON from `<think>`, and repeated parse errors exhaust `MAX_LLM_TURNS_PER_TASK = 4` (`04c:105`) into `QUARANTINED_MANUAL` -- or weak `:free` models approve unsafe `CouncilRound` plans.
- **Blast Radius:** Spurious `QUARANTINED_MANUAL` lockouts and weakened Conflict Council / Auditor oversight.
- **Deterministic Mitigation:** Strip closed `<think>...</think>` and `reasoning_content` strictly before fence-stripping and `JSON.parse()` + `.safeParse()`, and ban `:free` / sub-frontier models from Conflict Council, Exception Auditor, and mutating tool turns.

### Surface 6 -- Mid-Turn Fallback Side-Effect Hazards & Runaway Token/Quota Loops

#### [CRITICAL] R5-8 -- Mid-Stream Side-Effect Split, `reconcileBudgetTokens` Error-Billing Bug & RTK Taint Stripping
- **Target:** `LlmTransportPort.completeTurn` (`02a:206`), `reconcileBudgetTokens` (`04a:429-454`), `wrapUntrustedExternalContent` (`04d:83-91`), `verify_release` (`04d:173`).
- **Failure Chain:**
  1. Mid-stream failover after partial `tool_use` deltas or mid-loop after a side-effecting tool commits produces split-brain context or duplicate external mutations.
  2. **Empirical `v1.0.0` bug in [`04a-boot-recovery-outbox-breakers.md`](../../../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md) line `437`:** `reconcileBudgetTokens` executes `const finalCharge = actualTokens === null ? reservedTokens : Math.max(0, actualTokens);`. When a provider returns `429`/`529`/`402`/timeout (`actualTokens === null`), `narin` permanently charges full worst-case `reservedTokens` to `budget_buckets.actual_tokens` -- exhausting an entire hour's `heavy` or `global` budget after a few failed attempts with `0` completed work.
  3. Lossy RTK-style text truncation applied indiscriminately can slice closing `</untrusted_external_content>` tags (enabling prompt-injection delimiter breakout) or corrupt `verify_release` 3-line evidence records.
- **Blast Radius:** Hourly budget exhaustion on transient upstream errors, duplicate tool side effects, and broken taint delimiters.
- **Deterministic Mitigation:** Restrict fallback strictly to **pre-first-byte / pre-`outbox_effects`** failures; fix `04a:437` to charge `0` on `outcome: "aborted_pre_response"`; ban lossy compression on raw evidence, Auditor turns, and `<untrusted_external_content>` delimiters.

#### [CRITICAL] R5-9 -- Shared-Quota Rotation Trips `LoopBreaker` (`QUARANTINED_MANUAL`) & `402` Infinite Cooldowns
- **Target:** `recordQuotaExhaustion` (`04c:251-323`), `checkAndRecordLoopBreaker` (`04a:318-383`), multi-key Gemini / OpenRouter `:free` / Anthropic pools.
- **Failure Chain:**
  1. `recordQuotaExhaustion` (`04c:279-282`) places *every* error into `COOLDOWN` (`5m -> 15m -> 1h -> 4h`), never `DISABLED`. OpenAI `429 insufficient_quota`, OpenRouter `402`, Anthropic `enforced_spend_limit_reached`, `401` revoked keys, and Mistral `0`-limit free models spin indefinitely.
  2. Gemini enforces quotas **per GCP Project**, and OpenRouter `:free` enforces limits **per account across all keys**. Rotating 5 sibling keys in one exhausted shared pool or experiencing `5+` `SLEEPING_QUOTA -> QUEUED` wakeups inside `15` minutes invokes `checkAndRecordLoopBreaker` (`04a:328-375`): even if `task:${taskId}` is exempted, `fp:${sourceChannel}:${dedupFingerprint}:${projectId}` (`limit: 5` in `900_000 ms`, `04a:330,367`) **still** trips `QUARANTINED_MANUAL` (`LOOP_BREAKER_FINGERPRINT`) and bursts `global:daemon` (`20/min`).
- **Blast Radius:** Complete pipeline freeze on shared-quota saturation, repeated `SLEEPING_QUOTA` wakeups, or single-key billing depletion.
- **Deterministic Mitigation:** Transition `BILLING_EXHAUSTED` / `AUTH_INVALID` to **`DISABLED`** + operator alert; key cooldowns by `quota_group_id` in `quota_windows` (not `account_id` alone); internal `QUOTA_ROTATE_NEXT_ACCOUNT` (`04c:313`) and `QUOTA_SINGLE_SLOT_WAKEUP` (`04c:345`) re-dispatches MUST **bypass `checkAndRecordLoopBreaker` (`04a:328-375`) across all three scopes (`task`, `fingerprint`, `global`)**, bounded instead by `MAX_LLM_TURNS_PER_TASK`, `quota_group_id` cooldowns, and `min_wake_interval_ms`, reserving `LoopBreaker` strictly for external ingress/recovery wakes.

### Surface 7 -- Credential Blast Radius, SSRF & SQLite Contention

#### [CRITICAL] R5-10 -- `LocalChildRunner` `process.env` Credential Leak & `daemon_meta` Config Snapshot Exposure
- **Target:** `02/child-runner.ts`, `NarinConfigSchema` ([`03b-runtime-config-schema.md`](../../../blueprints/v1.0.0/03b-runtime-config-schema.md)), `daemon_meta` (`01:312`), `logger.ts`.
- **Failure Chain:** Multi-provider `.env` secrets (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`) leak if `LocalChildRunner` inherits `process.env` when running `local_script` (`verify_release` / repo tests), or if `NarinConfigSchema` permits raw literals in `narin.yaml` that get persisted into `daemon_meta` (`01:312`) fallback snapshots.
- **Blast Radius:** Multi-provider API key theft and financial drain via untrusted repo test scripts or SQLite snapshot reads.
- **Deterministic Mitigation:** Enforce a strict minimal env allowlist (`PATH`, `LANG`, `HOME=/nonexistent`, non-secret test vars) in `LocalChildRunner` `spawn()`; enforce `NarinConfigSchema.superRefine` rejection of literal key patterns (`sk-`, `sk-ant-`, `sk-or-`, `AIza`, `gsk_`) so only `*EnvVar` names are valid; expand `logger.ts` redaction rules.

#### [CRITICAL] R5-11 -- Slice `04` Custom `baseUrl` SSRF, Per-Chunk SQLite `fsync` Stall & Cross-Provider `SLEEPING_QUOTA` Loop
- **Target:** `04/llm-client.ts`, `01/db.ts` (`synchronous=FULL`), `wakeSingleSleepingTask` (`04c:325-358`), `AD-12` SSRF guard.
- **Failure Chain:**
  1. `AD-12` SSRF checks currently sit in Slice `07` (`packs.web`), above Slice `04`. A custom `baseUrl` in Slice `04` (or an HTTP `302` redirect) can reach `169.254.169.254` or `narin`'s own `127.0.0.1:8443` listener.
  2. Updating SQLite quota rows on every SSE stream chunk under `synchronous=FULL` incurs the empirically measured **`102.7x` write-amplification penalty**, stalling `/bridge/ws` `5,000 ms` `DELIVERED` leases (`02c:20`).
  3. `wakeSingleSleepingTask` (`04c:328`) checks *any* `READY` row in `accounts` without filtering by `provider` and queries `tasks WHERE status = 'SLEEPING_QUOTA'` without a task-side sleep scope (`01-database-schema.md:99-130`), while resetting a single global `daemon_meta` key `'quota_sleep_alert_active'` (`04c:347-350`). Under mixed Slice `04` (`api_key`) + Slice `05` (`cli_profile`) exhaustion, a `READY` `api_key` wakes a higher-priority `cli_profile` task, causing priority ping-pong starvation and premature alert clearing, while unpaced `00:00 UTC` wakeups collide with `20 RPM` caps.
- **Blast Radius:** Cloud/loopback SSRF, `/bridge/ws` lease timeouts, and `SLEEPING_QUOTA` spin/starvation loops.
- **Deterministic Mitigation:** Extract `safeExternalFetch` (`AD-12` CIDR deny, IPv4-mapped IPv6 `::ffff:127.0.0.1` normalization, `0.0.0.0/8` & `::` rejection, `redirect: "manual"` / `maxRedirects: 0`, blocking any loopback IP hitting `cfg.http.port` including `0.0.0.0` wildcard, and IP pinning via `node:http`/`node:https` `request({ lookup })` since Node 24 global `fetch()` lacks custom `lookup`) into `src/shared/ssrf.ts`; commit quota/budget strictly once pre-turn and once post-turn; in `v1.0.0` scope `selectReadyAccount` (`04c:229`, parenthesized `WHERE provider = ? AND (status = 'READY' OR (status = 'COOLDOWN' AND cooldown_until <= ?))`) & `wakeSingleSleepingTask` by `provider = 'antigravity'`; in `RFC-0001` add `tasks.sleep_scope_key` (indexed on `(status, sleep_scope_key, priority, created_at)`) and scope `daemon_meta` alerts as `'quota_sleep_alert_active:' || sleepScopeKey` with rate-paced wakeups.

### Surface 8 -- Frozen `v1.0.0` Blueprint Drift Risk

#### [HIGH] R5-12 -- DAG Inversion (`04 -> 05`) vs. Premature Wire-Contract Lock-In (`02a`, `02c`)
- **Target:** `CONVENTIONS.md:139-143`, `docs/blueprints/v1.0.0/{01,02a,02c,03b,04c}.md`.
- **Failure Chain:** Importing `05/quota-pool.ts` from `04` breaks the acyclic downward DAG (`shared <- 01..07`); pulling full multi-provider routing into `v1.0.0` delays implementation; conversely, freezing `02c` `additionalProperties: false` (`protocol_version: 1`) without optional harness/error fields and `02a` `LlmCompletionResult` without `call_id` forces breaking `v1.1` migrations.
- **Blast Radius:** Either destabilized `v1.0.0` delivery or breaking wire/interface rewrites in `v1.1+`.
- **Deterministic Mitigation:** Keep `01-database-schema.md` (`14` tables, `PRAGMA user_version = 1`) untouched in `v1.0.0`; defer multi-provider routing, `QuotaLedgerPort` (`user_version = 2`), and multi-CLI adapters to `RFC-0001`; authorize only strictly backward-compatible optional seams (`02a`, `02c`, `03b`, `04a:437`, `04c`, `04d`) via [`ADR-0028`](../../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md).

---

## 4. Non-Negotiable Architectural Vetoes (`VETO-1`-`VETO-5`)

1. **VETO-1 (Zero VPS Router Sidecars & Vendor SDKs):** Reject `9router`, `LiteLLM`, `OneAPI`, `CLIProxyAPI`, and bundled `@anthropic-ai/sdk` / `openai` / `@google/genai` on the VPS. All VPS LLM transport executes in-process over Node 24 native `fetch`.
2. **VETO-2 (Zero VPS Consumer OAuth Custody):** Never scrape, store, refresh, or proxy consumer subscription OAuth tokens on the VPS or in `state.db`. Subscription CLIs stay isolated on the Workstation behind `WorkstationExecutorAdapter` (`/bridge/ws`), scrubbed of auth traces before `JOB_RESULT` emission, and never masquerade as `LlmTransportPort` turns.
3. **VETO-3 (Fail-Closed ZDR & `:free` Quarantine):** Turns with `tainted_context === true` or private repo/`/memory` context MUST NOT route or fall back to `:free` or non-ZDR endpoints; OpenRouter requests in those modes must enforce `zdr: true`, `data_collection: "deny"`, `allow_fallbacks: false`, and zero server-side `plugins[]`.
4. **VETO-4 (Pre-Side-Effect Fallback Only & Typed Quota State Machine):** Never fail over mid-stream after partial `tool_use` or tool execution. Separate `BILLING_EXHAUSTED`/`AUTH_INVALID` (`DISABLED`) from transient `RATE_LIMITED` (`COOLDOWN` keyed by `quota_group_id`), fix `04a:437` zero-usage error billing, and ensure `QUOTA_ROTATE_NEXT_ACCOUNT` / `QUOTA_SINGLE_SLOT_WAKEUP` re-dispatches bypass `checkAndRecordLoopBreaker` (`04a:328-375`) across all three scopes (`task`, `fingerprint`, `global`), bounded instead by `MAX_LLM_TURNS_PER_TASK`, `quota_group_id` cooldowns, and `min_wake_interval_ms`.
5. **VETO-5 (Shared SSRF & Env Scrubbing):** Extract `safeExternalFetch` (`AD-12`, `maxRedirects: 0`) to `src/shared/ssrf.ts` for all Slice `04` LLM endpoints, and scrub all provider API keys from `LocalChildRunner` `spawn()` environments and `narin.yaml` literal checks.

---

## 5. Verification Method & Invalidation Conditions

1. **Git & Freeze Cleanliness:** Run `git status` to confirm `src/`, `package.json`, `.agents/skills/`, `docs/research/rounds/r1-r2/`, and `docs/blueprints/v1.0.0/` remain unmodified during Sub-Phase 1.
2. **Contract Line-Range Audit:** Inspect `04a-boot-recovery-outbox-breakers.md:318-454`, `04c-router-council-and-quota.md:215-358`, `02a-shared-ports.md:186-207`, `02b:164-223`, `02c:31-67,177-266`, `04d:12-130`, and `01-database-schema.md:12-19,80-96,312`.
3. **Empirical Probe Reproduction:** Re-run `node --max-old-space-size=128 --optimize-for-size` against `v8.getHeapStatistics().heap_size_limit` (`131.00 MB`) and `node:sqlite` `WAL` + `synchronous=FULL` `100`-commit vs. `1`-commit timing in an isolated temp directory (cleaning up afterward).
4. **Invalidation Conditions:** Any future `v1.0.0` readiness amendment fixing `04a:437`, `04c:228/279/328`, `02a:187-207`, or `02c:31-67`, or upstream ToS changes permitting third-party consumer OAuth proxying, requires re-evaluating the affected findings.
