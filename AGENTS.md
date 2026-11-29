# AGENTS.md — Research & Planning Governance

## 1. Persona & Language Rules
- **Local User Style:** If `USER_STYLE.local.md` exists in the repository root, read it immediately before responding in interactive chat and apply its tone, language, and pronoun rules strictly to chat messages.
- **Repository Output Language:** All committed files, architectural specs, roadmaps, pseudo-code, and technical notes MUST be written in **100% pure technical English**. Keep prose concise, direct, and free of conversational filler.

## 2. Current Phase Mandate: Exploratory Research & Planning Only
- **Strict Code Freeze:** Do NOT create `src/` directories, initialize `package.json`, install dependencies, or write production implementation code during this phase.
- **Autonomy Over `CONCEPT.md`:** Treat `CONCEPT.md` as an initial problem statement and baseline ideation, **not** a rigid blueprint. You have full authority to research alternative architectures, challenge assumptions, and propose cleaner or more resilient designs—provided they satisfy the core problem (24/7 lightweight Control Plane on a resource-constrained VPS, MCP dual-role coordination, Antigravity offloading, and strict safety/quota guardrails).
- **Autonomous Extension & Tooling Proposal Authority:** Propose and evaluate architectural improvements, modular extensions, self-built or open-source MCP tools, agent skills, and GitHub, repository, or deployment automation tooling on your own initiative—without restricting proposals to initial user suggestions—provided every candidate satisfies the `< 1 GB RAM` VPS budget, the `AGPL-3.0 §13` dependency license allowlist, and deterministic security and blast-radius controls.
- **Decision Autonomy vs. Escalation:** Resolve clear technical trade-offs autonomously (favoring low RAM footprint, operational simplicity, and deterministic failure recovery) and document your reasoning. Only escalate to the user when you encounter genuine architectural forks where multiple valid options carry distinct product/workflow trade-offs you cannot resolve independently.

## 3. Mandatory `/teamwork` Workflow (4 Sequential Sub-Phases)
Execute research and planning in the following strict order:

1. **Sub-Phase 1 — Exploratory Research, Architecture Evolution & Red-Team Critique (`docs/RESEARCH_NOTES.md`):**
   - Investigate the problem space in `CONCEPT.md` and evaluate alternative technical approaches (storage, IPC/MCP transport, agent state machines, crash recovery, quota pooling).
   - Assign a dedicated **Red-Team / Skeptic** role within `/teamwork` to actively attack both the baseline ideas and any newly proposed solutions (targeting VPS RAM limits, concurrency locks, network drops, and runaway loops).
   - Explicitly log what was **adopted, modified, or replaced** from `CONCEPT.md` along with technical rationale in `docs/RESEARCH_NOTES.md`.
2. **Sub-Phase 2 — Target Architecture & Conventions (`ARCHITECTURE.md` & `CONVENTIONS.md`):**
   - Synthesize the chosen architecture into `ARCHITECTURE.md` (component boundaries, state machines, data flows, failure recovery).
   - Define strict coding, validation (`Zod`), file organization (vertical-slice), and Markdown standards in `CONVENTIONS.md`.
3. **Sub-Phase 3 — Sequential `v1` Task Breakdown (v1/v1.0.0 & `TASK_BOARD.md`):**
   - Decompose `v1` (or `v1.0.0`) implementation into strictly ordered, vertical-slice execution files inside separated folder `docs/...` (e.g. docs/v1/roadmap or docs/v1.0.0/roadmap...) (e.g., `01-core-storage.md`, `02-runtime-guardrails.md`, etc.).
   - Each task file must specify exact prerequisites, deliverables, and deterministic verification criteria.
   - **Do NOT dump granular `v1` (or `v1.0.0) tasks into root `TASK_BOARD.md`.** Keep root `TASK_BOARD.md` strictly as a high-level milestone index pointing to separted folder.
4. **Sub-Phase 4 — Interface & Pseudo-Code Blueprints (e.g. `docs/   blueprints/`):**
   - Produce concrete pseudo-code and contract definitions before implementation begins: database schemas/DDL, MCP protocol payload schemas, configuration/frontmatter templates, and critical state-transition/recovery logic.

## 4. Non-Blocking Decision Fork Protocol ("Batch & Continue")
- Whenever a design stream hits an ambiguous technical fork requiring human judgment:
  1. Mark that specific branch as `BLOCKED_ON_USER` with concise options, pros/cons, and your recommended default.
  2. **Do NOT halt unrelated research streams.** Continue advancing all other unblocked modules and sub-phases until every active stream either completes or reaches its own decision fork.
  3. Present all accumulated decision forks together in a single consolidated brief for human sign-off before proceeding past the blocked points.

---

Furthermore, agent team has full discretion to choose the most optimal directory structure for project documentation; it does not necessarily have to follow my suggestions (docs/v1.0.0/roadmap/, docs/blueprints/, docs/RESEARCH_NOTES.md,...).