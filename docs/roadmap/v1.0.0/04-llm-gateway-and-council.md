# Slice 04 — LLM Gateway, Hybrid Router & Conflict-Only Council (`04-llm-gateway-and-council`)

> **Provenance:** Sub-Phase 3 vertical-slice roadmap for `04-llm-gateway-and-council`. Upstream: [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md), [`./02-guardrails-and-recovery.md`](./02-guardrails-and-recovery.md), [`./03-governance-and-memory.md`](./03-governance-and-memory.md). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../AGENTS.md`](../../../AGENTS.md), [`../../../LICENSE`](../../../LICENSE), [`../../research/rounds/r1-r2/RESEARCH_NOTES.md`](../../research/rounds/r1-r2/RESEARCH_NOTES.md), [`../../research/rounds/r1-r2/r1-red-team-report.md`](../../research/rounds/r1-r2/r1-red-team-report.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-5`).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.2 DAG & `WorkerBridgePort` Isolation, §2.1 Task Lifecycle, §2.3 Hybrid Router / `escalate_turn` / Council / Auditor, §3.5 Evidence Gate, §4.1 Budget & Loop Breakers).
   - [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1–§3, §2.2 `z.toJSONSchema()` & `.safeParse()`, §7.3 Slice `04` Adversarial Suites).
   - M4 Blueprints (Slice 04 Matrix): [`01-database-schema.md`](../../blueprints/v1.0.0/01-database-schema.md), [`02a-shared-ports.md`](../../blueprints/v1.0.0/02a-shared-ports.md), [`04c-router-council-and-quota.md`](../../blueprints/v1.0.0/04c-router-council-and-quota.md#1-hybrid-router-escalate_turn-conflict-council--exception-auditor), [`04d-taint-and-prod-deploy.md`](../../blueprints/v1.0.0/04d-taint-and-prod-deploy.md#1-toolpackport-lazy-gating--tainted_context-runtime-guard-ad-10-ad-13).
2. **Upstream Code Dependencies:**
   - `src/shared/index.ts` (`Clock`, `Logger`, `NarinError`, `TaskStatus`, `WorkerBridgePort`, `PrecedentGovernancePort`, `LlmTransportPort`, `ChannelAdapterRegistry`, `ToolPackPort`, `ExecutionSlotLockPort`).
   - `src/slices/01-runtime-and-storage/index.ts` (`DbSession`, `EvidenceStore.verifyEvidenceHeader`, `ProjectRepo`, `TaskRepo`, `ExecutionRepo`, `DaemonMetaRepo`).
   - `src/slices/02-guardrails-and-recovery/index.ts` (`LoopBreaker`, `BudgetBreaker`, `OutboxDispatcher`, `LocalChildRunner`).
   - `src/slices/03-governance-and-memory/index.ts` (`ConfigSyncService`, `PrecedentGovernancePort`, `MemorySearch`, `MemoryStore`).
3. **Runtime, DAG & Safety Invariants:**
   - Executed under `node --max-old-space-size=128 --optimize-for-size` (`NODE_OPTIONS` excludes `--optimize-for-size`).
   - **Zero `04 -> 05`..`07` Imports:** Slice `04` dispatches remote Antigravity jobs exclusively through the injected `WorkerBridgePort` interface (`src/shared/ports.ts`, late-bound in `src/app/daemon.ts`) and registers optional packs strictly via `ToolPackPort`.
   - All external LLM and tool payloads validated with `Zod v4` (`import { z } from "zod/v4"`) `.safeParse()` and `z.toJSONSchema()`; `JSON.parse(...) as T` casts are prohibited.
   - `DbSession.withWriteTx` / `withReadTx` callbacks remain 100% synchronous (`BEGIN IMMEDIATE`, zero `await` inside transactions).

---

## Deliverables

1. **Owned SQLite Table (via Slice `01` `DbSession` & Repositories):**
   - Operational owner of `council_debates` (plus transactional reads/updates across `projects`, `tasks`, `executions`, `agents_registry`, `budget_buckets`, `outbox_effects`, `proposed_precedents`, `memory_files`, and `memory_fts` through Slices `01`–`03` ports).

2. **Slice `04` Modules (`src/slices/04-llm-gateway-and-council/` — 8 modules + co-located tests):**
   - `llm-client.ts` (+ `llm-client.test.ts`): Abort-safe external LLM HTTP client wrapping `LlmTransportPort`:
     - Calls `BudgetBreaker.reserveTokens()` inside `BEGIN IMMEDIATE` prior to HTTP dispatch (`reserved = estimated_prompt_tokens + max_tokens`).
     - Reconciles `reserved` against actual `input_tokens + output_tokens` on completion, passing `outcome: "aborted_pre_response"` (`0` charge) on pre-response transport failures (`ADR-0028` / `04a` §3) while retaining `reserved` on completed streams lacking usage metadata; propagates synthesized `call_id?` and `provider_meta?` (`02a`).
     - Validates structured LLM responses via `Zod v4` `.safeParse()`; parse failure consumes turn budget and returns typed error without coercing `any`.
   - `tool-registry.ts` (+ `tool-registry.test.ts`): Capability-aware tool compiler generating JSON Schemas via `z.toJSONSchema()` with `.describe()` and `.meta()` and registering injected `ToolPackPort` descriptors:
     - Enforces the **`fast` Capability Lock** for `fast` turns: compiles strictly `FAST_LIAISON_ALLOWED_TOOLS` (`search_memory`, `get_status`, `propose_dispatch`, `escalate_turn`), excludes all state-mutating, `ToolPackPort`, and Antigravity dispatch tools from tool schemas, and rejects hallucinated restricted tool calls at runtime.
     - Enforces `tainted_context` filtering (`04d` §1): blocks all `mutating && !allowedWhenTainted` tools while `tainted_context = 1` (approved outbox effects dispatch deterministically without LLM re-entry; `verify_release` never clears taint).
   - `hybrid-router.ts` (+ `hybrid-router.test.ts`): Stage 0 deterministic router (0 LLM tokens):
     - Intercepts structured operator commands (`/status`, `/run`, `/approve`, `/resume`, `/cancel`, `/quota`, `/about`, lowercased stripping `@bot`; `/resume` resets bounded `llm_turn_count`, `escalation_count`, `recovery_attempts`, `quota_retry_count`, and task `loop_breaker_windows`).
     - Enforces **Project Gatekeeper** (`projects` lookup; unrecognized `project_id` not flagged as new onboarding halts dispatch and requests human confirmation with `0` LLM calls).
     - Verifies `agents_registry.status === 'active'` (exempting `audit_recovery`), runs pre-insert `LoopBreaker` fingerprint/global check (`taskId: null`), inserts `tasks` (`QUEUED`, counters `0`), then records the `task`-scoped `LoopBreaker` window.
   - `turn-runner.ts` (+ `turn-runner.test.ts`): Single-turn execution coordinator:
     - Checks `tasks.llm_turn_count < maxLlmTurnsPerTask` (default `8`) and `agents_registry.status === 'active'` (breach or `disabled` mid-run transitions `-> QUARANTINED_MANUAL`).
     - Acquires task execution slot, creates `executions` (`RUNNING`, `idempotency_key = "${exec_id}:${step}"`), wraps external inputs (including `ops_logs` and tainted `/memory/` hits) in escaped `<untrusted_external_content>` while latching monotonic `tasks.tainted_context = 1`, forwards `tainted_context` and `privacy_tier` into `LlmCompletionRequest` (`04d`), invokes `LlmClient` + `ToolRegistry`, dispatches remote Antigravity work via `WorkerBridgePort` + `OutboxDispatcher`, and runs the **Evidence Gate** (`EvidenceStore.verifyEvidenceHeader()`) + pre-`COMPLETED` `10%` Auditor hook before allowing `RUNNING -> COMPLETED`.
   - `escalation.ts` (+ `escalation.test.ts`): `escalate_turn(reason, target_tier="heavy")` handler enforcing dual independent locks:
     - In-memory per-turn lock (`already_escalated = true`), and
     - Persistent SQLite lock on `tasks` (`escalation_count` with `max_escalations = 1`, `llm_turn_count` with `maxLlmTurnsPerTask` default `8`; reaching the cap without terminal state transitions `-> QUARANTINED_MANUAL`).
   - `council-debate.ts` (+ `council-debate.test.ts`): Conflict-only 2-round JSON-diff arbiter (`council_debates`):
     - Activates **solely** when `conflict_detected = true` (latched by `TurnRunner`/`AuditorService` on rule, precedent, or evidence mismatch), caps strictly at `2` rounds (`round = 1 | 2`, forbidding `PENDING` on round `2`), and uses a dedicated conflict budget rather than starving `llm_turn_count`.
     - Enforces `CouncilClaimSchema` / `CouncilRoundSchema` (`claim_id`, `target_path`, `action`, `principle_ref`, `risk_level`, `evidence_paths`) with zero free-form prose padding, optionally staging precedent proposals via `PrecedentGovernancePort`.
   - `auditor.ts` (+ `auditor.test.ts`): Exception-Only `AuditorService` triggered exclusively on:
     1. Deterministic probe failure / anomaly,
     2. Boot `audit_recovery` (`CRASHED_UNKNOWN` with `recovery_attempts <= 1`),
     3. Explicit `conflict_detected = true`, or
     4. **10% silent-success sampling** pre-`COMPLETED` (`crypto.randomInt(10) === 0`, guarding `WHERE status = 'RUNNING'`).
     - Enforces scoped verdicts: `VETO_BLOCKING` (`executions.status = 'VETOED'`, freezing strictly the affected `task_id` in `VETO_BLOCKING`) vs `WARN_DEGRADED` (non-blocking drift severity logged on execution/memory without altering task state).
   - `index.ts`: Public Slice `04` barrel exporting `HybridRouter`, `TurnRunner`, `CouncilArbiter`, `AuditorService`, `ToolRegistry`, `LlmClient`, and `Zod v4` schemas (`LlmTurnResultSchema`, `EscalateTurnInputSchema`, `CouncilClaimSchema`, `CouncilRoundSchema`, `AuditorVerdictSchema`).

3. **Ordered Implementation Sub-Steps:**
   1. Define `Zod v4` tool, turn, council, and auditor schemas (`tool-registry.ts`, `council-debate.ts`, `auditor.ts`).
   2. Implement `llm-client.ts` with pre-call `BudgetBreaker` reservation and abort reconciliation.
   3. Implement `hybrid-router.ts` (0-token command routing, Project Gatekeeper, agent active check, LoopBreaker).
   4. Implement `escalation.ts` and `turn-runner.ts` (`WorkerBridgePort` offload, turn limits, Evidence Gate).
   5. Implement `council-debate.ts`, `auditor.ts`, `index.ts`, and verify zero upward `04 -> 05`/`06`/`07` imports.

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/04-llm-gateway-and-council/*.test.ts`
2. **Deterministic & Adversarial Test Assertions (`CONVENTIONS.md` §7.3):**
   - **Taint & `fast` Capability Lock:** Assert `ToolPackPort` and mutating tools are absent from `z.toJSONSchema()` output on `fast` turns (`escalate_turn` allowed) AND rejected at runtime if hallucinated; assert `tainted_context = 1` persists across turns, wraps external text safely, and blocks mutating tools even after `verify_release`.
   - **Project Gatekeeper:** Unrecognized `project_id` halts dispatch with `0` LLM calls and emits a human confirmation request; inactive (`PAUSED`/`ARCHIVED`) projects are blocked.
   - **Escalation & Turn Caps:** Second `escalate_turn` inside one turn fails on `already_escalated`; cross-turn second escalation fails on `tasks.escalation_count = 1`; reaching `maxLlmTurnsPerTask` (`default 8`) without terminal status transitions task `-> QUARANTINED_MANUAL`.
   - **Budget Abort Retention:** `outcome: "aborted_pre_response"` with `actualTokens === null` releases `reserved` (`0` charge); `"completed"` stream missing usage metadata retains full `reserved` token charge.
   - **Evidence Gate:** Missing file, `0`-byte file, `PENDING` header, or path outside `/var/lib/narin/evidence/` blocks `RUNNING -> COMPLETED`.
   - **Council & Scoped Auditor Verdicts:** Debate aborts/finalizes at round `2` (`conflict_detected = true` only) and rejects unstructured prose; `VETO_BLOCKING` freezes only the offending `task_id` while sibling `QUEUED` tasks proceed; `WARN_DEGRADED` never transitions a task to `VETO_BLOCKING`; `10%` sampler delegates deterministically to injected `crypto.randomInt(10)` RNG.
