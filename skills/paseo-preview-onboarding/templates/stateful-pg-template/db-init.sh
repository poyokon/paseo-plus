#!/usr/bin/env sh
set -eu

: "${PGHOST:?PGHOST is required}"
: "${PGUSER:?PGUSER is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
: "${TEMPLATE_DB:?TEMPLATE_DB is required}"
: "${DATABASE_NAME:?DATABASE_NAME is required}"

LOCK_KEY="${PG_LOCK_KEY:-9021042}"
case "$DATABASE_NAME" in
  ""|*[!a-zA-Z0-9_-]*)
    printf 'Invalid DATABASE_NAME "%s" (only letters, digits, underscores, and hyphens allowed).\n' "$DATABASE_NAME" >&2
    exit 1
    ;;
esac
case "$TEMPLATE_DB" in
  ""|*[!a-zA-Z0-9_-]*)
    printf 'Invalid TEMPLATE_DB "%s" (only letters, digits, underscores, and hyphens allowed).\n' "$TEMPLATE_DB" >&2
    exit 1
    ;;
esac

printf 'Waiting for shared PostgreSQL at %s...\n' "$PGHOST"
attempt=0
until pg_isready -h "$PGHOST" -p "${PGPORT:-5432}" -U "$PGUSER" -d postgres >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then
    printf 'PostgreSQL at %s did not become ready in time.\n' "$PGHOST" >&2
    exit 1
  fi
  sleep 1
done

printf 'Ensuring preview database "%s" from template "%s" (lock=%s)...\n' "$DATABASE_NAME" "$TEMPLATE_DB" "$LOCK_KEY"
psql -h "$PGHOST" -p "${PGPORT:-5432}" -U "$PGUSER" -d postgres -v ON_ERROR_STOP=1 <<SQL
SELECT pg_advisory_lock(${LOCK_KEY});
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '${DATABASE_NAME}') THEN
    PERFORM pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = '${TEMPLATE_DB}' AND pid <> pg_backend_pid();
  END IF;
END
\$\$;
SELECT format('CREATE DATABASE %I TEMPLATE %I', '${DATABASE_NAME}', '${TEMPLATE_DB}')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '${DATABASE_NAME}') \gexec
SELECT pg_advisory_unlock(${LOCK_KEY});
SQL

if [ -n "${MIGRATE_CMD:-}" ]; then
  printf 'Running incremental migrations against "%s"...\n' "$DATABASE_NAME"
  DATABASE_NAME="$DATABASE_NAME" sh -c "$MIGRATE_CMD"
fi

printf 'Preview database "%s" is ready.\n' "$DATABASE_NAME"
