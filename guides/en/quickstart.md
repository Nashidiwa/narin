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
