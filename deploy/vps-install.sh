#!/usr/bin/env bash
# narin Linux VPS Preflight, Installer, and Post-Install Verifier (AGPL-3.0-or-later)
set -euo pipefail

DEFAULT_REPO="Nashidiwa/Narin"
DEFAULT_VERSION="v1.0.0"
DEFAULT_INSTALL_DIR="/opt/narin"
DEFAULT_CONFIG_PATH="/etc/narin/narin.yaml"
DEFAULT_PORT="8443"
DEFAULT_LANG="en"
MEMORY_MAX_BYTES=268435456

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0
TMP_WORKDIR=""

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$*"
}

warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '[WARN] %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$*" >&2
}

info() {
  printf '[INFO] %s\n' "$*"
}

cleanup() {
  if [[ -n "${TMP_WORKDIR}" && -d "${TMP_WORKDIR}" ]]; then
    rm -rf "${TMP_WORKDIR}"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: vps-install.sh <command> [options]

Commands:
  preflight   Read-only host check (OS, systemd cgroup v2, Node >= 24, gcc, disk, RAM, DNS)
  install     Run preflight, download/verify tarball, compile preload .so, setup & verify
  verify      Read-only post-install audit (services, cgroup RSS, PR_SET_DUMPABLE, perms, HTTP, nft)
  help        Show this message

Preflight / Verify options:
  --port <port>           HTTP/HTTPS probe port (default: 8443, or detected from narin.yaml in verify)
  --install-dir <dir>     Install prefix (default: /opt/narin)
  --config <path>         Config path for verify (default: /etc/narin/narin.yaml)
  --apply-nftables        Treat missing nft binary as fatal during preflight

Install options:
  --version <vX.Y.Z>      GitHub Release tag to fetch (default: v1.0.0)
  --tarball <path>        Use a local narin-*.tar.gz instead of downloading from GitHub
  --repo <owner/name>     GitHub repository (default: Nashidiwa/Narin)
  --install-dir <dir>     Target directory (default: /opt/narin)
  --lang <en|vi>          Setup wizard language (default: en)
  --skip-setup            Skip cli.js setup & install-systemd.sh (still upgrades /opt/narin)
  --apply-nftables        Install /opt/narin/deploy/nftables.conf to /etc/nftables.d/narin.conf and load
  --port <port>           Override health probe port (default: 8443)
  --yes                   Skip interactive confirmation before running install-systemd.sh
EOF
}

reset_counters() {
  PASS_COUNT=0
  WARN_COUNT=0
  FAIL_COUNT=0
}

print_summary() {
  local label="$1"
  printf '\n=== %s Summary: %d passed, %d warning(s), %d failed ===\n' \
    "${label}" "${PASS_COUNT}" "${WARN_COUNT}" "${FAIL_COUNT}"
  if [[ "${FAIL_COUNT}" -gt 0 ]]; then
    return 1
  fi
  return 0
}

check_cmd_required() {
  local cmd="$1"
  local hint="${2:-}"
  if command -v "${cmd}" >/dev/null 2>&1; then
    pass "Found command '${cmd}' ($(command -v "${cmd}"))"
  else
    if [[ -n "${hint}" ]]; then
      fail "Missing required command '${cmd}' (${hint})"
    else
      fail "Missing required command '${cmd}'"
    fi
  fi
}

check_disk_mb() {
  local target_dir="$1"
  local probe_dir="${target_dir}"
  while [[ ! -d "${probe_dir}" && "${probe_dir}" != "/" ]]; do
    probe_dir="$(dirname "${probe_dir}")"
  done
  local avail_kb
  avail_kb="$(df -Pk "${probe_dir}" | awk 'NR==2 {print $4}')"
  local avail_mb=$((avail_kb / 1024))
  if [[ "${avail_mb}" -lt 128 ]]; then
    fail "Low free disk space at ${probe_dir}: ${avail_mb} MB (< 128 MB minimum)"
  elif [[ "${avail_mb}" -lt 512 ]]; then
    warn "Tight free disk space at ${probe_dir}: ${avail_mb} MB (< 512 MB recommended)"
  else
    pass "Free disk space at ${probe_dir}: ${avail_mb} MB"
  fi
}

validate_port() {
  local p="$1"
  if [[ ! "${p}" =~ ^[0-9]+$ ]] || [[ "${p}" -lt 1 || "${p}" -gt 65535 ]]; then
    printf 'Error: invalid port "%s" (must be 1..65535)\n' "${p}" >&2
    exit 1
  fi
}

cmd_preflight() {
  local port="${DEFAULT_PORT}"
  local install_dir="${DEFAULT_INSTALL_DIR}"
  local require_nft="0"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --port)
        port="${2:?Missing value for --port}"
        shift 2
        ;;
      --install-dir)
        install_dir="${2:?Missing value for --install-dir}"
        shift 2
        ;;
      --apply-nftables)
        require_nft="1"
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        printf 'Error: unknown preflight option "%s"\n' "$1" >&2
        return 1
        ;;
    esac
  done
  validate_port "${port}"
  reset_counters

  info "Running preflight checks on $(hostname)..."

  if [[ "$(uname -s)" == "Linux" ]]; then
    pass "Operating system is Linux ($(uname -m))"
  else
    fail "Unsupported OS '$(uname -s)'; bare-metal Linux required"
  fi

  if [[ -d /run/systemd/system ]]; then
    pass "systemd init system detected"
  else
    fail "systemd is not active (/run/systemd/system missing)"
  fi

  if [[ -f /sys/fs/cgroup/cgroup.controllers ]]; then
    pass "Unified cgroup v2 hierarchy active"
  else
    fail "cgroup v2 missing (/sys/fs/cgroup/cgroup.controllers not found; required for nftables/memory limits)"
  fi

  if command -v node >/dev/null 2>&1; then
    local node_ver node_major
    node_ver="$(node -v)"
    node_major="${node_ver#v}"
    node_major="${node_major%%.*}"
    if [[ "${node_major}" =~ ^[0-9]+$ ]] && [[ "${node_major}" -ge 24 ]]; then
      pass "Node.js ${node_ver} meets >= 24.0.0 requirement"
    else
      fail "Node.js ${node_ver} is too old; Node.js >= 24.0.0 LTS required"
    fi
  else
    fail "Missing required command 'node' (Node.js >= 24.0.0 LTS required)"
  fi

  check_cmd_required npm "install Node.js 24 npm package"
  check_cmd_required gcc "required to compile deploy/libnarin_nondumpable.so"
  check_cmd_required tar
  check_cmd_required curl
  check_cmd_required sha256sum
  check_cmd_required install "coreutils"
  check_cmd_required systemctl

  if command -v nft >/dev/null 2>&1; then
    pass "Found command 'nft' ($(command -v nft))"
  elif [[ "${require_nft}" == "1" ]]; then
    fail "Missing required command 'nft' (--apply-nftables requested)"
  else
    warn "Command 'nft' not found (install nftables before loading deploy/nftables.conf)"
  fi

  if [[ -r /proc/meminfo ]]; then
    local mem_total_kb mem_total_mb
    mem_total_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
    mem_total_mb=$((mem_total_kb / 1024))
    if [[ "${mem_total_mb}" -lt 450 ]]; then
      fail "Host MemTotal is ${mem_total_mb} MB (< 450 MB; Node daemon ceiling is 256M)"
    elif [[ "${mem_total_mb}" -lt 768 ]]; then
      warn "Host MemTotal is ${mem_total_mb} MB; monitor cgroup usage closely alongside OS services"
    else
      pass "Host MemTotal is ${mem_total_mb} MB (narin ceiling configured at 256M)"
    fi
  fi

  check_disk_mb "${install_dir}"
  check_disk_mb "/var/lib"

  if command -v ss >/dev/null 2>&1; then
    if ss -ltnH 2>/dev/null | grep -qE "[:.]${port}[[:space:]]"; then
      warn "TCP port ${port} already has a listening socket (expected if upgrading an active narin instance)"
    else
      pass "TCP port ${port} is available"
    fi
  fi

  if [[ -r /etc/resolv.conf ]]; then
    local extra_dns=()
    while IFS= read -r ns; do
      [[ -z "${ns}" ]] && continue
      case "${ns}" in
        127.0.0.53|169.254.169.254|100.100.100.100|::1) ;;
        *) extra_dns+=("${ns}") ;;
      esac
    done < <(awk '/^[[:space:]]*nameserver[[:space:]]+/ {print $2}' /etc/resolv.conf)
    if [[ "${#extra_dns[@]}" -gt 0 ]]; then
      warn "Host /etc/resolv.conf uses DNS resolver(s) [${extra_dns[*]}]; add them to HOST_RESOLVERS_V4 in deploy/nftables.conf before applying nftables"
    else
      pass "Host /etc/resolv.conf resolvers match default HOST_RESOLVERS_V4"
    fi
  fi

  print_summary "Preflight"
}

detect_config_endpoint() {
  local config_path="$1"
  local install_dir="$2"
  local default_port="$3"
  local yaml_mod="${install_dir}/node_modules/yaml/dist/index.js"
  if [[ ! -r "${config_path}" || ! -f "${yaml_mod}" ]] || ! command -v node >/dev/null 2>&1; then
    printf '%s 0\n' "${default_port}"
    return 0
  fi
  NARIN_VERIFY_CFG="${config_path}" NARIN_VERIFY_YAML="${yaml_mod}" NARIN_VERIFY_PORT="${default_port}" \
    node --input-type=module -e '
      import fs from "node:fs";
      import { pathToFileURL } from "node:url";
      const portFallback = process.env.NARIN_VERIFY_PORT || "8443";
      try {
        const yaml = await import(pathToFileURL(process.env.NARIN_VERIFY_YAML).href);
        const cfg = yaml.parse(fs.readFileSync(process.env.NARIN_VERIFY_CFG, "utf8")) || {};
        const p = Number.isInteger(cfg?.http?.port) ? String(cfg.http.port) : portFallback;
        const tls = cfg?.http?.tls?.enabled === true ? "1" : "0";
        process.stdout.write(`${p} ${tls}\n`);
      } catch {
        process.stdout.write(`${portFallback} 0\n`);
      }
    '
}

check_file_perm_owner() {
  local file_path="$1"
  local expected_mode="$2"
  local expected_owner="$3"
  local must_exist="${4:-1}"
  if [[ ! -e "${file_path}" ]]; then
    if [[ "${must_exist}" == "1" ]]; then
      fail "Missing required path ${file_path}"
    else
      warn "Optional path ${file_path} not present"
    fi
    return
  fi
  local actual
  actual="$(stat -c '%a %U:%G' "${file_path}")"
  if [[ "${actual}" == "${expected_mode} ${expected_owner}" ]]; then
    pass "${file_path} has expected mode/owner (${actual})"
  else
    fail "${file_path} has mode/owner '${actual}' (expected '${expected_mode} ${expected_owner}')"
  fi
}

cmd_verify() {
  local port="${DEFAULT_PORT}"
  local port_overridden="0"
  local install_dir="${DEFAULT_INSTALL_DIR}"
  local config_path="${DEFAULT_CONFIG_PATH}"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --port)
        port="${2:?Missing value for --port}"
        port_overridden="1"
        shift 2
        ;;
      --install-dir)
        install_dir="${2:?Missing value for --install-dir}"
        shift 2
        ;;
      --config)
        config_path="${2:?Missing value for --config}"
        shift 2
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        printf 'Error: unknown verify option "%s"\n' "$1" >&2
        return 1
        ;;
    esac
  done
  validate_port "${port}"
  reset_counters

  info "Running post-install verification..."

  if systemctl is-active --quiet narin-ops.socket; then
    pass "narin-ops.socket is active"
  else
    fail "narin-ops.socket is not active"
  fi

  if systemctl is-active --quiet narin.service; then
    pass "narin.service is active"
  else
    fail "narin.service is not active (inspect: journalctl -u narin.service -n 80 --no-pager)"
  fi

  local main_pid mem_cur mem_peak
  main_pid="$(systemctl show -p MainPID --value narin.service 2>/dev/null || echo 0)"
  mem_cur="$(systemctl show -p MemoryCurrent --value narin.service 2>/dev/null || echo 0)"
  mem_peak="$(systemctl show -p MemoryPeak --value narin.service 2>/dev/null || echo 0)"

  if [[ "${main_pid}" =~ ^[1-9][0-9]*$ ]]; then
    pass "narin.service MainPID is ${main_pid}"
    if [[ -e "/proc/${main_pid}/environ" ]]; then
      local env_uid
      env_uid="$(stat -c '%u' "/proc/${main_pid}/environ" 2>/dev/null || echo -1)"
      if [[ "${env_uid}" == "0" ]]; then
        pass "/proc/${main_pid}/environ is owned by root (uid=0; PR_SET_DUMPABLE=0 verified)"
      else
        fail "/proc/${main_pid}/environ uid=${env_uid} (expected 0; check libnarin_nondumpable.so preload)"
      fi
    else
      warn "/proc/${main_pid}/environ not readable (requires root privileges to verify PR_SET_DUMPABLE=0)"
    fi
  else
    fail "narin.service has invalid MainPID '${main_pid}'"
  fi

  if [[ "${mem_cur}" =~ ^[0-9]+$ ]] && [[ "${mem_cur}" -gt 0 ]]; then
    local cur_mb=$((mem_cur / 1048576))
    if [[ "${mem_cur}" -le "${MEMORY_MAX_BYTES}" ]]; then
      pass "narin.service MemoryCurrent=${cur_mb} MiB (peak=$((mem_peak / 1048576)) MiB, ceiling=256 MiB)"
    else
      fail "narin.service MemoryCurrent=${cur_mb} MiB exceeds 256 MiB ceiling"
    fi
  else
    warn "MemoryCurrent unavailable for narin.service (${mem_cur})"
  fi

  if [[ -f "${install_dir}/deploy/libnarin_nondumpable.so" ]]; then
    pass "Compiled preload library present at ${install_dir}/deploy/libnarin_nondumpable.so"
  else
    fail "Missing compiled ${install_dir}/deploy/libnarin_nondumpable.so"
  fi

  if [[ "$(id -u)" -eq 0 ]]; then
    check_file_perm_owner "${config_path}" "640" "root:narin"
    check_file_perm_owner "/etc/narin/.env" "600" "root:root"
    check_file_perm_owner "/etc/narin-ops/ipc.token" "600" "root:root"
    if [[ -f /etc/narin-ops/allowlist.json ]]; then
      pass "Found /etc/narin-ops/allowlist.json"
    else
      fail "Missing /etc/narin-ops/allowlist.json"
    fi
    if [[ -S /run/narin-ops/ops.sock ]]; then
      check_file_perm_owner "/run/narin-ops/ops.sock" "660" "root:narin-ops"
    else
      fail "Missing Unix socket /run/narin-ops/ops.sock"
    fi
    check_file_perm_owner "/var/lib/narin" "750" "narin:narin"
  else
    warn "Not running as root; skipping 0600 secret and /proc/<pid>/environ ownership checks"
  fi

  local detected tls_enabled="0" scheme="http" curl_flags="-fsS"
  detected="$(detect_config_endpoint "${config_path}" "${install_dir}" "${port}")"
  if [[ "${port_overridden}" == "0" ]]; then
    port="${detected%% *}"
  fi
  tls_enabled="${detected##* }"
  if [[ "${tls_enabled}" == "1" ]]; then
    scheme="https"
    curl_flags="-fsSk"
  fi

  local endpoint code
  for endpoint in /health /source /license; do
    code="$(curl ${curl_flags} --max-time 5 -o /dev/null -w '%{http_code}' "${scheme}://127.0.0.1:${port}${endpoint}" 2>/dev/null || echo 000)"
    if [[ "${code}" == "200" ]]; then
      pass "GET ${scheme}://127.0.0.1:${port}${endpoint} returned HTTP 200"
    else
      fail "GET ${scheme}://127.0.0.1:${port}${endpoint} failed (HTTP ${code})"
    fi
  done

  if command -v nft >/dev/null 2>&1; then
    if [[ "$(id -u)" -eq 0 ]]; then
      if nft list table inet narin_egress >/dev/null 2>&1; then
        pass "nftables table 'inet narin_egress' is active"
      else
        warn "nftables table 'inet narin_egress' is not loaded (run: nft -f /etc/nftables.d/narin.conf)"
      fi
    else
      warn "Skipping nftables kernel table inspection (not running as root)"
    fi
  fi

  print_summary "Post-Install Verification"
}

cmd_install() {
  local version="${DEFAULT_VERSION}"
  local tarball=""
  local repo="${DEFAULT_REPO}"
  local install_dir="${DEFAULT_INSTALL_DIR}"
  local lang="${DEFAULT_LANG}"
  local skip_setup="0"
  local apply_nftables="0"
  local port="${DEFAULT_PORT}"
  local assume_yes="0"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        version="${2:?Missing value for --version}"
        shift 2
        ;;
      --tarball)
        tarball="${2:?Missing value for --tarball}"
        shift 2
        ;;
      --repo)
        repo="${2:?Missing value for --repo}"
        shift 2
        ;;
      --install-dir)
        install_dir="${2:?Missing value for --install-dir}"
        shift 2
        ;;
      --lang)
        lang="${2:?Missing value for --lang}"
        shift 2
        ;;
      --skip-setup)
        skip_setup="1"
        shift
        ;;
      --apply-nftables)
        apply_nftables="1"
        shift
        ;;
      --port)
        port="${2:?Missing value for --port}"
        shift 2
        ;;
      --yes)
        assume_yes="1"
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        printf 'Error: unknown install option "%s"\n' "$1" >&2
        return 1
        ;;
    esac
  done

  if [[ "$(id -u)" -ne 0 ]]; then
    printf 'Error: install must run as root (use sudo)\n' >&2
    exit 1
  fi
  if [[ ! "${repo}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    printf 'Error: invalid --repo "%s"\n' "${repo}" >&2
    exit 1
  fi
  if [[ -z "${tarball}" ]] && [[ ! "${version}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    printf 'Error: invalid --version "%s" (expected vX.Y.Z)\n' "${version}" >&2
    exit 1
  fi
  if [[ "${lang}" != "en" && "${lang}" != "vi" ]]; then
    printf 'Error: invalid --lang "%s" (expected en or vi)\n' "${lang}" >&2
    exit 1
  fi
  validate_port "${port}"

  local preflight_args=(--port "${port}" --install-dir "${install_dir}")
  if [[ "${apply_nftables}" == "1" ]]; then
    preflight_args+=(--apply-nftables)
  fi
  cmd_preflight "${preflight_args[@]}"

  TMP_WORKDIR="$(mktemp -d /tmp/narin-install.XXXXXX)"
  local archive_path=""

  if [[ -n "${tarball}" ]]; then
    if [[ ! -f "${tarball}" ]]; then
      printf 'Error: tarball "%s" not found\n' "${tarball}" >&2
      exit 1
    fi
    archive_path="$(readlink -f "${tarball}")"
    local sibling_sums
    sibling_sums="$(dirname "${archive_path}")/SHA256SUMS.txt"
    if [[ -f "${sibling_sums}" ]]; then
      info "Verifying checksums against ${sibling_sums}..."
      (cd "$(dirname "${archive_path}")" && sha256sum -c --ignore-missing SHA256SUMS.txt)
      pass "Tarball SHA-256 checksum verified"
    else
      warn "No SHA256SUMS.txt next to ${archive_path}; skipping checksum verification"
    fi
  else
    local base_url="https://github.com/${repo}/releases/download/${version}"
    archive_path="${TMP_WORKDIR}/narin-${version}.tar.gz"
    info "Downloading narin ${version} from ${base_url}..."
    curl -fsSL -o "${archive_path}" "${base_url}/narin-${version}.tar.gz"
    curl -fsSL -o "${TMP_WORKDIR}/SHA256SUMS.txt" "${base_url}/SHA256SUMS.txt"
    (cd "${TMP_WORKDIR}" && sha256sum -c SHA256SUMS.txt)
    pass "Downloaded and verified narin-${version}.tar.gz"
  fi

  local parent_dir stage_dir backup_dir
  parent_dir="$(dirname "${install_dir}")"
  install -d -m 0755 "${parent_dir}"
  stage_dir="${install_dir}.staging.$$"
  backup_dir="${install_dir}.prev.$$"
  rm -rf "${stage_dir}" "${backup_dir}"
  install -d -m 0755 "${stage_dir}"

  info "Unpacking runtime bundle into staging directory ${stage_dir}..."
  tar -xzf "${archive_path}" -C "${stage_dir}"

  local req
  for req in dist/app/daemon.js dist/app/cli.js dist/app/narin-ops-daemon.js deploy/narin_nondumpable.c package.json package-lock.json .npmrc LICENSE; do
    if [[ ! -f "${stage_dir}/${req}" ]]; then
      rm -rf "${stage_dir}"
      printf 'Error: release tarball missing required artifact "%s"\n' "${req}" >&2
      exit 1
    fi
  done

  info "Installing production Node dependencies (omit=optional via .npmrc)..."
  (cd "${stage_dir}" && npm ci --omit=dev)

  info "Compiling libnarin_nondumpable.so (PR_SET_DUMPABLE=0 constructor)..."
  gcc -shared -fPIC -O2 -Wall -Wextra \
    -o "${stage_dir}/deploy/libnarin_nondumpable.so" \
    "${stage_dir}/deploy/narin_nondumpable.c"
  chmod 0755 "${stage_dir}/deploy/libnarin_nondumpable.so"
  if LD_PRELOAD="${stage_dir}/deploy/libnarin_nondumpable.so" /bin/true; then
    pass "libnarin_nondumpable.so compiled and LD_PRELOAD constructor smoke check passed"
  else
    rm -rf "${stage_dir}"
    printf 'Error: compiled libnarin_nondumpable.so failed LD_PRELOAD smoke check\n' >&2
    exit 1
  fi

  if [[ -f "${stage_dir}/deploy/vps-install.sh" ]]; then
    chmod 0755 "${stage_dir}/deploy/vps-install.sh"
  fi
  chown -R root:root "${stage_dir}"

  local was_active="0"
  if systemctl is-active --quiet narin.service; then
    was_active="1"
    info "Stopping narin.service before swapping ${install_dir}..."
    systemctl stop narin.service
  fi

  if [[ -e "${install_dir}" ]]; then
    mv "${install_dir}" "${backup_dir}"
  fi
  if mv "${stage_dir}" "${install_dir}"; then
    rm -rf "${backup_dir}"
    pass "Installed runtime files atomically into ${install_dir}"
  else
    if [[ -e "${backup_dir}" ]]; then
      mv "${backup_dir}" "${install_dir}" || true
    fi
    if [[ "${was_active}" == "1" ]]; then
      systemctl start narin.service || true
    fi
    rm -rf "${stage_dir}"
    printf 'Error: failed moving staging directory to %s\n' "${install_dir}" >&2
    exit 1
  fi

  if [[ "${skip_setup}" == "0" && ! -f "${DEFAULT_CONFIG_PATH}" ]]; then
    info "Running setup wizard (language: ${lang})..."
    node "${install_dir}/dist/app/cli.js" setup --lang "${lang}"
    if [[ -f /etc/narin/deploy/install-systemd.sh ]]; then
      local proceed="y"
      if [[ "${assume_yes}" == "0" ]]; then
        printf 'Install systemd units and start narin services from /etc/narin/deploy/install-systemd.sh? [y/N] '
        read -r proceed
      fi
      if [[ "${proceed}" =~ ^[Yy]$ ]]; then
        sh /etc/narin/deploy/install-systemd.sh
      else
        warn "Skipped /etc/narin/deploy/install-systemd.sh; run it manually before calling verify"
      fi
    else
      printf 'Error: expected /etc/narin/deploy/install-systemd.sh was not generated\n' >&2
      exit 1
    fi
  else
    if [[ "${skip_setup}" == "1" ]]; then
      info "Skipping setup wizard (--skip-setup)"
    else
      info "Existing ${DEFAULT_CONFIG_PATH} preserved; reloading systemd services..."
    fi
    if [[ -f /etc/systemd/system/narin.service ]]; then
      systemctl daemon-reload
      systemctl try-restart narin-ops.service || true
      systemctl restart narin.service
    fi
  fi

  if [[ "${apply_nftables}" == "1" ]]; then
    info "Applying /etc/nftables.d/narin.conf..."
    install -d -m 0755 /etc/nftables.d
    install -m 0644 -o root -g root "${install_dir}/deploy/nftables.conf" /etc/nftables.d/narin.conf
    nft -f /etc/nftables.d/narin.conf
    pass "Loaded nftables egress table 'inet narin_egress'"
  else
    info "nftables not automatically modified; review HOST_RESOLVERS_V4 in ${install_dir}/deploy/nftables.conf and load with: nft -f /etc/nftables.d/narin.conf"
  fi

  local attempt=0
  while [[ "${attempt}" -lt 10 ]]; do
    if curl -fsS --max-time 2 -o /dev/null "http://127.0.0.1:${port}/health" 2>/dev/null || \
       curl -fsSk --max-time 2 -o /dev/null "https://127.0.0.1:${port}/health" 2>/dev/null; then
      break
    fi
    attempt=$((attempt + 1))
    sleep 1
  done

  cmd_verify --port "${port}" --install-dir "${install_dir}" --config "${DEFAULT_CONFIG_PATH}"
}

main() {
  local subcmd="${1:-help}"
  shift || true
  case "${subcmd}" in
    preflight)
      cmd_preflight "$@"
      ;;
    install)
      cmd_install "$@"
      ;;
    verify)
      cmd_verify "$@"
      ;;
    help|-h|--help)
      usage
      ;;
    *)
      printf 'Error: unknown subcommand "%s"\n' "${subcmd}" >&2
      usage
      exit 1
      ;;
  esac
}

main "$@"
