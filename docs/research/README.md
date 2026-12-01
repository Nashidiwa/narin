# `narin` Research & Decision Governance Hub

> **Scope & Provenance:** Entry point for exploratory architecture research, adversarial Red-Team critiques, and live engineering/fork resolutions. Governed by [`../../AGENTS.md`](../../AGENTS.md) (§2, §4), [`../../ARCHITECTURE.md`](../../ARCHITECTURE.md), [`../../TASK_BOARD.md`](../../TASK_BOARD.md), and [`../adr/ADR-0024-documentation-scalability-and-lifecycle.md`](../adr/ADR-0024-documentation-scalability-and-lifecycle.md).

---

## 1. Research & Proposal Lifecycle

```text
Draft (RFC / Round Research) -> Red-Teamed (Adversarial Audit) -> Accepted [ADR-NNNN] / Rejected -> Frozen Round Archive
```

- **Exploratory Research Playbook:** Multi-sub-phase exploratory rounds (`v1.2+` / `v2`) execute the 4-sub-phase workflow, `Red-Team / Skeptic` critique, and round-scoped research code freeze in [`./PLAYBOOK.md`](./PLAYBOOK.md).
- **Frozen Round Archives:** Completed exploration and Red-Team dossiers are frozen by round under `rounds/` so historical records remain immutable without growing past the `46,080 B` (`45 KiB`) single-read ceiling.
- **Multi-Slice Proposals (`v1.1+` / `v2`):** New multi-slice architectural proposals open in [`../rfcs/README.md`](../rfcs/README.md) (`RFC-XXXX-kebab-title.md`).
- **Live Decision Ledger:** Resolved autonomous decisions (`AD-1`–`AD-16`) and architectural forks (`FORK-1`–`FORK-11`, future `FORK-12+`) remain indexed in [`./DECISION_FORKS.md`](./DECISION_FORKS.md).
- **Immutable Decisions:** Accepted architectural choices are codified permanently in [`../adr/README.md`](../adr/README.md).

---

## 2. Directory & File Index

| Path | Status | Contents |
|---|---|---|
| [`./PLAYBOOK.md`](./PLAYBOOK.md) | `LIVE PLAYBOOK` | Reusable 4-sub-phase `/teamwork` research, Red-Team critique, and fork workflow (`v1.2+` / `v2`) |
| [`./DECISION_FORKS.md`](./DECISION_FORKS.md) | `LIVE LEDGER` | Canonical autonomous decisions (`AD-1`–`AD-16`), resolved forks (`FORK-1`–`FORK-11`), and future `FORK-12+` slots |
| [`./rounds/r1-r2/README.md`](./rounds/r1-r2/README.md) | `FROZEN` | Round 1–2 research notes (`RESEARCH_NOTES.md`) and split Red-Team dossiers (`r1-`, `r2-red-team-report.md`) |
| [`./rounds/r5/README.md`](./rounds/r5/README.md) | `FROZEN` | Round 5 multi-provider AI router, quota tracking, smart routing, and Red-Team dossier ([`RFC-0001`](../rfcs/RFC-0001-multi-provider-router-and-quota-architecture.md) `Accepted`, `ADR-0025`–`ADR-0030`) |
| [`../rfcs/README.md`](../rfcs/README.md) | `ACTIVE LIFECYCLE` | Pre-ADR RFC staging hub (`RFC-0001+`) for `v1.1+` and `v2` architectural evolutions |
| [`../adr/README.md`](../adr/README.md) | `IMMUTABLE` | Accepted Architecture Decision Records (`ADR-0001`–`ADR-0030`) |
