# Quickstart & Loopback Access

> Narin `v1.0.0` runs on Node.js 24 LTS inside a strict `< 1 GB RAM` VPS footprint (`MemoryHigh=200M`, `MemoryMax=256M`, `--max-old-space-size=128 --optimize-for-size`).

## 1. Initial Setup Wizard

Run the ephemeral CLI setup wizard to generate `narin.yaml` (`0640`), `.env` (`0600`), `ipc.token` (`0600`), and `systemd` unit files:

```bash
node dist/app/cli.js setup --lang en --out-dir /etc/narin
```

## 2. Starting Services

Enable and start the privileged socket shim first, followed by the main daemon:

```bash
sudo systemctl enable --now narin-ops.socket
sudo systemctl enable --now narin.service
```

## 3. Opening the Companion Dashboard Safely

The companion micro-UI binds strictly to `127.0.0.1` (or an allowlisted Tailscale Serve peer IP). Plain HTTP binding to `0.0.0.0` is blocked at startup.

- **SSH Tunnel:** `ssh -L 8443:127.0.0.1:8443 operator@your-vps`
- **Local URL:** [http://127.0.0.1:8443/dashboard](/dashboard)
- **Liveness Probe:** [http://127.0.0.1:8443/health](/health)

## 4. Manual & Container Testing (Without `systemd`)

When running `dist/app/daemon.js` directly for local or container testing (outside `deploy/vps-install.sh`):

- **Initialize `stateDir` and `principles.md`:** `cli.js setup` generates config/secret files only. Create `<stateDir>/repo`, `<stateDir>/evidence`, and `<stateDir>/repo/principles.md` containing a `## Core Rules` heading before starting the daemon; otherwise boot logs a `critical` principles validation error.
- **Load `.env` into the shell:** Run `set -a && source .env && set +a` before launching `daemon.js` or `cli.js` so provider secrets and `NARIN_CLI_TOKEN` are exported.
- **Non-interactive `setup` schema:** When using `cli.js setup --non-interactive --config bootstrap.yaml`, `mcp.sourceUrl` is required in `bootstrap.yaml`.
- **Expected local differences & HTTP checks:** Without `LD_PRELOAD=libnarin_nondumpable.so` (compiled by `vps-install.sh` for production), the daemon logs a non-fatal `Process is dumpable on Linux` warning. When probing endpoints with `curl`, use `GET` on `/health` or `/source` rather than `curl -I` (`HEAD`) on `/dashboard`, which returns `405 Method Not Allowed`.
