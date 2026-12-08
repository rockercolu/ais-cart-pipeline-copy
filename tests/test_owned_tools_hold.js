'use strict';
// Regression test for the browser tool list on the main page (LuMATH finding 13, review of PR #8).
// A list that belongs to a pilot account must stay off the page, out of requests and read-only until the
// session check confirms that same account. Runs the real index.html script against a DOM double, with the
// session request held open, failed, or answered as different accounts.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const script = fs.readFileSync('index.html', 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const reply = (status, data) => ({ok: status >= 200 && status < 300, status, json: async () => data});

function openPage(saved, owner) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, dataset: {}, open: false,
      classList: {add() {}, remove() {}, toggle() {}}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
      querySelectorAll() { return []; }, focus() {}, scrollIntoView() {}, closest() { return null; },
      insertAdjacentHTML(_pos, text) { this.innerHTML += text; },
    });
    return elements.get(id);
  };
  const storage = new Map([['aiscart-owned-tools', JSON.stringify(saved)]]);
  if (owner !== undefined) storage.set('aiscart-owned-tools-owner', owner);
  const page = {element, storage, posted: [], session: null};
  const ctx = vm.createContext({
    document: {getElementById: element, querySelectorAll() { return []; }, querySelector: element},
    localStorage: {getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v))},
    sessionStorage: {getItem() { return null; }, setItem() {}},
    location: {search: ''}, URLSearchParams, AbortController,
    matchMedia: () => ({matches: false}), console, setInterval, clearInterval, setTimeout, clearTimeout,
    fetch: (url, options) => {
      if (url === '/api/health') return Promise.resolve(reply(200, {mode: 'mock'}));
      if (url === '/api/recommend' && !options) return Promise.resolve(reply(200, {tools: ['Canva']}));
      if (url === '/api/pilot?action=session') return new Promise((resolve, reject) => { page.session = {resolve, reject}; });
      if (url.startsWith('/api/pilot?action=inventory')) return Promise.resolve(reply(200, {tools: [], revision: 1}));
      if (url.startsWith('/api/pilot?action=history')) return Promise.resolve(reply(200, {checks: []}));
      if (options && options.body) page.posted.push(JSON.parse(options.body));
      return new Promise(() => {});   // analysis requests stay open; only the request body matters here
    },
  });
  vm.runInContext(script, ctx);
  page.run = code => vm.runInContext(code, ctx);
  page.shown = () => element('ownedList').innerHTML;
  return page;
}

const signedInAs = id => reply(200, {user: {id, email: 'tester@example.test'}, credits: 5, testOnly: true});

(async () => {
  // 1. Slow session check: A's saved list is held back while it is pending.
  let page = openPage(['Descript', 'Canva'], A);
  await tick();
  assert.equal(page.shown(), '', 'an account list must not render before the session check');
  assert.equal(page.run('owned.length'), 0, 'an account list must not be in memory for requests while held');
  assert.equal(page.element('ownedInput').disabled, true, 'the held list must be read-only');
  assert.equal(page.element('ownedHold').hidden, false);
  assert.match(page.element('ownedHold').textContent, /Checking which account/);
  page.element('ownedForm').onsubmit({preventDefault() {}});
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Descript', 'Canva'], 'a held list is never overwritten');

  // 2. A check started during the wait does not send A's tools.
  page.run('setMode("description")');
  page.element('descriptionText').value = 'Canva video subscription';
  page.element('descriptionText').oninput();
  page.element('goDescription').onclick();
  await tick();
  assert.deepEqual(page.posted.at(-1).ownedTools, [], 'a request made while held must not include the account list');

  // 3. The session then answers as a different account: the list is cleared and never shown.
  page.session.resolve(signedInAs(B));
  await tick(); await tick();
  assert.equal(page.shown(), '');
  assert.equal(page.run('owned.length'), 0);
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), []);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), '');
  assert.equal(page.element('ownedInput').disabled, false);
  assert.match(page.element('pilotSyncStatus').textContent, /another account/);

  // 4. The session confirms the same account: the list appears.
  page = openPage(['Descript', 'Canva'], A);
  await tick();
  assert.equal(page.shown(), '');
  page.session.resolve(signedInAs(A));
  await tick(); await tick();
  assert.match(page.shown(), /Descript/);
  assert.match(page.shown(), /Canva/);
  assert.equal(page.run('owned.length'), 2);
  assert.equal(page.element('ownedInput').disabled, false);
  assert.equal(page.element('ownedHold').hidden, true);

  // 5. The session check fails (network error, then a server error): the list stays hidden and is kept for A.
  for (const fail of [s => s.reject(new TypeError('Failed to fetch')), s => s.resolve(reply(503, {error: {message: 'Temporarily unavailable'}}))]) {
    page = openPage(['Descript'], A);
    await tick();
    fail(page.session);
    await tick(); await tick();
    assert.equal(page.shown(), '', 'a failed session check must not reveal the account list');
    assert.equal(page.run('owned.length'), 0);
    assert.equal(page.element('ownedInput').disabled, true);
    assert.match(page.element('ownedHold').textContent, /couldn't confirm your account/);
    assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Descript'], 'a failed check does not delete the account list');
  }

  // 6. Signed out (401): the account list is cleared for the next person.
  page = openPage(['Descript'], A);
  await tick();
  page.session.resolve(reply(401, {error: {message: 'Sign in to continue.'}}));
  await tick(); await tick();
  assert.equal(page.shown(), '');
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), []);
  assert.equal(page.element('ownedInput').disabled, false);

  // 7. A list typed while signed out has no owner, so it shows at once, even while the session check is pending.
  page = openPage(['Notion'], undefined);
  await tick();
  assert.match(page.shown(), /Notion/);
  assert.equal(page.element('ownedInput').disabled, false);
  assert.equal(page.element('ownedHold').hidden, true);

  console.log('PASS account tool list held until the session confirms the owner: slow, failed, other-account, same-account, signed-out and unowned cases');
})().catch(err => { console.error(err); process.exitCode = 1; });
