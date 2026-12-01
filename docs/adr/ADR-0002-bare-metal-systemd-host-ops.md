# ADR-0002: Bare-Metal Unprivileged `systemd` Topology & `narin-ops` Host Shim

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-2` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#critical-rt-11--docker-runtime--proxy-tax-collapses--1-gb-budget) §RT-1.1 / [`§RT-6.2`](../research/rounds/r1-r2/r1-red-team-report.md#high-rt-62--disk-evidence-dos--docker-socket-proxy-secretdos-exposure), [`03c-systemd-and-narin-ops.md`](../blueprints/v1.0.0/03c-systemd-and-narin-ops.md) §1–§2, [`ADR-0016`](./ADR-0016-three-tier-vps-privilege-atomic-rollback.md)

## Context
Baseline ideation suggested non-root Docker orchestration, and early mitigations evaluated `docker-socket-proxy`. Red-Team profiling showed `dockerd` + `containerd` + proxy consumes `100–180 MB` RSS (`48–81%` of a `512 MB` VPS), while `docker-socket-proxy` leaks plaintext `Config.Env` secrets across containers.

## Decision
Deploy `narin` as a **bare-metal unprivileged `systemd` service** (`User=narin`, `DynamicUser=no`, `ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges=yes`, `ProtectKernelLogs=yes`, `ReadWritePaths=/var/lib/narin -/run/narin-ops/ops.sock`, `MemoryHigh=200M`, `MemoryMax=256M`), reading Linux cgroup v2 `memory.events` directly. Where containerization is externally mandated, forbid both raw `/var/run/docker.sock` and `docker-socket-proxy`, routing allowlisted host actions strictly through the `narin-ops` Unix socket shim (`HostOpsShimPort` over `/run/narin-ops/ops.sock`; `sudo -n` is banned under `NoNewPrivileges=yes`).

## Consequences
- **Positive:** Reclaims `100–180 MB` RSS for the `< 1 GB` host budget and eliminates cross-container `Config.Env` credential exposure and arbitrary container restart DoS.
- **Negative / Constraints:** Requires OS provisioning of `narin.service` and `narin-ops` templates (automated via `narin init` per `ADR-0019`).
