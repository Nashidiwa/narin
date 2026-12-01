# Blueprint v1.2.0 / 03 — Workstation Multi-CLI Harnesses, `/bridge/ws` Scrubbing & Quota Pacing

> **Status:** `DRAFT / NON-BINDING (Deferred until v1.0.0 + v1.1.0 ship — see ./README.md §2 Errata Gate)`
> **Provenance:** Draft Sub-Phase 4 blueprint for `v1.2.0` Slice [`03`](../../roadmap/v1.2.0/03-workstation-multi-cli-and-setup.md) (`RFC-0001`). Governed by [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md`](../../adr/ADR-0025-hybrid-in-process-llm-router-and-workstation-cli-isolation.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), and [`../v1.0.0/02c-outbound-bridge-and-workstation.md`](../v1.0.0/02c-outbound-bridge-and-workstation.md).

---

## 1. Workstation `CliHarnessAdapter` Registry (`05/cli-harnesses.ts`)

Runs **strictly on the developer workstation** inside `05/workstation.ts` (`src/app/runner.ts`), preserving zero VPS imports (`01`–`04`, `node:sqlite`) and zero VPS consumer OAuth custody.

```ts
export type WorkstationHarnessId = "agy" | "claude_code" | "codex" | "gemini_cli";

export type HarnessCommandSpec = {
  readonly harnessId: WorkstationHarnessId;
  readonly bin: string;
  readonly buildArgs: (input: {
    readonly prompt: string;
    readonly modelHint?: string;
    readonly permissionsAllow: readonly string[];
  }) => readonly string[];
  readonly classifyOutputError: (line: string, exitCode: number) => {
    readonly isQuota: boolean;
    readonly retryAfterMs: number | null;
    readonly errorKind: string;
  };
};

export const CLI_HARNESS_REGISTRY: Record<WorkstationHarnessId, HarnessCommandSpec> = {
  agy: {
    harnessId: "agy",
    bin: "agy",
    buildArgs: ({ prompt, modelHint }) =>
      modelHint
        ? ["-p", prompt, "--output-format", "stream-json", "--model", modelHint]
        : ["-p", prompt, "--output-format", "stream-json"],
    classifyOutputError: classifyGenericCliError
  },
  claude_code: {
    harnessId: "claude_code",
    bin: "claude",
    buildArgs: ({ prompt, modelHint, permissionsAllow }) => {
      const args = ["-p", prompt, "--output-format", "stream-json"];
      if (modelHint) args.push("--model", modelHint);
      if (permissionsAllow.length > 0) args.push("--allowedTools", permissionsAllow.join(","));
      return args;
    },
    classifyOutputError: classifyGenericCliError
  },
  codex: {
    harnessId: "codex",
    bin: "codex",
    buildArgs: ({ prompt, modelHint }) =>
      modelHint ? ["exec", "--json", "--model", modelHint, prompt] : ["exec", "--json", prompt],
    classifyOutputError: classifyGenericCliError
  },
  gemini_cli: {
    harnessId: "gemini_cli",
    bin: "gemini",
    buildArgs: ({ prompt, modelHint }) =>
      modelHint
        ? ["-p", prompt, "--output-format", "stream-json", "--model", modelHint]
        : ["-p", prompt, "--output-format", "stream-json"],
    classifyOutputError: classifyGenericCliError
  }
};

function classifyGenericCliError(line: string, exitCode: number): {
  readonly isQuota: boolean;
  readonly retryAfterMs: number | null;
  readonly errorKind: string;
} {
  const lower = line.toLowerCase();
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("quota")) {
    return { isQuota: true, retryAfterMs: null, errorKind: "TRANSIENT_RATE_LIMIT" };
  }
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("re-authenticate")) {
    return { isQuota: false, retryAfterMs: null, errorKind: "AUTH_INVALID" };
  }
  return { isQuota: false, retryAfterMs: null, errorKind: exitCode === 0 ? "NONE" : "CLI_EXEC_FAILED" };
}
```

---

## 2. Line-Buffered Outbound `/bridge/ws` Secret Scrubber (`05/runner-client.ts`)

Runs **before** `evidence_chunk_utf8` chunking and **before** emitting `JOB_RESULT`, `QUOTA_EXHAUSTED`, or `QUERY_JOB_RESPONSE`, preventing tokens split across chunk boundaries or printed in `401`/`403` CLI traces from reaching VPS `/var/lib/narin/evidence/` or `state.db`.

```ts
const STATIC_SECRET_PATTERNS: readonly RegExp[] = [
  new RegExp("Bearer\\s+[A-Za-z0-9._~+/-]{12,}=*", "gi"),
  new RegExp("\\b(?:sk-ant-|sk-or-v1-|sk-|AIza|gsk_|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{8,}", "g"),
  new RegExp("Authorization[\"':=\\s]+[^\\s\"',}]+", "gi")
];

export function scrubSecretsText(input: string, dynamicSecrets: readonly string[] = []): string {
  let out = input;
  for (const secret of dynamicSecrets) {
    if (secret.length >= 8) {
      out = out.replaceAll(secret, "[REDACTED_WORKSTATION_SECRET]");
    }
  }
  for (const pattern of STATIC_SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED_SECRET]");
  }
  return out;
}

export function createLineBufferedScrubber(
  dynamicSecrets: readonly string[],
  onCleanLine: (cleanLine: string) => void
): { readonly pushChunk: (utf8Chunk: string) => void; readonly flush: () => void } {
  let pending = "";
  return {
    pushChunk(utf8Chunk: string): void {
      pending += utf8Chunk;
      let idx = pending.indexOf("\n");
      while (idx !== -1) {
        const rawLine = pending.slice(0, idx + 1);
        pending = pending.slice(idx + 1);
        onCleanLine(scrubSecretsText(rawLine, dynamicSecrets));
        idx = pending.indexOf("\n");
      }
      // Bound partial line buffer to prevent unbounded heap growth on binary/no-newline streams
      if (pending.length > 65_536) {
        onCleanLine(scrubSecretsText(pending, dynamicSecrets));
        pending = "";
      }
    },
    flush(): void {
      if (pending.length > 0) {
        onCleanLine(scrubSecretsText(pending, dynamicSecrets));
        pending = "";
      }
    }
  };
}
```

- **`WORKER_HELLO.available_accounts`:** Emits opaque `account_id` slugs only (never `~/.claude`, `~/.codex`, `~/.gemini`, or OS usernames).
- **`QuotaExhaustedFrameSchema.error_code`:** Must pass `scrubSecretsText(rawCode, dynamicSecrets).slice(0, 128)` before frame serialization.

---

## 3. Quota Pool Pacing, Setup `.env` Template & Dashboard Telemetry (`05` & `07`)

- **Sleep-Scope Pacing (`05/quota-pool.ts` via `QuotaLedgerPort`):**
  - Slice `05` sets `accountKind: "cli_profile"` and `sleepScopeKey: "kind:cli_profile"` (while Slice `04` sets `accountKind: "api_key"` and `sleepScopeKey: "kind:api_key"`).
  - `wakeNextSleepingTask` tracks `daemon_meta['quota_last_wake_at:' || sleepScopeKey]` and enforces `minWakeIntervalMs` (default `5_000 ms` + jitter) across `00:00 UTC` / midnight PT reset boundaries so sleeping tasks never stampede tight `5–20 RPM` caps.
- **Setup Wizard `.env` Output (`07/setup-wizard.ts`, `FORK-10`/`FORK-11`):**
  - Writes `secretRef` names only into `narin.yaml` and places direct provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`) strictly inside `0600` `/etc/narin/.env`.
- **Dashboard Read-Only SSE Payload (`07/dashboard-ui.ts`):**
  - Emits `type: "quota_pool"` events carrying `{ account_id, account_kind, provider, quota_group_id, status, cooldown_until, windows: [{ window_kind, limit_value, remaining_value, reset_at_ms }] }` with zero secret values (`<= 150 KB` static UI bundle budget preserved).
