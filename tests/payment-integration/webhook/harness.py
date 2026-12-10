"""Webhook tests for aiscart.pilot: replays, duplicates, forged and mismatched events.

What is real:      aiscart.pilot.handle('POST', 'webhook', ...) imported unmodified from APP_DIR, the real
                   migration, and a real PostgreSQL reached over loopback through stand_in.py.
What is replaced:  pilot.stripe (Stripe's session lookup), set from outside; and Supabase's REST layer
                   (stand_in.py). No app file is edited.
Network guard:     any outbound urllib request to a host other than 127.0.0.1 raises before connecting.

Configuration is from the environment: APP_DIR, PGHOST, PGPORT, PGUSER, PGPASSWORD (optional), PGDATABASE
(a database that already holds the stand-in bootstrap and the migration; run_all.sh prepares it), RUNS.
Exit code 0 when no check failed, 1 otherwise.
"""
import copy
import hashlib
import hmac
import json
import os
import random
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from stand_in import StandIn  # noqa: E402

# ----------------------------------------------------------------------------------------------------
# Current-behaviour checks. These report a KNOWN GAP instead of failing, until the team changes the app.
#
# 1. A payment that does not match its order (wrong amount, wrong currency, wrong user) or an unknown
#    order. Currently the handler answers 401 'provider_rejected': the database raises P0001 -> HTTP 400 at
#    the REST layer, and aiscart/pilot.py request() (line 39) turns 400 into 401. None means "report the
#    status, do not check it". Once the team picks a status, set it here (for example 409) and the cases
#    will pass or fail against it. Money checks are always enforced: a mismatch must never add credits.
EXPECT_MISMATCH_STATUS = None
#
# 2. Refund and dispute events. Handled since migration 004 (unused-credit policy): the cases must show the
#    credits removed, never below zero.
EXPECT_REFUND_REVERSES_CREDITS = True
# ----------------------------------------------------------------------------------------------------

APP_DIR = Path(os.environ.get('APP_DIR') or HERE.parent.parent.parent).resolve()
sys.path.insert(0, str(APP_DIR))
try:
    from aiscart import pilot  # noqa: E402  (the real, unmodified module)
except ImportError as exc:
    sys.exit('ERROR: cannot import aiscart.pilot from APP_DIR=%s (%s)' % (APP_DIR, exc))

RUNS = int(os.environ.get('RUNS') or 10)
BURST_ROUNDS = max(5, 2 * RUNS)        # extra rounds of the duplicate-delivery burst

# Fake credentials, regenerated on every run. None of them can match a real key.
_salt = uuid.uuid4().hex[:12]
WEBHOOK_SECRET = 'whsec_test_only_' + _salt
STRIPE_KEY = 'sk_test_fake_' + _salt            # pilot.webhook() insists on the sk_test_ prefix
SERVICE_KEY = 'service-key-fake-' + _salt
ANON_KEY = 'anon-key-fake-' + _salt


def dsn():
    if not os.environ.get('PGDATABASE'):
        sys.exit('ERROR: PGDATABASE is not set (run_all.sh creates and passes the database)')
    kw = {'host': os.environ.get('PGHOST', '127.0.0.1'), 'port': os.environ.get('PGPORT', '5432'),
          'user': os.environ.get('PGUSER', 'postgres'), 'dbname': os.environ['PGDATABASE']}
    if os.environ.get('PGPASSWORD'):
        kw['password'] = os.environ['PGPASSWORD']
    return make_conninfo(**kw)


PG_DSN = dsn()


# ---------- network guard: loopback only, no proxies ----------
class _Guard(urllib.request.HTTPHandler, urllib.request.HTTPSHandler):
    def _check(self, req):
        if urllib.parse.urlparse(req.full_url).hostname != '127.0.0.1':
            raise urllib.error.URLError('network guard: blocked non-loopback request to ' + req.full_url)

    def http_open(self, req):
        self._check(req)
        return urllib.request.HTTPHandler.http_open(self, req)

    def https_open(self, req):
        self._check(req)
        raise urllib.error.URLError('network guard: https blocked')


urllib.request.install_opener(urllib.request.build_opener(urllib.request.ProxyHandler({}), _Guard()))


def dbq(sql, args=()):
    with psycopg.connect(PG_DSN, autocommit=True) as c:
        return c.execute(sql, args).fetchall()


# ---------- Stripe stand-in: session creation, and lookups of sessions, charges and disputes ----------
class FakeStripe:
    """Replaces pilot.stripe. A POST (session creation) is used only to mint order rows through the real
    pilot.checkout(); a GET returns whatever session, charge or dispute the test has configured, or the
    sessions for one payment intent."""
    def __init__(self):
        self.sessions, self.gets, self.posts, self.objects = {}, [], 0, {}

    def __call__(self, path, body=None, idempotency=None):
        if body is not None:
            self.posts += 1
            sid = 'cs_test_fake_' + uuid.uuid4().hex[:16]
            self.sessions[sid] = {
                'id': sid, 'object': 'checkout.session',
                # pilot.checkout() requires a URL with this exact prefix; nothing is ever fetched from it.
                'url': 'https://checkout.stripe.com/c/pay/' + sid,
                'livemode': False, 'mode': 'payment', 'payment_status': 'unpaid',
                'amount_total': body['line_items[0][price_data][unit_amount]'],
                'currency': body['line_items[0][price_data][currency]'],
                'client_reference_id': body['client_reference_id']}
            return copy.deepcopy(self.sessions[sid])
        route, _, query = path.partition('?')
        if route in ('/refunds','/disputes'):
            charge_id=urllib.parse.parse_qs(query).get('charge',[''])[0]
            if route=='/refunds':
                charge=self.objects[charge_id]
                rows=[{'id':'re_'+charge_id,'charge':charge_id,'amount':charge['amount_refunded'],'currency':charge['currency'],'status':'succeeded'}] if charge.get('amount_refunded') else []
            else:rows=[copy.deepcopy(v) for v in self.objects.values() if v.get('object')=='dispute' and v.get('charge')==charge_id]
            return {'data':rows,'has_more':False}
        if route == '/checkout/sessions':
            pi = urllib.parse.parse_qs(query).get('payment_intent', [''])[0]
            self.gets.append('sessions for ' + pi)
            return {'data': [copy.deepcopy(v) for v in self.sessions.values() if v.get('payment_intent') == pi]}
        if route.startswith(('/charges/', '/disputes/')):
            oid = urllib.parse.unquote(route.rsplit('/', 1)[-1])
            self.gets.append(oid)
            if oid not in self.objects:
                raise pilot.PilotError(503, 'provider_unavailable', 'stub: no such object')
            return copy.deepcopy(self.objects[oid])
        sid = urllib.parse.unquote(path.rsplit('/', 1)[-1])
        self.gets.append(sid)
        if sid not in self.sessions:
            raise pilot.PilotError(503, 'provider_unavailable', 'stub: no such session')
        return copy.deepcopy(self.sessions[sid])


# ---------- signing exactly as Stripe does: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>"> ----------
def sig(raw, t, secret=None):
    return hmac.new((secret or WEBHOOK_SECRET).encode(), str(t).encode() + b'.' + raw, hashlib.sha256).hexdigest()


def header(raw, age=0, secret=None, v1=None, t=None):
    t = int(time.time()) - age if t is None else t
    v1 = [sig(raw, t, secret)] if v1 is None else v1
    return 't=%d,' % t + ','.join('v1=' + s for s in v1)


def event(typ, sid, livemode=False, obj=None):
    o = obj if obj is not None else {'id': sid, 'object': 'checkout.session'}
    return json.dumps({'id': 'evt_test_only_' + uuid.uuid4().hex[:12], 'object': 'event', 'type': typ,
                       'livemode': livemode, 'data': {'object': o}}).encode()


# ---------- run state ----------
class State:
    fs = None      # FakeStripe
    si = None      # StandIn


C = State()


def start(rpc_schema='public'):
    """Start the stand-ins and point the app's configuration at them."""
    C.fs = FakeStripe()
    C.si = StandIn(PG_DSN, SERVICE_KEY, schema=rpc_schema)
    os.environ.update({'SUPABASE_URL': C.si.url, 'SUPABASE_ANON_KEY': ANON_KEY, 'SUPABASE_SERVICE_ROLE_KEY': SERVICE_KEY,
                       'PILOT_ORIGIN': 'http://127.0.0.1:1', 'PILOT_ALLOWED_EMAILS': 'tester@example.com',
                       'STRIPE_SECRET_KEY': STRIPE_KEY, 'STRIPE_WEBHOOK_SECRET': WEBHOOK_SECRET})
    pilot.stripe = C.fs     # replaces only the module-level stripe() function


def stop():
    C.si.close()


# ---------- fixtures and snapshots ----------
def fixture(credits_a=3, credits_b=7):
    """User A (3 credits) and user B (7 credits), each with one pending 10-credit order created by the
    real pilot.checkout(), and both Stripe sessions marked paid."""
    A, B = str(uuid.uuid4()), str(uuid.uuid4())
    with psycopg.connect(PG_DSN, autocommit=True) as c:
        for u, cr in ((A, credits_a), (B, credits_b)):
            c.execute('insert into auth.users values(%s)', (u,))
            c.execute('insert into public.pilot_accounts(user_id,credits) values(%s,%s)', (u, cr))
    before = set(C.fs.sessions)
    pilot.checkout(A, str(uuid.uuid4()))
    sa = (set(C.fs.sessions) - before).pop()
    before = set(C.fs.sessions)
    pilot.checkout(B, str(uuid.uuid4()))
    sb = (set(C.fs.sessions) - before).pop()
    C.fs.sessions[sa]['payment_status'] = 'paid'
    C.fs.sessions[sb]['payment_status'] = 'paid'
    return {'A': A, 'B': B, 'sa': sa, 'sb': sb}


def snap(fx):
    r = {}
    for k, u, s in (('a', fx['A'], fx['sa']), ('b', fx['B'], fx['sb'])):
        cr = dbq('select credits from pilot_accounts where user_id=%s', (u,))
        o = dbq('select fulfilled from pilot_orders where session_id=%s', (s,))
        r['credits_' + k] = cr[0][0] if cr else None
        r['fulfilled_' + k] = o[0][0] if o else None
    r['orders_total'] = dbq('select count(*) from pilot_orders')[0][0]
    return r


# ---------- delivering events and judging the outcome ----------
RESULTS = []      # (status, case, line)


def deliver(fx, raw, hdr):
    """Send one event through the real handler; return what happened."""
    before = snap(fx)
    out = {'before': before, 'exc': None, 'http': None, 'body': None}
    try:
        code, _, rb = pilot.handle('POST', 'webhook', {'Stripe-Signature': hdr} if hdr is not None else {}, raw)
        out['http'], out['body'] = code, rb.decode()
    except BaseException as e:  # a crash in the handler is a failure, never a pass
        out['exc'] = '%s: %s' % (type(e).__name__, e)
    out['after'] = snap(fx)
    return out


def subset(want, got):
    if isinstance(want, dict):
        return isinstance(got, dict) and all(k in got and subset(v, got[k]) for k, v in want.items())
    return want == got


def money_problems(o, da, fulfilled):
    """Credits, order state and the other user's credits, which every case must get exactly right."""
    b, a, p = o['before'], o['after'], []
    if a['credits_a'] - b['credits_a'] != da:
        p.append('credits A changed by %+d, expected %+d' % (a['credits_a'] - b['credits_a'], da))
    if a['credits_b'] != b['credits_b']:
        p.append('credits B changed %s->%s' % (b['credits_b'], a['credits_b']))
    if a['fulfilled_b'] != b['fulfilled_b']:
        p.append('order B changed')
    if a['orders_total'] != b['orders_total']:
        p.append('order count changed')
    if fulfilled is not None and a['fulfilled_a'] != fulfilled:
        p.append('order A fulfilled=%s, expected %s' % (a['fulfilled_a'], fulfilled))
    return p


def describe(o):
    b, a = o['before'], o['after']
    try:
        j = json.loads(o['body'])
    except (TypeError, ValueError):
        j = {}
    what = (j.get('error') or {}).get('code') or ('added %s' % j['credits_added'] if 'credits_added' in j else
            'already fulfilled' if j.get('already_fulfilled') else 'ignored' if j.get('ignored') else
            'not fulfilled' if j.get('fulfilled') is False else '')
    return 'HTTP %s %s | credits A %s->%s, B %s->%s' % (o['http'], what, b['credits_a'], a['credits_a'], b['credits_b'], a['credits_b'])


def report(status, case, text, extra=''):
    line = '%-11s case %-4s %s%s' % (status, case, text, ('  [' + extra + ']') if extra else '')
    RESULTS.append((status, case, line))
    print(line, flush=True)


def check(case, text, o, status, da=0, fulfilled=False, body=None):
    """A safety check: status, body, credits and order state must all match."""
    probs = money_problems(o, da, fulfilled)
    if o['exc']:
        probs.append('python exception ' + o['exc'])
    if status is not None and o['http'] != status:
        probs.append('HTTP %s, expected %s' % (o['http'], status))
    if body is not None:
        try:
            ok = subset(body, json.loads(o['body']))
        except (TypeError, ValueError):
            ok = False
        if not ok:
            probs.append('body %s lacks %s' % (o['body'], json.dumps(body)))
    report('FAIL' if probs else 'PASS', case, '%s: %s' % (text, describe(o)), '; '.join(probs))


def check_mismatch(case, text, o):
    """Payment mismatch or unknown order. Money must not move; the HTTP status is a current-behaviour check."""
    probs = money_problems(o, 0, False)
    if o['exc']:
        probs.append('python exception ' + o['exc'])
    if probs:
        report('FAIL', case, '%s: %s' % (text, describe(o)), '; '.join(probs))
    elif EXPECT_MISMATCH_STATUS is None:
        report('KNOWN GAP', case, '%s: %s' % (text, describe(o)),
               'status not checked; set EXPECT_MISMATCH_STATUS once the team chooses one')
    elif o['http'] == EXPECT_MISMATCH_STATUS:
        report('PASS', case, '%s: %s' % (text, describe(o)))
    else:
        report('FAIL', case, '%s: %s' % (text, describe(o)), 'expected HTTP %s' % EXPECT_MISMATCH_STATUS)


def check_refund(case, text, o, baseline):
    """Refund or dispute event. baseline = credits A before the first refund-type event of this payment."""
    now = o['after']['credits_a']
    probs = []
    if o['exc']:
        probs.append('python exception ' + o['exc'])
    if o['after']['credits_b'] != o['before']['credits_b']:
        probs.append('credits B changed')
    if EXPECT_REFUND_REVERSES_CREDITS:
        if now >= baseline:
            probs.append('credits not removed (still %s, was %s before the refund)' % (now, baseline))
        report('FAIL' if probs else 'PASS', case, '%s: %s' % (text, describe(o)), '; '.join(probs))
        return
    if now > baseline:
        probs.append('credits increased')
    if probs:
        report('FAIL', case, '%s: %s' % (text, describe(o)), '; '.join(probs))
    else:
        report('KNOWN GAP', case, '%s: %s' % (text, describe(o)),
               'refunds are not handled; credits kept; set EXPECT_REFUND_REVERSES_CREDITS once they are')


def burst(fx, raw, hdr, n=10):
    """n identical valid events released together on n threads."""
    before = snap(fx)
    C.si.max_inflight = 0
    barrier, out = threading.Barrier(n), [None] * n

    def worker(i):
        barrier.wait()
        try:
            code, _, rb = pilot.handle('POST', 'webhook', {'Stripe-Signature': hdr}, raw)
            out[i] = (code, rb.decode(), None)
        except BaseException as e:
            out[i] = (None, None, '%s: %s' % (type(e).__name__, e))

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return {'before': before, 'after': snap(fx), 'results': out, 'overlap': C.si.max_inflight}


def burst_problems(o, n):
    added = sum(1 for c, b, e in o['results'] if b and '"credits_added": 10' in b)
    dup = sum(1 for c, b, e in o['results'] if b and '"already_fulfilled": true' in b)
    ok200 = sum(1 for c, b, e in o['results'] if c == 200)
    probs = money_problems(o, 10, True)
    if (added, dup, ok200) != (1, n - 1, n):
        probs.append('%d added, %d already fulfilled, %d HTTP 200 (expected 1, %d, %d)' % (added, dup, ok200, n - 1, n))
    probs += ['python exception ' + e for c, b, e in o['results'] if e]
    return probs, added, dup


# ---------- the cases ----------
def run_cases():
    paid = lambda fx, **kw: C.fs.sessions[fx['sa']].update(kw)
    added = {'credits_added': 10, 'already_fulfilled': False}
    already = {'already_fulfilled': True}

    # Cases 1, 2 and 13 share one fixture: 13 needs the paid, fulfilled order from case 1.
    fx1 = fixture()
    raw1 = event('checkout.session.completed', fx1['sa'])
    h1 = header(raw1)
    check('1', 'valid paid completed event', deliver(fx1, raw1, h1), 200, 10, True, added)
    check('2', 'exact byte-for-byte replay of case 1', deliver(fx1, raw1, h1), 200, 0, True, already)

    fx = fixture()
    raw = event('checkout.session.completed', fx['sa'])
    o = burst(fx, raw, header(raw))
    probs, n_added, n_dup = burst_problems(o, 10)
    report('FAIL' if probs else 'PASS', '3',
           '10 identical valid events released together: %d added, %d already fulfilled | credits A %s->%s | %d database calls overlapped'
           % (n_added, n_dup, o['before']['credits_a'], o['after']['credits_a'], o['overlap']), '; '.join(probs))

    for case, first, second in (('4', 'checkout.session.completed', 'checkout.session.async_payment_succeeded'),
                                ('5', 'checkout.session.async_payment_succeeded', 'checkout.session.completed')):
        fx = fixture()
        r = event(first, fx['sa'])
        check(case + 'a', first.split('.', 2)[2] + ' first', deliver(fx, r, header(r)), 200, 10, True, added)
        r = event(second, fx['sa'])
        check(case + 'b', second.split('.', 2)[2] + ' second, same session', deliver(fx, r, header(r)), 200, 0, True, already)

    bad_sig = {'error': {'code': 'invalid_signature'}}
    fx = fixture()
    raw = event('checkout.session.completed', fx['sa'])
    check('6', 'validly signed but 301 s old', deliver(fx, raw, header(raw, age=301)), 400, 0, False, bad_sig)
    check('6b', 'validly signed but 400 s in the future', deliver(fx, raw, header(raw, age=-400)), 400, 0, False, bad_sig)
    check('6c', 'validly signed, 290 s old (inside the window)', deliver(fx, raw, header(raw, age=290)), 200, 10, True, added)

    fx = fixture()
    raw = event('checkout.session.completed', fx['sa'])
    check('7', 'signed with the wrong secret', deliver(fx, raw, header(raw, secret='whsec_test_only_wrong')), 400, 0, False, bad_sig)
    fx = fixture()
    raw = event('checkout.session.completed', fx['sa'])
    h = header(raw)
    i = raw.index(fx['sa'].encode()) + 12
    tampered = raw[:i] + (b'0' if raw[i:i + 1] != b'0' else b'1') + raw[i + 1:]
    assert len(tampered) == len(raw) and sum(x != y for x, y in zip(raw, tampered)) == 1
    check('8', 'one body byte changed after signing', deliver(fx, tampered, h), 400, 0, False, bad_sig)

    sandbox = {'error': {'code': 'sandbox_only'}}
    fx = fixture()
    raw = event('checkout.session.completed', fx['sa'], livemode=True)
    check('9a', 'event says livemode true', deliver(fx, raw, header(raw)), 400, 0, False, sandbox)
    fx = fixture()
    paid(fx, livemode=True)
    raw = event('checkout.session.completed', fx['sa'])
    check('9b', 'event says livemode false, re-fetched session says true', deliver(fx, raw, header(raw)), 400, 0, False, sandbox)

    fx = fixture()
    paid(fx, payment_status='unpaid')
    raw = event('checkout.session.completed', fx['sa'])
    check('10', 'completed event, re-fetched session still unpaid', deliver(fx, raw, header(raw)), 200, 0, False, {'fulfilled': False})
    paid(fx, payment_status='paid')
    raw = event('checkout.session.async_payment_succeeded', fx['sa'])
    check('10b', 'later async success, session now paid', deliver(fx, raw, header(raw)), 200, 10, True, added)

    fx = fixture()
    paid(fx, amount_total=501)
    raw = event('checkout.session.completed', fx['sa'])
    check_mismatch('11a', 'amount 501 against stored 500', deliver(fx, raw, header(raw)))
    fx = fixture()
    paid(fx, currency='eur')
    raw = event('checkout.session.completed', fx['sa'])
    check_mismatch('11b', 'currency eur against stored usd', deliver(fx, raw, header(raw)))
    fx = fixture()
    paid(fx, client_reference_id=fx['B'])
    raw = event('checkout.session.completed', fx['sa'])
    check_mismatch('11c', "A's session but client_reference_id is user B", deliver(fx, raw, header(raw)))
    fx = fixture()
    unknown = 'cs_test_fake_unknown_' + uuid.uuid4().hex[:8]
    C.fs.sessions[unknown] = {'id': unknown, 'object': 'checkout.session', 'livemode': False, 'mode': 'payment',
                              'payment_status': 'paid', 'amount_total': 500, 'currency': 'usd', 'client_reference_id': fx['A']}
    raw = event('checkout.session.completed', unknown)
    check_mismatch('12', 'paid session that has no order row', deliver(fx, raw, header(raw)))

    # Refund and dispute for the payment of case 1 (user A holds 13 credits, the order is fulfilled).
    # The handler fetches the charge or dispute from (fake) Stripe and finds the session by payment intent.
    baseline = snap(fx1)['credits_a']
    C.fs.sessions[fx1['sa']]['payment_intent'] = 'pi_test_only_1'
    charge = {'id': 'ch_test_only_1', 'object': 'charge', 'amount': 500, 'amount_refunded': 500, 'refunded': True,
              'currency': 'usd', 'payment_intent': 'pi_test_only_1', 'metadata': {}, 'livemode': False}
    C.fs.objects[charge['id']] = charge
    raw = event('charge.refunded', None, obj=charge)
    check_refund('13a', 'charge.refunded for the paid order of case 1', deliver(fx1, raw, header(raw)), baseline)
    dispute = {'id': 'dp_test_only_1', 'object': 'dispute', 'amount': 500, 'currency': 'usd', 'charge': 'ch_test_only_1',
               'payment_intent': 'pi_test_only_1', 'reason': 'fraudulent', 'status': 'needs_response', 'livemode': False}
    C.fs.objects[dispute['id']] = dispute
    raw = event('charge.dispute.created', None, obj=dispute)
    check_refund('13b', 'charge.dispute.created for the same payment', deliver(fx1, raw, header(raw)), baseline)
    after_13 = snap(fx1)['credits_a']
    report('PASS' if after_13 == baseline - 10 else 'FAIL', '13ab',
           'refund then dispute of one 10-credit pack removes it once: credits A %s -> %s' % (baseline, after_13),
           '' if after_13 == baseline - 10 else 'expected %s' % (baseline - 10))

    # 13c/13d: duplicate refund events, and a refund racing a dispute, on fresh fulfilled orders.
    for case, kinds in (('13c', ['charge.refunded'] * 10), ('13d', ['charge.refunded', 'charge.dispute.created'] * 5)):
        fx = fixture()
        raw = event('checkout.session.completed', fx['sa'])
        deliver(fx, raw, header(raw))
        pi = 'pi_test_race_' + fx['sa'][-8:]
        C.fs.sessions[fx['sa']]['payment_intent'] = pi
        ch = {'id': 'ch_' + pi, 'object': 'charge', 'amount': 500, 'amount_refunded': 500, 'currency': 'usd', 'payment_intent': pi, 'livemode': False}
        dp = {'id': 'dp_' + pi, 'object': 'dispute', 'amount': 500, 'currency': 'usd', 'charge': ch['id'], 'payment_intent': pi, 'livemode': False,'status':'needs_response'}
        C.fs.objects[ch['id']], C.fs.objects[dp['id']] = ch, dp
        raws = [event(k, None, obj=ch if k == 'charge.refunded' else dp) for k in kinds]
        before = snap(fx)
        barrier, out = threading.Barrier(len(raws)), [None] * len(raws)

        def worker(i):
            barrier.wait()
            try:
                code, _, rb = pilot.handle('POST', 'webhook', {'Stripe-Signature': header(raws[i])}, raws[i])
                out[i] = (code, rb.decode(), None)
            except BaseException as e:
                out[i] = (None, None, '%s: %s' % (type(e).__name__, e))
        threads = [threading.Thread(target=worker, args=(i,)) for i in range(len(raws))]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        after = snap(fx)
        removed = before['credits_a'] - after['credits_a']
        reversed_n = sum(1 for c, b, e in out if b and '"status": "reversed"' in b)
        probs = ['python exception ' + e for c, b, e in out if e]
        probs += ['HTTP %s' % c for c, b, e in out if c != 200]
        if removed != 10:
            probs.append('removed %d credits (expected 10)' % removed)
        if reversed_n != 1:
            probs.append('%d events reversed the order (expected 1)' % reversed_n)
        if after['credits_b'] != before['credits_b']:
            probs.append('credits B changed')
        label = '10 identical refund events at once' if case == '13c' else '5 refunds and 5 disputes of one payment at once'
        report('FAIL' if probs else 'PASS', case, '%s: credits A %s -> %s, %d reversal' % (label, before['credits_a'], after['credits_a'], reversed_n),
               '; '.join(probs))

    # 13e/13f: a check is running when its pack is fully refunded (Zero's edge case). Five refund events and the
    # check failing (13e) or finishing (13f), in fresh rounds: refunds first, check first, then three races with the
    # check delayed at random (the direct database call is otherwise always faster than the webhook path). A starts
    # at 0, so in any order the pack must end fully taken back: balance 0, nothing held, and in 13f exactly the one
    # used credit written off.
    for case, outcome in (('13e', 'fails'), ('13f', 'finishes')):
        probs, finals = [], []
        for mode in ('refunds first', 'check first', 'race', 'race', 'race'):
            fx = fixture(credits_a=0)
            raw = event('checkout.session.completed', fx['sa'])
            deliver(fx, raw, header(raw))
            pi = 'pi_test_held_' + fx['sa'][-8:]
            C.fs.sessions[fx['sa']]['payment_intent'] = pi
            ch = {'id': 'ch_' + pi, 'object': 'charge', 'amount': 500, 'amount_refunded': 500, 'currency': 'usd', 'payment_intent': pi, 'livemode': False}
            C.fs.objects[ch['id']] = ch
            req = str(uuid.uuid4())
            with psycopg.connect(PG_DSN, autocommit=True) as c:
                c.execute('select pilot_reserve_check(%s,%s,%s)', (fx['A'], req, 'f' * 64))
            raws = [event('charge.refunded', None, obj=ch) for _ in range(5)]
            errs = []
            barrier = threading.Barrier(len(raws) + 1) if mode == 'race' else None

            def refund(i):
                if barrier:
                    barrier.wait()
                try:
                    code, _, _ = pilot.handle('POST', 'webhook', {'Stripe-Signature': header(raws[i])}, raws[i])
                    if code != 200:
                        errs.append('HTTP %s' % code)
                except BaseException as e:
                    errs.append('%s: %s' % (type(e).__name__, e))

            def settle():
                if barrier:
                    barrier.wait()
                    time.sleep(random.uniform(0, 0.08))
                try:
                    with psycopg.connect(PG_DSN, autocommit=True) as c:
                        if outcome == 'fails':
                            c.execute('select pilot_release_check(%s,%s)', (fx['A'], req))
                        else:
                            c.execute("select pilot_complete_check(%s,%s,'q','{}'::jsonb)", (fx['A'], req))
                except BaseException as e:
                    errs.append('%s: %s' % (type(e).__name__, e))
            refunds = [threading.Thread(target=refund, args=(i,)) for i in range(len(raws))]
            checker = threading.Thread(target=settle)
            order = {'refunds first': [refunds, [checker]], 'check first': [[checker], refunds], 'race': [refunds + [checker]]}[mode]
            for group in order:
                for t in group:
                    t.start()
                for t in group:
                    t.join()
            credits_a = snap(fx)['credits_a']
            held, wo = dbq('select held, written_off from pilot_orders where session_id=%s', (fx['sa'],))[0]
            adds = dbq('select coalesce(sum(delta),0) from pilot_credit_events where user_id=%s', (fx['A'],))[0][0]
            finals.append('%s: %s' % (mode, credits_a))
            probs += errs
            if credits_a != 0:
                probs.append('balance %s after a full refund (expected 0)' % credits_a)
            if held != 0:
                probs.append('%s credits still held after the check settled' % held)
            if wo != (1 if outcome == 'finishes' else 0):
                probs.append('written off %s (expected %s)' % (wo, 1 if outcome == 'finishes' else 0))
            if adds != credits_a:
                probs.append('history adds up to %s, balance is %s' % (adds, credits_a))
        report('FAIL' if probs else 'PASS', case,
               'full refund racing a running check that %s, 5 rounds: final balances %s' % (outcome, finals), '; '.join(sorted(set(probs))))

    t = int(time.time())
    fx = fixture()
    raw = event('checkout.session.completed', fx['sa'])
    check('14a', 'header has a valid v1 then an invalid v1', deliver(fx, raw, header(raw, t=t, v1=[sig(raw, t), 'deadbeef' * 8])), 200, 10, True, added)
    fx = fixture()
    raw = event('checkout.session.completed', fx['sa'])
    check('14b', 'header has an invalid v1 then a valid v1', deliver(fx, raw, header(raw, t=t, v1=['deadbeef' * 8, sig(raw, t)])), 200, 10, True, added)

    fx = fixture()
    raw = b'not json at all'
    check('15a', 'validly signed body that is not JSON', deliver(fx, raw, header(raw)), 400, 0, False, bad_sig)
    raw = b'[1,2]'
    check('15b', 'validly signed body that is a JSON array', deliver(fx, raw, header(raw)), 503, 0, False)
    raw = event('checkout.session.completed', fx['sa'])
    check('15c', 'no Stripe-Signature header', deliver(fx, raw, None), 400, 0, False, bad_sig)
    raw = json.dumps({'type': 'checkout.session.completed', 'data': {'object': {'id': fx['sa']}}}).encode()
    check('15d', 'validly signed event without a livemode key', deliver(fx, raw, header(raw)), 400, 0, False, sandbox)

    # Repeat the burst on fresh orders: a double credit would show up as a delta other than +10.
    bad, worst = 0, 0
    for _ in range(BURST_ROUNDS):
        fx = fixture()
        raw = event('checkout.session.completed', fx['sa'])
        o = burst(fx, raw, header(raw))
        probs, _, _ = burst_problems(o, 10)
        bad += bool(probs)
        worst = max(worst, o['after']['credits_a'] - o['before']['credits_a'])
    report('FAIL' if bad else 'PASS', '3x', '%d more bursts of 10 identical events on fresh orders: %d with a wrong outcome, largest credit change %+d'
           % (BURST_ROUNDS, bad, worst))


def main():
    print('postgres: ' + dbq('select version()')[0][0].split(' on ')[0], flush=True)
    start()
    try:
        run_cases()
    finally:
        stop()
    counts = {k: sum(1 for r in RESULTS if r[0] == k) for k in ('PASS', 'FAIL', 'KNOWN GAP')}
    print('webhook: %(PASS)d pass, %(FAIL)d fail, %(KNOWN GAP)d known gap' % counts, flush=True)
    return 1 if counts['FAIL'] else 0


if __name__ == '__main__':
    sys.exit(main())
