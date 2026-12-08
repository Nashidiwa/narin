# narin — Sentinel Control Plane & Dual-Role MCP Hub

> **License:** GNU Affero General Public License v3.0 ([AGPL-3.0](./LICENSE)) | **Release:** `v1.0.1` (`v1.0.0` Complete)

`narin` is a 24/7 lightweight AI Control Plane and Dual-Role MCP Hub built for resource-constrained bare-metal Linux VPS hosts (`< 1 GB RAM`, `systemd` `MemoryHigh=200M`, `MemoryMax=256M`), offloading heavy coding and browser execution to an authenticated workstation `runner-client` over an outbound TLS WebSocket bridge (`/bridge/ws`).

---

## 1. Quick Deploy from GitHub Release (Bare-Metal Linux VPS)

**Prerequisites:** Linux host with `systemd` (cgroup v2), `Node.js >= 24.0.0`, `gcc`, `nftables`, `curl`, `tar`, and `sha256sum`.

1. **Preflight host environment & install `v1.0.1` automatically** using [`deploy/vps-install.sh`](./deploy/vps-install.sh):
   ```bash
   VER=v1.0.1
   curl -fsSLO "https://raw.githubusercontent.com/Nashidiwa/Narin/${VER}/deploy/vps-install.sh"
   chmod +x vps-install.sh
   bash ./vps-install.sh preflight
   sudo bash ./vps-install.sh install --version "${VER}" --lang en
   ```
   *(Use `--lang vi` for Vietnamese setup prompts. `install` downloads `narin-${VER}.tar.gz` + `SHA256SUMS.txt`, checks SHA-256, unpacks to `/opt/narin`, runs `npm ci --omit=dev`, compiles `deploy/libnarin_nondumpable.so`, runs `node /opt/narin/dist/app/cli.js setup`, executes `/etc/narin/deploy/install-systemd.sh`, and finishes with `verify`.)*
2. **Review and load `nftables` egress isolation** (first verify `HOST_RESOLVERS_V4` & `STAGING_PROBE_PORTS` in [`deploy/nftables.conf`](./deploy/nftables.conf) match any DNS warning from `preflight`):
   ```bash
   sudo install -d -m 0755 /etc/nftables.d
   sudo install -m 0644 /opt/narin/deploy/nftables.conf /etc/nftables.d/narin.conf
   sudo nft -f /etc/nftables.d/narin.conf
   ```
   *(Or pass `--apply-nftables` directly to `install` once host resolvers match.)*
3. **Re-run post-install verification anytime & tunnel the dashboard:**
   ```bash
   sudo bash /opt/narin/deploy/vps-install.sh verify
   ```
   Open the read-only companion dashboard safely via SSH tunnel: `ssh -L 8443:127.0.0.1:8443 <user>@<vps>` -> `http://127.0.0.1:8443/dashboard`.
   Full operator guides: [Quickstart (EN)](./guides/en/quickstart.md) | [Vi](./guides/vi/quickstart.md) · [Operations (EN)](./guides/en/operations.md) | [Vi](./guides/vi/operations.md) · [Security (EN)](./guides/en/security-and-taint.md) | [Vi](./guides/vi/security-and-taint.md)

---

## 2. Build from Source, Workstation Runner & Cutting a Release

- **Local Build & Exit Checks:** Run `npm ci && npm run check:licenses && npm run typecheck && npm run build && npm test`. Production artifacts emit to `dist/` without `*.test.*` files.
- **Workstation Runner & Zero-DB CLI:** Run `node dist/app/runner.js` on your workstation to serve outbound `/bridge/ws` jobs, or operate remotely via `node dist/app/cli.js --help`.
- **Cutting a GitHub Release:** Ensure `package.json` `version` matches `X.Y.Z`, push a matching annotated tag (`git tag -a vX.Y.Z -m "Release vX.Y.Z" && git push origin vX.Y.Z`), and [`.github/workflows/release.yml`](./.github/workflows/release.yml) runs `check:licenses`, `typecheck`, `build`, `npm test`, and publishes `narin-vX.Y.Z.tar.gz` + `SHA256SUMS.txt`.

---

## 3. Core `v1.0.0` Architecture & AGPL-3.0 §13 Compliance

- **Runtime & Storage:** Single-process **Node.js 24 LTS** (`>= 24.0.0`, ESM, `--max-old-space-size=128 --optimize-for-size`), built-in **`node:sqlite`** (`DatabaseSync`, `WAL`, `synchronous=FULL`, `14` canonical tables, zero FTS5 SQL triggers), **`Zod v4`** (`zod/v4`, `.safeParse()`, `z.toJSONSchema()`), and **`node:test`**. Steady-state RSS targets `~45–65 MB` (core) / `~65–105 MB` (full listeners).
- **Acyclic Vertical-Slice DAG:** Seven strictly ordered slices (`src/shared/` <- `01` <- `02` <- `03` <- `04` <- `05` <- `06` <- `07`) wired via `src/app/{daemon,cli,runner,narin-ops-daemon}.ts`. Optional `ToolPackPort` modules (`packs.web`, `packs.github`, `packs.ops_deploy`, `ui.dashboard`) lazy-load via `await import(...)` (`0 MB` idle RSS when disabled).
- **Security & Privilege Separation:** 3-tier OS isolation (`narin`, 6-command `narin-ops.socket` `MemoryMax=64M` w/ `30s` idle-exit, `app-<name>`), `LoadCredential=ops_ipc_token` / one-shot FD handoff, `nftables` egress + `src/shared/ssrf.ts` IP pinning, monotonic `tasks.tainted_context` quarantine, `Host`/`Sec-Fetch-Site`/`CSP` loopback dashboard guards, and human `/approve` gates.
- **GNU AGPL-3.0 §13 Compliance:** Remote callers receive Corresponding Source links via `GET /source`, `GET /license`, `Link: <url>; rel="source"` headers on `/api/*` and `/mcp`, MCP `sourceUrl`, and `/about`. CI enforces `MIT`, `ISC`, `0BSD`, `Apache-2.0` (`NOTICE` bundled), `BSD-2-Clause`, `BSD-3-Clause`, `MPL-2.0`, `GPL-3.0-only`/`or-later`, `AGPL-3.0-only`/`or-later`, `CC0-1.0`/`Unlicense` (`discord.js` banned).

---

## 4. Documentation Index & Dev-Time Skill Precedence

| Document / Hub | Status | Purpose & Mutability Rule |
|---|---|---|
| [`./AGENTS.md`](./AGENTS.md) | `LIVE GOVERNANCE` | Phase-aware engineering governance, skill precedence, autonomous proposals, and fork protocol |
| [`./ARCHITECTURE.md`](./ARCHITECTURE.md) | `LIVE SPEC` | Target topology, 9-state task machine, recovery gate, data flows, and security boundaries |
| [`./CONVENTIONS.md`](./CONVENTIONS.md) | `LIVE SPEC` | Node 24/TS/ESM, `Zod v4`, slice DAG, SQLite/I/O, testing, doc budgets, and skill precedence |
| [`./TASK_BOARD.md`](./TASK_BOARD.md) | `LIVE INDEX` | Completed `v1.0.0` release summary, `v1.1.0`/`v1.2.0` deferred stubs, resolved forks, and exit gates |
| [`./docs/roadmap/README.md`](./docs/roadmap/README.md) | `LIVE ROADMAP` | Versioned execution roadmaps ([`v1.0.0/`](./docs/roadmap/v1.0.0/README.md) complete; [`v1.1.0/`](./docs/roadmap/v1.1.0/README.md) & [`v1.2.0/`](./docs/roadmap/v1.2.0/README.md) deferred) |
| [`./docs/adr/README.md`](./docs/adr/README.md) | `IMMUTABLE REGISTRY` | Accepted Architecture Decision Records (`ADR-0001`–`ADR-0030`; new ADRs start at `ADR-0031`) |
| [`./docs/catalogs/README.md`](./docs/catalogs/README.md) | `LIVE CATALOG` | Ecosystem MCP, search provider, and skill evaluations ([`MCP_AND_SKILLS_CATALOG.md`](./docs/catalogs/MCP_AND_SKILLS_CATALOG.md)) |
| [`./docs/ops/README.md`](./docs/ops/README.md) | `LIVE RUNBOOK` | Prod VPS hardening, `narin-ops`, SSRF, and GitHub guards ([`PROD_VPS_AND_GITHUB_SECURITY.md`](./docs/ops/PROD_VPS_AND_GITHUB_SECURITY.md)) |
| [`./docs/rfcs/README.md`](./docs/rfcs/README.md) | `LIVE STAGING` | Multi-slice `v1.1+` / `v2` proposal lifecycle (`RFC-0001+`) before ADR/roadmap decomposition |
| [`./docs/research/README.md`](./docs/research/README.md) | `LIVE RESEARCH HUB` | Entry point for exploratory research governance, RFC routing, and frozen round archives |
| [`./docs/research/PLAYBOOK.md`](./docs/research/PLAYBOOK.md) | `LIVE PLAYBOOK` | Reusable 4-sub-phase `/teamwork` research & Red-Team workflow for `v1.2+` / `v2` rounds |
| [`./docs/research/DECISION_FORKS.md`](./docs/research/DECISION_FORKS.md) | `LIVE LEDGER` | Compact 1-line index of resolved `AD-1`–`AD-16` / `FORK-1`–`FORK-11` and pending `FORK-12+` slots |
| [`./docs/blueprints/README.md`](./docs/blueprints/README.md) | `FROZEN v1.0.0` | `v1.0.0/` audited contracts, reserved `v1.1.0/`, and `DRAFT` contract-intent `v1.2.0/` |
| [`./docs/research/rounds/r1-r2/README.md`](./docs/research/rounds/r1-r2/README.md) | `FROZEN ARCHIVE` | Historical Round 1–2 & [`r5`](./docs/research/rounds/r5/README.md) research & Red-Team dossiers — read-only provenance |

Six dev-time skills live under `.agents/skills/` (`frontend-design`, `mcp-builder`, `skill-creator`, `systematic-debugging`, `test-driven-development`, `verification-before-completion`) and are never deployed to `dist/`. [`./CONVENTIONS.md`](./CONVENTIONS.md) and [`./ARCHITECTURE.md`](./ARCHITECTURE.md) always override conflicting skill defaults (Node 24 + `node:sqlite`/`node:http`/`node:test`, `zod/v4` `.safeParse()`, static `<= 150 KB` micro-UI, zero sidecars).
