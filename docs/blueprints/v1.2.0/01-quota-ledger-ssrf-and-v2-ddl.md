# Blueprint v1.2.0 / 01 — `user_version = 2` DDL, `QuotaLedgerPort`, `src/shared/ssrf.ts` & Config

> **Status:** `DRAFT / NON-BINDING (Deferred until v1.0.0 + v1.1.0 ship — see ./README.md §2 Errata Gate)`
> **Provenance:** Draft Sub-Phase 4 blueprint for `v1.2.0` Slice [`01`](../../roadmap/v1.2.0/01-quota-ledger-ssrf-and-migration.md) (`RFC-0001`). Governed by [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md`](../../adr/ADR-0026-multi-provider-schema-normalization-error-taxonomy-and-ssrf.md), [`../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md`](../../adr/ADR-0027-taint-aware-privacy-routing-and-dag-clean-quota-ledger.md), [`../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md`](../../adr/ADR-0029-openrouter-free-tier-public-ok-policy.md), and [`../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md`](../../adr/ADR-0030-direct-env-api-keys-and-openrouter-overflow-custody.md). Preserves [`../v1.0.0/01-database-schema.md`](../v1.0.0/01-database-schema.md) intact.

---

## 1. Additive SQLite Migration (`PRAGMA user_version = 1 -> 2`)

Executed atomically inside `withWriteTx()` (`BEGIN IMMEDIATE`) in `01/migrations.ts` when `user_version === 1`. Zero triggers are created and zero raw secrets are persisted (`secret_ref`/`profile_ref` only).

```sql
-- 1. Extend accounts for Slice 04 api_key vs Slice 05 cli_profile & shared quota pools
ALTER TABLE accounts ADD COLUMN account_kind TEXT NOT NULL DEFAULT 'cli_profile'
  CHECK (account_kind IN ('cli_profile', 'api_key'));
ALTER TABLE accounts ADD COLUMN quota_group_id TEXT;
ALTER TABLE accounts ADD COLUMN secret_ref TEXT;
ALTER TABLE accounts ADD COLUMN tier_scope TEXT;

UPDATE accounts
SET account_kind = CASE WHEN provider = 'antigravity' THEN 'cli_profile' ELSE 'api_key' END,
    quota_group_id = COALESCE(quota_group_id, account_id);

CREATE INDEX IF NOT EXISTS idx_accounts_kind_group
  ON accounts(account_kind, provider, status, priority, last_used_at, cooldown_until);

-- 2. Multi-horizon quota_windows keyed by group:<quota_group_id> or account:<account_id>
CREATE TABLE IF NOT EXISTS quota_windows (
  scope_key TEXT NOT NULL,
  window_kind TEXT NOT NULL CHECK (window_kind IN ('rpm', 'tpm', 'itpm', 'otpm', 'rpd_utc', 'rpd_pt', 'credits_microusd')),
  limit_value INTEGER NOT NULL CHECK (limit_value >= 0),
  remaining_value INTEGER NOT NULL CHECK (remaining_value >= 0),
  reset_at_ms INTEGER NOT NULL CHECK (reset_at_ms >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, window_kind)
) STRICT;

-- 3. Sleep-scope isolation preventing mixed Slice 04/05 SLEEPING_QUOTA ping-pong starvation
ALTER TABLE tasks ADD COLUMN sleep_scope_key TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_sleep_scope
  ON tasks(status, sleep_scope_key, priority, created_at)
  WHERE status = 'SLEEPING_QUOTA';

-- 4. Execution & outbox telemetry widening (rebuild CHECK constraints safely inside migration tx)
ALTER TABLE executions ADD COLUMN provider_id TEXT;
ALTER TABLE executions ADD COLUMN model_id TEXT;
ALTER TABLE executions ADD COLUMN cost_microusd INTEGER CHECK (cost_microusd IS NULL OR cost_microusd >= 0);

-- Note: widen execution_kind ('remote_workstation') and outbox_effects.effect_kind ('workstation_dispatch')
-- via SQLite table-rebuild with PRAGMA legacy_alter_table=OFF inside BEGIN IMMEDIATE before PRAGMA user_version = 2.
PRAGMA user_version = 2;
```

---

## 2. `QuotaLedgerPort` (`src/shared/ports.ts`) & Paced Wakeup

Slice `04` and Slice `05` consume `QuotaLedgerPort` injected from `src/app/daemon.ts` (zero `04 -> 05` import). Quota state updates execute **at most once pre-turn and once post-turn**.

```ts
export type AccountKind = "cli_profile" | "api_key";
export type QuotaWindowKind = "rpm" | "tpm" | "itpm" | "otpm" | "rpd_utc" | "rpd_pt" | "credits_microusd";

export type RouteAccountCandidate = {
  readonly account_id: string;
  readonly account_kind: AccountKind;
  readonly provider: string;
  readonly quota_group_id: string;
  readonly secret_ref: string | null;
  readonly profile_ref: string;
  readonly priority: number;
};

export type QuotaWindowUpdate = {
  readonly window_kind: QuotaWindowKind;
  readonly limit_value: number;
  readonly remaining_value: number;
  readonly reset_at_ms: number;
};

export interface QuotaLedgerPort {
  selectReadyRouteAccounts(filter: {
    readonly accountKind: AccountKind;
    readonly providers?: readonly string[];
    readonly requiredTokens?: number;
    readonly nowMs: number;
  }): readonly RouteAccountCandidate[];

  recordQuotaOutcome(input: {
    readonly accountId: string;
    readonly quotaGroupId: string;
    readonly sleepScopeKey: string;
    readonly execId: string;
    readonly taskId: string;
    readonly outcome: "SUCCEEDED" | "TRANSIENT_RATE_LIMIT" | "PROVIDER_OVERLOADED" | "DAILY_QUOTA_EXHAUSTED" | "BILLING_EXHAUSTED" | "AUTH_INVALID" | "SCHEMA_OR_CONTEXT_ERROR" | "NETWORK_TRANSIENT";
    readonly retryAfterMs: number | null;
    readonly resetAtMs: number | null;
    readonly errorCode: string | null;
    readonly windowUpdates?: readonly QuotaWindowUpdate[];
    readonly costMicrousd?: number;
    readonly vpsNowMs: number;
  }): { readonly cooldownUntil: number | null; readonly disabled: boolean; readonly taskEnteredSleep: boolean; readonly emitCoalescedInfo: boolean };

  wakeNextSleepingTask(input: {
    readonly sleepScopeKey: string;
    readonly accountKind: AccountKind;
    readonly minWakeIntervalMs: number;
    readonly vpsNowMs: number;
  }): { readonly taskId: string | null; readonly deferredUntilMs: number | null };
}
```

---

## 3. Shared Egress SSRF Guard (`src/shared/ssrf.ts`)

Shared by Slice `04` LLM HTTP adapters (`maxRedirects: 0`) and Slice `07` `packs.web` (`<= 3` re-validated hops). Rejects `169.254.169.254/32`, `fe80::/10`, `0.0.0.0/8`, `::`, IPv4-mapped IPv6 (`::ffff:127.0.0.1`), and hits to `narin`'s own `cfg.http.port` (including wildcard listeners).

```ts
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

export type EgressPolicy = "public_https" | "loopback_allowlisted" | "private_lan_allowlisted";

export type SsrfRequestOptions = {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly policy: EgressPolicy;
  readonly allowlistedHosts?: readonly string[];
  readonly daemonHttpHost: string;
  readonly daemonHttpPort: number;
  readonly maxRedirects: number; // 0 for LLM APIs, <= 3 for web_fetch
  readonly maxBodyBytes: number;
  readonly timeoutMs: number;
};

export function normalizeIp(ip: string): string {
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return lower;
}

export function isAlwaysBlockedIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (ip === "169.254.169.254" || ip === "::" || ip.startsWith("0.") || ip.startsWith("fe80:")) return true;
  if (net.isIPv4(ip) && ip.startsWith("169.254.")) return true;
  return false;
}

export function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  if (isAlwaysBlockedIp(ip)) return true;
  if (ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("127.") || ip.startsWith("10.")) return true;
  if (ip.startsWith("192.168.")) return true;
  const parts = ip.split(".").map(Number);
  if (parts.length === 4) {
    if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true;
    if (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) return true;
  }
  return false;
}

export async function validateAndPinEgressUrl(opts: Pick<SsrfRequestOptions, "url" | "policy" | "allowlistedHosts" | "daemonHttpHost" | "daemonHttpPort">): Promise<{ readonly parsed: URL; readonly pinnedIp: string; readonly family: 4 | 6 }> {
  const parsed = new URL(opts.url);
  if (opts.policy === "public_https" && parsed.protocol !== "https:") {
    throw new Error(`SecurityError: public_https policy rejects ${parsed.protocol}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`SecurityError: unsupported scheme ${parsed.protocol}`);
  }

  const targetPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const records = await dns.promises.lookup(parsed.hostname, { all: true, verbatim: true });
  for (const rec of records) {
    if (isAlwaysBlockedIp(rec.address)) {
      throw new Error(`SecurityError: hard-blocked egress IP ${rec.address}`);
    }
    const norm = normalizeIp(rec.address);
    const isLoopback = norm === "::1" || norm.startsWith("127.");
    if (isLoopback && targetPort === opts.daemonHttpPort) {
      const daemonWildcard = opts.daemonHttpHost === "0.0.0.0" || opts.daemonHttpHost === "::" || opts.daemonHttpHost === "127.0.0.1";
      if (daemonWildcard || normalizeIp(opts.daemonHttpHost) === norm) {
        throw new Error("SecurityError: loopback egress to narin HTTP listener is forbidden");
      }
    }
    if (opts.policy === "public_https" && isPrivateOrLoopbackIp(norm)) {
      throw new Error(`SecurityError: public_https blocks private/loopback IP ${rec.address}`);
    }
    if (opts.policy !== "public_https" && isPrivateOrLoopbackIp(norm)) {
      const allow = new Set(opts.allowlistedHosts ?? []);
      if (!allow.has(parsed.hostname) && !allow.has(norm)) {
        throw new Error(`SecurityError: host ${parsed.hostname} missing from explicit allowlistedHosts`);
      }
    }
  }
  const first = records[0];
  if (!first) throw new Error("SecurityError: DNS lookup returned zero addresses");
  return { parsed, pinnedIp: first.address, family: first.family === 6 ? 6 : 4 };
}

// Note: safeExternalRequest() passes a custom lookup returning [{ address: pinnedIp, family }]
// to node:http / node:https request() so TLS SNI uses parsed.hostname while TCP pins pinnedIp,
// enforcing redirect: "manual" (rejecting 3xx when maxRedirects === 0).
export type SafeResponseStream = {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly stream: http.IncomingMessage;
};
```

---

## 4. `LocalChildRunner` Env Allowlist & `NarinConfigSchema.llm` (`FORK-10`, `FORK-11`)

```ts
// 02/child-runner.ts minimal env allowlist (ADR-0026)
export function buildSanitizedChildEnv(
  hostEnv: NodeJS.ProcessEnv,
  explicitAllowVars: readonly string[] = []
): Record<string, string> {
  const safeEnv: Record<string, string> = {
    PATH: hostEnv["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: hostEnv["LANG"] ?? "C.UTF-8",
    HOME: "/nonexistent"
  };
  const SECRET_KEY_PATTERN = /(API_KEY|TOKEN|SECRET|PAT|PASSWORD|PRIVATE_KEY)/i;
  for (const key of explicitAllowVars) {
    if (!SECRET_KEY_PATTERN.test(key) && hostEnv[key] !== undefined) {
      safeEnv[key] = hostEnv[key]!;
    }
  }
  return safeEnv;
}

// NarinConfigSchema.llm extension (Zod v4, FORK-10 Option A & FORK-11 Option A)
import { z } from "zod/v4";

export const LlmEndpointConfigSchema = z.object({
  id: z.string().min(1).max(64),
  provider: z.enum(["anthropic", "openai", "gemini", "openai_compat", "openrouter"]),
  model: z.string().min(1),
  baseUrl: z.url().optional(),
  egressPolicy: z.enum(["public_https", "loopback_allowlisted", "private_lan_allowlisted"]).default("public_https"),
  secretRef: z.string().min(1).optional(), // env var name in 0600 /etc/narin/.env; never raw key
  quotaGroupId: z.string().min(1).optional(),
  privacyTier: z.enum(["zdr_strict", "standard", "public_ok"]).default("zdr_strict"),
  tierScope: z.array(z.enum(["fast", "medium", "heavy"])).min(1),
  priority: z.int().min(1).default(100), // direct .env keys rank ahead of OpenRouter overflow (FORK-11)
  supportsToolCalls: z.boolean().default(true),
  supportsStructuredJson: z.boolean().default(true),
  stripThinkBlocks: z.boolean().default(false)
});
```
