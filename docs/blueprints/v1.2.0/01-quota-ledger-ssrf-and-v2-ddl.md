# Blueprint v1.2.0 / 01 — `user_version = 2` DDL, `QuotaLedgerPort`, `ssrf.ts` Extensions & Config

> **Status:** `DRAFT / NON-BINDING (Contract-Intent Only — Deferred until v1.0.0 + v1.1.0 ship; detailed implementation code begins only when v1.2.0 opens)`
> **Provenance:** Draft contract intent for `v1.2.0` Slice [`01`](../../roadmap/v1.2.0/01-quota-ledger-ssrf-and-migration.md) (`RFC-0001`). Governed by [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md`](../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md`](../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), and [`../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md). Preserves [`../v1.0.0/01-database-schema.md`](../v1.0.0/01-database-schema.md) intact.

---

## 1. Additive SQLite Migration Contract (`PRAGMA user_version = 1 -> 2`)

- **Version Gate & Integrity:** Executed in `01/migrations.ts` when `user_version === 1` (coordinated against [`../v1.1.0/README.md`](../v1.1.0/README.md) if `v1.1.0` ever introduces DDL). Any 12-step table rebuild (such as widening `executions.execution_kind` to `'remote_workstation'` and `outbox_effects.effect_kind` to `'workstation_dispatch'`) MUST execute `PRAGMA foreign_keys = OFF` **outside** `BEGIN IMMEDIATE`, run the rebuild + `PRAGMA foreign_key_check` inside `BEGIN IMMEDIATE`, verify `0` FK violations pre-commit, and re-enable `PRAGMA foreign_keys = ON` after `COMMIT`. Update Slice `02` boot/outbox queries for any widened `execution_kind`/`effect_kind`.
- **`accounts` Extensions:** Add `account_kind TEXT NOT NULL DEFAULT 'cli_profile' CHECK (account_kind IN ('cli_profile', 'api_key'))`, `quota_group_id TEXT`, `secret_ref TEXT`, and `tier_scope TEXT`. Backfill existing `v1.0.0` rows unconditionally to `account_kind = 'cli_profile'` and `quota_group_id = COALESCE(quota_group_id, account_id)`, indexed by `(account_kind, provider, status, priority, last_used_at, cooldown_until)`.
- **`quota_windows` (`STRICT`):** Keyed by `PRIMARY KEY (scope_key, window_kind)` (`group:<quota_group_id>` or `account:<account_id>`) tracking `rpm`, `tpm`, `itpm`, `otpm`, `rpd_utc`, `rpd_pt`, and `credits_microusd` (`limit_value`, `remaining_value`, `reset_at_ms`, `updated_at`). Zero FTS5/SQL triggers.
- **`tasks`, `executions` & `daemon_meta`:** Add nullable `tasks.sleep_scope_key TEXT` (`api:${tier}:${effectivePrivacy}` or `cli:${harnessId}`) with partial index `idx_tasks_sleep_scope ON tasks(status, sleep_scope_key, priority, created_at) WHERE status = 'SLEEPING_QUOTA'`, scoped `daemon_meta` alert keys (`'quota_sleep_alert_active:' || sleepScopeKey`), and nullable `executions.{provider_id, model_id, cost_microusd}` columns.

---

## 2. `QuotaLedgerPort` (`src/shared/ports.ts`)

- Injected into Slice `04` and Slice `05` from `src/app/daemon.ts` (zero `04 -> 05` imports), backed by Slice `01`/`02` synchronous `BEGIN IMMEDIATE` repositories (at most 1 pre-turn and 1 post-turn commit):
  - `selectReadyRouteAccounts(filter)` returning ordered `RouteAccountCandidate[]` by `accountKind`, `providers`, `requiredTokens`, and `nowMs`.
  - `recordQuotaOutcome(input)` mapping `SUCCEEDED` and the 7 `LlmTransportErrorKind` classes (`TRANSIENT_RATE_LIMIT`, `PROVIDER_OVERLOADED`, `DAILY_QUOTA_EXHAUSTED`, `BILLING_EXHAUSTED`, `AUTH_INVALID`, `SCHEMA_OR_CONTEXT_ERROR`, `NETWORK_TRANSIENT`), updating `quota_windows` (`QuotaWindowUpdate[]`) and scoped `SLEEPING_QUOTA` state.
  - `wakeNextSleepingTask(input)` waking strictly 1 task per `sleepScopeKey` gated by `minWakeIntervalMs` pacing.

---

## 3. `src/shared/ssrf.ts` Policy & `NarinConfigSchema.llm.endpoints` Extensions

- **Extends `v1.0.0` `src/shared/ssrf.ts` (`SafeEgressClient`):** Retains `v1.0.0` Slice `01` IP pinning (`node:http`/`node:https` `request({ lookup })`), canonical IPv4/IPv6 bitmask parsing (including hex `::ffff:a9fe:a9fe`, full `fe80::/10`, NAT64/6to4/Teredo/multicast/reserved, stripping `[...]` and rejecting `%zone`), `autoSelectFamily: false`, `AbortSignal`, and both `options.all` modes. Adds Slice `04` endpoint `egressPolicy` enforcement: `"public_https"` (default, `https:` only, `maxRedirects: 0`), `"loopback_allowlisted"`, and `"private_lan_allowlisted"` (explicit `allowlistedHosts` only), unconditionally blocking `169.254.0.0/16`, `fe80::/10`, `0.0.0.0/8`, `::/128`, and `narin`'s own `cfg.http.port` (including wildcard binds).
- **Unified `NarinConfigSchema.llm.endpoints`:** Extends the `v1.0.0` `03b` `z.record(...)` shape additively (preserving `baseUrl: z.url({ protocol: /^https?$/ })`, `secretRef` POSIX env regex, `supportsZdr: z.boolean().default(false)`, `privacyTier`) with `egressPolicy`, `quotaGroupId`, `tierScope`, `priority` (direct `.env` keys ranked ahead of OpenRouter overflow per `FORK-11`), `supportsToolCalls`, `supportsStructuredJson`, and `stripThinkBlocks`.
