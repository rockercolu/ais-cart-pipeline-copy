#!/usr/bin/env bash
# One command: builds fresh databases, runs the race scenarios, the webhook cases and the controls.
# Exit code 0 only if every safety check passed and every control broke as expected.
#
# Environment (all optional):
#   APP_DIR        checkout of the app (default: two levels above this folder)
#   PGHOST PGPORT PGUSER PGPASSWORD   server connection (defaults 127.0.0.1, 5432, postgres, none).
#                  The user must be a superuser: the Supabase roles are created, including one with BYPASSRLS.
#   RUNS           repetitions of each race scenario (default 10)
#   WITH_CONTROLS  1 (default) to also run the two negative controls, 0 to skip them
#   KEEP_DB        1 to keep the test databases for inspection (default: dropped at the end)
#   PGBIN          directory with psql, pgbench, createdb (only if they are not on PATH)
set -u
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib/common.sh"
need_tools || exit 2
export PYTHONDONTWRITEBYTECODE=1        # keep Python from writing __pycache__ into the app checkout

tag="$$_$(date +%s)"
export CONC_DB="payment_tests_conc_$tag" HOOK_DB="payment_tests_hook_$tag"
out=$(mktemp)
cleanup() {
  if [ "$KEEP_DB" = 1 ]; then echo "kept databases: $CONC_DB $HOOK_DB"; else dropdb --if-exists "$CONC_DB" 2>/dev/null; dropdb --if-exists "$HOOK_DB" 2>/dev/null; fi
  rm -f "$out"
}
trap cleanup EXIT

crashed=0
step() { # title command...   (a script that crashes, rather than reporting FAIL, still fails the run)
  local title=$1; shift
  echo; echo "== $title"
  "$@" 2>&1 | tee -a "$out"
  local rc=${PIPESTATUS[0]}
  [ "$rc" -eq 0 ] || { echo "ERROR: step '$title' exited with code $rc"; crashed=1; }
  return 0
}

echo "== environment"
echo "app dir:  $APP_DIR"
echo "server:   $PGHOST:$PGPORT as $PGUSER"
psql -X -At -c "select version()" | cut -d, -f1 | sed 's/^/postgres: /'
echo "python:   $(python --version 2>&1), psycopg $(python -c 'import psycopg; print(psycopg.__version__)' 2>&1)"
echo "settings: RUNS=$RUNS WITH_CONTROLS=$WITH_CONTROLS"

create_db "$CONC_DB" && PGDATABASE=$CONC_DB P -f "$here/concurrency/harness.sql" || { echo "ERROR: could not prepare $CONC_DB"; exit 2; }
create_db "$HOOK_DB" || { echo "ERROR: could not prepare $HOOK_DB"; exit 2; }

step "concurrency: simultaneous calls on separate connections" env PGDATABASE="$CONC_DB" bash "$here/concurrency/run_races.sh"
step "webhook: replays, duplicates, forged and mismatched events" env PGDATABASE="$HOOK_DB" python "$here/webhook/harness.py"
step "ad limit: simultaneous calls on separate connections" env PGDATABASE="$CONC_DB" python "$here/ad_limit/race_ad_limit.py"
step "public API limit: simultaneous calls on separate connections" env PGDATABASE="$CONC_DB" python "$here/ad_limit/race_public_limit.py"
step "restoration: concurrent final and stale snapshots and check release" env PGDATABASE="$CONC_DB" python "$here/ad_limit/race_restoration.py"
if [ "$WITH_CONTROLS" = 1 ]; then
  step "controls: each must break" bash "$here/controls/run_controls.sh"
fi

n() { grep -c "^$1 " "$out"; }
pass=$(n PASS); fail=$(n FAIL); gap=$(n 'KNOWN GAP'); ctl=$(n 'CONTROL OK')
echo; echo "== summary"
echo "$pass passed, $fail failed, $gap known gap(s), $ctl control(s) broke as expected"
[ "$gap" -eq 0 ] || echo "known gaps are current behaviour the team is expected to change; they do not fail the run (see README.md)"
if [ "$fail" -gt 0 ] || [ "$crashed" = 1 ]; then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: OK"
