# Blueprint 03c — `systemd` Unit (`narin.service`) & `narin-ops` Host Operations Shim

> **Provenance:** Split from legacy `Blueprint 03` (§4, §5) into frozen `v1.0.0` baseline ([`./README.md`](./README.md)). Synthesized from [`../../../ARCHITECTURE.md`](../../../ARCHITECTURE.md), [`../../../CONVENTIONS.md`](../../../CONVENTIONS.md), [`../../roadmap/v1.0.0/06-channels-scheduler-hardening.md`](../../roadmap/v1.0.0/06-channels-scheduler-hardening.md), [`../../roadmap/v1.0.0/07-optional-packs-setup-ui.md`](../../roadmap/v1.0.0/07-optional-packs-setup-ui.md), [`../../adr/ADR-0021-prod-promotion-gate.md`](../../adr/ADR-0021-prod-promotion-gate.md), and [`../../research/DECISION_FORKS.md`](../../research/DECISION_FORKS.md) (`AD-1`, `AD-2`, `AD-11`, `FORK-6`).

---

## 1. `systemd` Unit (`narin.service`) & Node 24 V8 Flag Split

On Node.js `v24.15.0`, placing `--optimize-for-size` inside `NODE_OPTIONS` fails immediately with exit code `9`. Therefore, `NODE_OPTIONS` is restricted strictly to `NODE_OPTIONS="--max-old-space-size=128"`, while `--optimize-for-size` is passed directly on the `node` CLI inside `ExecStart`.

```ini
[Unit]
Description=narin Sentinel Control Plane and Dual-Role MCP Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=narin
Group=narin
DynamicUser=no
WorkingDirectory=/opt/narin
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=128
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
ReadWritePaths=/var/lib/narin

# Cgroup v2 Memory Ceiling (< 1 GB VPS Protection)
MemoryAccounting=yes
MemoryHigh=200M
MemoryMax=256M

[Install]
WantedBy=multi-user.target
```

---

## 2. `narin-ops` Host Operations Shim Allowlist Policy (6 Subcommands)

Both `/var/run/docker.sock` and `docker-socket-proxy` are **strictly prohibited** (`AD-2`). When host service control, log inspection, or immutable application releases are required, `06-channels-scheduler-hardening/ops-shim.ts` communicates strictly over `/run/narin-ops/ops.sock` (`0o660`, group `narin-ops`) or `sudo -n /usr/local/bin/narin-ops` via `child_process.spawn` with `shell: false` and explicit argument arrays:

- **Permitted Commands Only (Strictly 6 Allowlisted Subcommands):**
  1. `status <allowlisted-service>`: `<allowlisted-service>` must match `^[a-z0-9][a-z0-9_.-]{0,63}$` and exist in `NarinConfig.hostOps.allowlistedServices` (`narin.service` allowed read-only).
  2. `logs --tail <1..200> <allowlisted-service>`: integer `--tail` bounded strictly to `1..200` (`narin.service` allowed read-only); rejects `--follow`, `-f`, paths, and shell metacharacters.
  3. `restart <app_id>`: restarts an allowlisted managed app unit; hard-rejects `narin.service` (`VETO_BLOCKING`).
  4. `stage-deploy <app_id> <artifact_sha256>`: stages immutable `/opt/apps/<app_id>/releases/<artifact_sha256>` (`^[a-f0-9]{64}$`) and executes `staging_smoke`; hard-rejects `narin.service`.
  5. `promote-prod <app_id> <artifact_sha256>`: updates `previous` -> `current`, atomically swaps `current` symlink to `<artifact_sha256>`, reloads `<app_id>.service`, and executes a `30s` deterministic health probe with instant auto-rollback to `previous` on failure; hard-rejects `narin.service`.
  6. `rollback-prod <app_id>`: atomically reverts `current` symlink to `previous` and reloads `<app_id>.service`; hard-rejects `narin.service`.
- **Explicitly Banned:** `/var/run/docker.sock` and `docker-socket-proxy` are banned, along with `inspect` / `Config.Env` access, arbitrary `exec`, SQLite/volume mutations, `/etc/<app>/.env` printing or edits, and firewall/SSH edits.

### 2.1 `/etc/sudoers.d/narin-ops` Drop-In

```ini
Defaults:narin !requiretty
narin ALL=(root) NOPASSWD: /usr/local/bin/narin-ops
```

### 2.2 `/usr/local/bin/narin-ops` Wrapper Skeleton (`0755`, owned by `root:root`)

```sh
#!/bin/sh
set -eu

RELEASES_ROOT="/opt/apps"
CMD="${1:-}"

validate_id() {
  printf '%s' "$1" | grep -Eq '^[a-z0-9][a-z0-9_.-]{0,63}$'
}

validate_sha() {
  printf '%s' "$1" | grep -Eq '^[a-f0-9]{64}$'
}

reject_self_mutation() {
  case "$1" in
    narin|narin.service)
      printf 'ERROR: mutating narin.service is prohibited\n' >&2
      exit 77
      ;;
  esac
}

case "$CMD" in
  status)
    SVC="${2:-}"
    validate_id "$SVC"
    exec /usr/bin/systemctl show -p ActiveState -p SubState -p Result -p MainPID "$SVC"
    ;;
  logs)
    [ "${2:-}" = "--tail" ] || exit 64
    TAIL="${3:-}"
    SVC="${4:-}"
    printf '%s' "$TAIL" | grep -Eq '^[0-9]+$'
    [ "$TAIL" -ge 1 ] && [ "$TAIL" -le 200 ]
    validate_id "$SVC"
    exec /usr/bin/journalctl -u "$SVC" -n "$TAIL" --no-pager
    ;;
  restart)
    APP="${2:-}"
    validate_id "$APP"
    reject_self_mutation "$APP"
    exec /usr/bin/systemctl restart "${APP}.service"
    ;;
  stage-deploy)
    APP="${2:-}"
    SHA="${3:-}"
    validate_id "$APP"
    validate_sha "$SHA"
    reject_self_mutation "$APP"
    STAGE_DIR="${RELEASES_ROOT}/${APP}/releases/${SHA}"
    [ -d "$STAGE_DIR" ]
    ln -sfn "$STAGE_DIR" "${RELEASES_ROOT}/${APP}/staging_current"
    printf 'STAGED %s %s\n' "$APP" "$SHA"
    ;;
  promote-prod)
    APP="${2:-}"
    SHA="${3:-}"
    validate_id "$APP"
    validate_sha "$SHA"
    reject_self_mutation "$APP"
    TARGET="${RELEASES_ROOT}/${APP}/releases/${SHA}"
    CURRENT="${RELEASES_ROOT}/${APP}/current"
    PREVIOUS="${RELEASES_ROOT}/${APP}/previous"
    [ -d "$TARGET" ]
    if [ -L "$CURRENT" ]; then
      ln -sfn "$(readlink -f "$CURRENT")" "$PREVIOUS"
    fi
    ln -sfn "$TARGET" "${CURRENT}.next"
    mv -Tf "${CURRENT}.next" "$CURRENT"
    /usr/bin/systemctl reload-or-restart "${APP}.service"
    printf 'PROMOTED %s %s\n' "$APP" "$SHA"
    ;;
  rollback-prod)
    APP="${2:-}"
    validate_id "$APP"
    reject_self_mutation "$APP"
    CURRENT="${RELEASES_ROOT}/${APP}/current"
    PREVIOUS="${RELEASES_ROOT}/${APP}/previous"
    [ -L "$PREVIOUS" ]
    ln -sfn "$(readlink -f "$PREVIOUS")" "${CURRENT}.next"
    mv -Tf "${CURRENT}.next" "$CURRENT"
    /usr/bin/systemctl reload-or-restart "${APP}.service"
    printf 'ROLLED_BACK %s\n' "$APP"
    ;;
  *)
    printf 'ERROR: unsupported subcommand\n' >&2
    exit 64
    ;;
esac
```
