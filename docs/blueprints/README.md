# `narin` Implementation Blueprints Hub

> **Scope & Provenance:** Versioned Sub-Phase 4 contracts, DDL, schemas, and recovery state machines for `narin`. Governed by [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md), [`../../TASK_BOARD.md`](../../TASK_BOARD.md), [`../roadmap/README.md`](../roadmap/README.md), and [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md).

---

## 1. Versioned Layout & Freeze Policy

| Version Directory | Status | Scope & Budget Rule | Hub Index |
|---|---|---|---|
| **`v1.0.0/`** | `FROZEN + ADR-0028 SEAMS` | 13 slice blueprints (`<= 550` lines, `<= 28,672` B); `01`..`04e` audited baseline (`src/` becomes SSOT as each slice ships). | [`./v1.0.0/README.md`](./v1.0.0/README.md) |
| **`v1.1.0/`** | `RESERVED` | Deferred `v1.1.0` contracts (`workstation-playwright-e2e`, `interactive-web-liaison`). | [`./v1.1.0/README.md`](./v1.1.0/README.md) |
| **`v1.2.0/`** | `DRAFT / CONTRACT-INTENT ONLY` | 3 contract-intent stubs (`RFC-0001`: `user_version = 2`, `QuotaLedgerPort`, multi-provider router, multi-CLI scrubbing; zero speculative pseudo-code until `v1.0.0` + `v1.1.0` ship). | [`./v1.2.0/README.md`](./v1.2.0/README.md) |

- **New Version & Code-as-SSOT Rule:** Multi-slice `v1.1+` / `v2` contract evolutions require an accepted proposal in [`../rfcs/README.md`](../rfcs/README.md) + ADR in [`../adr/README.md`](../adr/README.md) before opening a new version directory. Deferred versions retain contract-intent specs only (zero speculative TypeScript/SQL pseudo-code); once each `v1.0.0` slice ships, `src/` and `*.test.ts` become the single source of truth for signatures and schemas.

---

## 2. `v1.0.0` Slice `01`–`07` Reading Matrix

Each vertical slice loads only `2–4` compact blueprints (`<= 28 KB` each) instead of monolithic specifications:

| Slice (`docs/roadmap/v1.0.0/`) | Blueprints to Load (`docs/blueprints/v1.0.0/`) | Count | Primary Contracts Covered |
|---|---|---:|---|
| **01** ([`01-runtime-and-storage.md`](../roadmap/v1.0.0/01-runtime-and-storage.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`03b-runtime-config-schema.md`](./v1.0.0/03b-runtime-config-schema.md), [`04b-evidence-and-memory-sync.md`](./v1.0.0/04b-evidence-and-memory-sync.md) | 4 | 14-table DDL/PRAGMAs, `src/shared/ports.ts`, `NarinConfigSchema`, 512B offset-0 `evidence-store.ts` |
| **02** ([`02-guardrails-and-recovery.md`](../roadmap/v1.0.0/02-guardrails-and-recovery.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`04a-boot-recovery-outbox-breakers.md`](./v1.0.0/04a-boot-recovery-outbox-breakers.md) | 2 | `outbox_effects`/`loop_breaker_windows`/`budget_buckets` DDL, Boot Gate, Outbox, Loop/Budget Breakers |
| **03** ([`03-governance-and-memory.md`](../roadmap/v1.0.0/03-governance-and-memory.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`03a-frontmatter-and-governance.md`](./v1.0.0/03a-frontmatter-and-governance.md), [`04b-evidence-and-memory-sync.md`](./v1.0.0/04b-evidence-and-memory-sync.md) | 3 | `agents_registry`/`proposed_precedents`/`memory_*` DDL, YAML/Zod schemas & templates, FTS5 sync |
| **04** ([`04-llm-gateway-and-council.md`](../roadmap/v1.0.0/04-llm-gateway-and-council.md)) | [`01-database-schema.md`](./v1.0.0/01-database-schema.md), [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`04c-router-council-and-quota.md`](./v1.0.0/04c-router-council-and-quota.md), [`04d-taint-and-prod-deploy.md`](./v1.0.0/04d-taint-and-prod-deploy.md#1-toolpackport-lazy-gating--tainted_context-runtime-guard-ad-10-ad-13) | 4 | `tasks`/`executions`/`council_debates` DDL, `LlmTransportPort`/`WorkerBridgePort`, Router, Council, Auditor, `tainted_context` guard |
| **05** ([`05-mcp-hub-and-quota-pool.md`](../roadmap/v1.0.0/05-mcp-hub-and-quota-pool.md)) | [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`02b-inbound-mcp-and-http-api.md`](./v1.0.0/02b-inbound-mcp-and-http-api.md), [`02c-outbound-bridge-and-workstation.md`](./v1.0.0/02c-outbound-bridge-and-workstation.md), [`04c-router-council-and-quota.md`](./v1.0.0/04c-router-council-and-quota.md) | 4 | `WorkerBridgePort`/`WorkstationExecutorAdapter`, `/mcp`, `/bridge/ws`, `runner.ts` barrel, Quota Pool |
| **06** ([`06-channels-scheduler-hardening.md`](../roadmap/v1.0.0/06-channels-scheduler-hardening.md)) | [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`02b-inbound-mcp-and-http-api.md`](./v1.0.0/02b-inbound-mcp-and-http-api.md), [`03b-runtime-config-schema.md`](./v1.0.0/03b-runtime-config-schema.md), [`03c-systemd-and-narin-ops.md`](./v1.0.0/03c-systemd-and-narin-ops.md) | 4 | `ChannelAdapterPort`/`HostOpsShimPort`, `http-api.ts`, `narin.yaml`, `narin.service` + `narin-ops` |
| **07** ([`07-optional-packs-setup-ui.md`](../roadmap/v1.0.0/07-optional-packs-setup-ui.md)) | [`02d-optional-pack-contracts.md`](./v1.0.0/02d-optional-pack-contracts.md), [`03b-runtime-config-schema.md`](./v1.0.0/03b-runtime-config-schema.md), [`04d-taint-and-prod-deploy.md`](./v1.0.0/04d-taint-and-prod-deploy.md), [`04e-github-external-pr-gate.md`](./v1.0.0/04e-github-external-pr-gate.md) | 4 | `ToolPackPort` schemas, `packs.*`/`ui.dashboard`/`setup` config, `tainted_context`/deploy, `FORK-7` external PR |

---

## 3. `v1.2.0` (`RFC-0001`) Reading Matrix

| Slice (`docs/roadmap/v1.2.0/`) | Blueprints to Load (`docs/blueprints/v1.2.0/` + `v1.0.0/`) | Count | Primary Contracts Covered |
|---|---|---:|---|
| **01** ([`01-quota-ledger-ssrf-and-migration.md`](../roadmap/v1.2.0/01-quota-ledger-ssrf-and-migration.md)) | [`01-quota-ledger-ssrf-and-v2-ddl.md`](./v1.2.0/01-quota-ledger-ssrf-and-v2-ddl.md), [`02a-shared-ports.md`](./v1.0.0/02a-shared-ports.md), [`03b-runtime-config-schema.md`](./v1.0.0/03b-runtime-config-schema.md) | 3 | `user_version = 2` DDL, `QuotaLedgerPort`, `src/shared/ssrf.ts` policy extensions, `FORK-10`/`11` config |
| **02** ([`02-multi-provider-router-and-compaction.md`](../roadmap/v1.2.0/02-multi-provider-router-and-compaction.md)) | [`02-multi-provider-router-and-compaction.md`](./v1.2.0/02-multi-provider-router-and-compaction.md), [`04c-router-council-and-quota.md`](./v1.0.0/04c-router-council-and-quota.md), [`04d-taint-and-prod-deploy.md`](./v1.0.0/04d-taint-and-prod-deploy.md) | 3 | `schema-normalizer.ts`, 7-class `TypedLlmError`, Stage-0.5 planner, pre-first-byte failover, non-destructive compaction |
| **03** ([`03-workstation-multi-cli-and-setup.md`](../roadmap/v1.2.0/03-workstation-multi-cli-and-setup.md)) | [`03-workstation-multi-cli-and-scrubbing.md`](./v1.2.0/03-workstation-multi-cli-and-scrubbing.md), [`02c-outbound-bridge-and-workstation.md`](./v1.0.0/02c-outbound-bridge-and-workstation.md) | 2 | `CliHarnessAdapter` registry, line-buffered `/bridge/ws` scrubbing, `QuotaPool` pacing, setup `.env` & SSE telemetry |
