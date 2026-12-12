'use strict';
// Regression test for pilot.html (pilot.js): sending people to the configured pilot address before they can type,
// and the password reset flow. Runs the real pilot.js against a DOM double with every request held open.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const script = fs.readFileSync('pilot.js', 'utf8');
const PILOT = 'https://pilot.example.test', PREVIEW = 'https://preview-abc.example.test';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const tick = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const reply = (status, data) => ({ok: status >= 200 && status < 300, status, json: async () => data});
const status = (extra = {}) => reply(200, {accountsConfigured: true, checkoutConfigured: true, testOnly: true, pilotOrigin: PILOT,
  offer: {name: 'Pack', credits: 10, amount: 500, currency: 'usd'}, ...extra});

function openPage({origin = PILOT, search = '', hash = ''} = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', innerHTML: '', textContent: '', hidden: false, disabled: true, dataset: {}, files: [], children: [],
      classList: {add() {}, remove() {}, toggle() {}}, setAttribute() {}, addEventListener() {},
      querySelectorAll() { return []; }, reportValidity() { return true; }, focus() { page.focused = id; },
      checkValidity() { return /^[^@\s]+@[^@\s]+$/.test(this.value); },
      append(child) { this.children.push(child); this.textContent += child.textContent; },
    });
    return elements.get(id);
  };
  const page = {element, requests: [], replacedWith: null, historyCalls: []};
  for (const id of ['resetCard', 'accountCard', 'workbench', 'historyCard', 'message']) element(id).hidden = true;   // as in pilot.html
  const location = {origin, search, hash, pathname: '/pilot.html', assign() {}, replace(url) { page.replacedWith = url; }};
  const ctx = vm.createContext({
    document: {getElementById: element, querySelectorAll() { return []; }, createElement: () => ({href: '', textContent: ''})},
    window: {history: {replaceState(state, title, url) { page.historyCalls.push(url); location.hash = ''; }}},
    localStorage: {getItem() { return null; }, setItem() {}},
    location, URLSearchParams, Intl, console, setTimeout, clearTimeout,
    crypto: {randomUUID: () => 'req-' + Math.random()}, confirm: () => true,
    fetch: (url, options) => {
      const action = new URL(url, 'http://x').searchParams.get('action');
      // Credit history is optional detail; unless a test holds it, it answers "unavailable" at once.
      if (action === 'journal_list') return Promise.resolve(reply(200, {journals: []}));
      if (action === 'credits' && !page.holdCredits) return Promise.resolve({ok: false, status: 503, json: async () => ({error: {code: 'pilot_unavailable', message: 'x'}})});
      return new Promise(resolve => page.requests.push({
        action, method: (options && options.method) || 'GET',
        body: options && options.body ? JSON.parse(options.body) : null, resolve,
      }));
    },
  });
  vm.runInContext(script, ctx);
  page.run = code => vm.runInContext(code, ctx);
  page.pending = action => page.requests.filter(r => r.action === action);
  page.next = async action => {
    await tick();
    const i = page.requests.findIndex(r => r.action === action);
    assert.ok(i >= 0, 'expected a pending ' + action + ' request');
    return page.requests.splice(i, 1)[0];
  };
  return page;
}
const signInFields = ['email', 'password', 'login', 'signup', 'forgot'];

(async () => {
  // 1. A preview build sends people to the pilot address before they can type, and asks nothing of the account service.
  let page = openPage({origin: PREVIEW, search: '?checkout=cancel'});
  for (const id of signInFields) assert.equal(page.element(id).disabled, true, id + ' starts disabled');
  (await page.next('status')).resolve(status()); await tick();
  assert.equal(page.replacedWith, PILOT + '/pilot.html?checkout=cancel', 'moved to the same page on the pilot address');
  for (const id of signInFields) assert.equal(page.element(id).disabled, true, id + ' stays disabled on the wrong address');
  assert.equal(page.pending('session').length, 0, 'no account request from the wrong address');

  // 2. With ?preview the page stays, explains where sign-in works, and keeps the form disabled.
  page = openPage({origin: PREVIEW, search: '?preview'});
  (await page.next('status')).resolve(status()); await tick();
  assert.equal(page.replacedWith, null);
  assert.match(page.element('notice').textContent, /only work at the pilot’s address/);
  assert.match(page.element('notice').textContent, /https:\/\/pilot\.example\.test\/pilot\.html/);
  for (const id of signInFields) assert.equal(page.element(id).disabled, true, id + ' disabled in preview');
  assert.equal(page.pending('session').length, 0);

  // 3. On the pilot address the form is enabled and nothing moves.
  page = openPage();
  (await page.next('status')).resolve(status()); await tick();
  assert.equal(page.replacedWith, null);
  for (const id of signInFields) assert.equal(page.element(id).disabled, false, id + ' enabled on the pilot address');
  assert.equal(page.element('resetCard').hidden, true);
  (await page.next('session')).resolve(reply(401, {error: {message: 'Sign in to use your account.'}})); await tick();

  // 4. Forgot password: needs an email first, then asks for a reset link.
  page.element('forgot').onclick(); await tick();
  assert.equal(page.pending('reset').length, 0, 'no reset request without an email');
  assert.match(page.element('message').textContent, /Enter the email you signed up with/);
  assert.equal(page.focused, 'email');
  page.element('email').value = 'owner@example.test';
  page.element('forgot').onclick();
  const reset = await page.next('reset');
  assert.equal(reset.method, 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(reset.body)), {email: 'owner@example.test'});
  reset.resolve(reply(200, {sent: true, message: 'If that email has a pilot account, a reset link is on its way.'})); await tick();
  assert.match(page.element('message').textContent, /reset link is on its way/);

  // 5. Opening a reset link: the token leaves the address bar at once, the page asks for a new password, and only
  //    then signs in and loads the account.
  page = openPage({hash: '#access_token=rec-token&refresh_token=rec-refresh&type=recovery&expires_in=3600'});
  assert.deepEqual(page.historyCalls, ['/pilot.html'], 'recovery token removed from the address bar before anything loads');
  (await page.next('status')).resolve(status()); await tick();
  assert.equal(page.element('resetCard').hidden, false);
  assert.equal(page.element('signinCard').hidden, true);
  assert.equal(page.element('newPassword').disabled, false);
  assert.equal(page.pending('session').length, 0, 'no account load until the new password is saved');
  page.element('newPassword').value = 'a-brand-new-password';
  page.element('resetForm').onsubmit({preventDefault() {}});
  const saved = await page.next('new_password');
  assert.deepEqual(JSON.parse(JSON.stringify(saved.body)), {accessToken: 'rec-token', refreshToken: 'rec-refresh', password: 'a-brand-new-password'});
  saved.resolve(reply(200, {passwordUpdated: true})); await tick();
  assert.match(page.element('message').textContent, /new password is saved/);
  assert.equal(page.element('newPassword').value, '');
  (await page.next('session')).resolve(reply(200, {user: {id: A, email: 'owner@example.test'}, credits: 3}));
  (await page.next('inventory')).resolve(reply(200, {tools: [], revision: 1, userId: A}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: A})); await tick();
  assert.equal(page.element('resetCard').hidden, true);
  assert.equal(page.element('accountCard').hidden, false, 'signed in after the reset');

  // 6. An expired link sent back by the server returns the person to the sign-in form to request a new one.
  page = openPage({hash: '#access_token=old&type=recovery'});
  (await page.next('status')).resolve(status()); await tick();
  page.element('newPassword').value = 'a-brand-new-password';
  page.element('resetForm').onsubmit({preventDefault() {}});
  (await page.next('new_password')).resolve(reply(400, {error: {code: 'reset_link_invalid', message: 'That reset link has expired or was already used. Request a new one.'}})); await tick();
  assert.equal(page.element('resetCard').hidden, true);
  assert.equal(page.element('signinCard').hidden, false);
  assert.match(page.element('message').textContent, /Request a new one/);

  // 7. A link the account provider already rejected (error in the address) explains what to do.
  page = openPage({hash: '#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid'});
  assert.deepEqual(page.historyCalls, ['/pilot.html']);
  (await page.next('status')).resolve(status()); await tick();
  assert.match(page.element('message').textContent, /expired or was already used/);
  assert.equal(page.element('resetCard').hidden, true);

  console.log('PASS pilot.html sends people to the pilot address before they type, and handles password reset links');
})().catch(err => { console.error(err); process.exitCode = 1; });
