# Blueprint v1.2.0 / 03 — Workstation Multi-CLI Harnesses, `/bridge/ws` Scrubbing & Pacing

> **Status:** `DRAFT / NON-BINDING (Contract-Intent Only — Deferred until v1.0.0 + v1.1.0 ship; detailed implementation code begins only when v1.2.0 opens)`
> **Provenance:** Draft contract intent for `v1.2.0` Slice [`03`](../../roadmap/v1.2.0/03-workstation-multi-cli-and-setup.md) (`RFC-0001`). Governed by [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md`](../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), and [`../v1.0.0/02c-outbound-bridge-and-workstation.md`](../v1.0.0/02c-outbound-bridge-and-workstation.md).

---

## 1. Workstation `CliHarnessAdapter` Registry (`05/cli-harnesses.ts`)

- Executes **strictly on the developer workstation** inside `05/workstation.ts` (`src/app/runner.ts`), preserving zero VPS imports (`01`–`04`, `node:sqlite`) and zero VPS consumer OAuth custody.
- **Supported Harnesses (`harness_id`):** `agy` (`agy -p --output-format stream-json --`), `claude_code` (`claude -p --output-format stream-json` + `--allowedTools` + `--`), `codex` (`codex exec --json --`), and `gemini_cli` (`gemini -p --output-format stream-json --`), all spawned with `shell: false`, `stdio: ["ignore", "pipe", "pipe"]`, validated `model_hint`, explicit `--` before positional prompts, and per-harness enforcement of `permissionsAllow`.
- **Rotation Scope:** Restrict automated multi-account CLI rotation to commercial/API-key tiers (`ADR-0011` Option C single-account primary remains fallback whenever OS keyring isolation prevents safe multi-profile switching).

---

## 2. Line-Buffered Outbound `/bridge/ws` Secret Scrubber (`05/runner-client.ts`)

- Runs **before** `evidence_chunk_utf8` (`<= 768 KiB`) framing and **before** emitting `JOB_RESULT`, `QUOTA_EXHAUSTED`, or `QUERY_JOB_RESPONSE`.
- **Cross-Chunk Split Protection:** Buffers incoming `stdout`/`stderr` lines until `\n`; when a non-newline chunk hits the `64 KB` partial-line cap, flushes prefix while retaining a `>= 256`-character overlap tail so secrets straddling buffer boundaries are never missed.
- **Dynamic & Static Patterns:** Scrubs dynamic `AccountCredentialProvider` `envOverrides` token values alongside static Bearer, JWT, GitHub PAT, and provider API key patterns; scrubs/bounds `QuotaExhaustedFrameSchema.error_code` (`<= 128` chars) and emits opaque `account_id` slugs only in `WORKER_HELLO.available_accounts`.

---

## 3. Quota Pool Pacing, Setup `.env` & Dashboard Telemetry (`05` & `07`)

- **Sleep-Scope Pacing (`05/quota-pool.ts` via `QuotaLedgerPort`):** Slice `05` sets `accountKind: "cli_profile"` and `sleepScopeKey: "cli:" || harnessId` (while Slice `04` sets `accountKind: "api_key"` and `sleepScopeKey: "api:" || tier || ":" || effectivePrivacy`). `wakeNextSleepingTask` persists `daemon_meta['quota_last_wake_at:' || sleepScopeKey]` and enforces `minWakeIntervalMs` (default `5_000 ms` + jitter) across `00:00 UTC` / midnight PT resets.
- **Setup Wizard (`07/setup-wizard.ts`):** Adds onboarding for direct `.env` provider `secret_ref` keys (`FORK-11`), OpenRouter overflow + opt-in `public_ok` `:free` (`FORK-10`), and workstation harness selection (generating `0600` `.env` placeholders, zero literal keys in `narin.yaml`).
- **Dashboard Read-Only SSE Telemetry (`07/dashboard-ui.ts`):** Emits `quota_pool` events (`account_id`, `account_kind`, `provider`, `quota_group_id`, `status`, `cooldown_until`, `windows`) with zero secret values within the static UI bundle budget (`<= 150 KB` read-only shell / `< 200 KB` with `v1.1.0` interactive liaison).
