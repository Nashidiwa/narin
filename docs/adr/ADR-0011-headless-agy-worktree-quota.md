# ADR-0011: Headless `agy -p` Execution, Worktree Isolation & Quota Switching

> **Status:** `Accepted` *(User-Approved `FORK-2` Option A)*  
> **Date:** `2026-11-28`  
> **Source ID:** `FORK-2` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#critical-rt-32--outbound-bridge-zombie-tcp-duplicate-delivery-sleep-freeze--agy--p-ask-hang) §RT-3.2, [`02c-outbound-bridge-and-workstation.md`](../blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md#2-workstation-runnerts-barrel-isolation) §2, [`02a-shared-ports.md`](../blueprints/v1.0.0/02a-shared-ports.md#2-srcsharedportsts-typescript-interfaces-fork-1fork-9--runtime-ports) §2

## Context
GUI-bound IDE extensions cannot run reliably on headless workstations, concurrent Antigravity runs risk corrupting shared Git checkouts, and unapproved tool prompts block `agy` stdin indefinitely.

## Decision
Adopt **Option (A): Headless `agy -p --output-format stream-json`** with explicit `permissions.allow`, a dedicated Git worktree per `job_id`, a workstation-local idempotency ledger, OS sleep clock-jump detection (`> 15s` delta abort), and `WorkstationExecutorAdapter` / `AccountCredentialProvider` ports with graceful fallback to Option (C) single-account rotation if CLI multi-profile switching is constrained.

## Consequences
- **Positive:** Eliminates Git tree races, `"Ask"` stdin hangs, and stale post-sleep mutations while enabling multi-account quota rotation.
- **Negative / Constraints:** Depends on `agy` CLI `stream-json` progress events for stall detection (`180s` watchdog).
