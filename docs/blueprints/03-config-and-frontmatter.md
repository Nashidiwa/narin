# Blueprint 03 — Configuration, Frontmatter Schemas, `systemd` & `narin-ops`

> **Provenance:** Authoritative Sub-Phase 4 configuration, governance template, and host-hardening blueprint. Synthesized from [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md) (§1.1, §3.2, §3.4, §4.2, §4.3), [`../../CONVENTIONS.md`](../../CONVENTIONS.md) (§1.1, §2, §5, §6.2), [`../roadmap/v1/03-governance-and-memory.md`](../roadmap/v1/03-governance-and-memory.md), [`../roadmap/v1/06-channels-scheduler-hardening.md`](../roadmap/v1/06-channels-scheduler-hardening.md), and [`../research/DECISION_FORKS.md`](../research/DECISION_FORKS.md) (`AD-1`, `AD-2`, `AD-4`, `FORK-4`).

---

## 1. Frontmatter `Zod v4` Schemas (`03-governance-and-memory/frontmatter-schemas.ts`)

All Markdown files under `/agents`, `/playbooks`, `/memory`, and `principles.md` are parsed with `yaml` (`ISC`) and validated strictly via `Zod v4` (`import { z } from "zod/v4"`) `.safeParse()`. Unchecked `yaml.parse(...) as T` casts are banned.

```ts
import { z } from "zod/v4";

const KEBAB_ID_PATTERN = new RegExp("^[a-z0-9][a-z0-9-]{1,63}$");
const UTC_ISO_PATTERN = new RegExp("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$");
const MEMORY_TAG_PATTERN = new RegExp("^(project|topic|severity):[a-z0-9_-]+$");
const EVIDENCE_PATH_PATTERN = new RegExp("^/var/lib/narin/evidence/[a-zA-Z0-9._-]+\\.log$");

export const FAST_LIAISON_ALLOWED_TOOLS = [
  "search_memory",
  "get_status",
  "propose_dispatch"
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
  if (val.role === "liaison" && val.default_tier === "fast") {
    for (const tool of val.allowed_tools) {
      if (!FAST_READ_ONLY_TOOL_SET.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["allowed_tools"],
          message: `Tool "${tool}" is forbidden on fast liaison agents; only read-only tools are permitted`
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
  id: z.string().min(1).max(80),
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
  rule_text: z.string().min(10).max(240),
  rationale: z.string().min(10).max(400),
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  decided_by: z.string().min(1).nullable(),
  decided_at: z.int().min(0).nullable(),
  created_at: z.int().min(0)
}).meta({ id: "ProposedPrecedent", title: "Staged Rolling Precedent" });

export type AgentFrontmatter = z.infer<typeof AgentFrontmatterSchema>;
export type PlaybookFrontmatter = z.infer<typeof PlaybookFrontmatterSchema>;
export type MemoryFrontmatter = z.infer<typeof MemoryFrontmatterSchema>;
export type ProposedPrecedent = z.infer<typeof ProposedPrecedentSchema>;
```

---

## 2. Canonical Frontmatter & Governance Templates

### 2.1 `/agents/*.md` Template & Sync Invariants

- **Read-Only Tool Lock on `fast`:** `AgentFrontmatterSchema.superRefine` and `04/tool-registry.ts` restrict `default_tier === "fast"` Liaison agents exclusively to `search_memory`, `get_status`, and `propose_dispatch`. State-mutating or Antigravity dispatch tools are rejected at parse time and excluded from tool compilation.
- **Deletion & Corruption Safety (`03/git-sync.ts`):** Setting `enabled: false` or removing `/agents/<id>.md` updates `agents_registry.status = 'disabled'` instead of `DELETE`, preserving foreign keys on `tasks` and `executions`. Invalid YAML/Zod fails the file sync, retains `agents_registry.last_good_json`, and emits a `CRITICAL` alert.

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

- **Partitioning & Mutability:** `principles.md` contains strictly `## Core Rules` (20–30 lines, human-only immutable via Git) and `## Rolling Precedents` (capped at `<= 70` non-empty lines).
- **Staged Governance Gate (`FORK-4`):** Autonomous runtime writes to `principles.md` are banned. Agents and auditors stage candidate rules in SQLite `proposed_precedents` (`status = 'PENDING'`). Only human `/approve precedent <id>` or `POST /api/precedents/:id/approve` appends the bullet under `## Rolling Precedents`, prunes oldest bullets past the 70-line section cap, leaves `## Core Rules` byte-identical, writes via temp-file + `fsyncSync` + `renameSync`, and updates `proposed_precedents.status = 'APPROVED'`.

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

---

## 3. Runtime Configuration (`NarinConfigSchema` & `narin.config.yaml`)

### 3.1 `src/shared/config.ts` (`Zod v4`)

```ts
import { z } from "zod/v4";

const SHA256_HEX_PATTERN = new RegExp("^[a-f0-9]{64}$");
const SERVICE_NAME_PATTERN = new RegExp("^[a-z0-9][a-z0-9_.-]{0,63}$");

export const McpTokenConfigSchema = z.object({
  id: z.string().min(1).max(64),
  tokenSha256: z.string().regex(SHA256_HEX_PATTERN),
  scopes: z.array(z.enum(["read_only", "append_only", "bridge_worker"])).min(1)
});

export const NarinConfigSchema = z.object({
  stateDir: z.string().default("/var/lib/narin"),
  dbPath: z.string().default("/var/lib/narin/state.db"),
  evidenceDir: z.string().default("/var/lib/narin/evidence"),
  evidenceMaxBytes: z.int().default(2_097_152),
  evidenceMaxDiskBytes: z.int().default(268_435_456),
  evidenceTtlDays: z.int().default(14),
  minFreeDiskPercent: z.int().min(1).max(50).default(10),
  walWarnBytes: z.int().default(33_554_432),
  localScriptTimeoutMs: z.int().min(1000).default(15_000),
  maxConcurrentLocalScripts: z.literal(1).default(1),
  reconcileDeadlineMs: z.int().min(60_000).default(900_000),
  maxEscalations: z.literal(1).default(1),
  maxLlmTurnsPerTask: z.literal(4).default(4),
  http: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.int().min(1).max(65535).default(8443),
    tls: z.object({
      enabled: z.boolean().default(false),
      certPath: z.string().optional(),
      keyPath: z.string().optional(),
      caPath: z.string().optional()
    })
  }),
  mcp: z.object({
    sourceUrl: z.url(),
    appendLogsMaxBytes: z.literal(16_384).default(16_384),
    appendLogsRpm: z.int().min(1).max(60).default(30),
    tokens: z.array(McpTokenConfigSchema).min(1)
  }),
  bridge: z.object({
    pingIntervalMs: z.int().default(15_000),
    pongDeadMs: z.int().default(30_000),
    deliveredTimeoutMs: z.int().default(5_000),
    execStartedTimeoutMs: z.int().default(15_000),
    heartbeatStallMs: z.int().default(180_000)
  }),
  channels: z.object({
    discord: z.object({
      enabled: z.boolean().default(true),
      tokenEnvVar: z.string().default("DISCORD_BOT_TOKEN")
    }),
    http: z.object({
      enabled: z.boolean().default(true)
    }),
    cli: z.object({
      enabled: z.boolean().default(true)
    })
  }),
  llm: z.object({
    tierHourlyTokenLimits: z.object({
      fast: z.int().min(1000),
      medium: z.int().min(1000),
      heavy: z.int().min(1000)
    }),
    globalHourlyTokenLimit: z.int().min(1000)
  }),
  loopBreaker: z.object({
    taskMaxWakes: z.int().default(5),
    taskWindowMs: z.int().default(600_000),
    fingerprintMaxWakes: z.int().default(5),
    fingerprintWindowMs: z.int().default(900_000),
    globalMaxWakesPerMin: z.int().default(20)
  }),
  hostOps: z.object({
    transport: z.enum(["unix_socket", "sudo_cli"]).default("unix_socket"),
    socketPath: z.string().default("/run/narin-ops/ops.sock"),
    allowlistedServices: z.array(z.string().regex(SERVICE_NAME_PATTERN)).default(["narin.service"])
  })
}).superRefine((cfg, ctx) => {
  if (cfg.http.host === "0.0.0.0" && !cfg.http.tls.enabled) {
    ctx.addIssue({
      code: "custom",
      path: ["http", "host"],
      message: "Plain HTTP binding on 0.0.0.0 is forbidden; use 127.0.0.1 or enable WireGuard/mTLS"
    });
  }
}).meta({ id: "NarinConfig", title: "Narin Runtime Configuration" });

export type NarinConfig = z.infer<typeof NarinConfigSchema>;
```

### 3.2 `narin.config.yaml` Template

```yaml
stateDir: /var/lib/narin
dbPath: /var/lib/narin/state.db
evidenceDir: /var/lib/narin/evidence
evidenceMaxBytes: 2097152
evidenceMaxDiskBytes: 268435456
evidenceTtlDays: 14
minFreeDiskPercent: 10
walWarnBytes: 33554432
localScriptTimeoutMs: 15000
maxConcurrentLocalScripts: 1
reconcileDeadlineMs: 900000
maxEscalations: 1
maxLlmTurnsPerTask: 4
http:
  host: 127.0.0.1
  port: 8443
  tls:
    enabled: false
mcp:
  sourceUrl: https://git.example.org/org/narin
  appendLogsMaxBytes: 16384
  appendLogsRpm: 30
  tokens:
    - id: workstation-runner
      tokenSha256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
      scopes: [read_only, append_only, bridge_worker]
bridge:
  pingIntervalMs: 15000
  pongDeadMs: 30000
  deliveredTimeoutMs: 5000
  execStartedTimeoutMs: 15000
  heartbeatStallMs: 180000
channels:
  discord:
    enabled: true
    tokenEnvVar: DISCORD_BOT_TOKEN
  http:
    enabled: true
  cli:
    enabled: true
llm:
  tierHourlyTokenLimits:
    fast: 200000
    medium: 120000
    heavy: 80000
  globalHourlyTokenLimit: 300000
loopBreaker:
  taskMaxWakes: 5
  taskWindowMs: 600000
  fingerprintMaxWakes: 5
  fingerprintWindowMs: 900000
  globalMaxWakesPerMin: 20
hostOps:
  transport: unix_socket
  socketPath: /run/narin-ops/ops.sock
  allowlistedServices:
    - narin.service
```

---

## 4. `systemd` Unit (`narin.service`) & Node 24 V8 Flag Split

On Node.js `v24.15.0`, placing `--optimize-for-size` inside `NODE_OPTIONS` fails immediately with exit code `9`. Therefore, `NODE_OPTIONS` is restricted strictly to `NODE_OPTIONS="--max-old-space-size=128"`, while `--optimize-for-size` is passed directly on the `node` CLI inside `ExecStart`.

```ini
[Unit]
Description=narin Sentinel Control Plane and Dual-Role MCP Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=narin
Group=narin
DynamicUser=no
WorkingDirectory=/opt/narin
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=128
ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size /opt/narin/dist/app/daemon.js
Restart=on-failure
RestartSec=5s
TimeoutStopSec=25s

# Filesystem & Privilege Hardening
ProtectSystem=strict
ProtectHome=yes
NoNewPrivileges=yes
ProtectKernelLogs=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
PrivateTmp=yes
StateDirectory=narin
ReadWritePaths=/var/lib/narin

# Cgroup v2 Memory Ceiling (< 1 GB VPS Protection)
MemoryAccounting=yes
MemoryHigh=200M
MemoryMax=256M

[Install]
WantedBy=multi-user.target
```

---

## 5. `narin-ops` Host Operations Shim Allowlist Policy

Both `/var/run/docker.sock` and `docker-socket-proxy` are **strictly prohibited** (`AD-2`). When host service restarts or log inspections are required, `06-channels-scheduler-hardening/ops-shim.ts` communicates strictly over `/run/narin-ops/ops.sock` (`0o660`, group `narin-ops`) or `sudo -n /usr/local/bin/narin-ops` via `child_process.spawn` with `shell: false` and explicit argument arrays:

- **Permitted Commands Only:**
  1. `restart <allowlisted-service>`: `<allowlisted-service>` must match `^[a-z0-9][a-z0-9_.-]{0,63}$` and exist in `NarinConfig.hostOps.allowlistedServices`.
  2. `logs --tail <1..200> <allowlisted-service>`: integer `--tail` bounded strictly to `1..200`; rejects `--follow`, `-f`, paths, and shell metacharacters.
- **Explicitly Banned:** `/var/run/docker.sock`, `docker-socket-proxy`, `inspect` / `Config.Env` access, arbitrary `exec`, SQLite/volume mutations, and firewall commands.
