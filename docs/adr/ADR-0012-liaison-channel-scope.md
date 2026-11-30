# ADR-0012: `v1` Liaison Channel Scope (CLI, Cache-Trimmed Discord & HTTP API)

> **Status:** `Accepted` *(User-Approved `FORK-3` Option A)*  
> **Date:** `2026-11-28`  
> **Source ID:** `FORK-3` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** `CONCEPT.md` (retired initial ideation) §3, [`ADR-0003`](./ADR-0003-cache-trimmed-discord-client.md), [`02b-inbound-mcp-and-http-api.md`](../blueprints/v1.0.0/02b-inbound-mcp-and-http-api.md#2-minimal-http-api-06-channels-scheduler-hardeninghttp-apits) §2, [`02a-shared-ports.md`](../blueprints/v1.0.0/02a-shared-ports.md#2-srcsharedportsts-typescript-interfaces-fork-1fork-9--runtime-ports) §2

## Context
Users require multi-channel Liaison access (Discord for remote mobile interaction, CLI for local SSH ops, HTTP API for automation) without exceeding `< 1 GB` VPS RSS.

## Decision
Adopt **Option (A): CLI + Cache-Trimmed Discord (`channels.discord.enabled` toggle) + Minimal Authenticated HTTP API** behind `ChannelAdapterPort` and `ChannelAdapterRegistry` (`src/shared/ports.ts` at implementation), reusing the single `node:http` listener (`GET /api/status`, `GET /api/tasks`, `POST /api/commands`, `POST /api/precedents/:id/approve`).

## Consequences
- **Positive:** Delivers multi-channel Liaison parity inside `~65–105 MB` steady-state RSS, while letting operators disable Discord (`~25–40 MB` savings) via `narin.yaml`.
- **Negative / Constraints:** Discord handlers remain stateless without entity caching (`ADR-0003`).
