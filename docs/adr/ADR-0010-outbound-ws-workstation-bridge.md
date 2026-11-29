# ADR-0010: Outbound Workstation-to-VPS TLS WebSocket Bridge (`WorkerBridgePort`)

> **Status:** `Accepted` *(User-Approved `FORK-1` Option A)*  
> **Date:** `2026-11-28`  
> **Source ID:** `FORK-1` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#domain-3-network-drops-natcgnatsleep--mcp-connectivity) §RT-3.1–§RT-3.2, [`02c-outbound-bridge-and-workstation.md`](../blueprints/v1.0.0/02c-outbound-bridge-and-workstation.md#1-outbound-workstation-to-vps-tls-websocket-bridge-bridgews), [`02a-shared-ports.md`](../blueprints/v1.0.0/02a-shared-ports.md#2-srcsharedportsts-typescript-interfaces-fork-1fork-9--runtime-ports) §2

## Context
Direct VPS-to-workstation MCP connections fail behind residential NAT, CGNAT, dynamic carrier IPs, and host firewalls, while mesh VPNs add `30–60 MB` RSS or kernel module dependencies and `autossh -R` suffers zombie port locks on laptop sleep.

## Decision
Adopt **Option (A): Outbound Workstation-to-VPS TLS WebSocket / Pull-Queue Bridge** behind the swappable `WorkerBridgePort` interface (`src/shared/ports.ts` at implementation). Enforce `15s` application-level `PING`/`PONG` liveness (dead after 2 missed pongs), monotonic `session_epoch` fencing per `worker_id`, and a 2-phase leased claim (`5s` transport `DELIVERED` ACK + `15s` `EXEC_STARTED` lease) on `/bridge/ws`.

## Consequences
- **Positive:** Traverses NAT/CGNAT cleanly with only `~1–2 MB` VPS RSS and eliminates half-open TCP zombie deadlocks on workstation sleep.
- **Negative / Constraints:** Requires a lightweight `runner-client` process on the workstation (`src/app/runner.ts` boundary).
