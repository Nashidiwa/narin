# `narin` Implementation Roadmap Hub

> **Scope & Governance:** Versioned execution roadmap index for `narin`. Sequential slice DAG: `shared <- 01 <- 02 <- 03 <- 04 <- 05 <- 06 <- 07`. Governed by [`../../TASK_BOARD.md`](../../TASK_BOARD.md), [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../CONVENTIONS.md`](../../CONVENTIONS.md), [`../blueprints/README.md`](../blueprints/README.md), and [`../rfcs/README.md`](../rfcs/README.md).

---

## 1. Versioned Roadmap Index

| Version | Status | Scope | Hub Index |
|---|---|---|---|
| **`v1.0.0`** | `COMPLETE` | 7 vertical slices (`01`–`07`) delivering the `< 1 GB RAM` Control Plane, MCP hub, channels, and opt-in packs | [`./v1.0.0/README.md`](./v1.0.0/README.md) |
| **`v1.1.0`** | `DEFERRED` | 2 deferred slices (`01` Workstation Playwright E2E offload, `02` Interactive Web Liaison) | [`./v1.1.0/README.md`](./v1.1.0/README.md) |
| **`v1.2.0`** | `DEFERRED (RFC-0001)` | 3 deferred slices (`01`–`03`) delivering multi-provider router, `QuotaLedgerPort`, `user_version = 2`, and multi-CLI harnesses | [`./v1.2.0/README.md`](./v1.2.0/README.md) |
| **`v2+`** | `RESERVED` | Future multi-slice architectural proposals staged through RFCs before roadmap decomposition | [`../rfcs/README.md`](../rfcs/README.md) |

---

## 2. Vertical-Slice Standard

- **1:1 Module Mapping:** Each `v1.0.0` slice `01`–`07` maps 1:1 to `src/slices/0N-<slug>/` with explicit `Prerequisites`, `Deliverables`, and `Verification` sections.
- **Single-Read Budget:** Every roadmap slice document MUST remain `<= 46,080` bytes (`45 KiB`) per [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md).
