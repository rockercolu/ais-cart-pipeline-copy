#!/usr/bin/env bash
# Runs the race scenarios against $PGDATABASE, which must already hold the migration and
# concurrency/harness.sql (run_all.sh prepares both).
#   run_races.sh             safety scenarios; any failure exits 1
#   run_races.sh --controls  the negative control only (needs the "ctl" schema, see controls/)
set -u
here=$(cd "$(dirname "$0")" && pwd)
. "$here/../lib/common.sh"
if [ "${1:-}" = "--controls" ]; then want_control=true; runs=$(( RUNS < 3 ? 3 : RUNS )); else want_control=false; runs=$RUNS; fi
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
failed=0

# One race: reset data, park N sessions on an advisory lock, release them together, check the outcome.
race() { # scn clients run
  local scn=$1 n=$2 run=$3
  P -c "select harness.setup($scn,$run)" >/dev/null || return 1
  # The "gate" session holds the lock, waits for N sessions to queue behind it, records how many did, then unlocks.
  PGAPPNAME=gate P -c "select pg_advisory_lock(4242)" -c "select harness.gate($n,30)" >/dev/null &
  local gate_pid=$! watch_pid=""
  for _ in $(seq 1 200); do
    [ "$(P -Atc "select count(*) from pg_locks where locktype='advisory' and objid=4242 and granted and database=(select oid from pg_database where datname=current_database())")" -ge 1 ] && break
    sleep 0.05
  done
  # Scenario 10 also samples the balance while the race runs, to catch a transient negative value.
  if [ "$scn" = 10 ]; then P -c "select harness.watch_balance(3)" >/dev/null & watch_pid=$!; fi
  PGAPPNAME=race pgbench -n -c "$n" -j "$n" -t 1 -f "$here/worker.sql" -D scn="$scn" >"$work/pgbench.txt" 2>&1 \
    || { echo "  pgbench failed in scenario $scn run $run:"; sed 's/^/    /' "$work/pgbench.txt"; return 1; }
  wait "$gate_pid"; [ -z "$watch_pid" ] || wait "$watch_pid"
  P -c "select harness.verify()" >/dev/null
}

while read -r scn n name; do
  for r in $(seq 1 "$runs"); do
    race "$scn" "$n" "$r" || { echo "FAIL        $name: the race could not be run (run $r)"; failed=1; break; }
  done
done < <(psql -X -At -F' ' -c "select scn, clients, name from harness.scenario where is_control = $want_control order by scn")

while IFS='|' read -r status line; do
  printf '%-11s %s\n' "$status" "$line"
  case "$status" in PASS|"CONTROL OK") ;; *) failed=1 ;; esac
done < <(psql -X -At -F'|' -c "select status, line from harness.summary($want_control)")

if [ "$failed" = 1 ] && [ "$want_control" = false ]; then
  echo "  runs that did not pass:"
  psql -X -c "select s.name, r.run, r.credits_now credits, r.reserved, r.completed, r.released, r.errors, r.gate_waiting waiting, r.outcomes
              from harness.runs r join harness.scenario s using (scn)
              where not (r.invariant_ok and r.expectation_ok and r.gate_ok) order by r.scn, r.run limit 12" | sed 's/^/    /'
fi
exit "$failed"
