# `v1.2.0` Slice 03 — Workstation Multi-CLI Harnesses, Quota Pacing & Setup/UI (`03-workstation-multi-cli-and-setup`)

> **Provenance:** Sub-Phase 3 deferred `v1.2.0` vertical-slice roadmap for Slice `05` multi-CLI workstation harnesses, `QuotaLedgerPort` pacing, and Slice `07` onboarding/telemetry (`RFC-0001`). Aligned with [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md`](../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), and [`../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md).

---

## Prerequisites

1. **Authoritative Upstream Specifications:**
   - [`RFC-0001`](../../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) (§2.1, §2.3, §4), [`./01-quota-ledger-ssrf-and-migration.md`](./01-quota-ledger-ssrf-and-migration.md), [`./02-multi-provider-router-and-compaction.md`](./02-multi-provider-router-and-compaction.md).
2. **Upstream Code Dependencies:**
   - `v1.2.0` Slices `01`–`02` and `v1.0.0` Slices [`05`](../v1.0.0/05-mcp-hub-and-quota-pool.md), [`06`](../v1.0.0/06-channels-scheduler-hardening.md), [`07`](../v1.0.0/07-optional-packs-setup-ui.md).
3. **Isolation & Memory Invariants:**
   - `src/app/runner.ts` imports strictly `src/shared/index.ts` and `05/workstation.ts` (zero VPS Slice `01`–`04` or `node:sqlite` imports).
   - Maintain `MemoryMax=256M` headroom (`0 MB` idle RSS for `07/setup.ts` and disabled `ui.dashboard`).

---

## Deliverables

1. **Workstation Multi-CLI Harness Registry (`05-mcp-hub-and-quota-pool/` & `src/app/runner.ts`):**
   - `cli-harnesses.ts` + `runner-client.ts`: Implement `CliHarnessAdapter` registry supporting `agy` (`agy -p --output-format stream-json`), `claude_code` (`claude -p --output-format stream-json`), `codex` (`codex exec --json`), and `gemini_cli` (`gemini -p --output-format stream-json`) inside isolated per-`job_id` Git worktrees.
   - **Outbound `/bridge/ws` Scrubbing (`ADR-0025`):** Perform deterministic line-buffered secret scrubbing across `stdout`/`stderr` *before* chunking `evidence_chunk_utf8` (preventing cross-chunk splits), scrub/bound `QuotaExhaustedFrameSchema.error_code`, scrub dynamic `envOverrides` token values from `AccountCredentialProvider`, and emit opaque `account_id` slugs only in `WORKER_HELLO`.
   - `quota-pool.ts`: Migrate VPS `QuotaPoolManager` onto injected `QuotaLedgerPort` filtering `account_kind = 'cli_profile'`, scoping `tasks.sleep_scope_key` & `'quota_sleep_alert_active:' || sleepScopeKey`, enforcing `quota_group_id` cooldowns and `min_wake_interval_ms` jittered pacing across `00:00 UTC` / midnight PT resets.
2. **Setup Wizard & Read-Only SSE Telemetry (`07-optional-packs-setup-ui/`):**
   - `setup-wizard.ts` (`07/setup.ts`): Add ephemeral `@clack/prompts` onboarding for direct `.env` provider `secret_ref` keys (`FORK-11`), optional OpenRouter credits + opt-in `public_ok` `:free` toggle (`FORK-10`), and workstation harness selection (outputting `0600` `.env` placeholders, never writing literal keys into `narin.yaml`).
   - `dashboard-ui.ts` + `assets/dashboard/i18n/{en,vi}.json`: Surface read-only `quota_windows` (`RPM`/`TPM`/`RPD`/`credits_microusd`) and `account_kind` cooldown state over existing SSE within the static UI bundle budget (`<= 150 KB` read-only shell / `< 200 KB` with `v1.1.0` interactive liaison).

---

## Verification

1. **Required Commands (Exit Code `0`):**
   - `npx tsc --noEmit`
   - `npx tsc -p tsconfig.build.json`
   - `node --max-old-space-size=128 --optimize-for-size --test src/slices/05-mcp-hub-and-quota-pool/*.test.ts src/slices/07-optional-packs-setup-ui/*.test.ts src/app/runner.test.ts`
2. **Deterministic & Adversarial Test Assertions:**
   - **Multi-CLI Dispatch & Import Isolation:** Verify `runner.ts` dispatches mocked `agy`, `claude_code`, `codex`, and `gemini_cli` runs in isolated worktrees while retaining zero imports from Slices `01`–`04` or `node:sqlite`.
   - **Cross-Chunk Secret Scrubbing:** Inject a split secret token across a `4096`-byte boundary in child `stdout` and in `QuotaExhaustedFrame.error_code`; assert zero secret bytes appear in emitted `JOB_RESULT` or `QUOTA_EXHAUSTED` frames.
   - **Sleep-Scope Isolation & Pacing:** Exhaust `api_key` pool while `cli_profile` remains `READY`; assert `SLEEPING_QUOTA` wakeup wakes strictly matching `sleep_scope_key` tasks paced by `min_wake_interval_ms`, and `07/dashboard-ui.ts` static bundle stays within budget (`<= 150 KB` read-only / `< 200 KB` w/ `v1.1.0`).
