# Blueprints — `v1.2.0` Contracts (`RFC-0001`)

> **Status:** `DRAFT / NON-BINDING (Deferred until v1.0.0 + v1.1.0 ship)` (`<= 550` lines and `<= 28,672` B each). Up: [`../README.md`](../README.md), [`../v1.0.0/README.md`](../v1.0.0/README.md), [`../../roadmap/v1.2.0/README.md`](../../roadmap/v1.2.0/README.md), [`../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md`](../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md).

---

## 1. File Inventory (3 Draft Blueprints)

| File | Target Roadmap Slice | Primary Contracts & `src/` Modules |
|---|---|---|
| [`./01-quota-ledger-ssrf-and-v2-ddl.md`](./01-quota-ledger-ssrf-and-v2-ddl.md) | `v1.2.0` Slice [`01`](../../roadmap/v1.2.0/01-quota-ledger-ssrf-and-migration.md) | `PRAGMA user_version = 2` DDL/backfill, `QuotaLedgerPort`, `src/shared/ssrf.ts` multi-endpoint policy extensions, `NarinConfigSchema.llm` (`FORK-10`/`11`) |
| [`./02-multi-provider-router-and-compaction.md`](./02-multi-provider-router-and-compaction.md) | `v1.2.0` Slice [`02`](../../roadmap/v1.2.0/02-multi-provider-router-and-compaction.md) | `providers/schema-normalizer.ts`, `error-classifier.ts`, Stage-0.5 3-pass `route-planner.ts`, pre-first-byte failover, non-destructive compaction |
| [`./03-workstation-multi-cli-and-scrubbing.md`](./03-workstation-multi-cli-and-scrubbing.md) | `v1.2.0` Slice [`03`](../../roadmap/v1.2.0/03-workstation-multi-cli-and-setup.md) | `CliHarnessAdapter` (`agy`/`claude_code`/`codex`/`gemini_cli`), line-buffered `/bridge/ws` secret scrubbing, `QuotaPool` pacing, `setup`/`dashboard` extensions |

---

## 2. Pre-Implementation Errata Gate (Must Resolve Before Opening `v1.2.0`)

1. **SQLite `user_version` Migration & `04a` Alignment:** Execute `PRAGMA foreign_keys = OFF` outside `BEGIN IMMEDIATE` before any 12-step table rebuild, run `PRAGMA foreign_key_check` pre-commit, resolve `user_version` numbering against [`../v1.1.0/README.md`](../v1.1.0/README.md), and update `04a` boot/outbox queries for any widened `execution_kind`/`effect_kind`.
2. **`src/shared/ssrf.ts` Multi-Endpoint Extensions:** Base IP-pinning (`node:http`/`node:https` `request({ lookup })`) ships in `v1.0.0` Slice `01`. `v1.2.0` policy extensions (`loopback_allowlisted` vs. `private_lan_allowlisted`) must use canonical IPv4/IPv6 bitmask parsing (including hex `::ffff:a9fe:a9fe`, full `fe80::/10`, stripping `[...]`/`%zone`), honor `AbortSignal`, and handle both `options.all` lookup modes.
3. **Zod v4 Schema Normalizers:** Recurse through `anyOf`/`oneOf`/`allOf`/`$defs`, collapse Zod v4 `{ anyOf: [T, { type: "null" }] }` into `{ ...T, nullable: true }` for Gemini, and strip `null -> undefined` for non-nullable `.optional()` fields prior to local `Zod.safeParse()`.
4. **Unified Config, Privacy/ZDR & Error Classification:** Unify `NarinConfigSchema.llm.endpoints` with `v1.0.0` `03b`, default `supportsZdr: false`, force `zdr: true` on ALL non-`public_ok` turns (including `"standard"`), latch privacy on private `/memory/` reads, narrow `sleep_scope_key` to `api:${tier}:${effectivePrivacy}` / `cli:${harnessId}` with migration backfill, and fix `403` WAF / Anthropic `400` billing classification.
5. **Workstation Scrubbing & CLI Safety:** Retain a `>= 256`-char overlap tail on 64 KB buffer flushes, validate `model_hint` and insert `--` before positional CLI prompts, enforce per-harness `permissionsAllow`, and restrict multi-account CLI rotation to commercial/API-key tiers.
