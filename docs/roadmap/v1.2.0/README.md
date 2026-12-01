# `narin` `v1.2.0` Deferred Roadmap Hub (`RFC-0001`)

> **Scope & Planning Status:** Sequential vertical-slice index for multi-provider LLM routing, `QuotaLedgerPort`, `PRAGMA user_version = 2`, Stage-0.5 complexity routing, and Workstation multi-CLI harnesses defined in [`RFC-0001`](../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) and [`ADR-0025`](../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md)–[`ADR-0030`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md). Governed by [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), and [`../v1.1.0/README.md`](../v1.1.0/README.md).

---

## 1. Sequential `v1.2.0` Slice Index (`01`–`03`)

| Slice | Spec File | Target Components & Schema | Prerequisites |
|---|---|---|---|
| **01** | [`./01-quota-ledger-ssrf-and-migration.md`](./01-quota-ledger-ssrf-and-migration.md) | Extend `v1.0.0` `src/shared/ssrf.ts` (endpoint policies), `QuotaLedgerPort`, `PRAGMA user_version = 2` (`quota_windows`, `tasks.sleep_scope_key`, `accounts` columns), `NarinConfigSchema.llm.endpoints` | `v1.0.0` (`01`–`07`) & `v1.1.0` (`01`–`02`) |
| **02** | [`./02-multi-provider-router-and-compaction.md`](./02-multi-provider-router-and-compaction.md) | Slice `04` `providers/` (`schema-normalizer`, OpenAI, Anthropic, Gemini, OpenAI-compat, OpenRouter `FORK-10`/`FORK-11`), 7-class `TypedLlmError`, Stage-0.5 planner, pre-first-byte failover, prompt compaction | `v1.2.0` Slice `01` |
| **03** | [`./03-workstation-multi-cli-and-setup.md`](./03-workstation-multi-cli-and-setup.md) | Slice `05` `CliHarnessAdapter` registry (`agy`, `claude_code`, `codex`, `gemini_cli`), `/bridge/ws` line-buffered scrubbing, `QuotaPool` -> `QuotaLedgerPort` pacing, Slice `07` setup/UI telemetry | `v1.2.0` Slices `01`–`02` |
