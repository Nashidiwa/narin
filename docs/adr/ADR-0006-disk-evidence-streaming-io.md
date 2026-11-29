# ADR-0006: Disk-Backed Evidence Persistence & Streaming Child I/O

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-6` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#critical-rt-61--tmpevidence-ram-exhaustion-reboot-wipe--non-root-dmesg-eperm) §RT-6.1 ([`§RT-1.2`](../research/rounds/r1-r2/r1-red-team-report.md#critical-rt-12--discordjs-cache-bloat--unbounded-child-script-buffering), [`§RT-6.2`](../research/rounds/r1-r2/r1-red-team-report.md#high-rt-62--disk-evidence-dos--docker-socket-proxy-secretdos-exposure)), [`04b-evidence-and-memory-sync.md`](../blueprints/v1.0.0/04b-evidence-and-memory-sync.md#1-streaming-512-byte-offset-0-evidence-writer--reaper-01evidence-storets) §1

## Context
Storing child execution logs in `/tmp/evidence` consumes `tmpfs` RAM and wipes forensic artifacts on reboot, while `exec()` or in-memory `chunks.push()` buffering allows noisy child logs to trigger off-heap `Buffer` OOM kills.

## Decision
Replace `/tmp/evidence` with persistent disk storage at **`/var/lib/narin/evidence/`**. Pipe `LocalChildRunner` `stdout`/`stderr` file descriptors directly to disk with `shell: false`, `max_concurrent_local_scripts = 1`, `timeout_ms = 15_000`, `MAX_EVIDENCE_BYTES = 2_097_152` (`2 MiB`), mandatory 3-line offset-0 header (`exit_code`, `timestamp`, `command`), dual-bound retention (**14-day TTL AND `256 MB` global FIFO cap**), and `< 10%` disk-free `statfs` emergency alert.

## Consequences
- **Positive:** Eliminates `tmpfs` RAM consumption, preserves post-crash forensic evidence across reboots, and prevents off-heap `Buffer` OOM or `SQLITE_FULL` disk exhaustion.
- **Negative / Constraints:** Long verbose build commands must run on the workstation (`WorkerBridgePort`) rather than VPS `LocalChildRunner`.
