# Blueprints — `v1.0.0` Frozen Baseline

> **Hub & Provenance:** `v1.0.0` implementation contracts (`<= 550` lines and `<= 28,672` B per file; `02a`, `02c`, `03b`, `04a`, `04c`, `04d` carry additive readiness seams per [`ADR-0028`](../../adr/ADR-0028-v1-0-0-preparatory-readiness-seams-and-freeze-governance.md), while `01-database-schema.md` stays untouched). Up: [`../README.md`](../README.md), [`../../roadmap/v1.0.0/README.md`](../../roadmap/v1.0.0/README.md), [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md).

---

## 1. File Inventory (13 Files)

| File | Legacy Origin | Primary Scope & Target `src/` Modules |
|---|---|---|
| [`./01-database-schema.md`](./01-database-schema.md) | `Blueprint 01` | Startup PRAGMAs, `PRAGMA user_version = 1`, canonical 14-table DDL, operational queries (`01/db.ts`) |
| [`./02a-shared-ports.md`](./02a-shared-ports.md) | `Blueprint 02` §1, §5 | `Zod v4` wire standard and `src/shared/ports.ts` TypeScript interfaces (`FORK-1`..`FORK-9`) |
| [`./02b-inbound-mcp-and-http-api.md`](./02b-inbound-mcp-and-http-api.md) | `Blueprint 02` §2, §6 | Streamable HTTP `/mcp` contracts (`05/inbound-mcp.ts`) and minimal HTTP API (`06/http-api.ts`) |
| [`./02c-outbound-bridge-and-workstation.md`](./02c-outbound-bridge-and-workstation.md) | `Blueprint 02` §3, §4 | `/bridge/ws` frame schemas (`05/bridge-schemas.ts`) and workstation `runner.ts` barrel isolation |
| [`./02d-optional-pack-contracts.md`](./02d-optional-pack-contracts.md) | `Blueprint 02` §7 | `ToolPackPort` `Zod v4` & JSON schemas (`packs.web`, `packs.github`, `packs.ops_deploy`) |
| [`./03a-frontmatter-and-governance.md`](./03a-frontmatter-and-governance.md) | `Blueprint 03` §1, §2 | `/agents`, `/playbooks`, `/memory`, `principles.md` Zod schemas & templates (`03/`) |
| [`./03b-runtime-config-schema.md`](./03b-runtime-config-schema.md) | `Blueprint 03` §3 | `NarinConfigSchema` (`src/shared/config.ts`) and canonical `narin.yaml` template |
| [`./03c-systemd-and-narin-ops.md`](./03c-systemd-and-narin-ops.md) | `Blueprint 03` §4, §5 | Unprivileged `narin.service` unit, Node 24 V8 flags, and `narin-ops` Unix socket allowlist daemon |
| [`./04a-boot-recovery-outbox-breakers.md`](./04a-boot-recovery-outbox-breakers.md) | `Blueprint 04` §1, §2, §6 | 9-state Boot Gate, `executions` + transactional outbox, Loop & Budget Breakers (`02/`) |
| [`./04b-evidence-and-memory-sync.md`](./04b-evidence-and-memory-sync.md) | `Blueprint 04` §3, §4 | 512B offset-0 streaming `evidence-store.ts` (`01/`) and atomic FTS5 `memory-store.ts` (`03/`) |
| [`./04c-router-council-and-quota.md`](./04c-router-council-and-quota.md) | `Blueprint 04` §5, §7 | Hybrid Router, `escalate_turn`, Conflict Council, Auditor (`04/`), `SLEEPING_QUOTA` wakeup (`05/`) |
| [`./04d-taint-and-prod-deploy.md`](./04d-taint-and-prod-deploy.md) | `Blueprint 04` §8, §9, §10 | `tainted_context` guard, `/approve deploy` staging-to-prod gate, `30s` auto-rollback (`07/`) |
| [`./04e-github-external-pr-gate.md`](./04e-github-external-pr-gate.md) | `Blueprint 04` §11 | Opt-in `bot_account` `/approve github_external_pr` gate & `R2-9` secret/rate checks (`07/`) |

---

## 2. Atomic DDL & Cross-File Symbol Notes

- **Atomic DDL:** `01-database-schema.md` stays unsplit so single-pass parent-before-child table creation (`PRAGMA foreign_keys = ON`, `13 STRICT` tables + `1 FTS5` = `14` canonical tables, `PRAGMA user_version = 1`) executes atomically in `01-runtime-and-storage`.
- **Cross-File `04*` Symbols:** `stageExecutionAndOutbox` and `recordOutboxAck` are defined in [`./04a-boot-recovery-outbox-breakers.md`](./04a-boot-recovery-outbox-breakers.md) and referenced by [`./04d-taint-and-prod-deploy.md`](./04d-taint-and-prod-deploy.md) and [`./04e-github-external-pr-gate.md`](./04e-github-external-pr-gate.md); `TurnSecurityContext` is defined in `04d` and referenced by `04e`.
