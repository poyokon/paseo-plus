#!/usr/bin/env sh
set -eu

SSH_HOST="${SSH_HOST:-}"
PREVIEW_DOMAIN="${PREVIEW_DOMAIN:-}"
NETWORK_NAME="${NETWORK_NAME:-}"
COMPOSE_FILE="${COMPOSE_FILE:-}"
SERVICE="${SERVICE:-web}"
PORT="${PORT:-3000}"
HEALTH_PATH="${HEALTH_PATH:-/}"
READY_TIMEOUT="${READY_TIMEOUT:-90}"
REMOTE_BASE_DIR="${REMOTE_BASE_DIR:-/var/tmp/paseo-factory-runs}"
REPO_DIR="${REPO_DIR:-.}"

usage() {
  cat <<'EOF'
Usage: verify-preview.sh [options]

Language-agnostic dual-lease concurrency verification for Paseo Plus remote Docker previews.

Options (or matching environment variables):
  --ssh-host <host>          SSH host alias or user@host (required; env: SSH_HOST)
  --preview-domain <domain>  Wildcard preview domain, e.g. preview.example.local (optional; env: PREVIEW_DOMAIN)
  --network-name <name>      External Docker network, e.g. paseo-preview-shared (optional; env: NETWORK_NAME)
  --compose-file <path>      Relative Compose file path (default: auto-detect compose.yaml/compose.yml/docker-compose.yml)
  --service <name>           Primary Compose service name (default: web)
  --port <port>              Container port to probe (default: 3000)
  --health-path <path>       HTTP health path (default: /)
  --ready-timeout <sec>      Readiness probe timeout in seconds (default: 90)
  --remote-base-dir <dir>    Remote lease base directory (default: /var/tmp/paseo-factory-runs)
  --repo-dir <dir>           Local repository directory to sync (default: .)
  -h, --help                 Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --ssh-host)
      SSH_HOST="${2:?--ssh-host requires a value}"
      shift 2
      ;;
    --preview-domain)
      PREVIEW_DOMAIN="${2:-}"
      shift 2
      ;;
    --network-name)
      NETWORK_NAME="${2:-}"
      shift 2
      ;;
    --compose-file)
      COMPOSE_FILE="${2:?--compose-file requires a value}"
      shift 2
      ;;
    --service)
      SERVICE="${2:?--service requires a value}"
      shift 2
      ;;
    --port)
      PORT="${2:?--port requires a value}"
      shift 2
      ;;
    --health-path)
      HEALTH_PATH="${2:?--health-path requires a value}"
      shift 2
      ;;
    --ready-timeout)
      READY_TIMEOUT="${2:?--ready-timeout requires a value}"
      shift 2
      ;;
    --remote-base-dir)
      REMOTE_BASE_DIR="${2:?--remote-base-dir requires a value}"
      shift 2
      ;;
    --repo-dir)
      REPO_DIR="${2:?--repo-dir requires a value}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

for cmd in ssh tar curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    printf 'Missing required command: %s\n' "$cmd" >&2
    exit 1
  fi
done

if [ -z "$SSH_HOST" ]; then
  printf 'Error: --ssh-host (or SSH_HOST) is required.\n' >&2
  exit 2
fi

if [ ! -d "$REPO_DIR" ]; then
  printf 'Error: repository directory does not exist: %s\n' "$REPO_DIR" >&2
  exit 2
fi

if [ -z "$COMPOSE_FILE" ]; then
  if [ -f "${REPO_DIR}/compose.yaml" ]; then
    COMPOSE_FILE="compose.yaml"
  elif [ -f "${REPO_DIR}/compose.yml" ]; then
    COMPOSE_FILE="compose.yml"
  elif [ -f "${REPO_DIR}/docker-compose.yml" ]; then
    COMPOSE_FILE="docker-compose.yml"
  else
    printf 'Error: could not detect compose.yaml, compose.yml, or docker-compose.yml in %s\n' "$REPO_DIR" >&2
    exit 2
  fi
fi

case "$COMPOSE_FILE" in
  /*|*..*|*[!a-zA-Z0-9._/-]*)
    printf 'Error: invalid compose file path: %s\n' "$COMPOSE_FILE" >&2
    exit 2
    ;;
esac

case "$SERVICE" in
  ""|*[!a-zA-Z0-9._-]*)
    printf 'Error: invalid service name: %s\n' "$SERVICE" >&2
    exit 2
    ;;
esac

case "$PORT" in
  ""|*[!0-9]*)
    printf 'Error: invalid port: %s\n' "$PORT" >&2
    exit 2
    ;;
esac

case "$READY_TIMEOUT" in
  ""|*[!0-9]*)
    printf 'Error: invalid ready timeout: %s\n' "$READY_TIMEOUT" >&2
    exit 2
    ;;
esac

REMOTE_BASE_DIR=$(printf '%s' "$REMOTE_BASE_DIR" | sed 's:/*$::')
case "$REMOTE_BASE_DIR" in
  ""|*..*|*[!a-zA-Z0-9._/-]*)
    printf 'Error: invalid remote base dir: %s\n' "$REMOTE_BASE_DIR" >&2
    exit 2
    ;;
  /*) ;;
  *)
    printf 'Error: remote base dir must be an absolute path: %s\n' "$REMOTE_BASE_DIR" >&2
    exit 2
    ;;
esac

if [ -n "$NETWORK_NAME" ]; then
  case "$NETWORK_NAME" in
    [!a-zA-Z0-9]*|*[!a-zA-Z0-9._-]*)
      printf 'Error: invalid Docker network name: %s\n' "$NETWORK_NAME" >&2
      exit 2
      ;;
  esac
fi

PREVIEW_DOMAIN=$(printf '%s' "$PREVIEW_DOMAIN" | sed 's/^\*\.//; s/^\.*//; s/\.*$//')
case "$HEALTH_PATH" in
  /*) ;;
  *) HEALTH_PATH="/${HEALTH_PATH}" ;;
esac

RUN_TAG=$(date +%s)-$$
SLUG_A="verify-a-${RUN_TAG}"
SLUG_B="verify-b-${RUN_TAG}"
TMP_DIR=$(mktemp -d)
BUNDLE_PATH="${TMP_DIR}/bundle.tar.gz"
CLEANED_UP=0

run_ssh() {
  ssh -o BatchMode=yes -o ConnectTimeout=10 -- "$SSH_HOST" "$1"
}

resolve_browser_host() {
  resolved=$(ssh -G -- "$SSH_HOST" 2>/dev/null | awk 'tolower($1)=="hostname" { print $2; exit }')
  if [ -n "$resolved" ]; then
    printf '%s\n' "$resolved"
  else
    printf '%s\n' "$SSH_HOST"
  fi
}

build_override_yaml() {
  slug="$1"
  cat <<EOF
services:
  ${SERVICE}:
EOF
  if [ -n "$PREVIEW_DOMAIN" ]; then
    router="paseo-${slug}"
    host="${slug}.${PREVIEW_DOMAIN}"
    cat <<EOF
    ports: !reset []
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.${router}.rule=Host(\`${host}\`)"
      - "traefik.http.services.${router}.loadbalancer.server.port=${PORT}"
EOF
    if [ -n "$NETWORK_NAME" ]; then
      printf '      - "traefik.docker.network=%s"\n' "$NETWORK_NAME"
    fi
    printf '      - "paseo.factory.lease=%s"\n' "$slug"
  else
    cat <<EOF
    ports: !override
      - "0:${PORT}"
    labels:
      - "paseo.factory.lease=${slug}"
EOF
  fi
  if [ -n "$NETWORK_NAME" ]; then
    printf '    networks:\n'
    if [ "$NETWORK_NAME" != "default" ]; then
      printf '      default: {}\n'
    fi
    printf '      %s: {}\n' "$NETWORK_NAME"
    printf 'networks:\n'
    printf '  %s:\n' "$NETWORK_NAME"
    printf '    external: true\n'
  fi
}

pack_repo() {
  if [ "$(uname -s)" = "Darwin" ]; then
    set -- --no-xattrs --no-mac-metadata -C "$REPO_DIR"
  else
    set -- -C "$REPO_DIR"
  fi
  if command -v git >/dev/null 2>&1 && git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    list_file="${TMP_DIR}/files.lst"
    git -C "$REPO_DIR" ls-files --cached --others --exclude-standard \
      | grep -Ev '(^|/)(node_modules|\.git|\.venv|venv|target|\.next|\.nuxt|dist|build|\.turbo|__pycache__)(/|$)' \
      > "$list_file" || true
    COPYFILE_DISABLE=1 tar "$@" -czf "$BUNDLE_PATH" -T "$list_file"
  else
    COPYFILE_DISABLE=1 tar "$@" \
      --exclude='.git' \
      --exclude='node_modules' \
      --exclude='.venv' \
      --exclude='dist' \
      --exclude='build' \
      -czf "$BUNDLE_PATH" .
  fi
}

sync_and_up() {
  slug="$1"
  remote_dir="${REMOTE_BASE_DIR}/${slug}"
  project="paseo-${slug}"
  override_file="${TMP_DIR}/${slug}.override.yml"

  build_override_yaml "$slug" > "$override_file"
  run_ssh "mkdir -p '${remote_dir}' && tar -xzf - -C '${remote_dir}'" < "$BUNDLE_PATH"
  run_ssh "cat > '${remote_dir}/compose.paseo.override.yml'" < "$override_file"
  run_ssh "cd '${remote_dir}' && DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1 docker compose -p '${project}' -f '${COMPOSE_FILE}' -f compose.paseo.override.yml up -d --build --remove-orphans"
}

resolve_lease_url() {
  slug="$1"
  if [ -n "$PREVIEW_DOMAIN" ]; then
    printf 'http://%s.%s\n' "$slug" "$PREVIEW_DOMAIN"
    return 0
  fi
  remote_dir="${REMOTE_BASE_DIR}/${slug}"
  project="paseo-${slug}"
  port_out=$(run_ssh "cd '${remote_dir}' && docker compose -p '${project}' -f '${COMPOSE_FILE}' -f compose.paseo.override.yml port '${SERVICE}' '${PORT}'")
  mapped_port=$(printf '%s\n' "$port_out" | head -n 1 | sed 's/.*://')
  if [ -z "$mapped_port" ]; then
    printf 'Error: failed to resolve mapped port for lease %s\n' "$slug" >&2
    return 1
  fi
  browser_host=$(resolve_browser_host)
  printf 'http://%s:%s\n' "$browser_host" "$mapped_port"
}

probe_url_until_ready() {
  url="$1"
  deadline=$(( $(date +%s) + READY_TIMEOUT ))
  while [ "$(date +%s)" -le "$deadline" ]; do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "${url}${HEALTH_PATH}" 2>/dev/null || printf '000')
    case "$code" in
      2[0-9][0-9]|3[0-9][0-9]|401|403)
        printf '%s\n' "$code"
        return 0
        ;;
    esac
    sleep 1
  done
  printf 'Error: %s%s did not return HTTP 200..399, 401, or 403 within %ss\n' "$url" "$HEALTH_PATH" "$READY_TIMEOUT" >&2
  return 1
}

teardown_lease() {
  slug="$1"
  remote_dir="${REMOTE_BASE_DIR}/${slug}"
  project="paseo-${slug}"
  run_ssh "if [ -d '${remote_dir}' ]; then cd '${remote_dir}' && docker compose -p '${project}' -f '${COMPOSE_FILE}' -f compose.paseo.override.yml down -v --remove-orphans && cd / && rm -rf '${remote_dir}'; else docker compose -p '${project}' down -v --remove-orphans; fi"
}

verify_zero_residue() {
  slug="$1"
  url="$2"
  remote_dir="${REMOTE_BASE_DIR}/${slug}"
  project="paseo-${slug}"

  remaining=$(run_ssh "docker ps -aq --filter 'label=com.docker.compose.project=${project}'")
  if [ -n "$remaining" ]; then
    printf 'Error: leftover containers found for %s: %s\n' "$project" "$remaining" >&2
    return 1
  fi
  if run_ssh "[ -d '${remote_dir}' ]"; then
    printf 'Error: remote directory still exists after teardown: %s\n' "$remote_dir" >&2
    return 1
  fi
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "${url}${HEALTH_PATH}" 2>/dev/null || printf '000')
  if [ -n "$PREVIEW_DOMAIN" ]; then
    if [ "$code" != "404" ] && [ "$code" != "000" ]; then
      printf 'Error: expected 404 or unreachable after teardown for %s, got HTTP %s\n' "$url" "$code" >&2
      return 1
    fi
  else
    if [ "$code" != "000" ]; then
      printf 'Error: expected closed port after teardown for %s, got HTTP %s\n' "$url" "$code" >&2
      return 1
    fi
  fi
  printf '  [ok] %s cleaned (containers=0, dir=removed, probe=%s)\n' "$project" "$code"
}

cleanup_on_exit() {
  if [ "$CLEANED_UP" -eq 0 ]; then
    teardown_lease "$SLUG_A" >/dev/null 2>&1 || true
    teardown_lease "$SLUG_B" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup_on_exit EXIT INT TERM

printf '[1/5] Packing repository (%s, compose=%s)...\n' "$REPO_DIR" "$COMPOSE_FILE"
pack_repo

printf '[2/5] Starting two concurrent preview leases (%s & %s)...\n' "$SLUG_A" "$SLUG_B"
start_up=$(date +%s)
sync_and_up "$SLUG_A" >"${TMP_DIR}/a.log" 2>&1 &
pid_a=$!
sync_and_up "$SLUG_B" >"${TMP_DIR}/b.log" 2>&1 &
pid_b=$!

status_a=0
status_b=0
wait "$pid_a" || status_a=$?
wait "$pid_b" || status_b=$?

if [ "$status_a" -ne 0 ] || [ "$status_b" -ne 0 ]; then
  printf 'Concurrent startup failed (lease A exit=%s, lease B exit=%s)\n' "$status_a" "$status_b" >&2
  printf '--- Lease A log ---\n' >&2
  cat "${TMP_DIR}/a.log" >&2
  printf '--- Lease B log ---\n' >&2
  cat "${TMP_DIR}/b.log" >&2
  exit 1
fi
up_elapsed=$(( $(date +%s) - start_up ))
printf '  [ok] Both leases started concurrently in %ss\n' "$up_elapsed"

printf '[3/5] Resolving endpoints and probing health (%s)...\n' "$HEALTH_PATH"
URL_A=$(resolve_lease_url "$SLUG_A")
URL_B=$(resolve_lease_url "$SLUG_B")
if [ "$URL_A" = "$URL_B" ]; then
  printf 'Error: concurrent leases resolved to the same URL: %s\n' "$URL_A" >&2
  exit 1
fi
CODE_A=$(probe_url_until_ready "$URL_A")
CODE_B=$(probe_url_until_ready "$URL_B")
printf '  [ok] Lease A: %s%s -> HTTP %s\n' "$URL_A" "$HEALTH_PATH" "$CODE_A"
printf '  [ok] Lease B: %s%s -> HTTP %s\n' "$URL_B" "$HEALTH_PATH" "$CODE_B"

printf '[4/5] Measuring warm re-sync on %s...\n' "$SLUG_A"
warm_start=$(date +%s)
pack_repo
run_ssh "tar -xzf - -C '${REMOTE_BASE_DIR}/${SLUG_A}'" < "$BUNDLE_PATH"
WARM_CODE=$(probe_url_until_ready "$URL_A")
warm_elapsed=$(( $(date +%s) - warm_start ))
printf '  [ok] Warm re-sync completed in %ss (HTTP %s)\n' "$warm_elapsed" "$WARM_CODE"

printf '[5/5] Tearing down both leases and verifying zero residue...\n'
teardown_lease "$SLUG_A"
teardown_lease "$SLUG_B"
CLEANED_UP=1
verify_zero_residue "$SLUG_A" "$URL_A"
verify_zero_residue "$SLUG_B" "$URL_B"

printf '\nDual-lease preview verification PASSED (concurrent_up=%ss, warm_resync=%ss).\n' "$up_elapsed" "$warm_elapsed"
