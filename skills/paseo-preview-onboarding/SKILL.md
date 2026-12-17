---
name: paseo-preview-onboarding
description: Onboard any repository to Paseo Plus remote multi-worktree concurrent Docker previews with Traefik wildcard routing, optional shared PostgreSQL template cloning, security guardrails, and dual-lease concurrency verification.
---

# Paseo Preview Onboarding Skill

Use this skill to configure a repository for single-host, multi-worktree concurrent remote Docker previews managed by Paseo Plus.

All hostnames, domains, networks, and database identifiers in generated configs must stay generic and environment-driven (never hardcode private IPs, internal hostnames, real domains, or production credentials).

## Step 1: Classify the Repository (Type 1 / 2 / 3)

Inspect the repository root (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `Dockerfile`, `compose.yaml` / `compose.yml` / `docker-compose.yml`, and backend/frontend directories) and pick the minimal matching archetype:

| Archetype | When to Choose | Template Directory |
| --- | --- | --- |
| **Type 1: Stateless** | Pure frontend (Vite, Next.js, Nuxt, Nginx) or stateless API (Node, Go, Python) with no database or only in-memory/mock fixtures | `templates/stateless/` |
| **Type 2: Stateful PG Template** | Backend API or monolith requiring PostgreSQL seed data + optional Redis cache/queue | `templates/stateful-pg-template/` |
| **Type 3: Full-Stack Co-Leased** | Repository (or monorepo) with both frontend and backend services that must be previewed together under one lease URL | `templates/fullstack/` |

## Step 2: Apply Security & Concurrency Guardrails

Before writing or modifying Compose files, verify every guardrail below:

1. **No host port collisions**: Never publish fixed host ports (such as `8000:8000` or `6379:6379`) on any service in the preview Compose file. Paseo Plus resets `ports` on the primary service when `previewDomain` is set, and secondary services (`api`, `redis`, `db-init`) must stay internal to the lease network.
2. **Resource caps**: Set `mem_limit` (and `cpus` if appropriate) on every service so a runaway build or leak cannot OOM sibling worktree previews.
3. **Disable external side effects**: Set preview-safe environment variables (`PREVIEW_MODE=true`, `WEBHOOKS_ENABLED=false`, `MAIL_DRIVER=log`, disable payments, SMS, push notifications, and scheduled cron jobs).
4. **Wildcard host & origin allowlists**:
   - Bind dev/app servers to `0.0.0.0`, never `127.0.0.1`.
   - Allow `*.preview.example.local` (or `PREVIEW_DOMAIN`) in `ALLOWED_HOSTS`, `CSRF_TRUSTED_ORIGINS`, `CORS_ALLOWED_ORIGIN_REGEXES`, and frontend dev server `allowedHosts`.
5. **Isolated state per lease (Type 2 & Type 3)**:
   - Clone from a sanitized, read-only template database `<project>_preview_template` on shared `preview-postgres`.
   - Use a dedicated `db-init` oneshot service with `depends_on: { db-init: { condition: service_completed_successfully } }`.
   - Guard `CREATE DATABASE ... TEMPLATE ...` with `pg_advisory_lock` to serialize concurrent clones across simultaneous worktrees.
   - Run idempotent incremental migrations after cloning.
   - Inject `DATABASE_NAME` directly from Compose (`preview_${COMPOSE_PROJECT_NAME}`) so both the app container and `docker compose exec` hit the same database.
   - Run an isolated per-lease lightweight Redis (`redis:7-alpine --save "" --appendonly no`) rather than sharing one Redis across leases.
6. **Realistic startup timeout**: Set `preview.readyTimeoutSec` in `.paseo-factory.json` to match cold start + DB clone + migrations (for example `45` for Type 1, `90`–`120` for Type 2/3; Paseo Plus supports `5..180` seconds).

## Step 3: Scaffold Project Files

Copy the closest template from `templates/<archetype>/` into the repository and adapt service names, build contexts, ports, health endpoints, and migration commands:

1. Create or update `.paseo-factory.json` with `target: "remote-docker"`, `composeFile`, `service`, `port`, `healthPath`, and `readyTimeoutSec`.
2. Create or update `compose.yaml` (or a dedicated preview compose file such as `compose.preview.yaml` referenced in `.paseo-factory.json`).
3. For Type 2 / Type 3, include `scripts/preview-db-init.sh` (from `templates/stateful-pg-template/db-init.sh`) with executable permissions (`chmod +x`) and wire your project's migration command into `MIGRATE_CMD`.
4. Ensure secrets (such as `PREVIEW_PG_PASSWORD`) are injected from host-side `.env` or environment variables—never committed to Git.

## Step 4: Verify Host Probe & Dual-Lease Concurrency

1. Run **Test Connection** on the Docker preview environment in Paseo Plus Settings (or check `sshHost`, `previewDomain`, `networkName`) and confirm zero DNS Fake-IP / rebind / missing-network warnings.
2. Run the language-agnostic dual-lease verification script from the repository root:

```sh
sh skills/paseo-preview-onboarding/scripts/verify-preview.sh \
  --ssh-host preview-host \
  --preview-domain preview.example.local \
  --network-name paseo-preview-shared \
  --compose-file compose.yaml \
  --service web \
  --port 3000 \
  --health-path /health \
  --ready-timeout 90
```

Omit `--preview-domain` and `--network-name` to verify dynamic host port mode instead.

### Pass Criteria

- Both concurrent leases (`lease-a` and `lease-b`) sync and start simultaneously without port, network, or PostgreSQL template-clone conflicts.
- Both health endpoints return HTTP `200..399`, `401`, or `403` within `readyTimeoutSec` (Traefik `404` responses during route discovery are retried).
- Warm re-sync completes rapidly without full rebuild and keeps the lease reachable.
- Teardown (`docker compose down -v --remove-orphans` + directory removal) leaves zero containers, zero remote run directories, and returns `404` / unreachable on the torn-down preview URLs.
