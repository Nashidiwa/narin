# ADR-0003: Cache-Trimmed Discord Gateway Client Policy

> **Status:** `Accepted`  
> **Date:** `2026-11-28`  
> **Source ID:** `AD-3` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#22-selected-runtime--deployment-architecture) §2.2, [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#critical-rt-12--discordjs-cache-bloat--unbounded-child-script-buffering) §RT-1.2, [`ADR-0012`](./ADR-0012-liaison-channel-scope.md)

## Context
Default `discord.js` builds unbounded in-memory V8 `Map` caches of guilds, channels, roles, members, presences, and messages over 24/7 operation, causing `80–200+ MB` heap bloat and triggering kernel OOM under `MemoryMax=256M`.

## Decision
Explicitly **ban unconfigured `discord.js`**. Implement the Discord Liaison gateway adapter using cache-trimmed **`oceanic.js`** (`MIT`, minimal Gateway Intents, `collectionLimits` and entity caches disabled) or minimal **`ws` + `discord-api-types`** (`MIT`), toggleable via `channels.discord.enabled`.

## Consequences
- **Positive:** Bounds steady-state Discord gateway RSS to `~25–40 MB` (`0 MB` when disabled) and prevents monotonic heap growth over multi-week uptime.
- **Negative / Constraints:** Slash/message handlers cannot rely on local entity cache lookups and must resolve channel/user metadata statelessly from incoming gateway payloads or REST calls.
