# Shared settings and helpers. Source this file; do not run it.
# Everything is configured through the environment (see README.md).

PKG_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Default assumes the package sits at <repo>/tests/payment-integration/.
APP_DIR=${APP_DIR:-$(cd "$PKG_DIR/../.." && pwd)}
MIGRATION="$APP_DIR/migrations/001_first_user_pilot.sql"

export PGHOST=${PGHOST:-127.0.0.1} PGPORT=${PGPORT:-5432} PGUSER=${PGUSER:-postgres}
[ -n "${PGPASSWORD:-}" ] || unset PGPASSWORD
export PGCONNECT_TIMEOUT=10
# Quiet server notices (for example "relation already exists, skipping"); errors still stop the run.
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
RUNS=${RUNS:-10}
WITH_CONTROLS=${WITH_CONTROLS:-1}
KEEP_DB=${KEEP_DB:-0}
export APP_DIR RUNS WITH_CONTROLS KEEP_DB PKG_DIR

# psql and pgbench from the PATH, or from a Debian/Ubuntu server install, or from PGBIN.
if [ -n "${PGBIN:-}" ]; then PATH="$PGBIN:$PATH"; fi
if ! command -v pgbench >/dev/null 2>&1; then
  for d in /usr/lib/postgresql/*/bin; do [ -x "$d/pgbench" ] && PATH="$d:$PATH"; done
fi
export PATH

# psql that stops on the first error.
P() { psql -X -q -v ON_ERROR_STOP=1 "$@"; }

need_tools() {
  local t
  for t in psql pgbench createdb dropdb python; do
    command -v "$t" >/dev/null 2>&1 || { echo "ERROR: '$t' not found on PATH (set PGBIN to the PostgreSQL bin directory)" >&2; return 1; }
  done
  [ -f "$MIGRATION" ] || { echo "ERROR: migration not found: $MIGRATION (set APP_DIR to a checkout of the app)" >&2; return 1; }
}

# create_db NAME: new empty database with the Supabase stand-in and the unmodified migration.
create_db() {
  createdb "$1" || return 1
  PGDATABASE=$1 P -f "$PKG_DIR/lib/bootstrap.sql" || return 1
  PGDATABASE=$1 P -f "$MIGRATION" || return 1
  # Later migrations (credit history and refunds) run on top, in order, as they would in Supabase.
  local m
  for m in "$APP_DIR"/migrations/*.sql; do
    [ "$m" = "$MIGRATION" ] && continue
    [ -f "$m" ] && { PGDATABASE=$1 P -f "$m" || return 1; }
  done
  return 0
}
