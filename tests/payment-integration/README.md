# Payment integration tests

Two test suites for the credit and payment code of the first-user pilot, built to run on a real
PostgreSQL 16 and to drop into CI.

| Suite | What it proves |
|---|---|
| `concurrency/` | The credit functions in `migrations/001_first_user_pilot.sql` (reserve, release, complete, fulfil, reclaim) stay correct when called at the same moment on separate connections: no credit is lost, created or double-spent, the balance never goes negative, and callers get normal answers rather than raw database errors. |
| `webhook/` | The Stripe webhook handler in `aiscart/pilot.py` never credits an order twice (replays, parallel deliveries, either event type first), refuses forged, stale, tampered, live-mode and malformed events, and never lets a mismatched payment add credits or touch another user. |

**Why they exist.** The repository's own SQL tests (`tests/test_pilot_sql.js`) run in a single-connection
embedded database, so they cannot see two calls overlapping. These tests start up to 20 real connections,
hold them on an advisory lock until all are waiting, and release them together. Each race line shows how
many workers were waiting at release.

## Requirements

- A PostgreSQL 16 server you can wipe databases on, and a **superuser** account (the tests create the
  `anon`, `authenticated` and `service_role` roles, the last with `BYPASSRLS`, as Supabase has them).
  Roles are created only if missing. Each run uses new databases named `payment_tests_*` and drops them at the end.
- `bash`, and the PostgreSQL client tools `psql`, `createdb`, `dropdb` and `pgbench` (`pgbench` is in the
  contrib or server package on some systems).
- Python 3.12 or later and `pip install -r requirements.txt` (only `psycopg`; the app itself uses just the standard library).
- A checkout of the app. The tests never modify it: the migration is loaded unchanged, and `aiscart.pilot`
  is imported and patched from outside.

## Run locally

    APP_DIR=/path/to/repo PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres bash run_all.sh

| Variable | Default | Meaning |
|---|---|---|
| `APP_DIR` | two levels above this folder | checkout of the app (works as is at `tests/payment-integration/`) |
| `PGHOST`, `PGPORT`, `PGUSER` | `127.0.0.1`, `5432`, `postgres` | server connection |
| `PGPASSWORD` | none | password, if the server needs one |
| `RUNS` | `10` | repetitions of each race scenario |
| `WITH_CONTROLS` | `1` | `0` skips the two negative controls |
| `KEEP_DB` | `0` | `1` keeps the test databases for inspection |
| `PGBIN` | none | directory with `psql` and `pgbench`, if not on `PATH` |

Nothing connects anywhere except the Postgres server you name and `127.0.0.1` (the webhook tests refuse any
other host). No real key is needed: every secret is a fake value generated at run time.

## CI

`ci/payment-tests.yml` is an example GitHub Actions workflow: Ubuntu, a `postgres:16` service with
`POSTGRES_HOST_AUTH_METHOD: trust` (no password anywhere), Python 3.12 as in the existing pilot workflow,
`RUNS=5`. Copy it to `.github/workflows/`, and set the branch list. It has not been run in your CI, and the
client-tools install step is the part most likely to need adjusting.

## Reading the output

One line per scenario or case, then a summary and exit code 0 (`RESULT: OK`) or 1 (`RESULT: FAIL`).
`sample-output.txt` is a full run with `RUNS=2`. `EXPECTED.md` lists the expected result of everything.

- `PASS` - the check held. `FAIL` - a safety check failed; the run exits 1. A race line that did not hold
  every worker at the gate also fails, because that run did not test simultaneity.
- `KNOWN GAP` - current behaviour you are expected to change. It is reported and does not fail
  the run, but money is still checked.
- `CONTROL OK` - a deliberately broken copy of an app function broke as it should.

### The two current-behaviour checks

Both are settings at the top of `webhook/harness.py`:

1. `EXPECT_MISMATCH_STATUS = None`. A payment that does not match its order, or an unknown order (cases
   11a, 11b, 11c, 12), gets 401 `provider_rejected` today: the database error becomes a 400 at the REST
   layer and `pilot.py` `request()` turns 400 into 401. Once you choose a status, set it (for example `409`)
   and the cases pass or fail against it.
2. `EXPECT_REFUND_REVERSES_CREDITS = True` since migration 004. Refund and dispute events (13a, 13b) must
   remove the pack's credits, never below zero; 13c and 13d check duplicate and racing events reverse once.

## Controls, and seeing the suite catch a regression

With `WITH_CONTROLS=1` two broken copies of app functions are built in a separate schema, from the live
definitions, and must break: the reserve function without `for update` (the balance rule holds, but raw
constraint errors reach callers), and the fulfil function without its `fulfilled` check (10 parallel events
credit 10 times). If a control does not break, the run fails.

To see a regression caught in the real code: in a throwaway copy of the app, delete the
`if r.fulfilled then return ...` line at `migrations/001_first_user_pilot.sql:104` and run with `APP_DIR`
pointing at the copy. The fulfil race and the webhook duplicate cases (2, 3, 4b, 5b, 3x) fail and the run
exits 1. Removing only `for update` at line 62 fails the three reserve scenarios.

## Limits

- Tested on PostgreSQL 16.16 on Windows, with the app at commit 76664ea.
- Stripe's session lookup and Supabase's REST layer are stand-ins. HTTP statuses for database errors come
  from an emulation of the published PostgREST mapping (`P0001` becomes 400), not from a real Supabase.
- Serverless instances are simulated with threads in one process.
- Load above about 20 simultaneous calls has not been tested.
- The CI workflow has not been run in your CI.

Prepared by LuMATH for the AI's Cart team, December 2026.
