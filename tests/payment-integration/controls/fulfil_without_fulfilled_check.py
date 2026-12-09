"""Control 2: the app's fulfil function with ONLY the "already fulfilled" check removed.

The copy is generated from the live definition into schema "ctl" and the REST stand-in is pointed at it;
the app's own function is never touched. Row locks stay, so ten identical webhook events are processed one
after another, but without the check each one credits the order again. The control passes (CONTROL OK)
when ten parallel events credit ten times; if they do not, the webhook tests could not see this bug.
Uses PGDATABASE, which must already hold the migration.
"""
import os
import re
import sys
from pathlib import Path

import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'webhook'))
import harness as h  # noqa: E402

CHECK = re.compile(r"^[ \t]*if r\.fulfilled then return jsonb_build_object\('already_fulfilled',true\); end if;[ \t]*\r?\n", re.M)


def build_control():
    with psycopg.connect(h.PG_DSN, autocommit=True) as c:
        live = c.execute("select pg_get_functiondef('public.pilot_fulfill_order(text,uuid,integer,text)'::regprocedure)").fetchone()[0]
        found = CHECK.findall(live)
        if len(found) != 1:
            sys.exit('ERROR: expected exactly one "if r.fulfilled" line in the live pilot_fulfill_order, found %d' % len(found))
        ddl = CHECK.sub('', live).replace('public.pilot_fulfill_order', 'ctl.pilot_fulfill_order')
        if 'r.fulfilled' in ddl:
            sys.exit('ERROR: control definition still mentions r.fulfilled')
        c.execute('drop schema if exists ctl cascade')
        c.execute('create schema ctl')
        c.execute('grant usage on schema ctl to service_role')
        c.execute(ddl)
        c.execute('grant execute on function ctl.pilot_fulfill_order(text,uuid,integer,text) to service_role')


def main():
    build_control()
    h.start(rpc_schema='ctl')
    try:
        fx = h.fixture()
        raw = h.event('checkout.session.completed', fx['sa'])
        o = h.burst(fx, raw, h.header(raw))
        used = {x.get('schema') for x in h.C.si.log if x.get('route') == 'pilot_fulfill_order'}
        delta = o['after']['credits_a'] - o['before']['credits_a']
    finally:
        h.stop()
    if used != {'ctl'}:
        print('FAIL        control fulfil_without_fulfilled_check: calls did not reach schema ctl (%s)' % sorted(map(str, used)))
        return 1
    if delta > 10:
        print('CONTROL OK  fulfil_without_fulfilled_check      broke as expected: 10 parallel events credited %d (one order is worth 10); %d database calls overlapped'
              % (delta, o['overlap']))
        return 0
    print('FAIL        control fulfil_without_fulfilled_check: 10 parallel events credited only %+d, so the webhook tests could be blind to double credit' % delta)
    return 1


if __name__ == '__main__':
    sys.exit(main())
