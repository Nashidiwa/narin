# `narin` Exploratory Research & RFC Playbook

> **Scope & Provenance:** Reusable exploratory research, adversarial Red-Team critique, and non-blocking fork governance playbook extracted from legacy root governance. Governed by [`../../AGENTS.md`](../../AGENTS.md) (§2, §4), [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md) (§8), [`../../TASK_BOARD.md`](../../TASK_BOARD.md), and [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md). Hub index: [`./README.md`](./README.md).

---

## 1. Activation Scope & Research-Round Guardrails

- **When to Invoke:** Execute this playbook when opening a `v1.2+` or `v2` architectural proposal, evaluating a new problem brief, or running a dedicated multi-sub-phase exploratory `/teamwork` round. Routine `v1.0.0` implementation slices (`01`–`07`) operate under [`../../AGENTS.md`](../../AGENTS.md) §2–§3 and do NOT trigger this playbook's code freeze.
- **Research-Phase Strict Code Freeze:** During an active exploratory research round, do NOT modify production `src/` modules, alter `package.json` runtime dependencies, or commit implementation artifacts. Temporary verification probes used strictly to validate architectural hypotheses must be removed (or explicitly approved via package exception) before the research round closes.
- **Autonomy Over Problem Briefs & Draft RFCs:** Treat incoming problem briefs and draft RFCs (`docs/rfcs/RFC-XXXX-kebab-title.md`) as non-binding baselines open to challenge, refinement, or rejection—provided every proposed design satisfies:
  - The `< 1 GB RAM` VPS budget (`narin.service` `MemoryHigh=200M`, `MemoryMax=256M`, `--max-old-space-size=128 --optimize-for-size`; `narin-ops.service` `MemoryMax=64M` with `30s` idle-exit);
  - The `AGPL-3.0 §13` `Link` header + `/license` source offer duties and CI dependency license allowlist (`MIT`, `ISC`, `0BSD`, `Apache-2.0` with `NOTICE` bundling, `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0`, `GPL-3.0-only`, `GPL-3.0-or-later`, `AGPL-3.0-only`, `AGPL-3.0-or-later`, `CC0-1.0` / `Unlicense` Public Domain);
  - Deterministic security and blast-radius controls: 3-tier OS privilege separation via `narin-ops` Unix socket allowlist daemon + `LoadCredential=` + `PR_SET_DUMPABLE=0`, `cgroupv2` `nftables` + in-process `SafeEgressClient` SSRF/IMDSv2 guard, `tainted_context` quarantine, anti-DNS-rebinding (`Host`/`Sec-Fetch-Site`/`CSP`) on loopback UI, and human `/approve` gates.
- **Immutable Archive, Code-as-SSOT & Size Boundaries:** Never append to frozen [`./rounds/r1-r2/README.md`](./rounds/r1-r2/README.md) (`docs/research/rounds/r1-r2/`) or [`./rounds/r5/README.md`](./rounds/r5/README.md). Updates to [`../blueprints/README.md`](../blueprints/README.md) (`docs/blueprints/v1.0.0/`) are prohibited outside controlled additive amendments explicitly authorized by [`../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md`](../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md) or pre-implementation security errata. **Code-as-SSOT:** Once a slice ships in `src/`, `src/` is the single source of truth for signatures, schemas, and queries; do not back-patch frozen blueprints for routine code refactors. All generated documentation must obey [`../../CONVENTIONS.md`](../../CONVENTIONS.md) §6.1 (100% pure technical English, hyperlink committed files only, format uncreated template paths as inline code) and §8 (`<= 46,080` bytes per file under `docs/`).

---

## 2. Mandatory `/teamwork` Research Workflow (4 Sequential Sub-Phases)

Execute exploratory research rounds in the following strict order:

1. **Sub-Phase 1 — Exploratory Research, RFC Evaluation & Red-Team Critique:**
   - Stage multi-slice `v1.2+` / `v2` proposals via [`../rfcs/README.md`](../rfcs/README.md) (`docs/rfcs/RFC-XXXX-kebab-title.md`) and record round exploration dossiers under `docs/research/rounds/<round>/` (creating a `README.md` hub once the round freezes).
   - Investigate competing technical approaches across storage, IPC/MCP transport, agent state machines, crash recovery, quota pooling, optional `ToolPackPort` extensions, ecosystem skills, and deployment security.
   - Assign a dedicated **Red-Team / Skeptic** role within `/teamwork` to actively attack both initial baselines and newly proposed designs against: `< 1 GB RAM` cgroup ceilings, SQLite WAL concurrency locks, network drops/zombie WS leases, runaway LLM/token/quota-retry loops, secret custody (`LoadCredential=` vs `EnvironmentFile`, `/proc/<pid>/environ`), symlink/path-traversal & `O_EXCL` atomic file creation, `DISPATCHING`-first crash recovery & outbox idempotency, DNS-rebinding & SSRF redirect/IPv6-mapped bypasses, `tainted_context` propagation & fail-closed tool policy matrices, and supply-chain/license hygiene (`0BSD`/SPDX, `.npmrc` `omit=optional`).
   - Log every decision (**adopted, modified, or rejected**) with technical trade-offs, stage unresolved forks in [`./DECISION_FORKS.md`](./DECISION_FORKS.md), and mint immutable Architecture Decision Records (`ADR-0031+`) in [`../adr/README.md`](../adr/README.md).
2. **Sub-Phase 2 — Target Architecture, Conventions & Domain Docs:**
   - Synthesize accepted architectural changes into [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md) (component boundaries, state machines, data flows, failure recovery; `<= 32,768` B, `<= 280` NE lines).
   - Update [`../../CONVENTIONS.md`](../../CONVENTIONS.md) with coding, `Zod v4` validation, vertical-slice DAG, SQLite/I/O, testing, `.agents/skills/` precedence, and Markdown standards (`<= 28,672` B, `<= 280` NE lines).
   - Update [`../catalogs/README.md`](../catalogs/README.md) and [`../ops/README.md`](../ops/README.md) while respecting the split thresholds and `kebab-case.md` taxonomies in [`../../CONVENTIONS.md`](../../CONVENTIONS.md) §8.3.
3. **Sub-Phase 3 — Sequential Versioned Roadmap & `TASK_BOARD.md` Index:**
   - Decompose target-version implementation into strictly ordered vertical-slice execution files inside `docs/roadmap/<version>/` (linked from [`../roadmap/README.md`](../roadmap/README.md)), keeping root [`../../TASK_BOARD.md`](../../TASK_BOARD.md) strictly as a thin high-level milestone index (`<= 15,360` B, `<= 120` NE target, `200` NE hard cap).
   - Every roadmap slice file must specify exact `Prerequisites`, `Deliverables`, and deterministic `Verification` criteria and stay `<= 46,080` bytes.
   - When an existing release reaches `COMPLETE` sign-off, apply the Release-Lifecycle Compaction Rule in [`../../TASK_BOARD.md`](../../TASK_BOARD.md) before opening the next active slice table.
4. **Sub-Phase 4 — Versioned Contract-Intent Blueprints (Zero Speculative Pseudo-Code):**
   - Produce compact (`<= 550` lines, `<= 28,672` B) **contract-intent** blueprints inside `docs/blueprints/<version>/` (`v1.1+`, `v1.2+`, `v2`) before implementation begins: additive SQLite schema delta requirements (`PRAGMA user_version >= 2`), port/wire/config invariants, security/failure-mode guarantees, and deterministic acceptance criteria.
   - Do **NOT** author speculative future TypeScript implementations, full copy-paste SQL/DDL dumps, or duplicate YAML config templates in post-`v1.0.0` blueprints; reference existing `src/` (or `v1.0.0` seams) and define only the behavioral delta.
   - Register all new blueprint files in the [`../blueprints/README.md`](../blueprints/README.md) Reading Matrix without mutating frozen `v1.0.0` contracts.

---

## 3. Non-Blocking Decision Fork Protocol ("Batch & Continue")

Whenever an exploratory research stream encounters an ambiguous technical fork requiring human judgment:

1. Stage the fork in [`./DECISION_FORKS.md`](./DECISION_FORKS.md) §3 (`FORK-12+`) marked with `` `BLOCKED_ON_USER` `` status, documenting at least two candidate options, explicit pros/cons, and a recommended default.
2. **Do NOT halt unrelated research streams.** Continue advancing all unblocked modules, evaluations, and sub-phases until every active stream either completes or reaches its own decision fork.
3. Present all accumulated open forks together in a single consolidated brief for human sign-off; once approved, record the immutable ADR in [`../adr/README.md`](../adr/README.md) and compact the resolved fork into a 1-line index row in [`./DECISION_FORKS.md`](./DECISION_FORKS.md) §2.

---

## 4. Mandatory Research Round Exit Gate

Before closing or freezing any exploratory research round, verify all six gates and record the empirical pass summary:

1. **Code Freeze Verified:** `git status` shows `.md` documentation changes only (any temporary research probes deleted or explicitly approved).
2. **Zero Speculative Pseudo-Code:** New `docs/blueprints/<version>/` specs describe contract intent and delta invariants only (zero copy-paste TypeScript, SQL DDL dumps, or YAML duplicates).
3. **Schema & Config Empirical Verification:** Any SQLite DDL/migration deltas or YAML config templates touched during the round compile cleanly under Node 24 LTS (`node:sqlite` + parser check).
4. **Size & Line Budgets:** All modified overview docs and blueprints satisfy [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md) and [`../../CONVENTIONS.md`](../../CONVENTIONS.md) §8 (`<= 46,080` B docs ceiling; `<= 550` lines / `<= 28,672` B per blueprint).
5. **Link & Anchor Integrity:** Zero broken relative Markdown file links and zero broken GFM heading anchors across the repository.
6. **Forks & Hub Closure:** Every architectural decision is recorded as an immutable ADR + compacted into [`./DECISION_FORKS.md`](./DECISION_FORKS.md) §2 (or staged as `` `BLOCKED_ON_USER` `` in §3), and the frozen round `README.md` hub is registered in [`./README.md`](./README.md) and [`../../README.md`](../../README.md).
