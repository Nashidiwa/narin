# Blueprints — `v1.2.0` Contracts (`RFC-0001`)

> **Status:** `DRAFT / NON-BINDING (Deferred until v1.0.0 + v1.1.0 ship; contract-intent only, zero speculative pseudo-code)` (`<= 550` lines and `<= 28,672` B each). Up: [`../README.md`](../README.md), [`../v1.0.0/README.md`](../v1.0.0/README.md), [`../../roadmap/v1.2.0/README.md`](../../roadmap/v1.2.0/README.md), [`../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md`](../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md).

---

## 1. File Inventory (3 Contract-Intent Specs)

| File | Target Roadmap Slice | Primary Contracts & `src/` Modules |
|---|---|---|
| [`./01-quota-ledger-ssrf-and-v2-ddl.md`](./01-quota-ledger-ssrf-and-v2-ddl.md) | `v1.2.0` Slice [`01`](../../roadmap/v1.2.0/01-quota-ledger-ssrf-and-migration.md) | `PRAGMA user_version = 2` DDL/backfill, `QuotaLedgerPort`, `src/shared/ssrf.ts` multi-endpoint policy extensions, `NarinConfigSchema.llm` (`FORK-10`/`11`) |
| [`./02-multi-provider-router-and-compaction.md`](./02-multi-provider-router-and-compaction.md) | `v1.2.0` Slice [`02`](../../roadmap/v1.2.0/02-multi-provider-router-and-compaction.md) | `providers/schema-normalizer.ts`, `error-classifier.ts`, Stage-0.5 3-pass `route-planner.ts`, pre-first-byte failover, non-destructive compaction |
| [`./03-workstation-multi-cli-and-scrubbing.md`](./03-workstation-multi-cli-and-scrubbing.md) | `v1.2.0` Slice [`03`](../../roadmap/v1.2.0/03-workstation-multi-cli-and-setup.md) | `CliHarnessAdapter` (`agy`/`claude_code`/`codex`/`gemini_cli`), line-buffered `/bridge/ws` secret scrubbing, `QuotaLedgerPort` pacing, `setup`/`dashboard` extensions |
