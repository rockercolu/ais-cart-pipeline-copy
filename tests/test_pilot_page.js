'use strict';
// Run the pilot page script against a tiny DOM and API double, including logout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const elements = new Map();
function element(id) {
  if (!elements.has(id)) {
    const node = {
      value: '', hidden: false, disabled: false, files: [], src: '', dataset: {},
      _html: '', _text: '',
      classList: {add() {}, remove() {}, toggle() {}},
      addEventListener() {}, removeAttribute() {}, setAttribute() {},
      scrollIntoView() {}, focus() {}, reportValidity() { return true; },
      get innerHTML() { return this._html; },
      set innerHTML(value) { this._html = String(value); this._text = ''; },
      get textContent() { return this._text; },
      set textContent(value) { this._text = String(value); if (this._text === '') this._html = ''; },
    };
    elements.set(id, node);
  }
  return elements.get(id);
}

const savedCheck = {
  id: 'saved-check', question: 'Should I buy?',
  result: {verdict: {decision: 'WAIT'}}, created_at: '2026-12-01T00:00:00Z',
};
const responses = {
  status: {accountsConfigured: true, checkoutConfigured: false,
    offer: {name: 'Pilot pack', credits: 10, amount: 500, currency: 'usd'}},
  session: {user: {email: 'owner@example.test'}, credits: 15},
  inventory: {tools: ['Canva'], revision: 1},
  history: {checks: [savedCheck]},
  objects: {objects: [{object_key: 'private-object', title: 'Private object'}]},
  logout: {},
};
const calls = [];
const ctx = vm.createContext({
  document: {getElementById: element, querySelectorAll() { return []; }},
  fetch: async url => {
    const action = new URL(url, 'https://pilot.example.test').searchParams.get('action');
    calls.push(action);
    if (!(action in responses)) throw new Error(`Unexpected pilot API action: ${action}`);
    return {ok: true, json: async () => responses[action]};
  },
  URL, URLSearchParams, Intl, Date, JSON, console,
  location: {search: ''},
  localStorage: {getItem() { return null; }},
});

vm.runInContext(fs.readFileSync('pilot.js', 'utf8'), ctx);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

(async () => {
  await tick();
  await tick();
  assert.equal(vm.runInContext('account.user.email', ctx), 'owner@example.test');
  assert.equal(vm.runInContext('history.length', ctx), 1);
  assert.equal(vm.runInContext('privateObjects.length', ctx), 1);
  assert.match(element('history').innerHTML, /Should I buy/);
  assert.equal(element('tools').value, 'Canva');

  await element('logout').onclick();

  assert.equal(calls.at(-1), 'logout');
  assert.equal(vm.runInContext('account', ctx), null);
  assert.equal(vm.runInContext('history.length', ctx), 0);
  assert.equal(vm.runInContext('privateObjects.length', ctx), 0);
  assert.equal(element('history').innerHTML, '');
  assert.equal(element('tools').value, '');
  assert.equal(element('signinCard').hidden, false);
  assert.equal(element('accountCard').hidden, true);
  assert.equal(element('workbench').hidden, true);
  assert.equal(element('historyCard').hidden, true);
  assert.equal(element('message').textContent, 'Signed out.');
  console.log('PASS pilot sign-out clears saved history and private account state');
})().catch(error => { console.error(error); process.exitCode = 1; });
