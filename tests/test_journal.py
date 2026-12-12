"""Decision-journal contract tests.

These run without live Supabase. The repository/DB access is isolated behind
the small JournalStore adapter in aiscart/journal.py; the tests double that
adapter with an in-memory store and the existing pilot request boundary with a
fake auth provider. The real plpgsql is exercised separately by
tests/test_journal_sql.py against a local Postgres.
"""
import datetime
import json
import os
import sys
import uuid
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlparse

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from aiscart import pilot  # noqa: E402

OWNER = '11111111-1111-4111-8111-111111111111'
OTHER = '22222222-2222-4222-8222-222222222222'
ENV = {
    'SUPABASE_URL': 'https://supabase.example.test',
    'SUPABASE_ANON_KEY': 'anon-test',
    'SUPABASE_SERVICE_ROLE_KEY': 'service-test',
    'PILOT_ORIGIN': 'https://pilot.example.test',
    'PILOT_ALLOWED_EMAILS': 'owner@example.test,other@example.test',
    'STRIPE_SECRET_KEY': 'sk_test_fixture',
    'STRIPE_WEBHOOK_SECRET': 'whsec_fixture',
    'MOCK': '1',
}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


class FakeJournalStore:
    """In-memory mirror of the journal SQL, used only at the Python boundary."""

    def __init__(self):
        self.checks = {}
        self.journals = {}
        self.entries = []
        self.purchases = {}
        self.inventory = {}
        self.usage = {}
        self.credit_events = []
        self.orders = {}
        self.balance = {}
        self.rpc_calls = []

    def add_check(self, user_id, check_id, question, result):
        self.checks[check_id] = {
            'id': check_id, 'user_id': user_id, 'question': question,
            'result': result, 'created_at': now(),
        }

    def _journal(self, user_id, journal_id):
        j = self.journals.get(journal_id)
        return j if j and j['user_id'] == user_id else None

    def _effective(self, journal_id, kind):
        superseded = {e['supersedes'] for e in self.entries if e.get('supersedes')}
        rows = [e for e in self.entries
                if e['journal_id'] == journal_id and e['kind'] == kind and e['id'] not in superseded]
        return max(rows, key=lambda e: (e['created_at'], e['id'])) if rows else None

    def _current(self, journal_id):
        i = self._effective(journal_id, 'intention')
        a = self._effective(journal_id, 'action')
        t = self._effective(journal_id, 'task_result')
        return {
            'intention': i['value'] if i else None, 'intention_silent': i is None,
            'action': a['value'] if a else None, 'action_silent': a is None,
            'task_result': t['value'] if t else None, 'task_result_silent': t is None,
        }

    def _entry(self, journal_id, key):
        return next((e for e in self.entries
                     if e['journal_id'] == journal_id and e['idempotency_key'] == key), None)

    def update_advice(self, journal_id, snapshot):
        raise RuntimeError('journal advice is immutable')

    def rpc(self, name, body):
        self.rpc_calls.append(name)
        return getattr(self, name)(body)

    def journal_open(self, body):
        user, check = body['p_user'], body['p_check']
        c = self.checks.get(check)
        if not c or c['user_id'] != user:
            return {'ok': False, 'error': 'not_found'}
        existing = next((j for j in self.journals.values()
                         if j['user_id'] == user and j['check_id'] == check), None)
        if existing:
            return {'ok': True, 'journal': existing, 'replayed': True}
        result = c['result']
        calls = result.get('calls') or []
        engine = next((x.get('model') for x in calls if x.get('step') == 'verdict'), None)
        if engine is None and calls:
            engine = calls[0].get('model')
        j = {
            'id': str(uuid.uuid4()), 'user_id': user, 'check_id': check,
            'question': c['question'],
            'verdict': (result.get('verdict') or {}).get('decision', 'UNKNOWN'),
            'advice_snapshot': result, 'advice_engine': engine,
            'advice_prompt_version': (result.get('versions') or {}).get('verdict_prompt'),
            'missing_evidence': (result.get('facts') or {}).get('uncertainty_flags'),
            'created_at': now(), 'version': 1,
        }
        self.journals[j['id']] = j
        return {'ok': True, 'journal': j, 'replayed': False}

    def journal_list(self, body):
        user = body['p_user']
        rows = []
        for j in self.journals.values():
            if j['user_id'] != user:
                continue
            row = dict(j)
            row.update(self._current(j['id']))
            purchases = [p for p in self.purchases.values() if p['journal_id'] == j['id']]
            row['purchase'] = max(purchases, key=lambda p: (p['created_at'], p['id'])) if purchases else None
            rows.append(row)
        rows.sort(key=lambda r: r['created_at'], reverse=True)
        return {'ok': True, 'journals': rows}

    def journal_get(self, body):
        j = self._journal(body['p_user'], body['p_journal'])
        if not j:
            return {'ok': False, 'error': 'not_found'}
        entries = [e for e in self.entries if e['journal_id'] == j['id']]
        purchases = [p for p in self.purchases.values() if p['journal_id'] == j['id']]
        return {'ok': True, 'journal': {
            'header': j, 'current': self._current(j['id']),
            'entries': entries, 'purchases': purchases}}

    def journal_set_intention(self, body):
        j = self._journal(body['p_user'], body['p_journal'])
        if not j:
            return {'ok': False, 'error': 'not_found'}
        key = body['p_idempotency_key']
        existing = self._entry(j['id'], key)
        if existing:
            return {'ok': True, 'entry': existing, 'replayed': True}
        prev = self._effective(j['id'], 'intention')
        e = {
            'id': str(uuid.uuid4()), 'journal_id': j['id'], 'user_id': body['p_user'],
            'kind': 'intention', 'value': body['p_value'], 'payload': {},
            'supersedes': prev['id'] if prev else None,
            'idempotency_key': key, 'created_at': now(),
        }
        self.entries.append(e)
        return {'ok': True, 'entry': e, 'replayed': False}

    def journal_record_outcome(self, body):
        j = self._journal(body['p_user'], body['p_journal'])
        if not j:
            return {'ok': False, 'error': 'not_found'}
        key = body['p_idempotency_key']
        out = []
        for kind, value, suffix in (
                ('action', body.get('p_action'), ':action'),
                ('task_result', body.get('p_task_result'), ':task_result')):
            if value is None:
                continue
            k = key + suffix
            e = self._entry(j['id'], k)
            if not e:
                prev = self._effective(j['id'], kind)
                e = {
                    'id': str(uuid.uuid4()), 'journal_id': j['id'], 'user_id': body['p_user'],
                    'kind': kind, 'value': value, 'payload': {},
                    'supersedes': prev['id'] if prev else None,
                    'idempotency_key': k, 'created_at': now(),
                }
                self.entries.append(e)
            out.append(e)
        note = body.get('p_note')
        if note:
            k = key + ':note'
            e = self._entry(j['id'], k)
            if not e:
                e = {
                    'id': str(uuid.uuid4()), 'journal_id': j['id'], 'user_id': body['p_user'],
                    'kind': 'note', 'value': note, 'payload': {}, 'supersedes': None,
                    'idempotency_key': k, 'created_at': now(),
                }
                self.entries.append(e)
            out.append(e)
        if body.get('p_correction'):
            k = key + ':correction'
            e = self._entry(j['id'], k)
            if not e:
                e = {
                    'id': str(uuid.uuid4()), 'journal_id': j['id'], 'user_id': body['p_user'],
                    'kind': 'correction', 'value': 'corrected',
                    'payload': {'action': body.get('p_action'), 'task_result': body.get('p_task_result')},
                    'supersedes': None, 'idempotency_key': k, 'created_at': now(),
                }
                self.entries.append(e)
            out.append(e)
        return {'ok': True, 'entries': out}

    def journal_purchase_report(self, body):
        j = self._journal(body['p_user'], body['p_journal'])
        if not j:
            return {'ok': False, 'error': 'not_found'}
        key = body['p_idempotency_key']
        existing = next((p for p in self.purchases.values()
                         if p['journal_id'] == j['id'] and p['idempotency_key'] == key), None)
        if existing:
            return {'ok': True, 'purchase': existing, 'replayed': True}
        p = {
            'id': str(uuid.uuid4()), 'journal_id': j['id'], 'user_id': body['p_user'],
            'tool_name': body['p_tool_name'], 'status': 'reported',
            'inventory_revision': None, 'idempotency_key': key, 'result': None,
            'created_at': now(), 'resolved_at': None,
        }
        self.purchases[p['id']] = p
        return {'ok': True, 'purchase': p, 'replayed': False}

    def journal_purchase_confirm(self, body):
        j = self._journal(body['p_user'], body['p_journal'])
        if not j:
            return {'ok': False, 'error': 'not_found'}
        p = self.purchases.get(body['p_purchase'])
        if not p or p['journal_id'] != j['id'] or p['user_id'] != body['p_user']:
            return {'ok': False, 'error': 'not_found'}
        if p['status'] == 'confirmed':
            return {'ok': True, 'purchase': p, 'inventory': p['result']['inventory'], 'replayed': True}
        if p['status'] == 'declined':
            return {'ok': False, 'error': 'invalid_state'}
        inv = self.inventory.get(body['p_user'], {'tools': [], 'revision': 0})
        if inv['revision'] != body['p_expected_revision']:
            return {'ok': False, 'error': 'stale_revision'}
        name = body['p_tool_name']
        if len(name) > 60:
            return {'ok': False, 'error': 'name_too_long'}
        tools = list(inv['tools'])
        added = name not in tools
        if added:
            if len(tools) >= 30:
                return {'ok': False, 'error': 'inventory_full'}
            tools.append(name)
        new_inv = {'tools': tools, 'revision': inv['revision'] + 1 if added else inv['revision']}
        self.inventory[body['p_user']] = new_inv
        p['status'] = 'confirmed'
        p['tool_name'] = name
        p['inventory_revision'] = new_inv['revision']
        p['resolved_at'] = now()
        p['result'] = {'purchase': dict(p), 'inventory': new_inv}
        return {'ok': True, 'purchase': p, 'inventory': new_inv, 'replayed': False}

    def journal_purchase_decline(self, body):
        j = self._journal(body['p_user'], body['p_journal'])
        if not j:
            return {'ok': False, 'error': 'not_found'}
        p = self.purchases.get(body['p_purchase'])
        if not p or p['journal_id'] != j['id'] or p['user_id'] != body['p_user']:
            return {'ok': False, 'error': 'not_found'}
        if p['status'] == 'declined':
            return {'ok': True, 'purchase': p, 'replayed': True}
        if p['status'] == 'confirmed':
            return {'ok': False, 'error': 'invalid_state'}
        p['status'] = 'declined'
        p['resolved_at'] = now()
        p['result'] = {'purchase': dict(p)}
        return {'ok': True, 'purchase': p, 'replayed': False}


class FakeProvider:
    """Only the auth boundary; journal RPCs go through the patched pilot.rpc spy."""

    def __init__(self):
        self.users = {'token-owner': OWNER, 'token-other': OTHER}
        self.emails = {OWNER: 'owner@example.test', OTHER: 'other@example.test'}

    def __call__(self, method, url, headers, body=None, form=False):
        path = urlparse(url).path
        if path == '/auth/v1/user':
            token = headers.get('Authorization', '').removeprefix('Bearer ')
            uid = self.users.get(token)
            if not uid:
                raise pilot.PilotError(401, 'expired', 'Expired')
            return {'id': uid, 'email': self.emails[uid]}
        raise AssertionError('unexpected provider route: ' + url)


def make_spy(store, calls):
    def spy(name, body):
        calls.append(name)
        if not name.startswith('journal_'):
            raise AssertionError('forbidden RPC: ' + name)
        return store.rpc(name, body)
    return spy


@pytest.fixture
def ctx(monkeypatch):
    for key, value in ENV.items():
        monkeypatch.setenv(key, value)
    store = FakeJournalStore()
    calls = []
    monkeypatch.setattr(pilot, 'request', FakeProvider())
    monkeypatch.setattr(pilot, 'rpc', make_spy(store, calls))
    return store, calls


def cookie(token='token-owner'):
    return pilot.session_cookie({'access_token': token, 'refresh_token': 'refresh-owner'}).split(';')[0]


def call(action, body=None, who='owner', expected=None):
    headers = {'Origin': ENV['PILOT_ORIGIN'], 'Cookie': cookie('token-other' if who == 'other' else 'token-owner')}
    payload = dict(body or {})
    if expected is not None:
        payload['expectedUserId'] = expected
    status, _headers, raw = pilot.handle('POST', action, headers, json.dumps(payload).encode())
    return status, json.loads(raw)


def seed_check(store, user=OWNER, check_id=None, verdict='WAIT', missing='default'):
    check_id = check_id or str(uuid.uuid4())
    facts = {'merchant': {'value': 'Acme'}, 'line_items': [{'name': {'value': 'Acme Pro'}}]}
    if missing == 'default':
        facts['uncertainty_flags'] = ['renewal_price_not_shown']
    elif missing is not None:
        facts['uncertainty_flags'] = missing
    result = {
        'verdict': {'decision': verdict, 'headline': 'Renewal missing'},
        'facts': facts,
        'calls': [{'step': 'verdict', 'model': 'muse-spark-1.3'}],
        'versions': {'verdict_prompt': 'abc123'},
    }
    store.add_check(user, check_id, 'Should I buy?', result)
    return check_id


def test_cross_user_journal_id_is_refused_and_indistinguishable(ctx):
    store, _calls = ctx
    check = seed_check(store)
    _status, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    s1, d1 = call('journal_get', {'journalId': jid}, who='other')
    s2, d2 = call('journal_get', {'journalId': str(uuid.uuid4())}, who='other')
    assert s1 == s2 == 404
    assert d1 == d2
    assert d1['error']['code'] == 'not_found'


def test_cross_user_check_id_cannot_be_turned_into_a_journal(ctx):
    store, _calls = ctx
    check = seed_check(store, user=OTHER)
    status, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    assert status == 404 and data['error']['code'] == 'not_found'
    assert store.journals == {}


def test_expected_user_mismatch_refuses_before_any_write(ctx):
    store, calls = ctx
    check = seed_check(store)
    before = len(calls)
    status, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'}, expected=OTHER)
    assert status == 409 and data['error']['code'] == 'account_changed'
    assert len(calls) == before
    assert store.journals == {}


def test_check_id_that_is_not_a_real_completed_check_is_refused(ctx):
    store, _calls = ctx
    status, data = call('journal_open', {'checkId': str(uuid.uuid4()), 'idempotencyKey': 'k1'})
    assert status == 404 and data['error']['code'] == 'not_found'
    assert store.journals == {}


def test_opening_twice_with_the_same_key_yields_one_journal(ctx):
    store, _calls = ctx
    check = seed_check(store)
    s1, d1 = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    s2, d2 = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    assert s1 == s2 == 200
    assert d1['journal']['id'] == d2['journal']['id']
    assert len(store.journals) == 1


def test_advice_snapshot_cannot_be_updated(ctx):
    store, _calls = ctx
    check = seed_check(store)
    _status, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    before = json.dumps(store.journals[jid]['advice_snapshot'], sort_keys=True)
    with pytest.raises(RuntimeError):
        store.update_advice(jid, {'x': 1})
    assert json.dumps(store.journals[jid]['advice_snapshot'], sort_keys=True) == before


def test_intention_is_accepted_and_absent_without_error(ctx):
    store, _calls = ctx
    check = seed_check(store)
    _status, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    _s, before = call('journal_get', {'journalId': jid})
    assert before['journal']['current']['intention_silent'] is True
    assert before['journal']['current']['intention'] is None
    status, _after = call('journal_intention', {'journalId': jid, 'value': 'wait', 'idempotencyKey': 'i1'})
    assert status == 200
    _s, got = call('journal_get', {'journalId': jid})
    assert got['journal']['current']['intention'] == 'wait'
    assert got['journal']['current']['intention_silent'] is False


def test_task_result_only_leaves_action_unknown_not_no(ctx):
    store, _calls = ctx
    check = seed_check(store)
    _status, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    status, _ = call('journal_outcome', {'journalId': jid, 'taskResult': 'success', 'idempotencyKey': 'o1'})
    assert status == 200
    _s, got = call('journal_get', {'journalId': jid})
    c = got['journal']['current']
    assert c['task_result'] == 'success' and c['task_result_silent'] is False
    assert c['action'] is None and c['action_silent'] is True


def test_action_only_leaves_task_result_unknown(ctx):
    store, _calls = ctx
    check = seed_check(store)
    _status, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    status, _ = call('journal_outcome', {'journalId': jid, 'action': 'took_action', 'idempotencyKey': 'o1'})
    assert status == 200
    _s, got = call('journal_get', {'journalId': jid})
    c = got['journal']['current']
    assert c['action'] == 'took_action' and c['action_silent'] is False
    assert c['task_result'] is None and c['task_result_silent'] is True


def test_silence_is_distinct_from_explicit_no_action(ctx):
    store, _calls = ctx
    c1, c2 = seed_check(store), seed_check(store)
    _s, d1 = call('journal_open', {'checkId': c1, 'idempotencyKey': 'k1'})
    _s, d2 = call('journal_open', {'checkId': c2, 'idempotencyKey': 'k2'})
    j1, j2 = d1['journal']['id'], d2['journal']['id']
    call('journal_outcome', {'journalId': j2, 'action': 'no_action', 'idempotencyKey': 'o2'})
    _s, g1 = call('journal_get', {'journalId': j1})
    _s, g2 = call('journal_get', {'journalId': j2})
    assert g1['journal']['current']['action_silent'] is True
    assert g1['journal']['current']['action'] is None
    assert g2['journal']['current']['action_silent'] is False
    assert g2['journal']['current']['action'] == 'no_action'


def test_correction_supersedes_and_keeps_the_original(ctx):
    store, _calls = ctx
    check = seed_check(store)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    call('journal_outcome', {'journalId': jid, 'action': 'took_action', 'idempotencyKey': 'o1'})
    _s, g1 = call('journal_get', {'journalId': jid})
    original = [e for e in g1['journal']['entries'] if e['kind'] == 'action'][0]
    call('journal_outcome', {'journalId': jid, 'action': 'no_action', 'correction': True, 'idempotencyKey': 'o2'})
    _s, g2 = call('journal_get', {'journalId': jid})
    actions = [e for e in g2['journal']['entries'] if e['kind'] == 'action']
    assert g2['journal']['current']['action'] == 'no_action'
    assert len(actions) == 2
    assert any(e['id'] == original['id'] and e['value'] == 'took_action' for e in actions)
    assert any(e['supersedes'] == original['id'] for e in actions)


def test_purchase_decline_leaves_inventory_byte_identical(ctx):
    store, _calls = ctx
    store.inventory[OWNER] = {'tools': ['Canva'], 'revision': 1}
    check = seed_check(store)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    _s, r = call('journal_purchase_report', {'journalId': jid, 'toolName': 'ElevenLabs', 'idempotencyKey': 'p1'})
    pid = r['purchase']['id']
    before = json.loads(json.dumps(store.inventory[OWNER]))
    status, dec = call('journal_purchase_decline', {'journalId': jid, 'purchaseId': pid, 'idempotencyKey': 'p1'})
    assert status == 200 and dec['purchase']['status'] == 'declined'
    assert store.inventory[OWNER] == before


def test_duplicate_confirm_adds_exactly_one_name_and_returns_identical_result(ctx):
    store, _calls = ctx
    store.inventory[OWNER] = {'tools': ['Canva'], 'revision': 1}
    check = seed_check(store)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    _s, r = call('journal_purchase_report', {'journalId': jid, 'toolName': 'ElevenLabs', 'idempotencyKey': 'p1'})
    pid = r['purchase']['id']
    s1, c1 = call('journal_purchase_confirm', {'journalId': jid, 'purchaseId': pid, 'toolName': 'ElevenLabs', 'expectedRevision': 1, 'idempotencyKey': 'p1'})
    s2, c2 = call('journal_purchase_confirm', {'journalId': jid, 'purchaseId': pid, 'toolName': 'ElevenLabs', 'expectedRevision': 1, 'idempotencyKey': 'p1'})
    assert s1 == s2 == 200
    assert store.inventory[OWNER]['tools'] == ['Canva', 'ElevenLabs']
    assert store.inventory[OWNER]['revision'] == 2
    assert c1['purchase'] == c2['purchase']
    assert c1['inventory'] == c2['inventory']


def test_stale_revision_fails_atomically(ctx):
    store, _calls = ctx
    store.inventory[OWNER] = {'tools': ['Canva'], 'revision': 1}
    check = seed_check(store)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    _s, r = call('journal_purchase_report', {'journalId': jid, 'toolName': 'ElevenLabs', 'idempotencyKey': 'p1'})
    pid = r['purchase']['id']
    before = json.loads(json.dumps(store.inventory[OWNER]))
    status, data = call('journal_purchase_confirm', {'journalId': jid, 'purchaseId': pid, 'toolName': 'ElevenLabs', 'expectedRevision': 0, 'idempotencyKey': 'p1'})
    assert status == 409 and data['error']['code'] == 'stale_revision'
    assert store.inventory[OWNER] == before
    assert store.purchases[pid]['status'] == 'reported'


def test_name_over_60_and_31st_name_are_refused(ctx):
    store, _calls = ctx
    store.inventory[OWNER] = {'tools': ['Tool %d' % i for i in range(30)], 'revision': 1}
    check = seed_check(store)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    status, data = call('journal_purchase_report', {'journalId': jid, 'toolName': 'x' * 61, 'idempotencyKey': 'p1'})
    assert status == 400 and data['error']['code'] == 'name_too_long'
    _s, r = call('journal_purchase_report', {'journalId': jid, 'toolName': 'New Tool', 'idempotencyKey': 'p2'})
    pid = r['purchase']['id']
    status, data = call('journal_purchase_confirm', {'journalId': jid, 'purchaseId': pid, 'toolName': 'New Tool', 'expectedRevision': 1, 'idempotencyKey': 'p2'})
    assert status == 409 and data['error']['code'] == 'inventory_full'
    assert len(store.inventory[OWNER]['tools']) == 30


def test_no_credit_model_or_checkout_side_effects(ctx, monkeypatch):
    store, calls = ctx
    store.inventory[OWNER] = {'tools': ['Canva'], 'revision': 1}
    check = seed_check(store)

    def explode(*_a, **_k):
        raise AssertionError('forbidden side effect')

    monkeypatch.setattr(pilot, 'checkout', explode)
    monkeypatch.setattr(pilot, 'stripe', explode)
    import aiscart.analyze as analyze_mod
    import aiscart.meta as meta_mod
    monkeypatch.setattr(analyze_mod, 'analyze', explode)
    monkeypatch.setattr(meta_mod, 'client_from_env', explode)

    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    call('journal_list', {})
    call('journal_get', {'journalId': jid})
    call('journal_intention', {'journalId': jid, 'value': 'wait', 'idempotencyKey': 'i1'})
    call('journal_outcome', {'journalId': jid, 'action': 'took_action', 'taskResult': 'success', 'idempotencyKey': 'o1'})
    _s, r = call('journal_purchase_report', {'journalId': jid, 'toolName': 'ElevenLabs', 'idempotencyKey': 'p1'})
    pid = r['purchase']['id']
    call('journal_purchase_confirm', {'journalId': jid, 'purchaseId': pid, 'toolName': 'ElevenLabs', 'expectedRevision': 1, 'idempotencyKey': 'p1'})
    call('journal_purchase_decline', {'journalId': jid, 'purchaseId': pid, 'idempotencyKey': 'p1'})

    assert calls and all(name.startswith('journal_') for name in calls)
    assert store.usage == {}
    assert store.credit_events == []
    assert store.orders == {}
    assert store.balance == {}


def test_full_happy_path(ctx):
    store, _calls = ctx
    store.inventory[OWNER] = {'tools': ['Canva'], 'revision': 1}
    check = seed_check(store)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    call('journal_intention', {'journalId': jid, 'value': 'plan_to_buy', 'idempotencyKey': 'i1'})
    call('journal_outcome', {'journalId': jid, 'action': 'took_action', 'taskResult': 'success', 'idempotencyKey': 'o1'})
    _s, r = call('journal_purchase_report', {'journalId': jid, 'toolName': 'Acme Pro', 'idempotencyKey': 'p1'})
    pid = r['purchase']['id']
    _s, confirmed = call('journal_purchase_confirm', {'journalId': jid, 'purchaseId': pid, 'toolName': 'Acme Pro', 'expectedRevision': 1, 'idempotencyKey': 'p1'})
    _s, got = call('journal_get', {'journalId': jid})
    j = got['journal']
    assert j['current']['intention'] == 'plan_to_buy'
    assert j['current']['action'] == 'took_action'
    assert j['current']['task_result'] == 'success'
    assert j['purchases'][-1]['status'] == 'confirmed'
    assert j['purchases'][-1]['resolved_at']
    assert j['header']['created_at']
    assert all(e['created_at'] for e in j['entries'])
    assert confirmed['inventory']['tools'] == ['Canva', 'Acme Pro']


def test_idempotent_replay_does_not_create_a_second_audit_entry(ctx):
    store, _calls = ctx
    check = seed_check(store)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    jid = data['journal']['id']
    call('journal_outcome', {'journalId': jid, 'action': 'took_action', 'taskResult': 'success', 'idempotencyKey': 'o1'})
    before = len(store.entries)
    call('journal_outcome', {'journalId': jid, 'action': 'took_action', 'taskResult': 'success', 'idempotencyKey': 'o1'})
    assert len(store.entries) == before


def test_wait_missing_evidence_is_preserved(ctx):
    store, _calls = ctx
    check = seed_check(store, verdict='WAIT', missing='default')
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    assert data['journal']['missing_evidence'] == ['renewal_price_not_shown']


def test_missing_evidence_is_null_when_absent(ctx):
    store, _calls = ctx
    check = seed_check(store, verdict='BUY', missing=None)
    _s, data = call('journal_open', {'checkId': check, 'idempotencyKey': 'k1'})
    assert data['journal']['missing_evidence'] is None

@pytest.mark.parametrize('action', ['bought_recommended', 'used_owned', 'bought_other', 'postponed'])
def test_specific_action_does_not_infer_task_success(ctx, action):
    store, _ = ctx
    check = seed_check(store)
    _, opened = call('journal_open', {'checkId': check, 'idempotencyKey': 'specific-open'})
    jid = opened['journal']['id']
    status, _ = call('journal_outcome', {'journalId': jid, 'action': action, 'idempotencyKey': 'specific-action'})
    assert status == 200
    _, got = call('journal_get', {'journalId': jid})
    assert got['journal']['current']['action'] == action
    assert got['journal']['current']['task_result_silent'] is True
    assert not store.inventory


@pytest.mark.parametrize('body', [
    {'taskLabel': '', 'note': 'Test export'},
    {'taskLabel': 'x' * 121, 'note': 'Test export'},
    {'taskLabel': 'Video', 'note': 'x' * 281},
    {'taskLabel': 'Video', 'note': 42},
])
def test_practical_note_rejects_invalid_payload_before_write(ctx, body):
    store, calls = ctx
    before = len(calls)
    status, _ = call('journal_practical_note', {'journalId': str(uuid.uuid4()), 'idempotencyKey': 'note', **body})
    assert status == 400
    assert len(calls) == before


def test_practical_note_account_mismatch_refused(ctx):
    store, calls = ctx
    before = len(calls)
    status, data = call('journal_practical_note', {'journalId': str(uuid.uuid4()), 'taskLabel': 'Video', 'note': 'Test export', 'idempotencyKey': 'note'}, expected=OTHER)
    assert status == 409 and data['error']['code'] == 'account_changed'
    assert len(calls) == before


def test_practical_note_and_context_use_cookie_identity_and_journal_rpcs(ctx, monkeypatch):
    store, calls = ctx
    received = []
    def save(body):
        received.append(body)
        return {'ok': True, 'entry': {'kind': 'note', 'value': body['p_note']}}
    def read(body):
        received.append(body)
        return {'ok': True, 'context': None}
    monkeypatch.setattr(store, 'journal_practical_note', save, raising=False)
    monkeypatch.setattr(store, 'journal_context', read, raising=False)
    jid, check = str(uuid.uuid4()), str(uuid.uuid4())
    status, _ = call('journal_practical_note', {'journalId': jid, 'taskLabel': 'Export video', 'note': 'Test export today', 'idempotencyKey': 'keep', 'userId': OTHER}, expected=OWNER)
    assert status == 200
    status, data = call('journal_context', {'checkId': check, 'taskLabel': 'Export video', 'userId': OTHER}, expected=OWNER)
    assert status == 200 and data['context'] is None
    assert calls == ['journal_practical_note', 'journal_context']
    assert all(body['p_user'] == OWNER for body in received)
    assert not store.inventory and not store.entries and not store.usage
