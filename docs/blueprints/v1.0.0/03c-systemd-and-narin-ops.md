# Blueprint 03c — `systemd` Unit (`narin.service`) & `narin-ops` Host Operations Shim

> **Provenance:** Split from legacy `Blueprint 03` (§4, §5) into `v1.0.0` baseline ([`./README.md`](./README.md)), hardened for `unix_socket`-only `narin-ops` IPC and atomic `30s` rollback. Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/06-channels-scheduler-hardening.md`](../../roadmap/v1.0.0/06-channels-scheduler-hardening.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-1`, `AD-2`, `AD-11`, `FORK-6`).

---

## 1. `systemd` Unit (`narin.service`) & Node 24 V8 Flag Split

On Node.js `v24.15.0`, placing `--optimize-for-size` inside `NODE_OPTIONS` fails immediately with exit code `9`. Therefore, `NODE_OPTIONS` is restricted strictly to `NODE_OPTIONS="--max-old-space-size=128"`, while `--optimize-for-size` is passed directly on the `node` CLI inside `ExecStart`.

- **Secrets & Mutable Repo Isolation:** `EnvironmentFile=/etc/narin/.env` (`0600 root:root`) is loaded by `systemd` prior to dropping privileges to `User=narin`, keeping `/etc/narin/.env` unreadable on disk by `narin` and `LocalChildRunner`. Mutable repository state (`/memory/**` and `principles.md` under `repoDir: /var/lib/narin/repo`) resides inside `/var/lib/narin` so `ProtectSystem=strict` keeps `/opt/narin/dist/` read-only without causing `EROFS`.
- **Socket IPC Only (`NoNewPrivileges=yes`):** Because `NoNewPrivileges=yes` disables `setuid` binaries (`sudo`), `sudo -n` is banned; `narin` communicates with Tier 2 `narin-ops` strictly over `/run/narin-ops/ops.sock` via `SupplementaryGroups=narin-ops`.

```ini
[Unit]
Description=narin Sentinel Control Plane and Dual-Role MCP Hub
After=network-online.target narin-ops.socket
Wants=network-online.target narin-ops.socket

[Service]
Type=simple
User=narin
Group=narin
SupplementaryGroups=narin-ops
DynamicUser=no
WorkingDirectory=/opt/narin
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=128
EnvironmentFile=/etc/narin/.env
ExecStart=/usr/bin/node --max-old-space-size=128 --optimize-for-size /opt/narin/dist/app/daemon.js
Restart=on-failure
RestartSec=5s
TimeoutStopSec=25s

# Filesystem & Privilege Hardening
ProtectSystem=strict
ProtectHome=yes
NoNewPrivileges=yes
ProtectKernelLogs=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
PrivateTmp=yes
StateDirectory=narin
ReadWritePaths=/var/lib/narin /run/narin-ops

# Cgroup v2 Memory Ceiling (< 1 GB VPS Protection)
MemoryAccounting=yes
MemoryHigh=200M
MemoryMax=256M

[Install]
WantedBy=multi-user.target
```

---

## 2. `narin-ops` Unix Socket Daemon & Allowlist Policy (6 Subcommands)

Both `/var/run/docker.sock` and `docker-socket-proxy` are **strictly prohibited** (`AD-2`). `06-channels-scheduler-hardening/ops-shim.ts` sends length-bounded JSON requests over `/run/narin-ops/ops.sock` (`0o660`, `root:narin-ops`) to the Tier 2 `narin-ops.service` daemon (started via `narin-ops.socket`), which spawns `systemctl`/`journalctl` with `shell: false`, explicit `--` end-of-options markers, and a root-owned `/etc/narin-ops/allowlist.json` (`0644 root:root`):

- **Root-Owned Allowlist (`/etc/narin-ops/allowlist.json`):** Separates `readOnlyServices` (`["narin.service", "<app>.service"]`) from `managedApps` (`["<app_id>"]`). Requests touching `narin`, `narin.service`, `narin-ops`, `narin-ops.service`, or `narin-ops.socket` on any mutating subcommand hard-fail (`exit 77` / `VETO_BLOCKING`).
- **Single-Line Full-String Validation (No `CWE-20` Multiline Bypass):** Every identifier (`^[a-z0-9][a-z0-9_.-]{0,63}$`, excluding leading `-`, `\r`, `\n`, `\0`) and SHA-256 (`^[a-f0-9]{64}$`) is validated in-memory over the entire string (multiline `grep -Eq` checks are banned). Unit names normalize cleanly to `<app>.service` without producing `<app>.service.service`.
- **Permitted Subcommands Only (Strictly 6):**
  1. `status <allowlisted-service>`: returns `ActiveState`, `SubState`, `Result`, `MainPID`, and `currentSha256` (`readlink -f`).
  2. `logs --tail <1..200> <allowlisted-service>`: bounded `journalctl --unit <svc> -n <1..200> --no-pager` with secret redaction; rejects `--follow`, `-f`, paths.
  3. `restart <app_id>`: `systemctl restart -- <app>.service` (`managedApps` only).
  4. `stage-deploy <app_id> <artifact_sha256>`: atomically updates `staging_current` symlink (`symlink` + `rename`) to `/opt/apps/<app_id>/releases/<sha>` and executes `staging_smoke`.
  5. `promote-prod <app_id> <artifact_sha256>`: preserves `previous` only when `realpath(current) !== realpath(target)` (preventing rollback loss on retry), atomically swaps `previous` and `current` via `symlink(..., *.next) + rename`, runs `systemctl reload-or-restart -- <app>.service`, and executes the **`30s` deterministic HTTP/TCP health probe inside `narin-ops`** with instant auto-rollback to `previous` on failure (`PROMOTED` vs `ROLLED_BACK`).
  6. `rollback-prod <app_id>`: verifies `realpath(previous)` resolves to an existing directory under `/opt/apps/<app_id>/releases/`, atomically swaps `current -> previous`, and reloads `<app>.service`.
- **Explicitly Banned:** `sudo -n` / `/etc/sudoers.d/narin-ops`, `/var/run/docker.sock`, `docker-socket-proxy`, `Config.Env` inspect, arbitrary `exec`, SQLite edits, `/etc/<app>/.env` access, and firewall/SSH edits.

### 2.1 `deploy/narin-ops.socket` & `deploy/narin-ops.service`

```ini
# /etc/systemd/system/narin-ops.socket
[Unit]
Description=narin-ops Host Control Socket

[Socket]
ListenStream=/run/narin-ops/ops.sock
SocketUser=root
SocketGroup=narin-ops
SocketMode=0660

[Install]
WantedBy=sockets.target
```

```ini
# /etc/systemd/system/narin-ops.service
[Unit]
Description=narin-ops Tier 2 Allowlisted Host Control Daemon
Requires=narin-ops.socket

[Service]
Type=simple
User=root
ExecStart=/usr/bin/node --max-old-space-size=64 --optimize-for-size /opt/narin/dist/ops/narin-ops-daemon.js
Restart=on-failure
```

### 2.2 Tier 2 Handler Validation & Atomic Rollback Skeleton

```ts
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const SELF_UNITS = new Set(["narin", "narin.service", "narin-ops", "narin-ops.service", "narin-ops.socket"]);

export function assertSafeId(raw: string): string {
  if (raw.includes("\n") || raw.includes("\r") || raw.includes("\0") || raw.startsWith("-") || !ID_RE.test(raw)) {
    throw new Error("ValidationError: invalid identifier");
  }
  return raw;
}

export function normalizeServiceUnit(id: string): string {
  const safe = assertSafeId(id);
  return safe.endsWith(".service") ? safe : `${safe}.service`;
}

export function atomicSymlinkSwap(targetDir: string, linkPath: string): void {
  const tmpLink = `${linkPath}.next.${process.pid}`;
  try { fs.unlinkSync(tmpLink); } catch { /* ignore */ }
  fs.symlinkSync(targetDir, tmpLink);
  fs.renameSync(tmpLink, linkPath);
}

export function promoteReleaseAtomic(releasesRoot: string, appId: string, sha256: string): string {
  const safeApp = assertSafeId(appId);
  if (SELF_UNITS.has(safeApp) || SELF_UNITS.has(normalizeServiceUnit(safeApp))) {
    throw new Error("VetoError: mutating narin/narin-ops units is prohibited");
  }
  if (!SHA_RE.test(sha256)) throw new Error("ValidationError: invalid sha256");

  const appRoot = path.join(releasesRoot, safeApp);
  const target = fs.realpathSync(path.join(appRoot, "releases", sha256));
  const currentLink = path.join(appRoot, "current");
  const previousLink = path.join(appRoot, "previous");

  if (fs.existsSync(currentLink)) {
    const currentReal = fs.realpathSync(currentLink);
    if (currentReal !== target) {
      atomicSymlinkSwap(currentReal, previousLink);
    }
  }
  atomicSymlinkSwap(target, currentLink);
  execFileSync("/usr/bin/systemctl", ["reload-or-restart", "--", normalizeServiceUnit(safeApp)], { timeout: 15_000 });
  return target;
}
```
