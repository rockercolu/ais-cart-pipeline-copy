#!/usr/bin/env bash
# Runs both negative controls. Each one must BREAK; if one does not, the tests are blind and the run fails.
# Needs CONC_DB (migration + concurrency/harness.sql) and HOOK_DB (migration), both prepared by run_all.sh.
set -u
here=$(cd "$(dirname "$0")" && pwd)
. "$here/../lib/common.sh"
: "${CONC_DB:?CONC_DB is not set}" "${HOOK_DB:?HOOK_DB is not set}"
rc=0

# Control 1: reserve function without its row lock, raced like the real scenarios.
PGDATABASE=$CONC_DB P -f "$here/reserve_without_for_update.sql" >/dev/null || rc=1
PGDATABASE=$CONC_DB bash "$here/../concurrency/run_races.sh" --controls || rc=1

# Control 2: fulfil function without its "already fulfilled" check, driven through the webhook handler.
PGDATABASE=$HOOK_DB PYTHONDONTWRITEBYTECODE=1 python "$here/fulfil_without_fulfilled_check.py" || rc=1
exit "$rc"
