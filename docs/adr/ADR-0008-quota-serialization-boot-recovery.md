# ADR-0008: Quota Serialization, Outbox Idempotency & Boot Recovery

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-8` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#domain-5-quota-telemetry-skew-sleeping_quota-thundering-herd--crash-recovery-idempotency) §RT-5.1–§RT-5.2 ([`§RT-6.1`](../research/rounds/r1-r2/r1-red-team-report.md#critical-rt-61--tmpevidence-ram-exhaustion-reboot-wipe--non-root-dmesg-eperm)), [`04a-boot-recovery-outbox-breakers.md`](../blueprints/v1.0.0/04a-boot-recovery-outbox-breakers.md), [`04c-router-council-and-quota.md`](../blueprints/v1.0.0/04c-router-council-and-quota.md#2-quota-pool-rotation--single-slot-limit-1-sleeping_quota-wakeup) §2

## Context
Workstation clock skew causes premature quota wakeups, waking multiple `SLEEPING_QUOTA` tasks concurrently causes thundering-herd re-exhaustion, unprivileged `dmesg` fails with `EPERM`, and blocking LLM recovery on boot can create infinite crash loops.

## Decision
Compute quota cooldowns from relative duration (`cooldown_until = vps_now_ms + retry_after_ms + 5000`) with exponential backoff (`5m->15m->60m->4h`), wake **only 1 task at a time** (`ORDER BY priority ASC, created_at ASC LIMIT 1`), and persist transactional `outbox_effects` `idempotency_key` (`exec_id:step`) prior to external side effects. On boot, replace `dmesg` with cgroup v2 `memory.events` + `heartbeat_liveness`/`CLEAN_SHUTDOWN` + `systemd` `Result=oom-kill`, transition crashed `RUNNING` rows synchronously to `CRASHED_UNKNOWN` or `RECONCILING` (`reconcile_deadline_ms`), and cap non-blocking `audit_recovery` at `recovery_attempts <= 1` (`QUARANTINED_MANUAL` fallback).

## Consequences
- **Positive:** Eliminates thundering-herd quota exhaustion, duplicate Discord/Antigravity side effects, and boot-crash loops.
- **Negative / Constraints:** Tasks whose single automated recovery attempt fails require manual inspection before re-enabling.
