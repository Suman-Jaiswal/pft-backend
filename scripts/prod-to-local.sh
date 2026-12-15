#!/usr/bin/env bash
set -euo pipefail

# Copy prod DB (from .env.prod) into the local DB (from .env).
# Usage: scripts/prod-to-local.sh [--yes]
# Safety: target must be localhost; local data is REPLACED.

cd "$(dirname "$0")/.."
BACKUP_DIR="backups"
TS="$(date +%Y%m%d_%H%M%S)"
DUMP="$BACKUP_DIR/prod_to_local_${TS}.dump"

die() { echo "ERROR: $*" >&2; exit 1; }
[[ -f .env ]] || die ".env not found"
[[ -f .env.prod ]] || die ".env.prod not found"

read_url() { grep -E '^DATABASE_URL=' "$1" | head -1 | cut -d= -f2- | sed -E "s/^['\"]//; s/['\"]$//"; }
LOCAL_URL="$(read_url .env)"
PROD_URL="$(read_url .env.prod)"
[[ -n "$LOCAL_URL" && -n "$PROD_URL" ]] || die "DATABASE_URL missing in .env or .env.prod"

[[ "$LOCAL_URL" =~ @(localhost|127\.0\.0\.1)(:|/) ]] || die "target DATABASE_URL in .env is not localhost; refusing"
[[ "$PROD_URL" != "$LOCAL_URL" ]] || die "source and target are identical"

mask() { echo "$1" | sed -E 's#(://[^:]+:)[^@]+@#\1***@#'; }
echo "Source (prod):  $(mask "$PROD_URL")"
echo "Target (local): $(mask "$LOCAL_URL")  <- will be REPLACED"
if [[ "${1:-}" != "--yes" ]]; then
  read -r -p "Type 'yes' to continue: " ans
  [[ "$ans" == "yes" ]] || die "aborted"
fi

mkdir -p "$BACKUP_DIR"
echo "Dumping prod -> $DUMP"
pg_dump --format=custom --no-owner --no-privileges "$PROD_URL" --file "$DUMP"

echo "Restoring into local"
# Neon-only column option (pg_attver) is rejected by vanilla Postgres; strip it.
pg_restore --clean --if-exists --no-owner --no-privileges -f - "$DUMP" \
  | grep -v 'SET (pg_attver=' \
  | psql -q -v ON_ERROR_STOP=1 "$LOCAL_URL" >/dev/null

echo "Applying pending migrations"
DATABASE_URL="$LOCAL_URL" npx prisma migrate deploy
echo "Done. Dump kept at $DUMP"
