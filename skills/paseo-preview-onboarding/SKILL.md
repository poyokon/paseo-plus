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

## Adapt the Template

Copy the template's Compose file and `.paseo-factory.json`. Choose the entry service, a health endpoint that reflects application readiness, and a timeout that covers cold startup, database cloning, and migrations. Keep per-service memory limits and leave host ports and container names unassigned.

Use `hot` when the entry service can run against the source mounted at `/workspace`, or `compose` for an image-based startup. A hot `preview.devCommand` replaces the template's startup command, including any dependency installation.

For stateful templates, copy the executable `db-init.sh` beside the Compose file, configure the migration command, and use a sanitized PostgreSQL template with synthetic fixtures. Supply preview-only secrets through the host environment and keep them out of Git and sync bundles.

Bind the app to `0.0.0.0` and configure host and origin allowlists for the actual wildcard preview domain. Disable outbound mail, SMS, webhooks, payments, scheduled jobs, and other external side effects for all services.

## Verify on an Authorized Preview Host

Run **Test Connection** in Paseo Plus Settings and resolve DNS, Fake-IP, rebind, or network warnings. From the project root, run:

```sh
sh skills/paseo-preview-onboarding/scripts/verify-preview.sh \
  --ssh-host preview-host \
  --preview-domain preview.example.local \
  --network-name paseo-preview-shared
```

The script reads the explicit `preview` settings in `.paseo-factory.json` using Node.js. Omit the domain and network flags to exercise random host ports. Use an isolated preview host and workspace, since verification syncs source and starts and tears down two Compose projects and their volumes. Review warm re-sync timing against the project's expectations.

See [Preview hosting](../../docs/preview-hosting.md) for host setup and troubleshooting.
