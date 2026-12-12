"""Decision journal actions for the existing pilot route.

This module is pure bookkeeping. It never reserves credits, calls a model,
writes pilot_usage / pilot_credit_events / pilot_orders, or starts checkout.
It only calls the journal_* SQL functions through the existing privileged RPC
helper, so the tests can double that one adapter.
"""
import uuid

from . import pilot
from .pilot import PilotError

JOURNAL_ACTIONS = {
    'journal_practical_note': 'POST',
    'journal_context': 'POST',
    'journal_open': 'POST',
    'journal_list': 'POST',
    'journal_get': 'POST',
    'journal_intention': 'POST',
    'journal_outcome': 'POST',
    'journal_purchase_report': 'POST',
    'journal_purchase_confirm': 'POST',
    'journal_purchase_decline': 'POST',
}
ALLOWED_INTENTIONS = {'plan_to_buy', 'try_owned', 'wait', 'not_sure'}
ALLOWED_ACTIONS = {'bought_recommended', 'used_owned', 'bought_other', 'postponed', 'took_action', 'no_action', 'unknown'}
ALLOWED_TASK_RESULTS = {'success', 'partly', 'not_success', 'not_tried', 'no_longer_needed', 'unknown'}
ERROR_STATUS = {
    'not_found': (404, 'not_found', 'That journal item was not found.'),
    'stale_revision': (409, 'stale_revision', 'Your tool inventory changed. Refresh and try again.'),
    'inventory_full': (409, 'inventory_full', 'Your inventory already has 30 tools.'),
    'name_too_long': (400, 'name_too_long', 'Use a tool name of 60 characters or fewer.'),
    'invalid_state': (409, 'invalid_state', 'That purchase report was already resolved.'),
    'invalid_intention': (400, 'invalid_intention', 'Choose one of the four intention labels.'),
    'invalid_action': (400, 'invalid_action', 'Choose a valid action value.'),
    'invalid_task_result': (400, 'invalid_task_result', 'Choose a valid task result.'),
    'invalid_note': (400, 'invalid_note', 'Use a note of 2000 characters or fewer.'),
    'empty_outcome': (400, 'empty_outcome', 'Record an action, a task result, or a note.'),
    'invalid_request': (400, 'invalid_request', 'Check the request and try again.'),
}


class JournalStore:
    """The one adapter the tests double. It refuses any non-journal RPC."""

    def rpc(self, name, body):
        if not name.startswith('journal_'):
            raise RuntimeError('journal actions may only call journal_* functions')
        return pilot.rpc(name, body)


def _store(store):
    return store if store is not None else JournalStore()


def _id(value, field):
    try:
        return str(uuid.UUID(str(value)))
    except (TypeError, ValueError):
        raise PilotError(400, 'invalid_request', 'A valid %s is required.' % field)


def _key(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        raise PilotError(400, 'invalid_request', 'A valid idempotency key is required.')
    return value.strip()


def _text(value, field, max_len, code='invalid_request'):
    if value is None:
        return None
    if not isinstance(value, str):
        raise PilotError(400, 'invalid_request', '%s must be text.' % field)
    value = value.strip()
    if len(value) > max_len:
        raise PilotError(400, code, '%s is too long.' % field)
    return value


def _result(payload):
    if not isinstance(payload, dict):
        raise PilotError(503, 'journal_unavailable', 'The journal is not available yet.')
    if payload.get('ok') is True:
        return payload
    code = payload.get('error') or 'invalid_request'
    status, err, msg = ERROR_STATUS.get(code, (400, 'invalid_request', 'Check the request and try again.'))
    raise PilotError(status, err, msg)


def handle_journal(action, uid, body, store=None):
    """Dispatch one journal action for the resolved account.

    ``uid`` is always the cookie-derived account. A body-supplied user id is
    never read here; the route refuses an expectedUserId mismatch before this
    function is called.
    """
    store = _store(store)
    if action in ('journal_practical_note', 'journal_context'):
        label = _text(body.get('taskLabel'), 'Task name', 120) or ''
        if action == 'journal_context':
            return _result(store.rpc('journal_context', {
                'p_user': uid, 'p_check': _id(body.get('checkId'), 'check id'), 'p_task_label': label}))
        if not label:
            raise PilotError(400, 'invalid_request', 'Name the task for this note.')
        note = _text(body.get('note'), 'Practical note', 280) or ''
        return _result(store.rpc('journal_practical_note', {
            'p_user': uid, 'p_journal': _id(body.get('journalId'), 'journal id'),
            'p_task_label': label, 'p_note': note, 'p_idempotency_key': _key(body.get('idempotencyKey'))}))
    if action == 'journal_open':
        check = _id(body.get('checkId'), 'check id')
        key = _key(body.get('idempotencyKey'))
        return _result(store.rpc('journal_open', {'p_user': uid, 'p_check': check, 'p_idempotency_key': key}))
    if action == 'journal_list':
        return _result(store.rpc('journal_list', {'p_user': uid}))
    if action == 'journal_get':
        journal = _id(body.get('journalId'), 'journal id')
        return _result(store.rpc('journal_get', {'p_user': uid, 'p_journal': journal}))
    if action == 'journal_intention':
        journal = _id(body.get('journalId'), 'journal id')
        value = body.get('value')
        if value not in ALLOWED_INTENTIONS:
            raise PilotError(400, 'invalid_intention', 'Choose one of the four intention labels.')
        key = _key(body.get('idempotencyKey'))
        return _result(store.rpc('journal_set_intention', {
            'p_user': uid, 'p_journal': journal, 'p_value': value, 'p_idempotency_key': key}))
    if action == 'journal_outcome':
        journal = _id(body.get('journalId'), 'journal id')
        action_value = body.get('action')
        task_value = body.get('taskResult')
        note = _text(body.get('note'), 'Note', 2000)
        if action_value is not None and action_value not in ALLOWED_ACTIONS:
            raise PilotError(400, 'invalid_action', 'Choose a valid action value.')
        if task_value is not None and task_value not in ALLOWED_TASK_RESULTS:
            raise PilotError(400, 'invalid_task_result', 'Choose a valid task result.')
        if action_value is None and task_value is None and not note:
            raise PilotError(400, 'empty_outcome', 'Record an action, a task result, or a note.')
        key = _key(body.get('idempotencyKey'))
        return _result(store.rpc('journal_record_outcome', {
            'p_user': uid, 'p_journal': journal, 'p_action': action_value,
            'p_task_result': task_value, 'p_note': note, 'p_idempotency_key': key,
            'p_correction': bool(body.get('correction'))}))
    if action == 'journal_purchase_report':
        journal = _id(body.get('journalId'), 'journal id')
        name = _text(body.get('toolName'), 'Tool name', 60, 'name_too_long')
        if not name:
            raise PilotError(400, 'invalid_request', 'Enter a tool name.')
        key = _key(body.get('idempotencyKey'))
        return _result(store.rpc('journal_purchase_report', {
            'p_user': uid, 'p_journal': journal, 'p_tool_name': name, 'p_idempotency_key': key}))
    if action == 'journal_purchase_confirm':
        journal = _id(body.get('journalId'), 'journal id')
        purchase = _id(body.get('purchaseId'), 'purchase id')
        name = _text(body.get('toolName'), 'Tool name', 60, 'name_too_long')
        if not name:
            raise PilotError(400, 'invalid_request', 'Enter a tool name.')
        revision = body.get('expectedRevision')
        if type(revision) is not int or revision < 0:
            raise PilotError(400, 'invalid_request', 'Send the current inventory revision.')
        key = _key(body.get('idempotencyKey'))
        return _result(store.rpc('journal_purchase_confirm', {
            'p_user': uid, 'p_journal': journal, 'p_purchase': purchase,
            'p_tool_name': name, 'p_expected_revision': revision, 'p_idempotency_key': key}))
    if action == 'journal_purchase_decline':
        journal = _id(body.get('journalId'), 'journal id')
        purchase = _id(body.get('purchaseId'), 'purchase id')
        key = _key(body.get('idempotencyKey'))
        return _result(store.rpc('journal_purchase_decline', {
            'p_user': uid, 'p_journal': journal, 'p_purchase': purchase, 'p_idempotency_key': key}))
    raise PilotError(405, 'method_not_allowed', 'That journal action is not supported.')
