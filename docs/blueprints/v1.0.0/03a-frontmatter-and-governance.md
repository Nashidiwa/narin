# Blueprint 03a — Frontmatter `Zod v4` Schemas & Governance Templates

> **Provenance:** Split from legacy `Blueprint 03` (§1, §2) into frozen `v1.0.0` baseline ([`./README.md`](./README.md)). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/03-governance-and-memory.md`](../../roadmap/v1.0.0/03-governance-and-memory.md), [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-4`, `FORK-4`), and [`./01-database-schema.md`](./01-database-schema.md).

---

## 1. Frontmatter `Zod v4` Schemas (`03-governance-and-memory/frontmatter-schemas.ts`)

All Markdown files under `/agents`, `/playbooks`, `/memory`, and `principles.md` are parsed with `yaml` (`ISC`) and validated strictly via `Zod v4` (`import { z } from "zod/v4"`) `.safeParse()`. Unchecked `yaml.parse(...) as T` casts are banned.

```ts
import { z } from "zod/v4";

const KEBAB_ID_PATTERN = new RegExp("^[a-z0-9][a-z0-9-]{1,63}$");
const UTC_ISO_PATTERN = new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,6})?Z$");
const MEMORY_TAG_PATTERN = new RegExp("^(project|topic|severity):[a-z0-9_-]{1,54}$");
// Runtime validator checks configured NarinConfig.evidenceDir prefix; template regex reflects default path.
const EVIDENCE_PATH_PATTERN = new RegExp("^/var/lib/narin/evidence/[a-zA-Z0-9._-]+\\.log$");
const SINGLE_LINE_RULE_PATTERN = new RegExp("^[^#\\r\\n][^\\r\\n]{9,239}$");

const MEMORY_ID_PATTERN = new RegExp("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$");

export const FAST_LIAISON_ALLOWED_TOOLS = [
  "search_memory",
  "get_status",
  "propose_dispatch",
  "escalate_turn"
] as const;

const FAST_READ_ONLY_TOOL_SET = new Set<string>(FAST_LIAISON_ALLOWED_TOOLS);

export const AgentFrontmatterSchema = z.object({
  id: z.string().regex(KEBAB_ID_PATTERN),
  name: z.string().min(1).max(80),
  role: z.enum(["liaison", "dispatcher", "auditor", "worker"]),
  default_tier: z.enum(["fast", "medium", "heavy"]),
  allowed_tools: z.array(z.string().min(1)),
  triggers: z.array(z.string().min(1)),
  enabled: z.boolean(),
  version: z.int().min(1)
}).superRefine((val, ctx) => {
  if (val.default_tier === "fast") {
    for (const tool of val.allowed_tools) {
      if (!FAST_READ_ONLY_TOOL_SET.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["allowed_tools"],
          message: `Tool "${tool}" is forbidden on fast tier agents; only read-only tools and escalate_turn are permitted`
        });
      }
    }
  }
}).meta({ id: "AgentFrontmatter", title: "/agents/*.md Frontmatter" });

export const PlaybookFrontmatterSchema = z.object({
  id: z.string().regex(KEBAB_ID_PATTERN),
  title: z.string().min(1).max(120),
  domain: z.string().min(1).max(64),
  severity: z.enum(["info", "warn", "error", "critical"]),
  triggers: z.array(z.string().min(1)).min(1),
  required_evidence: z.boolean(),
  version: z.int().min(1)
}).meta({ id: "PlaybookFrontmatter", title: "/playbooks/*.md Frontmatter" });

export const MemoryFrontmatterSchema = z.object({
  id: z.string().regex(MEMORY_ID_PATTERN),
  timestamp: z.string().regex(UTC_ISO_PATTERN),
  tags: z.array(z.string().regex(MEMORY_TAG_PATTERN)).min(1),
  source: z.enum(["council", "local_script", "mcp_external", "human"]),
  project_id: z.string().min(1).max(64),
  evidence_path: z.string().regex(EVIDENCE_PATH_PATTERN).optional()
}).meta({ id: "MemoryFrontmatter", title: "/memory/**/*.md Frontmatter" });

export const ProposedPrecedentSchema = z.object({
  proposal_id: z.string().min(1).max(64),
  source_task_id: z.string().min(1).nullable(),
  source_exec_id: z.string().min(1).nullable(),
  rule_text: z.string().regex(SINGLE_LINE_RULE_PATTERN),
  rationale: z.string().min(10).max(400),
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  decided_by: z.string().min(1).nullable(),
  decided_at: z.int().min(0).nullable(),
  created_at: z.int().min(0)
}).meta({ id: "ProposedPrecedent", title: "Staged Rolling Precedent" });

export const PrinciplesDocSchema = z.object({
  coreRulesLines: z.array(z.string().min(1)).min(1),
  rollingPrecedentsLines: z.array(z.string().min(1)).max(70)
}).meta({ id: "PrinciplesDoc", title: "principles.md Structure" });

export type AgentFrontmatter = z.infer<typeof AgentFrontmatterSchema>;
export type PlaybookFrontmatter = z.infer<typeof PlaybookFrontmatterSchema>;
export type MemoryFrontmatter = z.infer<typeof MemoryFrontmatterSchema>;
export type ProposedPrecedent = z.infer<typeof ProposedPrecedentSchema>;
export type PrinciplesDoc = z.infer<typeof PrinciplesDocSchema>;
```

---

## 2. Canonical Frontmatter & Governance Templates

### 2.1 `/agents/*.md` Template & Sync Invariants

- **Read-Only Tool Lock on `fast`:** `AgentFrontmatterSchema.superRefine` and `04/tool-registry.ts` restrict `default_tier === "fast"` agents exclusively to `search_memory`, `get_status`, `propose_dispatch`, and `escalate_turn`. State-mutating or Antigravity dispatch tools are rejected at parse time and excluded from tool compilation.
- **Deletion & Corruption Safety (`03/git-sync.ts`):** Requires `/agents/<id>.md` filename stem to match frontmatter `id`. Setting `enabled: false` or removing `/agents/<id>.md` updates `agents_registry.status = 'disabled'` instead of `DELETE`, preserving foreign keys. Invalid YAML/Zod retains `agents_registry.last_good_json` (without marking `disabled`) and emits `CRITICAL`.

Copy-ready `/agents/liaison.md`:

````markdown
---
id: liaison
name: Sentinel Liaison
role: liaison
default_tier: fast
allowed_tools:
  - search_memory
  - get_status
  - propose_dispatch
  - escalate_turn
triggers:
  - discord_mention
  - http_command
  - cli_command
enabled: true
version: 1
---

# Sentinel Liaison

Handle operator triage on `fast` tier using read-only tools (`search_memory`, `get_status`, `propose_dispatch`). Escalate to `heavy` at most once per turn via `escalate_turn` when deep planning or code dispatch is justified.
````

### 2.2 `/playbooks/*.md` Template

Copy-ready `/playbooks/oom-recovery.md`:

````markdown
---
id: oom-recovery
title: Cgroup OOM Event Recovery Procedure
domain: runtime-storage
severity: critical
triggers:
  - cgroup_oom_kill_increment
  - missing_clean_shutdown_marker
required_evidence: true
version: 1
---

# Cgroup OOM Event Recovery Procedure

1. Read `/sys/fs/cgroup/.../memory.events` (`oom`, `oom_kill`) and `systemctl show -p Result narin.service` (never invoke `dmesg`, which is banned under `ProtectKernelLogs=yes`).
2. Compare `oom_kill` against persisted `daemon_meta` counters inside `BEGIN IMMEDIATE`.
3. Attach the bounded `narin-ops logs --tail 200 narin.service` output to `/var/lib/narin/evidence/<exec_id>.log` before summarizing recovery state.
````

### 2.3 `/memory/*.md` & `/memory/external/*.md` Templates (`fts_indexed_hash` Ownership)

- **`fts_indexed_hash` Storage Boundary:** `fts_indexed_hash` (SHA-256 of the canonical `.md` file bytes on disk) is computed by `03/memory-store.ts` and persisted strictly in SQLite `memory_files.fts_indexed_hash`, **never** inside YAML frontmatter.
- **Write Order & Exclusion:** `MemoryStore` writes the `.md` file atomically (`sibling temp + fsyncSync + renameSync`) before executing a single `BEGIN IMMEDIATE` commit updating `memory_files` and `memory_fts`. Files under `/memory/external/` are written solely by Inbound MCP `append_logs` (`<= 16 KB`, `<= 30 rpm`, `source: mcp_external`) and are explicitly excluded from static clean-Git checks.

Copy-ready `/memory/2026-11-28-oom-audit.md`:

````markdown
---
id: mem-2026-11-28-oom-audit
timestamp: 2026-11-28T06:10:00Z
tags: [project:narin, topic:ops, severity:warn]
source: council
project_id: narin
evidence_path: /var/lib/narin/evidence/exec_01j9x7m0a1.log
---

# OOM Telemetry Recovery Summary

Boot recovery observed a single `oom_kill` increment in cgroup v2 `memory.events` with missing `/var/lib/narin/CLEAN_SHUTDOWN`. One `local_script` execution transitioned to `CRASHED_UNKNOWN` (`recovery_attempts = 1`) and passed `audit_recovery` with verified evidence.
````

Copy-ready `/memory/external/ext-01j9x7m2k8.md`:

````markdown
---
id: ext-01j9x7m2k8
timestamp: 2026-11-28T06:15:30Z
tags: [project:narin, topic:bridge, severity:info]
source: mcp_external
project_id: narin
---

# Workstation Runner Handshake Log

Workstation runner established epoch 4 over `/bridge/ws` and verified local worktree cleanup for completed job `job_01j9x7m200`.
````

### 2.4 `principles.md` & Staged `proposed_precedents` (`FORK-4` Default)

- **Partitioning & Mutability:** `principles.md` contains strictly `## Core Rules` (10–30 lines, human-only immutable via Git) and `## Rolling Precedents` (capped at `<= 70` non-empty lines).
- **Staged Governance Gate (`FORK-4`):** Autonomous runtime writes to `principles.md` are banned. Agents and auditors stage single-line proposals in SQLite `proposed_precedents` (`status = 'PENDING'`). Only human `/approve precedent <id>` or `POST /api/precedents/:id/approve` (rejecting non-`PENDING` rows and deduplicating existing bullets for crash idempotency) appends the bullet under `## Rolling Precedents`, prunes oldest bullets past the 70-line cap, leaves `## Core Rules` byte-identical, writes via temp-file + `fsyncSync` + `renameSync`, and updates `proposed_precedents.status = 'APPROVED'`.

Copy-ready `principles.md` template:

````markdown
# Sentinel Operational Principles

## Core Rules

1. Never exceed the `< 1 GB RAM` envelope or bypass `MemoryMax=256M` limits.
2. Never place `--optimize-for-size` inside `NODE_OPTIONS`; pass it strictly on the `node` CLI.
3. Never open a second competing writer against `/var/lib/narin/state.db`.
4. Never use `O_APPEND` on evidence logs or `/tmp/evidence` paths; write exclusively inside `/var/lib/narin/evidence/`.
5. Never expose `.env*`, `*.db*`, `*.local.md`, or `.git/` through `read_docs`.
6. Never invoke `dmesg`; inspect cgroup v2 `memory.events` and `systemd` `Result=oom-kill`.
7. Never auto-retry expired `RECONCILING` remote jobs across Antigravity accounts; transition unconditionally to `QUARANTINED_MANUAL`.
8. Never replay `outbox_effects` rows with `external_ack_at IS NOT NULL`.
9. Never allow `fast` Liaison turns to compile state-mutating or dispatch tools.
10. Never allow autonomous runtime code to mutate `principles.md` directly (`FORK-4` gate).

## Rolling Precedents

- [2026-11-28] Always require a verified 512-byte offset-0 evidence header before transitioning any task to `COMPLETED`.
````

Staged `proposed_precedents` record payload example (`yaml`):

```yaml
proposal_id: prop_01j9x7n4z2
source_task_id: task_01j9x7m9b4
source_exec_id: exec_01j9x7m9c0
rule_text: "[2026-11-28] Treat workstation sleep clock jumps above 15000 ms as PAUSED_SLEEP without incrementing account opaque error backoff."
rationale: "Laptop suspend pauses wall-clock timers without indicating Antigravity quota exhaustion."
status: PENDING
decided_by: null
decided_at: null
created_at: 1795846530000
```
