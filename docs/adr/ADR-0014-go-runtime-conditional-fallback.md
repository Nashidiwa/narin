# ADR-0014: Triggered Go Runtime Conditional Fallback Criterion

> **Status:** `Accepted (Conditional Trigger)` *(User-Approved `FORK-5` Option A + Trigger B)*  
> **Date:** `2026-11-28`  
> **Source ID:** `FORK-5` ([`DECISION_FORKS.md`](../research/DECISION_FORKS.md))  
> **Related:** [`RESEARCH_NOTES.md`](../research/rounds/r1-r2/RESEARCH_NOTES.md#2-runtime--deployment-evaluation) §2, [`r1-red-team-report.md`](../research/rounds/r1-r2/r1-red-team-report.md#critical-rt-11--docker-runtime--proxy-tax-collapses--1-gb-budget) §RT-1.1

## Context
Node.js 24 LTS (`~65–105 MB` steady, `~130–185 MB` burst) fits comfortably on bare-metal `>= 512 MB` VPSes (`MemoryMax=256M`), but Docker-on-512MB (`100–180 MB` daemon tax) or `<= 384 MB` micro-VPSes leave insufficient RAM margin.

## Decision
Proceed on **Option (A): TypeScript / Node.js 24 LTS + `Zod v4` + Bare-Metal `systemd`**, and automatically trigger **Option (B): Go** (`modelcontextprotocol/go-sdk`, `ncruces/go-sqlite3`/`modernc.org/sqlite`, `discordgo`, `google/jsonschema-go`, `20–40 MB` steady RSS) **only** if target deployment constraints enforce a `<= 384 MB` VPS or mandate Docker on a `<= 512 MB` VPS.

## Consequences
- **Positive:** Captures TypeScript/`Zod v4` development velocity on standard `512 MB–1 GB` bare-metal hosts while preserving a deterministic low-RAM escape hatch.
- **Negative / Constraints:** Maintaining port interfaces (`src/shared/ports.ts`) is essential so semantics remain portable if Go fallback is triggered.
