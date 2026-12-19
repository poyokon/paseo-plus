# Remote Multi-Worktree Docker Preview Hosting Guide

This guide explains how to run concurrent per-worktree Docker previews on a single remote Linux host with Traefik wildcard routing and optional sub-second PostgreSQL template cloning.

All hostnames, domains, and database names below are generic placeholders (`preview-host`, `preview.example.local`, `paseo-preview-shared`, `<project>_preview_template`). Replace them with your own environment values.

---

## 1. Architecture Overview

When a Paseo Plus Software Factory environment configures:

- `sshHost`: `preview-host` (resolved via `~/.ssh/config`)
- `previewDomain`: `preview.example.local`
- `networkName`: `paseo-preview-shared`

each worktree run receives an isolated lease slug `<slug>` and Compose project `paseo-<slug>`. Paseo Plus automatically generates `compose.paseo.override.yml` to:

1. Clear host port bindings (`ports: !reset []`) so concurrent leases never collide on host ports.
2. Attach Traefik labels routing `http://<slug>.preview.example.local` to the target service port over `traefik.docker.network=paseo-preview-shared`.
3. Join the target service to both its project-local `default` network and the external `paseo-preview-shared` network without breaking services that already declare custom `networks`.

If `previewDomain` and `networkName` are left empty, Paseo Plus keeps its default behavior (ephemeral host port mapping `0:<port>`).

---

## 2. Single-Host Preview Infrastructure

### 2.1 Create the Shared External Network

```bash
docker network create paseo-preview-shared
```

### 2.2 Base Traefik v3 + Optional Shared PostgreSQL Stack

Save the following as `/opt/paseo-preview-infra/compose.yaml` on `preview-host`:

```yaml
services:
  traefik:
    image: traefik:v3.3
    container_name: paseo-preview-traefik
    restart: unless-stopped
    environment:
      # Docker Engine 29+ raised the minimum supported Docker API version (1.44+).
      # Keep Traefik updated (v3.2+) or pin DOCKER_API_VERSION to match your host daemon.
      DOCKER_API_VERSION: "${DOCKER_API_VERSION:-1.44}"
    command:
      - "--providers.docker=true"
      - "--providers.docker.exposedbydefault=false"
      - "--providers.docker.network=paseo-preview-shared"
      - "--entrypoints.web.address=:80"
    ports:
      - "80:80"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks:
      - paseo-preview-shared
    mem_limit: 256m

  # Optional: shared PostgreSQL server hosting sanitized read-only template databases
  # such as <project>_preview_template for fast per-lease cloning.
  preview-postgres:
    image: postgres:16-alpine
    container_name: paseo-preview-postgres
    restart: unless-stopped
    environment:
      POSTGRES_USER: "${PREVIEW_PG_USER:-preview_admin}"
      POSTGRES_PASSWORD: "${PREVIEW_PG_PASSWORD:?set PREVIEW_PG_PASSWORD in .env}"
      POSTGRES_DB: postgres
    volumes:
      - preview_pg_data:/var/lib/postgresql/data
    networks:
      paseo-preview-shared:
        aliases:
          - preview-postgres
    mem_limit: 2g
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${PREVIEW_PG_USER:-preview_admin} -d postgres"]
      interval: 5s
      timeout: 3s
      retries: 10

networks:
  paseo-preview-shared:
    external: true

volumes:
  preview_pg_data:
```

Start the host base stack:

```bash
cd /opt/paseo-preview-infra
docker compose up -d
```

#### Docker Engine 29+ Compatibility Note

Docker Engine 29+ enforces a newer minimum Docker client API version (`1.44+`). If Traefik logs `Error response from daemon: client version 1.24 is too old`, either:

1. Upgrade the Traefik image to `traefik:v3.2` or newer, and/or
2. Explicitly set `DOCKER_API_VERSION=1.44` (or check `docker version --format '{{.Server.APIVersion}}'`) in the Traefik container environment.

### 2.3 Automatic Orphan Preview Database Reaper

Because cloned preview databases live on the shared `preview-postgres` container rather than inside per-lease volumes, schedule a lightweight host reaper that drops preview databases whose Docker Compose project (`com.docker.compose.project`) is no longer running.

Save as `/opt/paseo-preview-infra/reap-orphan-preview-dbs.sh`:

```sh
#!/usr/bin/env sh
set -eu

PG_CONTAINER="${PG_CONTAINER:-paseo-preview-postgres}"
PG_USER="${PREVIEW_PG_USER:-preview_admin}"
DB_PREFIX="${PREVIEW_DB_PREFIX:-preview_}"
DRY_RUN="${DRY_RUN:-0}"

active_projects=$(docker ps -a \
  --filter "label=com.docker.compose.project" \
  --format '{{.Label "com.docker.compose.project"}}' | sort -u)

db_list=$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d postgres -Atc \
  "SELECT datname FROM pg_database
   WHERE NOT datistemplate
     AND datname LIKE '${DB_PREFIX}%'
     AND datname NOT LIKE '%_template';")

for db in $db_list; do
  [ -n "$db" ] || continue
  matched=0
  for proj in $active_projects; do
    normalized=$(printf '%s' "$proj" | tr '[:upper:]-' '[:lower:]_' | tr -cd 'a-z0-9_')
    if [ "$db" = "${DB_PREFIX}${proj}" ] || [ "$db" = "$proj" ] || [ "$db" = "${DB_PREFIX}${normalized}" ] || [ "$db" = "$normalized" ]; then
      matched=1
      break
    fi
  done

  if [ "$matched" -eq 0 ]; then
    if [ "$DRY_RUN" = "1" ]; then
      printf '[dry-run] would drop orphan database: %s\n' "$db"
    else
      printf 'Dropping orphan preview database: %s\n' "$db"
      docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d postgres -v ON_ERROR_STOP=1 -c \
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid();" \
        -c "DROP DATABASE IF EXISTS \"${db}\";"
    fi
  fi
done
```

Run periodically via cron (for example every 15 minutes):

```cron
*/15 * * * * /opt/paseo-preview-infra/reap-orphan-preview-dbs.sh >/var/log/paseo-preview-reaper.log 2>&1
```

---

## 3. Wildcard DNS Setup & Troubleshooting

Point a wildcard `A` record to the preview host IP:

```text
*.preview.example.local  IN  A  203.0.113.10
```

Configure this in your local DNS resolver (dnsmasq, CoreDNS, AdGuard Home, router DNS, or internal authoritative DNS).

### Common Pitfalls Detected by Paseo Plus Probe

When you click **Test Connection** in Paseo Plus Docker environment settings, the probe resolves a random subdomain `paseo-probe-<hex>.preview.example.local` and checks:

1. **Resolution failure / DNS Rebind Protection**:
   - Many home/office routers block DNS responses that point domain names to private LAN IPs (DNS Rebind Protection).
   - **Fix**: Add `preview.example.local` to your router's rebind-domain whitelist (for dnsmasq: `rebind-domain-ok=/preview.example.local/`).
2. **Proxy Fake-IP Hijacking (`198.18.0.0/15`)**:
   - Local TUN/Clash/Surge proxies often return synthetic IPs in `198.18.0.0/15` for unmatched domains, breaking direct LAN routing to Traefik.
   - **Fix**: Add `*.preview.example.local` to your proxy's `fake-ip-filter` and `DIRECT` rules.
3. **IP Mismatch**:
   - The wildcard record resolves to a different IP than `ssh -G preview-host` (`hostname`).
   - **Fix**: Verify the `A` record IP matches the preview host IP and flush local DNS caches.
4. **Missing External Network**:
   - The probe runs `docker network inspect <networkName>` on the host and prompts `docker network create <networkName>` if absent.

---

## 4. Project Onboarding Patterns

Every project configures preview settings in `.paseo-factory.json` at the repository root. Paseo Plus auto-detects `compose.yaml`, `compose.yml`, and `docker-compose.yml` and triggers rebuilds whenever those files or dependency manifests change.

### Type 1: Stateless Frontend / API (Vite, Next.js, Nginx, Go)

Best for apps with no persistent database (or backed by mock fixtures).

`.paseo-factory.json`:

```json
{
  "version": 1,
  "target": "remote-docker",
  "preview": {
    "mode": "hot",
    "composeFile": "compose.yaml",
    "service": "web",
    "port": 5173,
    "healthPath": "/",
    "readyTimeoutSec": 45
  }
}
```

The stateless template's Compose command installs dependencies with `npm ci` before starting the dev server. In hot mode, setting `preview.devCommand` replaces the entire Compose command, so any custom command must include the required setup.

Key requirements:
- Bind the server to `0.0.0.0`, never `127.0.0.1`.
- Allow wildcard preview host headers (e.g., Vite `server.allowedHosts: true` in preview mode).
- Set `mem_limit` on the container.

### Type 2: Stateful Backend + Shared Read-Only PG Template + Isolated Lightweight Redis

Best for API/monolith services that need realistic seed data quickly without spinning up a full database dump per worktree.

Design principles:
1. **Shared template database**: Pre-seed a sanitized, read-only database `<project>_preview_template` on `preview-postgres` (no real user secrets or PII).
2. **Dedicated `db-init` oneshot service**: The main app waits on `db-init` via `depends_on: { db-init: { condition: service_completed_successfully } }`.
3. **Serialized cloning with `pg_advisory_lock`**: PostgreSQL rejects `CREATE DATABASE ... TEMPLATE <tpl>` if another session is cloning or connected to `<tpl>` simultaneously. Acquire a fixed advisory lock key (`SELECT pg_advisory_lock(<lock_key>)`) before cloning and release it in a `trap` or session close.
4. **Incremental migrations**: Run idempotent schema migrations right after cloning so feature branches that add tables or columns work automatically.
5. **Compose-injected `DATABASE_NAME`**: Derive the per-lease database name directly in Compose environment variables (e.g., `DATABASE_NAME: "preview_${COMPOSE_PROJECT_NAME}"` sanitized to valid identifier characters, or `DATABASE_NAME: "preview_${PASEO_DB_SUFFIX}"` passed via Compose). Both the main server process and `docker compose exec` inherit the exact same `DATABASE_NAME` without shell-side divergence.
6. **Isolated lightweight Redis**: Run a per-lease `redis:7-alpine` container (`--save "" --appendonly no`, `mem_limit: 128m`) so caches, queues, and sessions never leak between worktrees.
7. **Set realistic `readyTimeoutSec`**: Set `readyTimeoutSec` (e.g. `60`–`120` seconds, supported up to `180` seconds) in `.paseo-factory.json` to cover clone + migration + app warm-up.

### Type 3: Full-Stack Co-Leased Preview (Frontend + Backend + Data)

Best when a branch changes both API contracts and UI together.

Design principles:
1. Put `gateway` (or `web`), `api`, `db-init`, and `redis` in the same `compose.yaml` lease.
2. Expose only the single entry service (`web` or `gateway`) to Traefik via `.paseo-factory.json` (`service: "web"`).
3. Proxy `/api/*` from `web` (Vite proxy or Nginx `proxy_pass http://api:8000`) to `api` over the lease-private `default` network.
4. Because Paseo Plus attaches the target service to **both** `default` and `paseo-preview-shared`, Traefik reaches `web` externally while `web` reaches `api` privately with zero cross-lease leakage and zero CORS friction.

---

## 5. Concurrent Preview Security & Stability Checklist

Before onboarding any repository to remote concurrent previews, verify all items below:

- [ ] **Resource limits**: Every service sets `mem_limit` (and optionally `cpus`) so one runaway build or memory leak cannot starve sibling previews.
- [ ] **Zero external side effects**: Explicitly disable outbound webhooks, SMS/email delivery, push notifications, payment providers, third-party sync workers, and scheduled cron jobs via preview environment variables (`PREVIEW_MODE=true`, `WEBHOOKS_ENABLED=false`, `MAIL_DRIVER=log`).
- [ ] **Sanitized template data**: `<project>_preview_template` contains anonymized/synthetic fixtures only—no production credentials, tokens, or PII.
- [ ] **Wildcard host / origin allowlists**:
  - Frontend dev server: Vite `server.allowedHosts` allows `.preview.example.local` (or `true` when `PREVIEW_MODE=true`).
  - Backend framework: `ALLOWED_HOSTS`, `CSRF_TRUSTED_ORIGINS`, and `CORS_ALLOWED_ORIGIN_REGEXES` permit `http://*.preview.example.local`.
- [ ] **Fast clean teardown**: `docker compose down -v --remove-orphans` removes containers and lease-local volumes cleanly; the host reaper clears orphaned cloned databases on `preview-postgres`.
- [ ] **No host port collisions**: Do not rely on fixed host ports in `compose.yaml` when `previewDomain` is enabled (Paseo Plus clears `ports` on the primary service; ensure secondary services such as `redis` or `api` also omit fixed host `ports`).

---

## 6. Reusable Agent Skill & Automated Verification

This repository includes a self-contained onboarding skill and dual-lease verification script under `skills/paseo-preview-onboarding/`:

- `skills/paseo-preview-onboarding/SKILL.md`: Step-by-step agent playbook for classifying repositories (Type 1/2/3), applying guardrails, generating configs, and verifying concurrent leases.
- `skills/paseo-preview-onboarding/templates/`: Minimal starter templates for `stateless`, `stateful-pg-template`, and `fullstack`.
- `skills/paseo-preview-onboarding/scripts/verify-preview.sh`: Language-agnostic dual-lease concurrency verification script (concurrent sync & `compose up`, wildcard/dynamic port reachability checks, warm re-sync timing, `down -v` teardown, and 404 / zero-residue verification).
