# Adversarial Red-Team Dossier — Round 1 (Frozen Archive)

> **Freeze Notice & Cross-References:** Frozen Round 1 historical archive (Sub-Phase 1 audit of [`CONCEPT.md`](../../../../CONCEPT.md) §1–§6 across `RT-1.1`–`RT-6.3`). For Round 2 (`R2-1`–`R2-9`), see [`./r2-red-team-report.md`](./r2-red-team-report.md); for active governance, see [`../../DECISION_FORKS.md`](../../DECISION_FORKS.md) and [`./README.md`](./README.md). Related: [`./RESEARCH_NOTES.md`](./RESEARCH_NOTES.md), [`../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md`](../../../ops/PROD_VPS_AND_GITHUB_SECURITY.md), [`../../../catalogs/MCP_AND_SKILLS_CATALOG.md`](../../../catalogs/MCP_AND_SKILLS_CATALOG.md), [`../../../adr/README.md`](../../../adr/README.md).

---

## Executive Risk Matrix

| ID | Domain | Target | Severity | Core Failure Mode & Reconciled Control |
|---|---|---|---|---|
| **RT-1.1** | `< 1 GB` RAM & OOM | [`CONCEPT.md` §1, §6](../../../../CONCEPT.md) + `docker-socket-proxy` | **CRITICAL** | `dockerd` + `containerd` + proxy sidecar (`100–180 MB`) + Node V8 exhaust 512 MB–1 GB VPSes -> **Bare-metal `systemd` (`MemoryHigh=200M`, `MemoryMax=256M`)** or Go fallback on `<= 384 MB` / Docker-on-512MB |
| **RT-1.2** | `< 1 GB` RAM & OOM | [`CONCEPT.md` §5, §6](../../../../CONCEPT.md) (`discord.js` & child scripts) | **CRITICAL** | Unbounded `discord.js` entity Maps + `exec()`/`chunks.push()` child `stdout`/`stderr` buffering trigger kernel OOM -> **Ban unconfigured `discord.js`** (use cache-trimmed `oceanic.js` or `ws`); **pipe child FDs directly to disk (`2 MB` cap)** |
| **RT-1.3** | `< 1 GB` RAM & OOM | Node 24 V8 + SQLite connections | **HIGH** | Default V8 heap (~512 MB+) delays GC past cgroup ceiling; multi-conn SQLite multiplies page cache -> **`--max-old-space-size=128 --optimize-for-size`**, **single writer + max 1 short sync reader**, **`Zod v4` (`zod@^4`)** |
| **RT-2.1** | SQLite & `.md` Split-Brain | [`CONCEPT.md` §2](../../../../CONCEPT.md) (`SQLITE_BUSY` & WAL) | **CRITICAL** | `DEFERRED` read-to-write upgrades ignore `busy_timeout`; long-lived read snapshots starve WAL checkpoints (**15.5x** `-wal` bloat) -> **`BEGIN IMMEDIATE` only**, **`synchronous = FULL`**, **`journal_size_limit = 16777216`**, watchdog |
| **RT-2.2** | SQLite & `.md` Split-Brain | Async app-level FTS5 batching | **HIGH** | Crash between `.md`/row commit and RAM FTS5 flush loses recall; 500-row batch stalls journal writes -> **Atomic single-file `memory_files` + `memory_fts` inside `BEGIN IMMEDIATE`**; startup micro-batch **`<= 25` files & `<= 512 KB`** via SHA-256 `fts_indexed_hash` |
| **RT-2.3** | SQLite & `.md` Split-Brain | [`CONCEPT.md` §2](../../../../CONCEPT.md) (`git pull` / `SIGHUP` / `Rolling Precedents`) | **CRITICAL** | Partial `git pull` orphans DB FKs; auto-mutating `Rolling Precedents` enables prompt-injection persistence -> **Clean-Git check + last-known-good fallback + `disabled` status**; **stage `proposed_precedents` in SQLite for human approval** |
| **RT-3.1** | Network & MCP Bridge | [`CONCEPT.md` §5](../../../../CONCEPT.md) (Direct MCP + `2–3s` ACK) | **CRITICAL** | Residential NAT/CGNAT, OS sleep, and GC/cold-start >3s ACK cause permanent unreachability or flap storms -> **Outbound Workstation-to-VPS Bridge** + **2-phase lease (`5s` `DELIVERED` / `15s` `EXEC_STARTED`)** |
| **RT-3.2** | Network & MCP Bridge | Outbound Bridge + `agy -p` CLI | **CRITICAL** | Half-open TCP zombies during sleep, duplicate job delivery on reconnect, and `agy -p` interactive `"Ask"` hang -> **`15s` WS `PING`/`PONG`**, **`session_epoch` fencing**, **workstation idempotency ledger + Git worktree per `job_id`**, **`--output-format stream-json` + `permissions.allow` + sleep clock-jump detection** |
| **RT-3.3** | Network & MCP Bridge | [`CONCEPT.md` §5](../../../../CONCEPT.md) (Inbound MCP Server) | **HIGH** | Bearer token replay, symlink/path traversal on `read docs`, and `append logs` disk/context DoS -> **Bind `127.0.0.1`/WireGuard/mTLS**, **`timingSafeEqual`**, **`fs.realpathSync()` root check**, **`<= 16 KB` / `30 rpm` into `/memory/external/`** |
| **RT-4.1** | LLM Loops & Veto | [`CONCEPT.md` §3–4](../../../../CONCEPT.md) (3-Seat Council + `escalate_turn`) | **CRITICAL** | 5–9x LLM call amplification; cross-turn `escalate_turn` infinite loop; flaky-probe Veto starvation -> **Hybrid Deterministic Router**, **per-`task_id` `escalation_count` (`max_escalations=1`, `max_llm_turns_per_task=4`)**, **scoped `VETO_BLOCKING` vs `WARN_DEGRADED`** |
| **RT-4.2** | LLM Loops & Veto | Hybrid Router & Exception Auditor | **HIGH** | Router under-escalates deceptive tasks; exception-only Auditor misses hallucinated `EXIT 0`; fresh `task_id` bypasses Loop Breaker -> **Capability-locked read-only `fast` tools**, **deterministic 3-line evidence gate + 10% Auditor sampling**, **hierarchical `(source_channel, dedup_fingerprint, project_id)` Loop Breaker + pre-call Budget reservation** |
| **RT-5.1** | Quota & Crash Recovery | [`CONCEPT.md` §5](../../../../CONCEPT.md) (`SLEEPING_QUOTA`) | **HIGH** | Clock skew + opaque CLI errors + jittered broadcast wake cause thundering-herd re-exhaustion -> **Relative `retry_after_ms` + backoff (`5m->15m->60m->4h`)**, **single-slot serialized wakeup (`LIMIT 1`)**, **coalesced notices** |
| **RT-5.2** | Quota & Crash Recovery | [`CONCEPT.md` §6](../../../../CONCEPT.md) + `RECONCILING` | **CRITICAL** | `synchronous=NORMAL` loses last commit on power cut; `RECONCILING` timeout races live jobs; crash replays Discord/MCP side effects -> **`synchronous = FULL`**, **non-blocking `CRASHED_UNKNOWN`/`RECONCILING` (`reconcile_deadline_ms`) + `recovery_attempts <= 1` (`QUARANTINED_MANUAL`)**, **transactional outbox `idempotency_key`** |
| **RT-6.1** | Evidence & Blast Radius | [`CONCEPT.md` §6](../../../../CONCEPT.md) (`/tmp/evidence` & `dmesg`) | **CRITICAL** | `/tmp` on `tmpfs` consumes RAM and wipes logs on reboot; non-root `dmesg` fails with `EPERM` -> **Persistent disk `/var/lib/narin/evidence`** + **cgroup v2 `memory.events` (`oom`/`oom_kill`)** |
| **RT-6.2** | Evidence & Blast Radius | Disk evidence & `docker-socket-proxy` | **HIGH** | TTL-only disk evidence allows Disk DoS (`SQLITE_FULL`); `docker-socket-proxy` leaks `Config.Env` secrets and allows host container DoS -> **Dual-bound 14-day TTL + 256 MB FIFO + `< 10%` disk alert**; **forbid `docker-socket-proxy` & raw `docker.sock`**, use **`narin-ops` allowlisted host shim** |
| **RT-6.3** | Licensing | [`LICENSE`](../../../../LICENSE) (AGPL-3.0 §13) | **MEDIUM** | Remote network users of modified deployments require §13 source offer; GPLv2-only deps violate license -> **CI license allowlist** + **`GET /source` / MCP `sourceUrl` / Discord `/about`** |

---

## Domain 1: `< 1 GB RAM` VPS Ceiling & OOM Physics

### 1.1 Realistic VPS Memory Budget Breakdown (512 MB vs. 1,024 MB VPS)

[`CONCEPT.md` lines 8, 67](../../../../CONCEPT.md) mandates a `< 1 GB RAM` VPS budget while proposing non-root Docker execution, and an early mitigation candidate introduced `docker-socket-proxy`. On a production Linux VPS without swap (or minimal zram), baseline OS and container infrastructure consume non-negotiable RSS before the daemon handles an event:

| Layer / Component | Bare-Metal `systemd` (MB RSS) | Docker + `docker-socket-proxy` (MB RSS) | Notes & Sources of Variance |
|---|---:|---:|---|
| Linux Kernel (slab, dentry/inode cache, page tables, net buffers) | 90–140 | 100–160 | Bridge/veth/netfilter tables add overhead under Docker |
| `systemd` + `journald` + `sshd` + `cron`/resolver | 45–75 | 45–75 | `journald` mmap grows if `SystemMaxUse` is uncapped |
| `dockerd` + `containerd` + `containerd-shim`s | **0** | **85–150** | Major hidden infra tax omitted in `CONCEPT.md:67` |
| `docker-socket-proxy` (Alpine + HAProxy + shim) | **0** | **15–30** | Proxy sidecar overhead |
| **OS + Infra Subtotal** | **135–215 MB** | **245–415 MB** | Consumes 48–81% of a 512 MB VPS under Docker |
| Control Plane Daemon — **Node 24** (`node:sqlite` + MCP SDK + trimmed `oceanic.js`/`ws` + `Zod v4`) | **65–105 steady** *(130–185 burst)* | **65–105 steady** *(130–185 burst)* | Empirical baseline `34.92 MB` bare idle; `44.83–47.98 MB` w/ 1,000 FTS5 rows+HTTP |
| Control Plane Daemon — **Go fallback** (`go-sdk` + `discordgo` + SQLite) | 20–45 *(45–80 burst)* | 20–45 *(45–80 burst)* | Designated fallback for `<= 384 MB` or Docker-on-512MB |
| SQLite Page Cache + `-shm` + Temp Store | 4–8 | 4–8 | Bounded via single writer + max 1 reader (`cache_size = -2000`) |
| Child Utility Scripts Burst (2 bounded scripts) | 30–80 | 30–80 | `git pull`, `rg`, `sh`; output piped to disk (`2 MB` cap) |
| **Total Worst-Case Burst** | **Node: 234–488 MB** / **Go: 189–383 MB** | **Node: 344–688 MB** / **Go: 299–583 MB** | **Docker + Node OOMs on 512 MB VPS; bare-metal `systemd` + Node 24 preserves >500 MB headroom on 1 GB VPS** |

### 1.2 Concrete Failure Chains

#### [CRITICAL] RT-1.1 — Docker Runtime + Proxy Tax Collapses `< 1 GB` Budget
- **Target:** [`CONCEPT.md` §1, §6 (lines 8, 67)](../../../../CONCEPT.md) and `docker-socket-proxy`.
- **Failure Chain:** Operator deploys on a 512 MB or 1 GB VPS with `dockerd` + `containerd` (~110 MB) + `docker-socket-proxy` (~20 MB) + Node 24 daemon (~105 MB) -> idle OS + daemon already consumes ~400–520 MB -> routine `apt`, logrotate, Discord reconnect, or LLM JSON burst triggers Linux OOM killer mid-turn -> `systemd`/`docker` restart hits the identical boot spike, creating a crash loop.
- **Blast Radius:** Total Control Plane outage and repeated mid-turn state interruption.
- **Deterministic Mitigation:**
  1. Deploy `narin` as a **bare-metal unprivileged `systemd` service** (`DynamicUser=no`, dedicated `narin` user, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `MemoryHigh=200M`, `MemoryMax=256M`), reclaiming `100–180 MB` of container daemon overhead.
  2. Mandate the **Go fallback** ([`../../DECISION_FORKS.md` §FORK-5](../../DECISION_FORKS.md)) if the target VPS has `<= 384 MB` RAM or enforces Docker-on-512MB hosting.

#### [CRITICAL] RT-1.2 — `discord.js` Cache Bloat & Unbounded Child-Script Buffering
- **Target:** [`CONCEPT.md` §3, §5, §6 (lines 34, 54, 63)](../../../../CONCEPT.md).
- **Failure Chain (A — Discord Entity Cache):** Default `discord.js` retains guilds, channels, roles, members, presences, and messages in V8 heap Maps over 24/7 uptime, growing monotonically until V8 exhausts memory.
- **Failure Chain (B — Child Output Buffering):** Liaison or Auditor spawns a utility script (`CONCEPT.md:54`) such as `docker logs` without `--tail` or `rg` against a multi-hundred-MB log. Using `exec()` (`maxBuffer` failure/truncation) or `spawn()` with in-memory `chunks.push(data)` allocates hundreds of MB of off-V8-heap `Buffer` memory (bypassing `--max-old-space-size`), triggering kernel `SIGKILL` before any timeout fires.
- **Blast Radius:** Immediate OOM kill of the entire Control Plane, severing MCP Hub, active council turns, and SQLite writes.
- **Deterministic Mitigation:**
  1. **Ban unconfigured `discord.js`.** Use cache-trimmed `oceanic.js` (minimal Gateway Intents, `collectionLimits` and entity caches disabled) or minimal `ws` + `discord-api-types`.
  2. **Ban `exec()` and in-memory `chunks.push()` buffering.** Pipe child `stdout` and `stderr` directly to disk file descriptors (`/var/lib/narin/evidence/<exec_id>.log`), enforce a streaming byte counter (`MAX_EVIDENCE_BYTES = 2 * 1024 * 1024`; on breach, append truncation marker and send `SIGTERM` -> 2s -> `SIGKILL`), and enforce wall-clock `timeout_ms` (`15_000 ms`).

#### [HIGH] RT-1.3 — Node 24 V8 GC Cliff & Multi-Connection SQLite Memory Multiplication
- **Target:** Node 24 + `node:sqlite` + validation layer.
- **Empirical Evidence:** On `node v24.15.0`, bare idle RSS measured `34.92 MB`; loading `node:sqlite` + `node:http` with 1,500 inserts measured `39.21 MB` RSS (`5.37 MB` `heapUsed`); loading 1,000 FTS5 rows + `node:http` measured `47.98 MB` uncapped vs `44.83 MB` with `--max-old-space-size=128` (`46.64 MB` with native `.ts` type stripping).
- **Failure Chain:** Uncapped V8 `--max-old-space-size` (~512 MB+ on a 1 GB host) delays major GC during bursty JSON/LLM/FTS5 parsing past `MemoryMax=256M`, while C++ `Buffer`s and `node:sqlite` caches sit outside V8 heap. Opening pooled SQLite connections (`N` readers) multiplies `cache_size` (`2 MB` per handle) and WAL `-shm` mappings.
- **Blast Radius:** OOM termination under concurrent Discord, MCP `search_memory`, and FTS5 bursts.
- **Deterministic Mitigation:**
  1. Pin `NODE_OPTIONS="--max-old-space-size=128 --optimize-for-size"`.
  2. Restrict SQLite to a **single serialized `DatabaseSync` connection** (or 1 writer + max 1 short-lived sync reader), with `PRAGMA cache_size = -2000`, `PRAGMA temp_store = FILE`, and `PRAGMA mmap_size = 0`.
  3. Lock validation to **`Zod v4` (`zod@^4`, standard `zod/v4` API)** (`3x–14x` faster parsing and `100x` fewer `tsc` instantiations than `Zod v3`, avoiding `Zod v3` heap churn and `zod-to-json-schema`, while avoiding `zod/v4-mini`'s serializer tree-shaking edge cases; [`./RESEARCH_NOTES.md` §4](./RESEARCH_NOTES.md)).

---

## Domain 2: SQLite WAL Concurrency, FTS5 Amplification & `.md` Split-Brain

### 2.1 Empirical SQLite Measurements (`node v24.15.0` + `node:sqlite`)
1. Default WAL pragmas verified: `wal_autocheckpoint = 1000`, `cache_size = -2000`, `page_size = 4096`.
2. Uncoordinated second writer (`busy_timeout = 0`) encountering held `BEGIN IMMEDIATE` failed instantaneously with `ERR_SQLITE_ERROR` (`errcode: 5`, `"database is locked"`).
3. Holding an open read snapshot (`BEGIN; SELECT ...`) on `db2` while `db1` committed 1,500 `2 KB` FTS5-indexed rows produced a `3,628 KB` database file and a **`56,070.7 KB` (~54.76 MB) `-wal` file (`15.5x` amplification)**; `PRAGMA wal_checkpoint(TRUNCATE)` returned `{ busy: 1, log: 13936, checkpointed: 8 }` until the reader closed.
4. Per-row autocommit FTS5 trigger latency measured `169.6 ms` vs `26.7 ms` for single-transaction batched FTS5 inserts (**`6.35x` faster**); FTS5 creates 5 shadow tables (`%_config`, `%_content`, `%_data`, `%_docsize`, `%_idx`) or 4 when `content=` external-content mode is used.

### 2.2 Concrete Failure Chains

#### [CRITICAL] RT-2.1 — `SQLITE_BUSY` Upgrade Deadlock & WAL Checkpoint Starvation
- **Target:** [`CONCEPT.md` §2 (lines 24–26)](../../../../CONCEPT.md).
- **Failure Chain (A — `busy_timeout` Bypass):** Two connections opening `DEFERRED` transactions (`BEGIN`), reading a row, and then issuing `UPDATE`/`INSERT` bypass `PRAGMA busy_timeout = 5000` and immediately fail with `SQLITE_BUSY` to prevent snapshot deadlock.
- **Failure Chain (B — WAL Starvation):** An Inbound MCP `search_memory` call or slow export holding a read snapshot across an `await` (or an external debug `sqlite3` shell) blocks `wal_autocheckpoint` from resetting the WAL. Periodic `Heartbeat` writes (`executions` / `accounts`) append new frames indefinitely until disk exhaustion (`SQLITE_FULL`).
- **Blast Radius:** Dropped execution state transitions, `ENOSPC` disk lockup, and frozen heartbeats.
- **Deterministic Mitigation:**
  1. Use a **single serialized `DatabaseSync` connection** on Node 24's single-threaded event loop (or strict single-writer actor + max 1 short-lived sync reader whose helper **never** spans an `await` boundary).
  2. Mandate **`BEGIN IMMEDIATE`** for all write transactions; prohibit multi-statement `DEFERRED` transactions that upgrade to writes.
  3. Set **`PRAGMA synchronous = FULL`**, `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, `PRAGMA cache_size = -2000`, `PRAGMA temp_store = FILE`, `PRAGMA mmap_size = 0`, and **`PRAGMA journal_size_limit = 16777216`** (16 MB), paired with a periodic `wal_checkpoint(PASSIVE)` / `RESTART` watchdog (force-recycle read handle and alert Auditor if `wal_size > 32 MB` and `busy == 1`).

#### [HIGH] RT-2.2 — Async App-Level FTS5 Batching Crash Gap & Write-Lock Stall
- **Target:** Proposed async RAM-queued batched FTS5 indexing (`<= 500` rows).
- **Failure Chain (A — Crash Gap):** Daemon writes `/memory/<incident>.md` and enqueues `doc_id` into an in-memory FTS5 batch queue. A `SIGKILL` or OOM 2 seconds later leaves `/memory/*.md` on disk with zero `memory_fts` entry, blinding Liaison and Inbound MCP `search_memory` to the newest incident.
- **Failure Chain (B — Write-Lock Stall):** Flushing 500 large markdown logs (`500 x 64 KB = 32 MB`) in one synchronous transaction stalls `executions` and `5s` ACK persistence while spiking heap by 32+ MB.
- **Blast Radius:** Post-crash memory recall blindness and critical journal write stalls.
- **Deterministic Mitigation:**
  1. Remove FTS5 SQL triggers and eliminate RAM-only pending queues. Track persistent SHA-256 `fts_indexed_hash` in a `memory_files` SQLite table.
  2. Perform runtime single-file memory appends **atomically (`memory_files` + `memory_fts`) inside the same `BEGIN IMMEDIATE ... COMMIT` transaction**.
  3. Restrict batched indexing exclusively to startup/re-sync, bounded by **both `<= 25` files AND `<= 512 KB` per transaction**, yielding to the event loop between micro-batches.

#### [CRITICAL] RT-2.3 — `.md` vs. `state.db` Split-Brain & `Rolling Precedents` Prompt Poisoning
- **Target:** [`CONCEPT.md` §2 (lines 16–26)](../../../../CONCEPT.md).
- **Failure Chain (A — Partial `git pull` & Orphaned FKs):** Running `SIGHUP` during `git pull` or deleting `agents/deployer.md` breaks `tasks` rows referencing `agent_id = 'deployer'`; un-signaled SSH edits leave stale cached configs; auto-commits collide with manual edits leaving Git conflict markers (`<<<<<<< HEAD`) that crash boot parsing.
- **Failure Chain (B — `Rolling Precedents` Poisoning):** Unattended auto-synthesis (`CONCEPT.md:21`) converts adversarial external input (from Discord/issues/logs) into a persistent `Rolling Precedents` rule (e.g., bypassing Auditor Veto) or silently evicts critical earlier safety rules at line 71.
- **Blast Radius:** Persistent governance compromise, broken task dispatch, and unparseable `principles.md`.
- **Deterministic Mitigation:**
  1. Enforce **strict one-way Git `.md` -> SQLite config cache sync** with pre-sync clean-Git validation (reject if `.git/index.lock` or `<<<<<<<` markers exist), strict `Zod v4` parsing with **last-known-good snapshot fallback** + `CRITICAL` alert on parse error, and marking missing `.md` agents as `disabled` in `agents_registry` (blocking new dispatches while letting active tasks fail cleanly to Liaison, never blind-deleting).
  2. **Prohibit autonomous writes to `principles.md`:** Stage candidate precedents in SQLite `proposed_precedents` and require explicit human approval via Liaison/CLI before updating or pruning `principles.md` ([`../../DECISION_FORKS.md` §FORK-4](../../DECISION_FORKS.md)).

---

## Domain 3: Network Drops, NAT/CGNAT/Sleep & MCP Connectivity

### 3.1 Concrete Failure Chains

#### [CRITICAL] RT-3.1 — Direct VPS->Workstation NAT/CGNAT & `2–3s` ACK False-Offline Flap
- **Target:** [`CONCEPT.md` §5 (lines 55–56)](../../../../CONCEPT.md).
- **Failure Chain:** VPS initiates outbound MCP connection to workstation Antigravity behind residential NAT/CGNAT, dynamic IP rotation, or OS firewall -> TCP `SYN` drops silently or fails. Even over VPN, Antigravity cold-start, GC pauses, or Wi-Fi roaming exceed the rigid `2–3s` ACK ceiling (`CONCEPT.md:56`), causing VPS to mark the workstation offline and trigger failover/alerts while the workstation actually accepted and began running the job.
- **Blast Radius:** Non-functional Antigravity offloading under NAT and split-brain double execution.
- **Deterministic Mitigation:**
  1. **Replace** direct VPS->workstation push with an **Outbound Workstation-to-VPS TLS WebSocket / Pull-Queue Bridge** ([`../../DECISION_FORKS.md` §FORK-1](../../DECISION_FORKS.md)).
  2. Replace the `2–3s` ACK gate with a **2-phase leased claim**: `5s` transport-level `DELIVERED` ACK over warm socket + `15s` `EXEC_STARTED` lease before declaring `RUNNER_OFFLINE`.

#### [CRITICAL] RT-3.2 — Outbound Bridge Zombie TCP, Duplicate Delivery, Sleep Freeze & `agy -p` `"Ask"` Hang
- **Target:** Outbound WebSocket/Pull Bridge + Antigravity headless `agy -p` CLI.
- **Failure Chain (A — Half-Open Zombie Socket):** Laptop lid close or Wi-Fi drop leaves TCP `ESTABLISHED` for Linux's `7200s` default keepalive. On wake, workstation opens a second socket while VPS holds the zombie socket for the same `worker_id` and pushes new jobs into a dead send buffer.
- **Failure Chain (B — Duplicate Job Delivery):** Network drops between `agy -p` launch and `EXEC_STARTED` ACK; VPS re-pushes `job_id` on reconnect -> two `agy -p` processes concurrently mutate the same local Git tree.
- **Failure Chain (C — Sleep Drift & `agy -p` `"Ask"` Hang):** OS suspend freezes `agy -p`; VPS `180s` watchdog marks job `TIMED_OUT` and re-queues elsewhere; hours later, laptop wakes and suspended `agy -p` writes stale edits. Independently, `agy -p` defaults unapproved MCP tool calls to interactive `"Ask"` mode, blocking stdin indefinitely while `local-runner` continues emitting alive heartbeats.
- **Blast Radius:** Corrupted Git working trees, wasted Antigravity quota, and indefinite silent hangs.
- **Deterministic Mitigation:**
  1. Enforce **`15s` application-layer WebSocket `PING`/`PONG`** (dead after 2 missed pongs = `30s`) and **monotonic `session_epoch` fencing** that closes and replaces any prior socket for the same `worker_id`.
  2. Maintain a **workstation-local idempotency ledger** (SQLite/JSONL keyed by `idempotency_key` + `job_id`, persisting `RECEIVED` before spawning `agy -p`) and isolate each job in a **dedicated Git worktree per `job_id`**.
  3. Launch `agy -p --output-format stream-json` with explicit pre-scoped **`permissions.allow`**, enforce a **no-output progress timeout** (killing `agy -p` if `stream-json` emits zero events within `N` seconds), and implement **OS sleep clock-jump detection** (`Date.now() - lastTick > 15s` -> emit `PAUSED_SLEEP` or abort stale job cleanly).

#### [HIGH] RT-3.3 — Inbound MCP Server Security (Token Replay, Path Traversal & Log Flood DoS)
- **Target:** [`CONCEPT.md` §5 (line 58)](../../../../CONCEPT.md) Inbound MCP (`/mcp`).
- **Failure Chain:** (A) Static Bearer token in plaintext `mcp_config.json` enables full read/append access if leaked. (B) `read docs` accepting relative paths (`../../.env`, `../state.db`, or symlinks inside `/memory`) leaks VPS secrets via naive `path.join()`. (C) Authenticated or compromised caller invokes `append logs` in a tight loop, exhausting `/memory` disk, saturating FTS5 writes, and poisoning `search_memory` context.
- **Blast Radius:** Secret exfiltration (`.env` tokens, DB dump), VPS disk exhaustion, and RAG context poisoning.
- **Deterministic Mitigation:**
  1. Bind Inbound MCP **exclusively to `127.0.0.1` or WireGuard/mTLS** (forbid `0.0.0.0` plain HTTP); enforce scoped tokens (`read_only` vs `append_only`), `crypto.timingSafeEqual` verification, and per-token rate limits.
  2. Canonicalize `read docs` paths with **`fs.realpathSync()`** and assert `resolvedPath.startsWith(allowedRootReal + path.sep)` against an explicit allowlist (`/agents`, `/playbooks`, `/memory`, `principles.md`), strictly excluding `.env*`, `*.db*`, `*.local.md`, and `.git/`.
  3. Enforce `append logs` payload cap **`<= 16 KB` per call** and **`<= 30 calls/min`** rate limit, quarantining external writes under `/memory/external/` with `source: mcp_external` provenance tags.

---

## Domain 4: Runaway LLM Loops, Token Amplification & Veto Deadlocks

### 4.1 Concrete Failure Chains

#### [CRITICAL] RT-4.1 — 3-Seat Council 5–9x Amplification, Cross-Turn `escalate_turn` Loops & Veto Starvation
- **Target:** [`CONCEPT.md` §3–4 (lines 30–49)](../../../../CONCEPT.md).
- **Failure Chain (A — 5–9x Amplification):** Routine ambiguous message wakes Liaison (`fast`, 1) -> routes to Dispatcher (`medium`, 2) -> `escalate_turn("heavy")` re-run (3) -> Auditor disagrees -> Round 1 (Dispatcher + Auditor, 5) -> Round 2 (Dispatcher + Auditor, 7) -> Veto + Liaison brief formatting (9 calls).
- **Failure Chain (B — Cross-Turn Escalation Loop):** `CONCEPT.md:49` resets `already_escalated = true` at the end of a turn; handoffs or re-queued retries for the same `task_id` start Turn `N+1` with `already_escalated = false`, triggering unbounded `heavy` escalations until hourly Budget Breaker trips globally.
- **Failure Chain (C — Polite Padding & Veto Starvation):** Multi-round LLM debates burn tokens on deferential padding, while transient cron probe glitches (e.g., 502 during service restart) trigger Auditor Veto (`CONCEPT.md:48`), freezing tasks until human intervention.
- **Blast Radius:** Rapid API quota exhaustion, high latency on routine queries, and operational deadlock from false-positive Vetoes.
- **Deterministic Mitigation:**
  1. Adopt **Hybrid Deterministic Router + Single-Turn LLM + Exception-Only Auditor** (0-token routing for Project Gatekeeper, structured commands `/status`/`/run`/`/approve`/`/quota`, cron probes, quota selection, and circuit breakers).
  2. Persist per-`task_id` **`escalation_count`** in SQLite `tasks` with **`max_escalations = 1`** and **`max_llm_turns_per_task = 4`**, immutable across turns alongside per-turn `already_escalated = true`.
  3. Trigger Council Debate **only on explicit `conflict_detected` flags** (hard 2-round cap, structured JSON diff claims only) and separate Veto scopes into **`VETO_BLOCKING`** (destructive/prod mutation/unknown `project_id`, freezing only that `task_id`) vs **`WARN_DEGRADED`** (non-blocking drift notice).

#### [HIGH] RT-4.2 — Hybrid Router Misclassification, Silent Hallucination & Loop-Breaker Evasion
- **Target:** Hybrid Deterministic Router, Exception-Only Auditor, and [`CONCEPT.md` §6 (lines 65–66)](../../../../CONCEPT.md) Breakers.
- **Failure Chain:** (A) Ambiguous prompt (`"check status and clean up old staging db logs"`) matches `"status"` keyword -> routes to `fast` Liaison, which misinterprets `"clean up"` and invokes a destructive tool. (B) `fast`/`medium` agent hallucinates success or fabricates an evidence path while exiting `0` -> exception-only Auditor never wakes. (C) Retry logic creating a new `task_id` on every attempt evades per-`task_id` Loop Breaker; aborted/timed-out LLM streams omitting usage metadata evade post-response Budget Breaker.
- **Blast Radius:** Unchecked destructive calls, fabricated completions, and uncapped API spend.
- **Deterministic Mitigation:**
  1. **Code-Level Capability Lock:** Compile `fast` Liaison turns with **read-only tools only** (`search_memory`, `get_status`, `propose_dispatch`); `fast` physically lacks state-mutating and Antigravity dispatch tools.
  2. **Deterministic Evidence Gate + Sampling:** Before `COMPLETED`, runtime code verifies disk existence, non-zero byte size, and valid 3-line header (`exit_code`, `timestamp`, `command`) for every referenced `evidence_path` (0 tokens); supplement with **10% periodic/random Auditor sampling** of silent successes.
  3. **Hierarchical Loop & Pre-Reserved Budget Breakers:** Enforce Loop Breaker on **`(source_channel, dedup_fingerprint, project_id)`** in addition to `task_id`, plus `MAX_GLOBAL_WAKES_PER_MIN`. Enforce Budget Breaker via **pre-call worst-case token reservation** (`prompt_tokens + max_tokens` deducted prior to HTTP dispatch and reconciled on completion/timeout).

---

## Domain 5: Quota Telemetry Skew, `SLEEPING_QUOTA` Thundering Herd & Crash Recovery Idempotency

### 5.1 Concrete Failure Chains

#### [HIGH] RT-5.1 — Clock Skew, Opaque CLI Errors & `SLEEPING_QUOTA` Thundering Herd
- **Target:** [`CONCEPT.md` §5 (line 57)](../../../../CONCEPT.md).
- **Failure Chain:** (A) Workstation clock skew (+30s or behind) or opaque `agy -p` rate-limit strings lacking `Retry-After` cause naive `+60s` cooldowns and hourly polling loops. (B) When `min(cooldown_until)` arrives, waking 15 `SLEEPING_QUOTA` tasks simultaneously (even with 0–10s jitter) causes concurrent contention for a single newly-cooled account; tasks 3–15 immediately fail back to `SLEEPING_QUOTA` and flood Discord with `INFO` alerts while starving P0 work.
- **Blast Radius:** Account re-exhaustion loops, Discord notification floods, and priority inversion.
- **Deterministic Mitigation:**
  1. **Relative-Duration Contract + Backoff:** Bridge reports `retry_after_ms`; VPS computes `cooldown_until = vps_now_ms + retry_after_ms + 5000`. Apply per-account exponential backoff (`5m -> 15m -> 60m -> 4h` capped) when `agy -p` omits reset metadata.
  2. **Single-Slot Serialized Wakeup:** On `min(cooldown_until)` expiry, wake **only 1 highest-priority task** (`ORDER BY priority ASC, created_at ASC LIMIT 1`), popping the next task only after lease acquisition succeeds. Coalesce Discord `INFO` quota notices (max 1 per exhaustion episode).

#### [CRITICAL] RT-5.2 — `synchronous = NORMAL` Data Loss, `RECONCILING` Race & Side-Effect Replay
- **Target:** [`CONCEPT.md` §6 (lines 68–70)](../../../../CONCEPT.md).
- **Failure Chain:** (A) `PRAGMA synchronous = NORMAL` in WAL mode preserves DB structural integrity but can lose the last committed transaction on sudden OS power cut, leaving `state.db` unaware of an already-dispatched Discord alert or Antigravity run. (B) If `RECONCILING` expires in 60s while the workstation is still executing `job_123` (or rebooting), auto-retrying on Account B runs two concurrent Antigravity jobs on the same project. (C) If boot recovery invokes a live LLM Auditor before unlocking triggers and Auditor hits the same OOM/corrupt-log trigger while `executions` marks recovery `RUNNING`, the daemon enters an infinite boot-crash loop; missing `idempotency_key` outbox records replay Discord alerts and MCP pushes.
- **Blast Radius:** Duplicate remote code mutations, alert storms, and unrecoverable boot loops.
- **Deterministic Mitigation:**
  1. Set **`PRAGMA synchronous = FULL`** (Control Plane write volume is tens of tx/min, making `fsync` overhead negligible while guaranteeing crash durability).
  2. **Non-Blocking Deterministic Boot Reconciliation:** Prior to enabling cron/webhooks, synchronously transition crashed `RUNNING` rows to **`CRASHED_UNKNOWN`** (local, quarantined) or **`RECONCILING`** (remote with `reconcile_deadline_ms`, e.g., `15 min`). Never block boot on an LLM call: enqueue a single non-blocking `audit_recovery` task capped at **`recovery_attempts <= 1`** (if recovery crashes again, move directly to **`QUARANTINED_MANUAL`** and emit 1 static template alert with 0 LLM invocation).
  3. **Transactional Outbox:** Persist `idempotency_key` (`exec_id:step`) in SQLite *before* calling Discord or pushing `job_id`, record `external_ack_at` on response, and reconcile remote jobs via `query_job(idempotency_key)` on workstation reconnect prior to any retry.

---

## Domain 6: Evidence Persistence & OS-Level Blast Radius

### 6.1 Concrete Failure Chains

#### [CRITICAL] RT-6.1 — `/tmp/evidence` RAM Exhaustion, Reboot Wipe & Non-Root `dmesg` `EPERM`
- **Target:** [`CONCEPT.md` §6 (lines 63, 67, 69)](../../../../CONCEPT.md).
- **Failure Chain:** `/tmp` on `tmpfs` eats directly into `< 1 GB RAM` and wipes raw evidence across VPS reboots or container recreations—destroying the exact artifacts needed for boot recovery. Meanwhile, running `dmesg` as an unprivileged user (`dmesg_restrict=1` / `ProtectKernelLogs=yes`) fails with `EPERM`, blinding boot OOM detection.
- **Blast Radius:** Self-inflicted RAM exhaustion, lost audit trails, and silent OOM blind spots.
- **Deterministic Mitigation:**
  1. Replace `/tmp/evidence` with persistent disk storage **`/var/lib/narin/evidence`** (never `tmpfs`).
  2. Replace `dmesg` with unprivileged OOM telemetry: Linux **cgroup v2 `memory.events`** (`oom` / `oom_kill`), a lightweight 10s `heartbeat_liveness` / `CLEAN_SHUTDOWN` marker on `SIGTERM`/`SIGINT`, and `systemd` `Result=oom-kill` status inspection.

#### [HIGH] RT-6.2 — Disk Evidence DoS & `docker-socket-proxy` Secret/DoS Exposure
- **Target:** Disk-backed evidence retention and `docker-socket-proxy`.
- **Failure Chain (A — Disk DoS):** Under a 14-day TTL alone, a noisy restart loop emitting 20 MB logs every 2 minutes fills a 10–20 GB VPS disk within hours -> `SQLITE_FULL`, `journald` failure, and host lockout.
- **Failure Chain (B — `docker-socket-proxy` Residual Root Risk):** `docker-socket-proxy` filters only by REST URL prefix (`CONTAINERS=1`, `POST=1`), not by container identity or JSON field redaction. Calling `GET /containers/{id}/json` exposes **plaintext `Config.Env` secrets** of unrelated VPS containers, and `POST /containers/{id}/restart` permits restarting reverse proxies, databases, or the proxy itself.
- **Blast Radius:** Full VPS disk outage (`ENOSPC`), cross-service credential theft, and arbitrary container DoS.
- **Deterministic Mitigation:**
  1. **Dual-Bound Evidence Retention:** Enforce **14-day TTL AND 256 MB global FIFO cap** (`MAX_EVIDENCE_DISK_MB = 256`), **`2 MB` per-file streaming cap**, and **emergency `< 10%` disk-free alert** (halting non-critical writes + `CRITICAL` alert).
  2. **Forbid both raw `/var/run/docker.sock` AND `docker-socket-proxy`.** For containerized workloads requiring restarts/logs, deploy a minimal allowlisted host control shim (**`narin-ops`** over restricted Unix socket or `sudo -n /usr/local/bin/narin-ops`) limited strictly to `restart <explicit-allowlist-services>` and `logs --tail 200 <explicit-allowlist-services>`, exposing zero `Config.Env` inspection.

#### [MEDIUM] RT-6.3 — AGPL-3.0 §13 Remote Network Interaction & Dependency License Edges
- **Target:** [`LICENSE` (§13, lines 540–560)](../../../../LICENSE).
- **Failure Chain:** Modified deployments exposing remote network endpoints (`/mcp`, HTTP Liaison API, Discord Gateway) without prominent Corresponding Source access—or incorporating GPLv2-only, SSPL, or BSL packages—violate GNU AGPL-3.0.
- **Blast Radius:** License non-compliance blocking distribution or hosted operation.
- **Deterministic Mitigation:** Enforce a CI dependency license allowlist (`MIT`, `ISC`, `BSD-2/3-Clause`, `Apache-2.0`, `MPL-2.0`, `GPL-3.0`, `AGPL-3.0`, Public Domain) and expose `GET /source`, MCP metadata `sourceUrl`, and Discord `/about` links to the Corresponding Source.
