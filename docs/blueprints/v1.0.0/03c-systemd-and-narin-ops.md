# Blueprint 03c — `systemd` Unit (`narin.service`) & `narin-ops` Host Operations Shim

> **Provenance:** Split from legacy `Blueprint 03` (§4, §5) into `v1.0.0` baseline ([`./README.md`](./README.md)), hardened for `unix_socket`-only `narin-ops` IPC and atomic `30s` rollback. Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/06-channels-scheduler-hardening.md`](../../roadmap/v1.0.0/06-channels-scheduler-hardening.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-1`, `AD-2`, `AD-11`, `FORK-6`).

---

## 1. `systemd` Unit (`narin.service`) & Node 24 V8 Flag Split

On Node.js `v24.15.0`, placing `--optimize-for-size` inside `NODE_OPTIONS` fails immediately with exit code `9`. Therefore, `NODE_OPTIONS` is restricted strictly to `NODE_OPTIONS="--max-old-space-size=128"`, while `--optimize-for-size` is passed directly on the `node` CLI inside `ExecStart`.

- **Secrets & Mutable Repo Isolation:** Secrets load via `systemd` `LoadCredential=` (preferred, read once from `/run/credentials/` into daemon memory alongside `prctl(PR_SET_DUMPABLE, 0)`, blocking `/proc/$PPID/environ` exfiltration by `LocalChildRunner`; optional `EnvironmentFile=/etc/narin/.env` `0600 root:root` only when `PR_SET_DUMPABLE=0` is active). `LoadCredential=ops_ipc_token:/etc/narin-ops/ipc.token` stays exclusively in `narin` daemon RAM so `LocalChildRunner` children cannot authenticate to `ops.sock`. Mutable repository state (`/memory/**` and `principles.md` under `repoDir: /var/lib/narin/repo`) resides inside `/var/lib/narin` so `ProtectSystem=strict` keeps `/opt/narin/dist/` read-only without `EROFS`.
- **Socket IPC Only (`NoNewPrivileges=yes`):** Because `NoNewPrivileges=yes` disables `setuid` binaries (`sudo`), `sudo -n` is banned; `narin` communicates with Tier 2 `narin-ops` over `/run/narin-ops/ops.sock` (`SupplementaryGroups=narin-ops`) using per-request `ops_ipc_token` (`timingSafeEqual`). Enforces strict `< 1 GB RAM` VPS cgroup ceilings (`narin.service` `MemoryMax=256M`; `narin-ops.service` `MemoryMax=64M` with `30s` idle-exit).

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
LoadCredential=ops_ipc_token:/etc/narin-ops/ipc.token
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
ProtectControlGroups=yes
ProtectClock=yes
PrivateDevices=yes
PrivateTmp=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
StateDirectory=narin
ReadWritePaths=/var/lib/narin -/run/narin-ops/ops.sock

# Cgroup v2 Memory Ceiling (< 1 GB Portable Protection)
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
  3. `restart <app_id>`: `systemctl restart -- <app>.service` (`managedApps` only, rejecting `.service` suffix on `app_id`).
  4. `stage-deploy <app_id> <artifact_sha256>`: atomically updates `staging_current` symlink (`symlink` + `rename`) to `/opt/apps/<app_id>/releases/<sha>` and executes `staging_smoke`.
  5. `promote-prod <app_id> <artifact_sha256>`: serializes per-`app_id` via async mutex, preserves `previous` only when `realpath(current) !== realpath(target)`, atomically swaps `previous` and `current` (`symlink(..., *.next.<uuid>) + rename`), runs async `execFile("/usr/bin/systemctl", ["reload-or-restart", ...])`, and executes the **`30s` deterministic HTTP/TCP health probe inside `narin-ops`** with instant auto-rollback (`PROMOTED` vs `ROLLED_BACK`, plus `swapped: boolean` when pre-swap `FAILED`).
  6. `rollback-prod <app_id>`: verifies `realpath(previous)` resolves under `/opt/apps/<app_id>/releases/`, atomically swaps `current -> previous`, and reloads `<app>.service`.
- **Explicitly Banned:** `sudo -n` / `/etc/sudoers.d/narin-ops`, `/var/run/docker.sock`, `docker-socket-proxy`, `Config.Env` inspect, arbitrary `exec`, SQLite edits, `/etc/<app>/.env` access, and firewall/SSH edits.

### 2.1 `deploy/narin-ops.socket` & `deploy/narin-ops.service`

```ini
# /etc/systemd/system/narin-ops.socket
[Unit]
Description=narin-ops Host Control Socket

[Socket]
ListenStream=/run/narin-ops/ops.sock
DirectoryMode=0750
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
ProtectHome=yes
PrivateTmp=yes
ProtectKernelLogs=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ReadOnlyPaths=/opt/narin /etc/narin-ops
MemoryAccounting=yes
MemoryMax=64M
LoadCredential=ops_ipc_token:/etc/narin-ops/ipc.token
ExecStart=/usr/bin/node --max-old-space-size=64 --optimize-for-size /opt/narin/dist/app/narin-ops-daemon.js
Restart=on-failure
```

### 2.2 Tier 2 Handler Validation & Atomic Rollback Skeleton

`narin-ops-daemon.ts` adopts systemd socket activation (`LISTEN_FDS === "1"` -> `net.createServer().listen({ fd: 3 })`), verifies `ops_ipc_token` via `crypto.timingSafeEqual`, checks `managedApps` in `/etc/narin-ops/allowlist.json`, exits after `30s` idle (`0 MB` idle RSS), and enforces `realpathSync` release containment:

```ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const SELF_UNITS = new Set(["narin", "narin.service", "narin-ops", "narin-ops.service", "narin-ops.socket"]);

export function assertSafeAppId(raw: string, managedApps: ReadonlySet<string>): string {
  if (raw.includes("\n") || raw.includes("\r") || raw.includes("\0") || raw.startsWith("-") || raw.endsWith(".service") || !ID_RE.test(raw)) {
    throw new Error("ValidationError: invalid app_id");
  }
  if (SELF_UNITS.has(raw) || SELF_UNITS.has(`${raw}.service`)) {
    throw new Error("VetoError: mutating narin/narin-ops units is prohibited");
  }
  if (!managedApps.has(raw)) {
    throw new Error(`VetoError: app_id "${raw}" is not in /etc/narin-ops/allowlist.json`);
  }
  return raw;
}

export function atomicSymlinkSwap(targetDir: string, linkPath: string): void {
  const tmpLink = `${linkPath}.next.${crypto.randomUUID()}`;
  fs.symlinkSync(targetDir, tmpLink);
  fs.renameSync(tmpLink, linkPath);
}

export async function promoteReleaseAtomic(releasesRoot: string, appId: string, sha256: string, managedApps: ReadonlySet<string>): Promise<string> {
  const safeApp = assertSafeAppId(appId, managedApps);
  if (!SHA_RE.test(sha256)) throw new Error("ValidationError: invalid sha256");

  const releasesDir = fs.realpathSync(path.join(releasesRoot, safeApp, "releases"));
  const target = fs.realpathSync(path.join(releasesDir, sha256));
  if (!target.startsWith(releasesDir + path.sep) || !fs.statSync(target).isDirectory()) {
    throw new Error("PathTraversalError: release target escapes releasesRoot or is not a directory");
  }
  const appRoot = path.dirname(releasesDir);
  const currentLink = path.join(appRoot, "current");
  const previousLink = path.join(appRoot, "previous");

  if (fs.existsSync(currentLink)) {
    const currentReal = fs.realpathSync(currentLink);
    if (currentReal !== target) atomicSymlinkSwap(currentReal, previousLink);
  }
  atomicSymlinkSwap(target, currentLink);
  await execFileAsync("/usr/bin/systemctl", ["reload-or-restart", "--", `${safeApp}.service`], { timeout: 15_000 });
  return target;
}
```
