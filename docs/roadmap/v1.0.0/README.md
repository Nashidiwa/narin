# `narin` `v1.0.0` Vertical-Slice Roadmap Hub

> **Hub & Provenance:** Authoritative index for the 7 sequential `v1.0.0` implementation slices (`01`–`07`). Up: [`../README.md`](../README.md) | Sibling: [`../v1.1.0/README.md`](../v1.1.0/README.md) | Blueprints: [`../../blueprints/README.md`](../../blueprints/README.md), [`../../blueprints/v1.0.0/README.md`](../../blueprints/v1.0.0/README.md) | Root: [`../../../TASK_BOARD.md`](../../../TASK_BOARD.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md).

---

## 1. Sequential `v1.0.0` Slice Index (`01`–`07`)

| Slice | Spec File | Modules & Owned SQLite Tables | Prerequisites |
|---|---|---|---|
| **01** | [`./01-runtime-and-storage.md`](./01-runtime-and-storage.md) | `src/shared/` (`9`) + `01` (`7`); owns `projects`, `tasks`, `executions`, `accounts`, `daemon_meta` (+ 14-table DDL) | `M1`–`M4` specs |
| **02** | [`./02-guardrails-and-recovery.md`](./02-guardrails-and-recovery.md) | `7` modules; owns `outbox_effects`, `loop_breaker_windows`, `budget_buckets` | Slice `01` |
| **03** | [`./03-governance-and-memory.md`](./03-governance-and-memory.md) | `7` modules; owns `agents_registry`, `proposed_precedents`, `memory_files`, `memory_fts` | Slices `01`–`02` (`FORK-4`) |
| **04** | [`./04-llm-gateway-and-council.md`](./04-llm-gateway-and-council.md) | `8` modules; owns `council_debates` | Slices `01`–`03` |
| **05** | [`./05-mcp-hub-and-quota-pool.md`](./05-mcp-hub-and-quota-pool.md) | `8` modules + `src/app/runner.ts`; operates `accounts`, `tasks`, `executions`, `outbox_effects`, `daemon_meta` | Slices `01`–`04` (`FORK-1`, `FORK-2`) |
| **06** | [`./06-channels-scheduler-hardening.md`](./06-channels-scheduler-hardening.md) | `6` modules + `src/app/{daemon,cli}.ts`; owns `schedules` | Slices `01`–`05` (`FORK-3`, `FORK-5`) |
| **07** | [`./07-optional-packs-setup-ui.md`](./07-optional-packs-setup-ui.md) | `7` modules + `guides/{en,vi}/` + `assets/`; `0` new SQLite tables | Slices `01`–`06` (`FORK-6`, `FORK-7`, `FORK-9`) |
