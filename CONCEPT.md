# System Concept: Sentinel Control Plane & Dual-Role MCP Hub

> **Document Status: Non-Binding Problem Statement & Initial Ideation**
> This document outlines the core problem, operational goals, and an initial baseline direction. It is **NOT** a locked specification. Research agents are explicitly authorized to challenge, modify, simplify, or replace any proposed mechanism, storage pattern, or protocol herein if superior technical solutions exist for the stated constraints.

## 1. Core Vision & Constraints
- **Objective:** Build an always-on (24/7) lightweight Control Plane and Dual-Role MCP Hub running on a resource-constrained VPS to supervise, coordinate, and audit AI agents, tools, and software projects.
- **Resource Budget:** Target **< 1 GB RAM** footprint on the VPS. Zero heavy background database services (no PostgreSQL, MongoDB, or Redis).
- **Execution Philosophy:** Agents are stateless `.md` role/pipeline definitions stored on disk. They remain offline (0 quota burn) until awakened via external LLM APIs by deterministic event gates, perform their turn, persist state/evidence, and return to sleep.

---

## 2. Hybrid Storage Architecture (Markdown + SQLite)
Data is strictly split by mutation frequency and concurrency requirements:

1. **Static & Human-Readable Layer (`.md` + YAML Frontmatter, Git-tracked):**
   - **Agent Definitions (`/agents`):** Persona, pipeline rules, default model tier, allowed tools, and wake-up triggers.
   - **Department Playbooks (`/playbooks`):** Standard Operating Procedures (SOPs) and incident recovery runbooks.
   - **Governance Principles (`principles.md`):** User decision heuristics divided into:
     - `Core Rules` (~20–30 lines): Immutable laws editable only by the human owner.
     - `Rolling Precedents` (~70 lines): Auto-synthesized rulings from past human interventions, deduplicated and pruned chronologically when exceeding line caps.
   - **Long-Term Memory (`/memory`):** Tagged markdown logs (`tags: [project:x, topic:y, severity:z]`) indexed automatically into SQLite FTS5.

2. **Dynamic & Transactional Layer (`SQLite` in `WAL` mode + `FTS5`):**
   - Single `state.db` file providing ACID locking for concurrent agent writes with 0 MB background RAM overhead.
   - Core tables: `projects`, `tasks`, `executions` (Write-Ahead Execution Journal), `council_debates`, `accounts` (Antigravity quota pool), and `memory_fts` (full-text + tag search).

---

## 3. The 3-Seat Sentinel Council
Highest-level supervisory board acting as proxy PM/PO and infrastructure guardian:

1. **Liaison (Default Tier: `fast`):**
   - Multi-channel interface (Discord, CLI, custom HTTP/app).
   - Filters trivial Q&A and simple status lookups using offline memory/state without waking other agents.
   - Routes complex requests, multi-department tasks, or unresolved anomalies to the Council.
2. **Dispatcher / Architect (Default Tier: `medium`):**
   - Acts as technical PM/PO. Translates user goals into structured prompts, selects execution modes (`/teamwork`, `/orchestrator`, `/swarm`), and dispatches heavy project work to Antigravity via MCP.
   - **Project Gatekeeper:** Validates `project_id` against SQLite `projects`. If unrecognized and not explicitly flagged as a new project, halts dispatch and instructs Liaison to request human confirmation first.
3. **Auditor / Arbiter (Default Tier: `medium`):**
   - Runs scheduled `prod` environment patrols via cron, verifies pointer-based evidence logs, and monitors API quota burn.
   - Holds **Veto** authority during Council deadlocks and leads discrepancy investigations when `.md` state diverges from real-world system state.

---

## 4. Council Deliberation & Dynamic Model Escalation
- **Asynchronous Debate Protocol:** Sentinels communicate via shared incident/decision minutes in SQLite/Markdown. Capped at **maximum 2 debate rounds** to prevent polite token-burning loops.
- **Veto & Human Escalation:** If unresolved after 2 rounds—or if high-impact risks conflict with `principles.md`—Auditor/Arbiter evaluates all positions and exercises Veto if warranted. Veto freezes the affected task, generates a standardized incident brief, and triggers Liaison to notify the user while the system continues unrelated tasks or sleeps.
- **Early Handoff (`escalate_turn`):** Upon waking, any Sentinel evaluates task ambiguity and blast radius first. If high-risk, it immediately calls `escalate_turn(reason, target_tier="heavy")` to re-run the turn on a reasoning model, locked by an `already_escalated = true` flag to prevent escalation loops.

---

## 5. Execution Routing & MCP Bridge
- **VPS Local Subagents:** Reserved strictly for lightweight local operations (short utility scripts, log inspection, container restarts).
- **Antigravity Offloading (MCP Client):** All real software project development runs on Antigravity (local workstation) to consume Antigravity account quotas rather than VPS resources and API cost:
  - **Handshake & Heartbeat:** VPS sends task via MCP; Antigravity must acknowledge with `job_id` + `ACCEPTED` within 2–3 seconds (otherwise treated as offline/unreachable). During execution, Antigravity emits `Heartbeat` progress signals every 30–60 seconds (`planning`, `coding`, `testing`) to distinguish deep model reasoning from silent hangs/sleep.
  - **Quota Pool & Sleep Alarm:** Tracks Antigravity accounts and `cooldown_until` timestamps in SQLite. Rotates accounts upon quota exhaustion; when all accounts are depleted, transitions task to `SLEEPING_QUOTA`, schedules a wake-up alarm for `min(cooldown_until)`, and sends an `INFO` notice to the user.
- **Inbound MCP Server:** Exposes authenticated endpoints (Bearer token / private network) allowing external IDEs/agents to query `search_memory`, read docs, and append logs.

---

## 6. Evidence, Hard Guardrails & Crash Recovery
- **Pointer-Based Temp Evidence:** Agents/tools are prohibited from self-certifying completion without artifacts. Raw execution outputs are written to `/tmp/evidence` (14-day retention) with a mandatory 3-line header (`exit_code`, `timestamp`, `command`) and referenced by path in reports.
- **Code-Level Circuit Breakers:** Deterministic runtime guards independent of LLM reasoning:
  - *Loop Breaker:* Freezes any `task_id` exceeding $N$ wake-ups within $M$ minutes.
  - *Budget Breaker:* Cuts external API calls and sends a `CRITICAL` alert if hourly token/request thresholds are breached.
- **OS-Level Blast Radius Lock:** Control Plane runs as a non-root Docker user. Production recovery scripts are restricted via OS permissions to read-only log inspection and targeted container restarts (blocking destructive DB migrations, volume deletion, or firewall edits).
- **Write-Ahead Crash Recovery:** Before invoking any agent or MCP job, the daemon commits a `status = 'RUNNING'` row in SQLite `executions` and marks `COMPLETED`/`FAILED` only upon clean exit. On VPS boot, prior to enabling cron or webhooks, the daemon queries `executions WHERE status = 'RUNNING'`:
  - *0 rows (clean idle crash):* Inspects OS/container logs (`dmesg` for OOM), resumes normal operations, and sends a `WARN` report.
  - *$\ge 1$ rows (mid-execution crash):* Immediately quarantines affected `task_id`s to prevent duplicate side effects, wakes Auditor to audit local logs and query Antigravity MCP job state, and sends a `CRITICAL` incident report.