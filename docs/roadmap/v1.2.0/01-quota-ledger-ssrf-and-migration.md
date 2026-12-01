# `v1.2.0` Slice 01 — Shared SSRF, `QuotaLedgerPort`, `user_version = 2` & Child Env (`01-quota-ledger-ssrf-and-migration`)

> **Provenance:** Sub-Phase 3 deferred `v1.2.0` vertical-slice roadmap for [`RFC-0001`](../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) foundation modules. Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md`](../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md`](../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), and [`../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md) (§1.1–§1.3, §2.4, §4.2, §4.4) and [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md) (§1–§4, §3.2 DAG isolation).
   - [`RFC-0001`](../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md), [`ADR-0026`](../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`ADR-0027`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`ADR-0029`](../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), [`ADR-0030`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md).
2. **Upstream Code Dependencies (`v1.0.0` & `v1.1.0`):**
   - `v1.0.0` Slices [`01`](../v1.0.0/01-runtime-and-storage.md) through [`07`](../v1.0.0/07-optional-packs-setup-ui.md) and `v1.1.0` Slices [`01`](../v1.1.0/01-workstation-playwright-e2e.md)–[`02`](../v1.1.0/02-interactive-web-liaison.md) passing.
3. **Runtime, DAG & Security Invariants:**
   - Executed under `node --max-old-space-size=128 --optimize-for-size` (`0` new npm runtime dependencies).
   - `src/shared/` imports strictly `node:*` and `zod/v4`. `state.db` stores zero raw API keys or OAuth tokens (`secret_ref`/`profile_ref` only).
   - Sub-Phase 4 `docs/blueprints/v1.2.0/` contract-intent specs must be upgraded to full contracts only when `v1.2.0` opens for implementation.

---

## Deliverables

1. **Shared Kernel (`src/shared/`):**
   - `src/shared/ssrf.ts` (+ `ssrf.test.ts`): Extend `v1.0.0` Slice `01` `SafeEgressClient` with Slice `04` LLM endpoint `egressPolicy` enforcement (`maxRedirects: 0`, config-only `loopback_allowlisted` / `private_lan_allowlisted` opt-in while hard-blocking `169.254.0.0/16`, `fe80::/10`, `0.0.0.0/8`, `::/128`, NAT64/special CIDRs, and `cfg.http.port` loopback hits).
   - `src/shared/ports.ts`: Add `QuotaLedgerPort` (`selectReadyRouteAccounts`, `recordQuotaOutcome`, `wakeNextSleepingTask`), `RouteAccountCandidate`, and `QuotaWindowUpdate` (reusing `v1.0.0` `LlmTransportError` union).
   - `src/shared/config.ts`: Unify `NarinConfigSchema.llm.endpoints` (`egressPolicy`, `supportsZdr: false` default, `priority`, `tierScope`, `quotaGroupId`, `privacyPolicy.allowFreeTier: false` per `FORK-10`, `directKeysFirst` per `FORK-11`), and extend `src/shared/logger.ts` redaction patterns.
2. **Slice `01` Additive `PRAGMA user_version = 2` Migration & Repositories (`01-runtime-and-storage/`):**
   - `migrations.ts`: Idempotent forward-only migration `user_version = 1 -> 2` (`PRAGMA foreign_keys = OFF` outside `BEGIN IMMEDIATE`, `PRAGMA foreign_key_check` pre-commit):
     - `accounts`: add `account_kind TEXT NOT NULL DEFAULT 'cli_profile'`, `quota_group_id TEXT`, `secret_ref TEXT`, `tier_scope TEXT`; backfill unconditionally to `account_kind = 'cli_profile'` and `quota_group_id = COALESCE(quota_group_id, account_id)`.
     - `quota_windows`: create `STRICT` table keyed by `PRIMARY KEY (scope_key, window_kind)` (`rpm`, `tpm`, `itpm`, `otpm`, `rpd_utc`, `rpd_pt`, `credits_microusd`) storing `limit_value`, `remaining_value`, `reset_at_ms`, `updated_at`.
     - `tasks` & `daemon_meta`: add nullable `tasks.sleep_scope_key TEXT` with `idx_tasks_sleep_scope ON tasks(status, sleep_scope_key, priority, created_at)` and scope coalesced alert keys as `'quota_sleep_alert_active:' || sleepScopeKey`.
     - `executions` & `outbox_effects`: widen `execution_kind` (`'remote_workstation'`), `effect_kind` (`'workstation_dispatch'`), and add `cost_microusd INTEGER` / `provider_id TEXT` / `model_id TEXT` telemetry columns cleanly (updating Slice `02` boot/outbox queries).
   - `repositories.ts`: Implement `QuotaLedgerRepo` backing `QuotaLedgerPort` with strict single pre/post-turn `BEGIN IMMEDIATE` commit discipline (`0` per-SSE-chunk writes).

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/shared/*.test.ts src/slices/01-runtime-and-storage/*.test.ts src/slices/02-guardrails-and-recovery/*.test.ts`
2. **Deterministic & Adversarial Test Assertions:**
   - **SSRF & IP Pinning:** Reject `169.254.169.254`, `::ffff:127.0.0.1`, `0.0.0.0/8`, `::`, `302` redirects (`maxRedirects: 0`), and loopback hits against `cfg.http.port` (even on `0.0.0.0` listener), while permitting an explicitly allowlisted local Ollama loopback port.
   - **`user_version = 2` Migration & Backfill:** Migrate a populated `v1.0.0` `state.db` twice idempotently; verify `PRAGMA user_version = 2`, `accounts` backfill (`cli_profile`, `quota_group_id = account_id`), zero triggers, and zero raw secrets in SQLite.
   - **Env & Config Secret Guards:** `NarinConfigSchema.safeParse` rejects `sk-ant-...` / `sk-or-...` literals; `LocalChildRunner` child env inspection confirms `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY` / `GITHUB_BOT_PAT` are absent.
