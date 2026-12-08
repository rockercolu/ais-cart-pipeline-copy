"""Race test for the ad usage limit (migrations/003_ad_usage_limit.sql, LuMATH finding 11).

Opens one connection per caller, holds every caller at a barrier inside an open transaction, then releases
them together, so pilot_count_ad_call really runs at the same moment on separate connections. Each call runs
as service_role, the role the app uses. Prints one PASS or FAIL line per scenario and exits 1 on any failure.

Uses PGDATABASE (run_all.sh passes a database that already holds the bootstrap and migration 001), plus the
usual PGHOST, PGPORT, PGUSER and PGPASSWORD. Applies migration 003 itself; it is safe to run more than once.
"""
import os
import sys
import threading
import uuid
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

APP_DIR = Path(os.environ.get('APP_DIR') or Path(__file__).resolve().parents[3]).resolve()
MIGRATION = APP_DIR / 'migrations' / '003_ad_usage_limit.sql'
RUNS = max(1, int(os.environ.get('RUNS') or 10))


def dsn():
    kw = {'host': os.environ.get('PGHOST', '127.0.0.1'), 'port': os.environ.get('PGPORT', '5432'),
          'user': os.environ.get('PGUSER', 'postgres'), 'dbname': os.environ['PGDATABASE']}
    if os.environ.get('PGPASSWORD'):
        kw['password'] = os.environ['PGPASSWORD']
    return make_conninfo(**kw)


DSN = dsn()


def setup(users):
    with psycopg.connect(DSN, autocommit=True) as c:
        c.execute(MIGRATION.read_text())
        c.execute('truncate public.pilot_ad_usage, public.pilot_ad_daily')
        for u in users:
            c.execute('insert into auth.users values(%s) on conflict do nothing', (u,))


def race(callers, hourly, daily):
    """callers: list of user ids, one simultaneous call each. Returns the list of results."""
    barrier = threading.Barrier(len(callers))
    results = [None] * len(callers)

    def worker(i, user):
        with psycopg.connect(DSN) as c:
            c.execute('set role service_role')
            barrier.wait()
            try:
                results[i] = c.execute('select public.pilot_count_ad_call(%s,%s,%s)', (user, hourly, daily)).fetchone()[0]
                c.commit()
            except psycopg.Error as e:
                results[i] = {'error': '%s: %s' % (e.sqlstate, e.diag.message_primary)}

    threads = [threading.Thread(target=worker, args=(i, u)) for i, u in enumerate(callers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return results


def counts():
    with psycopg.connect(DSN, autocommit=True) as c:
        user_calls = dict(c.execute('select user_id::text, sum(calls) from public.pilot_ad_usage group by 1').fetchall())
        daily = c.execute('select coalesce(sum(calls),0) from public.pilot_ad_daily').fetchone()[0]
    return user_calls, daily


failed = 0


def report(ok, name, detail):
    global failed
    failed += not ok
    print('%-11s %-30s %s' % ('PASS' if ok else 'FAIL', name, detail), flush=True)


def main():
    one, two, three = (str(uuid.uuid4()) for _ in range(3))

    # 1. One user, 20 simultaneous calls, hourly limit 5: exactly 5 allowed, every call counted, no errors.
    good = 0
    for _ in range(RUNS):
        setup([one])
        res = race([one] * 20, 5, 1000)
        allowed = sum(1 for r in res if r.get('allowed') is True)
        errors = sum(1 for r in res if 'error' in r)
        user_calls, daily = counts()
        good += allowed == 5 and errors == 0 and user_calls.get(one) == 20 and daily == 5
    report(good == RUNS, 'ad_hourly_limit_20x', '%d/%d runs: exactly 5 of 20 simultaneous calls allowed, all 20 counted' % (good, RUNS))

    # 2. Three users, 10 simultaneous calls each, hourly limit 10, daily ceiling 12: exactly 12 allowed overall.
    good = 0
    for _ in range(RUNS):
        setup([one, two, three])
        res = race([one] * 10 + [two] * 10 + [three] * 10, 10, 12)
        allowed = sum(1 for r in res if r.get('allowed') is True)
        daily_refusals = sum(1 for r in res if r.get('scope') == 'daily')
        errors = sum(1 for r in res if 'error' in r)
        good += allowed == 12 and daily_refusals == 18 and errors == 0
    report(good == RUNS, 'ad_daily_ceiling_30x', '%d/%d runs: exactly 12 of 30 simultaneous calls allowed across 3 users' % (good, RUNS))
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
