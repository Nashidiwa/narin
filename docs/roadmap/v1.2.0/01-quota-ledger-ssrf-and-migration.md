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
   - Sub-Phase 4 `docs/blueprints/v1.2.0/` (or `v1.1.0/` `user_version = 2`) contracts must be written before implementation begins.

---

## Deliverables

1. **Shared Kernel (`src/shared/`):**
   - `src/shared/ssrf.ts` (+ `ssrf.test.ts`): Shared `ADR-0017` / `ADR-0026` egress validator & IP-pinned requester (`node:dns` `lookup({ all: true })`, IPv4-mapped IPv6 `::ffff:127.0.0.1` normalization, `0.0.0.0/8` & `::` rejection, `node:http`/`node:https` `request({ lookup })` pinning, `maxRedirects: 0` option for LLM endpoints vs. `<= 3` re-validated hops for `web_fetch`, config-only `loopback_allowlisted` / `private_lan_allowlisted` opt-in while hard-blocking `169.254.169.254/32`, `fe80::/10`, and `cfg.http.port` loopback hits).
   - `src/shared/ports.ts`: Add `QuotaLedgerPort` (`selectReadyRouteAccount`, `recordQuotaOutcome`, `wakeNextSleepingTask`), `RouteAccountCandidate`, `QuotaWindowSnapshot`, and `TypedLlmError` union (`7` classes).
   - `src/shared/config.ts`: Extend `NarinConfigSchema.llm` (`endpoints`, `privacyPolicy.allowFreeTier: false` default per `FORK-10`, `directKeysFirst` per `FORK-11`, `egressPolicy`), `superRefine` rejection of literal key prefixes (`sk-`, `sk-ant-`, `sk-or-`, `AIza`, `gsk_`), and extend `src/shared/logger.ts` redaction patterns.
2. **Slice `01` Additive `PRAGMA user_version = 2` Migration & Repositories (`01-runtime-and-storage/`):**
   - `migrations.ts`: Idempotent forward-only migration `user_version = 1 -> 2` inside `withWriteTx()`:
     - `accounts`: add `account_kind TEXT NOT NULL DEFAULT 'cli_profile'`, `quota_group_id TEXT`, `secret_ref TEXT`, `tier_scope TEXT`; backfill `account_kind = 'cli_profile'` and `quota_group_id = account_id`.
     - `quota_windows`: create `STRICT` table keyed by `PRIMARY KEY (scope_key, window_kind)` (`rpm`, `tpm`, `itpm`, `otpm`, `rpd_utc`, `rpd_pt`, `credits_microusd`) storing `limit_value`, `remaining_value`, `reset_at_ms`, `updated_at`.
     - `tasks` & `daemon_meta`: add nullable `tasks.sleep_scope_key TEXT` with `idx_tasks_sleep_scope ON tasks(status, sleep_scope_key, priority, created_at)` and scope coalesced alert keys as `'quota_sleep_alert_active:' || sleepScopeKey`.
     - `executions` & `outbox_effects`: widen `execution_kind` (`'remote_workstation'`), `effect_kind` (`'workstation_dispatch'`), and add `cost_microusd INTEGER` / `provider_id TEXT` / `model_id TEXT` telemetry columns cleanly.
   - `repositories.ts`: Implement `QuotaLedgerRepo` backing `QuotaLedgerPort` with strict single pre/post-turn `BEGIN IMMEDIATE` commit discipline (`0` per-SSE-chunk writes).
3. **Slice `02` `LocalChildRunner` Env Hardening (`02-guardrails-and-recovery/`):**
   - `child-runner.ts`: Restrict child `spawn(..., { shell: false })` `env` to an explicit minimal allowlist (`PATH`, `LANG`, `HOME=/nonexistent`), stripping all `*API_KEY*`, `*TOKEN*`, `*SECRET*`, and `*PAT*` variables; refactor `07/web-pack.ts` to consume `src/shared/ssrf.ts`.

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
