# `narin` Implementation Blueprints Hub

> **Scope & Provenance:** Versioned Sub-Phase 4 contracts, DDL, schemas, and recovery state machines for `narin`. Governed by [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md), [`../../TASK_BOARD.md`](../../TASK_BOARD.md), [`../roadmap/README.md`](../roadmap/README.md), and [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md).

---

## 1. Versioned Layout & Freeze Policy

| Version Directory | Status | Scope & Budget Rule | Hub Index |
|---|---|---|---|
| **`v1.0.0/`** | `FROZEN BASELINE` | 13 slice-aligned blueprints (`<= 550` lines and `<= 28,672` B each). Additive or breaking evolutions never append to `v1.0.0/`. | [`./v1.0.0/README.md`](./v1.0.0/README.md) |
| **`v1.1.0/`** | `RESERVED` | Deferred `v1.1.0` contracts (`workstation-playwright-e2e`, `interactive-web-liaison`) & Pass-2 DDL (`PRAGMA user_version >= 2`). | [`./v1.1.0/README.md`](./v1.1.0/README.md) |

- **New Version Rule:** Multi-slice `v1.1+` / `v2` contract evolutions require an accepted proposal in [`../rfcs/README.md`](../rfcs/README.md) + ADR in [`../adr/README.md`](../adr/README.md) before opening or populating a new version directory.

---

## 2. `v1.0.0` Slice `01`–`07` Reading Matrix

Each vertical slice loads only `2–4` compact blueprints (`<= 28 KB` each) instead of monolithic specifications:

| Slice (`docs/roadmap/v1.0.0/`) | Blueprints to Load (`docs/blueprints/v1.0.0/`) | Count | Primary Contracts Covered |
|---|---|---:|---|
| **01** ([`01-runtime-and-storage.md`](../roadmap/v1.0.0/01-runtime-and-storage.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`03b-runtime-config-schema.md`](./v1.0.0/03b-runtime-config-schema.md), [`04b-evidence-and-memory-sync.md`](./v1.0.0/04b-evidence-and-memory-sync.md) | 4 | 14-table DDL/PRAGMAs, `src/shared/ports.ts`, `NarinConfigSchema`, 512B offset-0 `evidence-store.ts` |
| **02** ([`02-guardrails-and-recovery.md`](../roadmap/v1.0.0/02-guardrails-and-recovery.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`04a-boot-recovery-outbox-breakers.md`](./v1.0.0/04a-boot-recovery-outbox-breakers.md) | 2 | `outbox_effects`/`loop_breaker_windows`/`budget_buckets` DDL, Boot Gate, Outbox, Loop/Budget Breakers |
| **03** ([`03-governance-and-memory.md`](../roadmap/v1.0.0/03-governance-and-memory.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`03a-frontmatter-and-governance.md`](./v1.0.0/03a-frontmatter-and-governance.md), [`04b-evidence-and-memory-sync.md`](./v1.0.0/04b-evidence-and-memory-sync.md) | 3 | `agents_registry`/`proposed_precedents`/`memory_*` DDL, YAML/Zod schemas & templates, FTS5 sync |
| **04** ([`04-llm-gateway-and-council.md`](../roadmap/v1.0.0/04-llm-gateway-and-council.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`04c-router-council-and-quota.md`](./v1.0.0/04c-router-council-and-quota.md) | 3 | `tasks`/`executions`/`council_debates` DDL, `LlmTransportPort`/`WorkerBridgePort`, Router, Council, Auditor |
| **05** ([`05-mcp-hub-and-quota-pool.md`](../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md)) | [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`02b-inbound-mcp-and-http-api.md`](./v1.0.0/02b-inbound-mcp-and-http-api.md), [`02c-outbound-bridge-and-workstation.md`](./v1.0.0/02c-outbound-bridge-and-workstation.md), [`04c-router-council-and-quota.md`](./v1.0.0/04c-router-council-and-quota.md) | 4 | `WorkerBridgePort`/`WorkstationExecutorAdapter`, `/mcp`, `/bridge/ws`, `runner.ts` barrel, Quota Pool |
| **06** ([`06-channels-scheduler-hardening.md`](../roadmap/v1.0.0/06-channels-scheduler-hardening.md)) | [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`02b-inbound-mcp-and-http-api.md`](./v1.0.0/02b-inbound-mcp-and-http-api.md), [`03b-runtime-config-schema.md`](./v1.0.0/03b-runtime-config-schema.md), [`03c-systemd-and-narin-ops.md`](./v1.0.0/03c-systemd-and-narin-ops.md) | 4 | `ChannelAdapterPort`/`HostOpsShimPort`, `http-api.ts`, `narin.yaml`, `narin.service` + `narin-ops` |
| **07** ([`07-optional-packs-setup-ui.md`](../roadmap/v1.0.0/07-optional-packs-setup-ui.md)) | [`02d-optional-pack-contracts.md`](./v1.0.0/02d-optional-pack-contracts.md), [`03b-runtime-config-schema.md`](./v1.0.0/03b-runtime-config-schema.md), [`04d-taint-and-prod-deploy.md`](./v1.0.0/04d-taint-and-prod-deploy.md), [`04e-github-external-pr-gate.md`](./v1.0.0/04e-github-external-pr-gate.md) | 4 | `ToolPackPort` schemas, `packs.*`/`ui.dashboard`/`setup` config, `tainted_context`/deploy, `FORK-7` external PR |
