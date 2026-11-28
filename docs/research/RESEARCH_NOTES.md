# Sub-Phase 1 Research Notes: Stack Selection, Empirical Benchmarks, Licensing & `CONCEPT.md` Decision Log

> **Scope & Cross-References:** This document records the Sub-Phase 1 exploratory architecture evaluation, runtime and validation selection, empirical Node.js v24.15.0 / SQLite probes, AGPL-3.0 compliance matrix, and full 22-item decision audit against [`CONCEPT.md`](../../CONCEPT.md) under [`AGENTS.md`](../../AGENTS.md). All architectural hardening requirements and adversarial failure chains are detailed in [`./RED_TEAM_REPORT.md`](./RED_TEAM_REPORT.md), and all resolved autonomous decisions plus `BLOCKED_ON_USER` product/topology forks are consolidated in [`./DECISION_FORKS.md`](./DECISION_FORKS.md).

---

## 1. Operational Constraints & Baseline Envelope

1. **VPS Resource Budget ([`CONCEPT.md` §1, line 8](../../CONCEPT.md)):** Total host budget is **< 1 GB RAM** with zero heavy external database services (no PostgreSQL, MongoDB, or Redis). After accounting for Linux kernel, `systemd`, `journald`, `sshd`, and cron (~135–215 MB bare-metal; ~245–415 MB if `dockerd` + `containerd` + sidecar proxy are present), the Control Plane daemon must operate within a **steady-state envelope of ~65–105 MB RSS** and a **bounded burst envelope of ~130–185 MB RSS**, enforced by OS memory limits (`MemoryHigh=200M`, `MemoryMax=256M`).
2. **Licensing ([`LICENSE`](../../LICENSE)):** The repository is governed by **GNU AGPL-3.0**. All third-party runtime dependencies must use AGPL-3.0-compatible permissive or copyleft licenses, and network-accessible endpoints of modified deployments must satisfy AGPL-3.0 §13 remote source-offer requirements.
3. **Host Toolchain & Repository Alignment ([`AGENTS.md` line 21](../../AGENTS.md), [`.gitignore` lines 11–12](../../.gitignore)):** The verified local environment provides `node v24.15.0` (built-in `node:sqlite` with WAL and FTS5), `npm 11.13.0`, and `rustc 1.100.0`; `go`, `bun`, `deno`, and `python` are absent locally. `.gitignore` already pre-configures `node_modules/` and `dist/`, and `AGENTS.md` specifies `Zod` validation conventions.

---

## 2. Runtime & Deployment Evaluation

### 2.1 Five-Runtime Comparative Matrix

| Criterion | TypeScript / Node.js 24 LTS (`node:sqlite`) | Go (`modelcontextprotocol/go-sdk`) | TypeScript / Bun (`bun:sqlite`) | Rust (`rmcp` + `rusqlite`) | Python (`mcp` + `sqlite3`) |
|---|---|---|---|---|---|
| **Idle RSS** | **~35–48 MB** *(measured `34.92 MB` bare idle; `44.83–47.98 MB` w/ `node:sqlite` + FTS5 + `node:http`)* | ~15–25 MB | ~30–45 MB | ~4–10 MB | ~40–70 MB |
| **Steady-State RSS (MCP + WAL/FTS5 + Discord)** | **~65–105 MB** *(w/ cache-trimmed `oceanic.js` or minimal `ws` + `discord-api-types`; unconfigured `discord.js` banned)* | ~20–40 MB *(w/ minimal `discordgo`)* | ~45–80 MB | ~10–18 MB *(w/ `twilight` no-cache)* | ~75–130 MB *(w/ `discord.py`)* |
| **Peak Burst RSS (JSON/LLM/FTS5)** | **~130–185 MB** *(bounded by `--max-old-space-size=128 --optimize-for-size` + `cache_size=-2000`)* | ~45–80 MB *(bounded by `GOMEMLIMIT`)* | ~90–180 MB *(JSC arena retention risk on Linux)* | ~18–40 MB | ~140–260 MB *(`pymalloc` arena retention)* |
| **Deployment Topology & Overhead** | **Bare-metal unprivileged `systemd`** (`0 MB` container daemon tax) | Static binary (`12–25 MB` image if containerized) | Single runtime (`50–95 MB` image) | Static binary (`5–15 MB` image) | Heavy runtime (`80–160 MB` image) |
| **MCP SDK (Streamable HTTP + Client v2)** | **Tier-1 Reference SDK** (`@modelcontextprotocol/server` + `@modelcontextprotocol/client` v2) | **Tier-1 Official** (`modelcontextprotocol/go-sdk`) | TS SDK via Node-compat layer *(subtle `node:http` adapter edge cases)* | **Tier-1 Official** (`rmcp` + `tokio`) | **Tier-1 Official** (`mcp`) |
| **SQLite WAL + FTS5 Engine** | **Built-in `node:sqlite`** (`DatabaseSync`; zero `node-gyp`/C++ build toolchain) | Pure-Go `ncruces/go-sqlite3` (Wasm overhead) or `modernc.org/sqlite` (GC pressure); `mattn` requires CGO | Built-in `bun:sqlite` *(requires statement reuse & cache tuning)* | `rusqlite` (`bundled` + `fts5`; compiles C SQLite via `cc`) | Built-in `sqlite3` / `aiosqlite` *(GIL/asyncio bridge friction)* |
| **AGPL-3.0 Compatibility** | **Pass** (MIT / ISC / Apache-2.0 / Public Domain) | **Pass** (Apache-2.0 / MIT / BSD-3) | **Pass** (MIT / Apache-2.0) | **Pass** (Apache-2.0 / MIT / ISC) | **Pass** (MIT) |
| **Local Toolchain & Spec Alignment** | **Highest** (`node v24.15.0` verified; aligns w/ `.gitignore` + `AGENTS.md`) | Low locally (`go` absent; diverges from `Zod` + `.gitignore`) | Low locally (`bun` absent) | Medium (`rustc` present; higher iteration cost for YAML/LLM adapters) | Lowest (`python` absent/broken locally) |

### 2.2 Selected Runtime & Deployment Architecture

1. **Primary Runtime — TypeScript on Node.js 24 LTS:**
   - **SQLite Engine:** Built-in `node:sqlite` (`DatabaseSync`, `WAL`, `FTS5`, `PRAGMA synchronous = FULL`, `PRAGMA busy_timeout = 5000`, `PRAGMA cache_size = -2000`, `PRAGMA temp_store = FILE`, `PRAGMA mmap_size = 0`, `PRAGMA journal_size_limit = 16777216`), eliminating native addon (`better-sqlite3`) compilation failures across Windows development and Linux deployment hosts.
   - **Execution & Compilation:** Native Node 24 `.ts` type stripping (`erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`) for development/testing, paired with `tsc --noEmit` CI typechecking and clean ESM JavaScript emit into `dist/` for production execution.
   - **Memory Guard:** Launch with `NODE_OPTIONS="--max-old-space-size=128 --optimize-for-size"` to force aggressive V8 heap compaction well below OS OOM thresholds.
   - **MCP & HTTP Transport:** `@modelcontextprotocol/server` + `@modelcontextprotocol/client` v2 (Apache-2.0) over `node:http` (or `hono` + `@hono/node-server`, MIT).
   - **Discord Gateway:** Cache-trimmed `oceanic.js` (MIT) with minimal Gateway Intents and `collectionLimits`/caching disabled, or minimal `ws` + `discord-api-types` (MIT). **Unconfigured `discord.js` is explicitly banned** due to unbounded entity/message Map retention (80–200+ MB heap bloat; see [`./RED_TEAM_REPORT.md` §RT-1.2](./RED_TEAM_REPORT.md)).
   - **Config & Scheduling:** `yaml` (ISC) for YAML frontmatter and configuration parsing; `croner` (MIT) or monotonic timer loop backed by SQLite `next_run_at`.
2. **Primary Deployment Topology — Bare-Metal Unprivileged `systemd` Service:**
   - Running `dockerd` + `containerd` + sidecar proxies adds **100–180 MB RSS** (`85–150 MB` for Docker daemons/shims plus `15–30 MB` for proxy containers), collapsing the `< 1 GB` margin on 512 MB–1 GB VPS tiers ([`./RED_TEAM_REPORT.md` §RT-1.1](./RED_TEAM_REPORT.md)).
   - `narin` therefore defaults to a **bare-metal unprivileged `systemd` service** (`DynamicUser=no`, dedicated `narin` system user, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `MemoryHigh=200M`, `MemoryMax=256M`), monitoring Linux cgroup v2 `memory.events` (`oom` / `oom_kill`) directly without root privileges.
   - If a deployment environment mandates containerization (`cap_drop: ALL`, `read_only: true`, non-root UID), **both raw `/var/run/docker.sock` AND `docker-socket-proxy` are forbidden** (the proxy exposes `Config.Env` secrets and permits DoS restarts across unrelated containers; [`./RED_TEAM_REPORT.md` §RT-6.2](./RED_TEAM_REPORT.md)). Container restarts and log inspection must pass exclusively through a narrow allowlisted host control shim (`narin-ops`).
3. **Designated Fallback — Go:**
   - **Go** (`modelcontextprotocol/go-sdk`, `ncruces/go-sqlite3` or `modernc.org/sqlite`, `discordgo`, `google/jsonschema-go`) is designated as the fallback runtime exclusively if target deployment constraints enforce a **`<= 384 MB` micro-VPS tier** or **Docker-on-512MB** hosting where Node 24's `~130–185 MB` peak burst envelope lacks sufficient headroom (see [`./DECISION_FORKS.md` §FORK-5](./DECISION_FORKS.md)).

---

## 3. Empirical Node.js v24.15.0 & SQLite WAL/FTS5 Probe Results

All baseline measurements below were executed directly on `node v24.15.0` using `node:sqlite` (`WAL`, `busy_timeout = 5000`, `cache_size = -2000`) and `node:http`:

| Probe Scenario | Measured Metric | Result | Architectural Implication |
|---|---|---|---|
| **Baseline Node 24 idle** | Process RSS | **`34.92 MB`** | Confirms low base runtime footprint before loading SDKs. |
| **`node:sqlite` + `node:http` + 1,500 inserts** | Process RSS / `heapUsed` | **`39.21 MB` RSS** (`5.37 MB` `heapUsed`) | Built-in SQLite + HTTP adds only `~4.29 MB` RSS. |
| **1,000 FTS5 rows (`2 KB`) + `node:http` (uncapped)** | Process RSS / heap / `ftsHits` | **`47.98 MB` RSS** (`11.44 MB` `heapTotal`, `8.09 MB` `heapUsed`, `3.62 MB` `external`, `ftsHits = 1000`) | Confirms full FTS5 indexing & query correctness with small footprint. |
| **1,000 FTS5 rows + `node:http` (`--max-old-space-size=128`)** | Process RSS / heap | **`44.83 MB` RSS** (`11.44 MB` `heapTotal`, `8.09 MB` `heapUsed`, `3.62 MB` `external`) | Explicit V8 heap cap trims RSS by `3.15 MB` even under light load. |
| **Native `.ts` type stripping (`--max-old-space-size=128`)** | Process RSS (`interface` + `as` + FTS5) | **`46.64 MB` RSS** (`TS-strip ok: 1`) | Zero-build `.ts` test/dev execution works within `< 47 MB` RSS. |
| **Uncoordinated 2nd writer (`busy_timeout=0` vs `BEGIN IMMEDIATE`)** | Error behavior | Immediate **`ERR_SQLITE_ERROR` (`errcode: 5`, `"database is locked"`)** | Mandates serialized single-writer queue + `BEGIN IMMEDIATE` + `busy_timeout=5000`. |
| **Long-lived open read snapshot during 1,500 FTS5 inserts (`2 KB` each)** | DB size vs `-wal` size / checkpoint | DB `3,628 KB`; **`-wal` `56,070.7 KB` (~54.76 MB, `15.5x` amplification)**; `wal_checkpoint(TRUNCATE)` returned `{ busy: 1, log: 13936, checkpointed: 8 }` | Proves open read snapshots starve WAL checkpoints; mandates zero async-spanning read txns + `journal_size_limit = 16777216` + watchdog. |
| **Per-row autocommit FTS5 trigger vs single-txn FTS5 insert** | Latency & shadow table count | `169.6 ms` (trigger) vs **`26.7 ms`** (batched, **`6.35x` faster**); 5 shadow tables (`%_config`, `%_content`, `%_data`, `%_docsize`, `%_idx`) or 4 external-content | Replaces SQL FTS5 triggers with atomic app-level `memory_files` + `memory_fts` writes (single-file at runtime; `<= 25` files / `<= 512 KB` micro-batches on startup). |

---

## 4. Validation Library Evaluation (`Zod` vs. Alternatives)

| Candidate | Min+Gzip Size | MCP SDK v2 / JSON Schema Interop | TypeScript Compiler & Runtime Performance | License | Verdict |
|---|---|---|---|---|---|
| **`Zod v3` (`zod@3.x`)** | ~14–16 kB | Requires external `zod-to-json-schema`; historical `_parse` peer mismatches with MCP v2 SDKs | High `tsc` type instantiation cost; heavier `ZodEffects` object allocation | MIT | **REJECT** |
| **`Zod v4` (`zod@^4`, standard `zod/v4` API)** | ~13.8–14 kB | **Native `z.toJSONSchema()`** + **Standard Schema** compliance; native peer target of `@modelcontextprotocol/server` v2 | **3x–14x faster parsing** than v3; **100x fewer `tsc` type instantiations**; preserves `.describe()`/`.meta()` cleanly | MIT | **SELECT (KEEP & UPGRADE)** |
| **`zod/v4-mini` (`zod/mini`)** | ~3.9–6.9 kB | Native `z.toJSONSchema()`, but functional API risks tree-shaking edge cases stripping serializer metadata | Bundle delta (~8 kB) saves < 1 MB RSS on Node 24 server daemon while reducing schema readability | MIT | **DEFER / REJECT as primary** |
| **`TypeBox` (`@sinclair/typebox`)** | ~2–6 kB | Schemas are native JSON Schema objects; minimal GC churn | High runtime throughput via JIT/compiled checks; diverges from `AGENTS.md:21` and adds boilerplate for `.transform()` frontmatter normalization | MIT | **REJECT** |
| **`Valibot`** | ~1.4 kB | Standard Schema + `@valibot/to-json-schema` | Fast (~2x v3); client bundle savings irrelevant on VPS server, diverges from `AGENTS.md:21` | MIT | **REJECT** |
| **`ArkType`** | ~15–20 kB | Standard Schema + JSON Schema adapter (still maturing for dynamic MCP tool schemas) | High type-level complexity in `tsc`; diverges from `AGENTS.md:21` | MIT | **REJECT** |
| **Go `google/jsonschema-go`** | 0 kB JS | Native to `modelcontextprotocol/go-sdk` | Compile-time structs + schema generation | Apache-2.0 | **FALLBACK-ONLY** (Go track) |

**Locked Selection:** **KEEP `Zod` — upgrade and lock to `Zod v4` (`zod@^4`, standard `zod/v4` API)** using native `z.toJSONSchema()` and Standard Schema compliance. This directly honors [`AGENTS.md` line 21](../../AGENTS.md), eliminates `zod-to-json-schema`, resolves `Zod v3` heap and `tsc` bottlenecks, and avoids `zod/v4-mini` tree-shaking fragility.

---

## 5. AGPL-3.0 §13 & Dependency License Compliance

Under [`LICENSE`](../../LICENSE) (GNU AGPL-3.0 §13, lines 540–560), any modified version of `narin` supporting remote network interaction (Inbound MCP `/mcp`, HTTP Liaison API, Discord Gateway) must prominently offer all remote users free access to the Corresponding Source.

### 5.1 Core Dependency License Verification Table

| Component / Package | Role | License | AGPL-3.0 Compatibility | Verification Action |
|---|---|---|---|---|
| **Node.js 24 LTS (`node:sqlite`, `node:http`, `node:crypto`)** | Runtime & SQLite C++/JS binding | MIT (SQLite core: Public Domain) | **Compatible** (System Library / MIT) | Pin Node 24 LTS image/package |
| **`@modelcontextprotocol/server`, `@modelcontextprotocol/client` v2** | Dual-Role MCP Hub | Apache-2.0 | **Compatible** | CI license check |
| **`zod` (`^4.x`)** | Schema validation & `z.toJSONSchema()` | MIT | **Compatible** | CI license check |
| **`oceanic.js` or `ws` + `discord-api-types`** | Discord Gateway v10 client | MIT | **Compatible** | CI license check + cache-disable check |
| **`hono` + `@hono/node-server`** *(optional over `node:http`)* | HTTP routing for `/mcp` & Liaison API | MIT | **Compatible** | CI license check |
| **`yaml`** | YAML frontmatter & config parser | ISC | **Compatible** | CI license check |
| **`croner`** | Cron schedule evaluation | MIT | **Compatible** | CI license check |
| **Go Fallback (`go-sdk`, `ncruces/go-sqlite3` or `modernc.org/sqlite`, `discordgo`, `google/jsonschema-go`)** | `< 384 MB` fallback stack | Apache-2.0 / MIT / BSD-3-Clause | **Compatible** | CI `go-licenses` check if triggered |

### 5.2 Mandatory Compliance Controls
1. **CI License Allowlist Gate:** Automated dependency check permitting only `MIT`, `ISC`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0`, `GPL-3.0`, `AGPL-3.0`, and Public Domain (`Unlicense`/`CC0-1.0`). Explicitly reject `GPL-2.0-only`, `SSPL`, `BSL`, Commons Clause, and proprietary packages.
2. **AGPL-3.0 §13 Automated Source Offer:** Expose `GET /source` on the HTTP listener, `sourceUrl` in Inbound MCP server metadata/capabilities, and `/about` in Discord responses pointing to the Corresponding Source repository/tarball.

---

## 6. Complete `CONCEPT.md` §1–§6 Decision Log

Every discrete mechanism in [`CONCEPT.md`](../../CONCEPT.md) (§1–§6, lines 6–70) has been audited and reconciled against [`./RED_TEAM_REPORT.md`](./RED_TEAM_REPORT.md):

| # | `CONCEPT.md` Reference | Baseline Mechanism | Disposition | Reconciled Technical Rationale & Mitigations |
|---|---|---|---|---|
| 1 | §1 (`line 7`) | Always-on 24/7 Control Plane & Dual-Role MCP Hub | **ADOPTED** | Core system objective; executed in a single Node 24 process hosting inbound MCP, outbound worker bridge, channel adapters, and SQLite. |
| 2 | §1 (`line 8`) | `< 1 GB RAM` VPS ceiling & zero heavy external DB daemons | **ADOPTED** | Enforced via bare-metal `systemd` (`MemoryHigh=200M`, `MemoryMax=256M`), `NODE_OPTIONS="--max-old-space-size=128 --optimize-for-size"`, SQLite `cache_size=-2000`, and zero external DBs. |
| 3 | §1 (`line 9`) | Stateless sleep-first `.md` agent definitions (0 idle quota burn) | **ADOPTED** | Agents remain inert `.md` definitions on disk until deterministic event gates invoke an external LLM turn, persist state/evidence, and return to sleep. |
| 4 | §2 (`lines 16–18`) | Static Git-tracked `.md` + YAML frontmatter (`/agents`, `/playbooks`) | **MODIFIED** | Enforce strict one-way Git `.md` -> SQLite config cache sync (`agents_registry`), clean-Git checks (no `.git/index.lock` or `<<<<<<<`), Zod v4 validation with last-known-good snapshot fallback, and `disabled` state on missing agents (never blind delete). |
| 5 | §2 (`lines 19–21`) | Two-tier `principles.md` (`Core Rules` + `Rolling Precedents`) | **MODIFIED** | Preserve human-only `Core Rules` (~20–30 lines). Eliminate autonomous writes to `Rolling Precedents` (~70 lines) to block prompt-injection persistence and silent rule eviction; stage candidates in SQLite `proposed_precedents` for human approval (`FORK-4` Default). |
| 6 | §2 (`lines 22, 26`) | `/memory` tagged `.md` logs auto-indexed into SQLite `memory_fts` | **MODIFIED** | Replace SQL FTS5 triggers (`6.35x` write latency amplification) with **atomic single-file `memory_files` + `memory_fts` writes inside `BEGIN IMMEDIATE`** at runtime, and **micro-batched startup/re-sync (`<= 25` files and `<= 512 KB` per transaction)** tracked via persistent SHA-256 `fts_indexed_hash`. |
| 7 | §2 (`lines 24–26`) | SQLite `WAL` mode (`state.db`) & 6 baseline tables | **MODIFIED** | Enforce single-writer serialized `DatabaseSync` (`BEGIN IMMEDIATE` only), `WAL`, **`PRAGMA synchronous = FULL`** (durability on power loss), `busy_timeout = 5000`, `cache_size = -2000`, `temp_store = FILE`, `mmap_size = 0`, **`journal_size_limit = 16777216`** (16 MB), periodic `wal_checkpoint` watchdog, max 1 short-lived sync reader never spanning `await`, plus `idempotency_key`, `quarantine_state`, `escalation_count`, `reconcile_deadline_ms`, and `fts_indexed_hash` columns. |
| 8 | §3 (`lines 33–36`) | Liaison (`fast` tier, multi-channel + offline Q&A filter) | **MODIFIED** | Intercept structured commands (`/status`, `/run`, `/approve`, `/quota`) via zero-token deterministic handlers; compile `fast` Liaison turns with **read-only tools only** (`search_memory`, `get_status`, `propose_dispatch`) in code so it cannot mutate state or dispatch jobs (`FORK-3` Default). |
| 9 | §3 (`lines 37–39`) | Dispatcher / Architect (`medium` tier) + Project Gatekeeper | **MODIFIED** | Move **Project Gatekeeper** (`project_id` lookup in `projects`) and routine single-project dispatch to deterministic TypeScript code (0 tokens); wake `medium` Architect only for ambiguous planning or multi-step decomposition. |
| 10 | §3 (`lines 40–42`) | Auditor / Arbiter (`medium` tier) cron patrols & divergence checks | **MODIFIED** | Replace periodic LLM-waking `prod` patrols with zero-token deterministic health probes; wake LLM Auditor **only** on detected anomaly, non-blocking recovery audit, Council `conflict_detected`, or 10% random sampling of silent successes. |
| 11 | §4 (`line 47`) | Asynchronous 2-round Council debate protocol | **MODIFIED** | Bypass multi-seat debate on routine tasks via Hybrid Deterministic Router + Single-Turn LLM (avoiding 5–9x call amplification); restrict 2-round cap exclusively to explicit `conflict_detected` flags using structured JSON diff claims. |
| 12 | §4 (`line 48`) | Auditor Veto & standardized incident brief | **MODIFIED** | Split Veto scopes strictly into `VETO_BLOCKING` (destructive/prod mutation/unknown `project_id`, freezing only the affected `task_id`) vs `WARN_DEGRADED` (non-blocking drift notice), preventing false-positive cron glitches from freezing operations. |
| 13 | §4 (`line 49`) | Early handoff (`escalate_turn` + `already_escalated = true`) | **MODIFIED** | Retain per-turn `already_escalated = true` and add persistent per-`task_id` `escalation_count` (`max_escalations = 1`, `max_llm_turns_per_task = 4`) in SQLite `tasks` to prevent cross-turn escalation loops. |
| 14 | §5 (`line 54`) | VPS local subagents for lightweight ops only | **ADOPTED** | Strictly restricted to allowlisted short scripts (`timeout_ms = 15_000`), piping child `stdout`/`stderr` directly to disk FDs (`MAX_EVIDENCE_BYTES = 2 MB`) and banning `exec()` / `chunks.push()` RAM buffering. |
| 15 | §5 (`lines 55–56`) | Direct VPS -> Antigravity outbound MCP client push | **REPLACED** | Direct VPS->workstation push fails under NAT/CGNAT, carrier IP churn, and OS sleep. Replace with an **Outbound Workstation-to-VPS TLS WebSocket / Pull-Queue Bridge** featuring `15s` app-level `PING`/`PONG`, monotonic `session_epoch` fencing, workstation idempotency ledger + Git worktree per `job_id`, `agy -p --output-format stream-json` + `permissions.allow`, and sleep clock-jump detection (`FORK-1` & `FORK-2` Defaults). |
| 16 | §5 (`line 56`) | `2–3s` ACK handshake & `30–60s` execution heartbeats | **MODIFIED** | Replace rigid `2–3s` offline declaration with a **2-phase leased claim** (`5s` transport `DELIVERED` ACK over warm socket + `15s` `EXEC_STARTED` lease); keep `30–60s` heartbeats (`planning`, `coding`, `testing`) with `3x` (`180s`) stall timeout and non-empty `stream-json` progress checks. |
| 17 | §5 (`line 57`) | Quota pool (`accounts.cooldown_until`) & `SLEEPING_QUOTA` alarm | **MODIFIED** | Bridge emits relative `retry_after_ms` (`cooldown_until = vps_now_ms + retry_after_ms + 5000`); apply per-account exponential backoff (`5m -> 15m -> 60m -> 4h` capped) on opaque CLI errors; wake **only 1 task at a time** (`ORDER BY priority ASC, created_at ASC LIMIT 1`) with coalesced Discord `INFO` notices. |
| 18 | §5 (`line 58`) | Inbound authenticated MCP server (`search_memory`, docs, logs) | **ADOPTED** *(Hardened)* | `@modelcontextprotocol/server` Streamable HTTP (`/mcp`) bound strictly to `127.0.0.1` or WireGuard/mTLS; scoped tokens (`read_only`/`append_only`) verified via `crypto.timingSafeEqual`; `read docs` enforced via `fs.realpathSync()` root check; `append logs` capped at `<= 16 KB` / `30 rpm` into `/memory/external/` with `source: mcp_external`. |
| 19 | §6 (`line 63`) | Pointer-based `/tmp/evidence` (14-day retention, 3-line header) | **REPLACED** *(Path)* / **ADOPTED** *(Contract)* | Replace `/tmp/evidence` (`tmpfs` RAM consumption + reboot wipe) with persistent disk **`/var/lib/narin/evidence`**; enforce dual-bound retention (**14-day TTL AND 256 MB global FIFO cap**), `2 MB` per-file streaming cap, `< 10%` disk-free emergency alert, and deterministic runtime verification of the 3-line header (`exit_code`, `timestamp`, `command`) before `COMPLETED`. |
| 20 | §6 (`lines 64–66`) | Deterministic Loop & Budget Circuit Breakers | **ADOPTED** *(Expanded)* | Track Loop Breaker on **`(source_channel, dedup_fingerprint, project_id)`** in addition to `task_id` plus `MAX_GLOBAL_WAKES_PER_MIN`; enforce Budget Breaker via **pre-call worst-case token reservation** (`prompt_tokens + max_tokens`) across per-tier and hourly buckets. |
| 21 | §6 (`line 67`) | Non-root Docker user & OS-restricted recovery scripts | **MODIFIED** | Default to bare-metal unprivileged `systemd` (`ProtectSystem=strict`, `NoNewPrivileges=yes`, `MemoryHigh=200M`, `MemoryMax=256M`) to avoid the `100–180 MB` Docker+proxy tax. If containerized (`cap_drop: ALL`, `read_only: true`, non-root UID), forbid both raw `/var/run/docker.sock` and `docker-socket-proxy`, delegating restarts/logs exclusively to a narrow allowlisted host shim (`narin-ops`). |
| 22 | §6 (`lines 68–70`) | Write-Ahead `executions` journal & boot crash recovery (`dmesg`) | **MODIFIED** | Persist transactional outbox `idempotency_key` (`exec_id:step`) before external side effects. Replace `dmesg` (`EPERM` when unprivileged) with cgroup v2 `memory.events` + 10s `heartbeat_liveness` / `CLEAN_SHUTDOWN` marker + `systemd` `Result=oom-kill` check. On boot, deterministically mark crashed `RUNNING` rows `CRASHED_UNKNOWN` (local) or `RECONCILING` (remote w/ `reconcile_deadline_ms`) before unlocking triggers, and queue non-blocking `audit_recovery` with `recovery_attempts <= 1` (`QUARANTINED_MANUAL` fallback). |
