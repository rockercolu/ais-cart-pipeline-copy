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
const reply = (status, data) => ({ok: status >= 200 && status < 300, status, data, json: async () => data});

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
  // page.who is the account the fake server's cookie belongs to; inventory answers for that account.
  const page = {element, storage, posted: [], session: null, sessions: [], sessionCalls: 0, puts: [], storageHandler: null, who: '',
    inventory: () => reply(200, {tools: [], revision: 1, userId: page.who}),
    history: () => reply(200, {checks: [], userId: page.who})};
  const ctx = vm.createContext({
    document: {getElementById: element, querySelectorAll() { return []; }, querySelector: element},
    localStorage: {getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v))},
    sessionStorage: {getItem() { return null; }, setItem() {}},
    location: {search: ''}, URLSearchParams, AbortController,
    matchMedia: () => ({matches: false}), console, setInterval, clearInterval, setTimeout, clearTimeout,
    window: {addEventListener: (type, fn) => { if (type === 'storage') page.storageHandler = fn; }},
    crypto: {randomUUID: () => 'req-' + Math.random().toString(16).slice(2)}, requestAnimationFrame: fn => setTimeout(fn, 0),
    fetch: (url, options) => {
      if (url === '/api/health') return Promise.resolve(reply(200, {mode: 'mock'}));
      if (url === '/api/recommend' && !options) return Promise.resolve(reply(200, {tools: ['Canva']}));
      if (url === '/api/pilot?action=session') {
        page.sessionCalls++;
        return new Promise((resolve, reject) => {
          page.session = {resolve: r => { page.who = (r.data && r.data.user && r.data.user.id) || ''; resolve(r); }, reject};
          page.sessions.push(page.session);
        });
      }
      if (url.startsWith('/api/pilot?action=inventory')) {
        if (options && options.method === 'PUT') page.puts.push(JSON.parse(options.body));
        return Promise.resolve(page.inventory(options));
      }
      if (url.startsWith('/api/pilot?action=history')) return Promise.resolve(page.history(options));
      if (options && options.body) page.posted.push(JSON.parse(options.body));
      if (url === '/api/pilot?action=analyze') return new Promise(resolve => { page.finishAnalyze = resolve; });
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

  // 8. Shared storage changes in another tab while the check runs. The result is compared with the owner
  //    captured at page load, never with whatever storage says when the check finishes.
  const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const otherTab = (page, owner, tools) => { page.storage.set('aiscart-owned-tools', JSON.stringify(tools)); page.storage.set('aiscart-owned-tools-owner', owner); };

  // 8a. A's list held; another tab signs in as B and stores B's list; the session answers B.
  page = openPage(['Descript', 'Canva'], A);
  await tick();
  otherTab(page, B, ['Runway']);
  page.session.resolve(signedInAs(B));
  await tick(); await tick();
  assert.doesNotMatch(page.shown(), /Descript|Canva/, "A's captured list must never be shown to B");
  assert.equal(page.run('JSON.stringify(owned)'), JSON.stringify(['Runway']), "B sees B's own list from the other tab");
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Runway'], "B's stored list is left intact");
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), B);

  // 8b. A's list held; another tab overwrites storage with B's list; the session still answers A.
  page = openPage(['Descript', 'Canva'], A);
  await tick();
  otherTab(page, B, ['Runway']);
  page.session.resolve(signedInAs(A));
  await tick(); await tick();
  assert.equal(page.run('JSON.stringify(owned)'), JSON.stringify(['Descript', 'Canva']), 'A sees the list captured for A, not what storage holds now');
  assert.doesNotMatch(page.shown(), /Runway/);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), A, 'storage is brought back in step with what A sees');
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Descript', 'Canva']);

  // 8c. A's list held; another tab stores a third account's list; the session answers B. Nothing is shown,
  //     the page stays read-only, and the third account's stored list is untouched.
  page = openPage(['Descript'], A);
  await tick();
  otherTab(page, C, ['Midjourney']);
  page.session.resolve(signedInAs(B));
  await tick(); await tick();
  assert.equal(page.shown(), '');
  assert.equal(page.run('owned.length'), 0);
  assert.equal(page.element('ownedInput').disabled, true);
  assert.match(page.element('ownedHold').textContent, /changed in another tab/);
  page.element('ownedForm').onsubmit({preventDefault() {}});
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Midjourney']);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), C);

  // 8d. A's list held; another tab signs out and clears storage; the session answers B. A's list stays gone.
  page = openPage(['Descript'], A);
  await tick();
  otherTab(page, '', []);
  page.session.resolve(signedInAs(B));
  await tick(); await tick();
  assert.equal(page.shown(), '');
  assert.equal(page.run('owned.length'), 0);
  assert.equal(page.element('ownedInput').disabled, false);

  // 8e. A's list held; storage is unchanged; the session answers B. A's list is cleared, as before.
  page = openPage(['Descript'], A);
  await tick();
  page.session.resolve(signedInAs(B));
  await tick(); await tick();
  assert.equal(page.shown(), '');
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), []);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), '');

  // 9. After the page has settled, another tab changes the stored list.
  const settledAs = async (saved, owner, uid) => {
    const p = openPage(saved, owner); await tick();
    p.session.resolve(signedInAs(uid)); await tick(); await tick();
    return p;
  };
  // 9a. Another tab stores B's list while this page shows A's: the page goes read-only and never writes.
  page = await settledAs(['Descript'], A, A);
  assert.match(page.shown(), /Descript/);
  otherTab(page, B, ['Runway']);
  assert.equal(typeof page.storageHandler, 'function', 'the page must listen for tool-list changes in other tabs');
  page.storageHandler({key: 'aiscart-owned-tools-owner'});
  assert.equal(page.shown(), '');
  assert.equal(page.element('ownedInput').disabled, true);
  assert.match(page.element('ownedHold').textContent, /changed in another tab/);
  page.element('ownedInput').value = 'Notion'; page.element('ownedForm').onsubmit({preventDefault() {}});
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Runway'], "B's list is never overwritten from A's page");

  // 9b. The storage event is missed, and the person adds a tool: the write is refused, not mislabelled.
  page = await settledAs(['Descript'], A, A);
  otherTab(page, B, ['Runway']);
  page.element('ownedInput').value = 'Notion'; page.element('ownedForm').onsubmit({preventDefault() {}});
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Runway']);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), B);
  assert.equal(page.element('ownedInput').disabled, true);

  // 9c. The same account edits its list in another tab: this page follows it and stays editable.
  page = await settledAs(['Descript'], A, A);
  otherTab(page, A, ['Descript', 'Notion']);
  page.storageHandler({key: 'aiscart-owned-tools'});
  assert.match(page.shown(), /Notion/);
  assert.equal(page.element('ownedInput').disabled, false);

  // 9d. A list typed while signed out, then another tab loads an account's list: read-only, nothing overwritten.
  page = openPage(['Notion'], undefined); await tick();
  otherTab(page, A, ['Descript']);
  page.storageHandler({key: 'aiscart-owned-tools'});
  assert.equal(page.shown(), '');
  page.element('ownedInput').value = 'Figma'; page.element('ownedForm').onsubmit({preventDefault() {}});
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Descript']);

  // 10. "Load account tools" after another tab signed in as someone else: the answer is for B, so it is not
  //     stored as A's list, and the page re-checks the account instead.
  page = await settledAs(['Descript'], A, A);
  page.inventory = () => reply(200, {tools: ['Runway'], revision: 4, userId: B});
  const calls = page.sessionCalls;
  page.element('pilotLoadTools').onclick();
  await tick(); await tick();
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), A, "B's tools are never stored under A's name");
  assert.deepEqual(JSON.parse(page.storage.get('aiscart-owned-tools')), ['Descript']);
  assert.doesNotMatch(page.shown(), /Runway/);
  assert.equal(page.sessionCalls, calls + 1, 'the page re-checks which account is signed in');
  assert.match(page.element('pilotSyncStatus').textContent, /different account/);

  // 10b. "Load account tools" for the same account adopts the list for that account.
  page = await settledAs(['Descript'], A, A);
  page.inventory = () => reply(200, {tools: ['Canva', 'Runway'], revision: 4, userId: A});
  page.element('pilotLoadTools').onclick();
  await tick(); await tick();
  assert.match(page.shown(), /Runway/);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), A);

  // 11. "Save browser tools to account" says which account it is saving for, so the server can refuse a switch.
  page = await settledAs(['Descript'], A, A);
  page.inventory = () => reply(409, {error: {code: 'account_changed', message: 'You are signed in as a different account in another tab. Refresh this page before continuing.'}});
  page.element('pilotSyncTools').onclick();
  await tick(); await tick();
  assert.equal(page.puts.at(-1).expectedUserId, A);
  assert.match(page.element('pilotSyncStatus').textContent, /different account/);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), A);

  // 12. The account changes while a save is pending: A's answer must not be applied under B.
  page = await settledAs(['Descript'], A, A);
  let finishPut;
  page.inventory = options => (options && options.method === 'PUT') ? new Promise(r => { finishPut = r; }) : reply(200, {tools: ['Runway'], revision: 7, userId: page.who});
  page.element('pilotSyncTools').onclick();
  await tick();
  assert.equal(page.puts.at(-1).expectedUserId, A);
  page.element('pilotRefresh').onclick();          // meanwhile the page finds B signed in (switched in another tab)
  await tick();
  page.session.resolve(signedInAs(B));
  await tick(); await tick(); await tick();
  assert.equal(page.run('pilotUserId'), B);
  finishPut(reply(200, {tools: ['Descript'], revision: 2, userId: A}));
  await tick(); await tick();
  assert.notEqual(page.storage.get('aiscart-owned-tools-owner'), B, "A's saved tools are never stored under B");
  assert.doesNotMatch(page.storage.get('aiscart-owned-tools'), /Descript/);
  assert.doesNotMatch(page.shown(), /Descript/);
  assert.equal(page.run('pilotInventoryRevision'), 7, "B's revision is not replaced by A's");
  assert.match(page.element('pilotSyncStatus').textContent, /changed while saving/);

  // 12b. No account change while the save is pending: the answer is applied as before.
  page = await settledAs(['Descript'], A, A);
  page.inventory = options => (options && options.method === 'PUT') ? new Promise(r => { finishPut = r; }) : reply(200, {tools: [], revision: 1, userId: page.who});
  page.element('pilotSyncTools').onclick();
  await tick();
  finishPut(reply(200, {tools: ['Descript', 'Notion'], revision: 2, userId: A}));
  await tick(); await tick();
  assert.match(page.shown(), /Notion/);
  assert.equal(page.storage.get('aiscart-owned-tools-owner'), A);
  assert.match(page.element('pilotSyncStatus').textContent, /Saved 2 tools/);

  // 13. The account changes while "Load account tools" is pending: A's tools are not applied under B.
  page = await settledAs(['Descript'], A, A);
  let finishLoad, loads = 0;
  page.inventory = () => (++loads === 1) ? new Promise(r => { finishLoad = r; }) : reply(200, {tools: ['Runway'], revision: 7, userId: page.who});
  page.element('pilotLoadTools').onclick();
  await tick();
  page.element('pilotRefresh').onclick();
  await tick();
  page.session.resolve(signedInAs(B));
  await tick(); await tick(); await tick();
  finishLoad(reply(200, {tools: ['Canva', 'Descript'], revision: 3, userId: A}));
  await tick(); await tick();
  assert.doesNotMatch(page.shown(), /Canva/);
  assert.notEqual(page.storage.get('aiscart-owned-tools-owner'), B);
  assert.doesNotMatch(page.storage.get('aiscart-owned-tools'), /Canva/);

  // 14. Two refreshes overlap and the older one finishes last: the page keeps the newer account.
  page = await settledAs([], A, A);
  page.element('pilotRefresh').onclick(); await tick();
  const older = page.session;
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(signedInAs(B));
  await tick(); await tick(); await tick();
  older.resolve(signedInAs(A));
  await tick(); await tick(); await tick();
  assert.equal(page.run('pilotUserId'), B, 'an older, slower refresh must not switch the page back');
  assert.match(page.element('pilotEmail').textContent, /tester@example.test/);

  // 15. The cookie changes between the session check and the inventory request: the page checks again.
  page = await settledAs([], A, A);
  page.inventory = () => reply(200, {tools: [], revision: 1, userId: B});
  const before15 = page.sessionCalls;
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(signedInAs(A));
  await tick(); await tick(); await tick();
  assert.equal(page.sessionCalls, before15 + 2, 'a mismatch between session and inventory triggers one more check');
  page.session.resolve(signedInAs(A));
  await tick(); await tick(); await tick();
  assert.match(page.element('pilotAccountStatus').textContent, /changed in another tab/);

  // 16. Saved checks stay with the account shown: a history answer for another account is never rendered.
  page = await settledAs([], A, A);
  const bCheck = {id: 'b1', question: 'B private question', created_at: '2026-12-08T10:00:00Z', result: {verdict: {decision: 'WAIT', headline: 'B private headline'}}};
  const aCheck = {id: 'a1', question: 'A own question', created_at: '2026-12-08T09:00:00Z', result: {verdict: {decision: 'BUY', headline: 'A own headline'}}};
  let historyCalls = 0;
  page.history = () => (++historyCalls === 1) ? reply(200, {checks: [bCheck], userId: B}) : reply(200, {checks: [aCheck], userId: page.who});
  const before16 = page.sessionCalls;
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(signedInAs(A));
  await tick(); await tick(); await tick();
  assert.doesNotMatch(page.element('pilotHistory').innerHTML, /B private/, "B's saved checks are never shown under A");
  assert.equal(page.sessionCalls, before16 + 2, 'a history answer for another account triggers one more check');
  page.session.resolve(signedInAs(A));
  await tick(); await tick(); await tick();
  assert.match(page.element('pilotHistory').innerHTML, /A own question/);
  assert.doesNotMatch(page.element('pilotHistory').innerHTML, /B private/);

  // 16b. If history keeps answering for another account, the page says so and still shows none of it.
  page = await settledAs([], A, A);
  page.history = () => reply(200, {checks: [bCheck], userId: B});
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(signedInAs(A)); await tick(); await tick(); await tick();
  page.session.resolve(signedInAs(A)); await tick(); await tick(); await tick();
  assert.doesNotMatch(page.element('pilotHistory').innerHTML, /B private/);
  assert.match(page.element('pilotAccountStatus').textContent, /changed in another tab/);

  console.log('PASS saved checks stay with the account shown (16, 16b)');

  // 17. A kept paid-check request ID belongs to the account it was made for.
  page = await settledAs([], A, A);
  const firstId = page.run(`paidRequestIdFor('${A}')`);
  assert.equal(page.run(`paidRequestIdFor('${A}')`), firstId, 'a retry for the same account reuses its request ID');
  const otherId = page.run(`paidRequestIdFor('${B}')`);
  assert.notEqual(otherId, firstId, 'a different account never reuses the first account’s request ID');
  page.run('resetPaidRequest()');
  assert.notEqual(page.run(`paidRequestIdFor('${B}')`), otherId, 'a finished check starts fresh');
  console.log('PASS paid-check request IDs are tied to their account (17)');

  // 18. A paid check finishes after the account changed: its result is not shown under the other account.
  const paidRun = async switchMidway => {
    const p = await settledAs([], A, A);
    p.run('state.image = "data:image/png;base64,AAAA"');
    p.element('question').value = 'Should I complete this purchase?';
    p.element('go').onclick();
    await tick();
    assert.equal(p.posted.at(-1).expectedUserId, A);
    if (switchMidway) {
      p.element('pilotRefresh').onclick(); await tick();
      p.session.resolve(signedInAs(B)); await tick(); await tick(); await tick();
    }
    p.finishAnalyze(reply(200, {verdict: {decision: 'WAIT', headline: 'A private headline', reasons: [], check_before_buying: []}, facts: {}, checks: [], verdict_checks: []}));
    await tick(); await tick();
    return p;
  };
  page = await paidRun(true);
  assert.doesNotMatch(page.element('result').innerHTML, /A private headline/, "A's paid result is not shown under B");
  assert.match(page.element('result').innerHTML, /account changed while this check was running/);
  page = await paidRun(false);
  assert.doesNotMatch(page.element('result').innerHTML, /account changed while/, 'without a switch the result is shown normally');
  console.log('PASS paid results stay with the account that started the check (18)');

  // 19. Saved checks already on screen never appear under a different account's name.
  const withChecksVisible = async () => {
    const p = await settledAs([], A, A);
    p.history = () => reply(200, {checks: [aCheck], userId: p.who});
    p.element('pilotRefresh').onclick(); await tick();
    p.session.resolve(signedInAs(A)); await tick(); await tick(); await tick();
    assert.match(p.element('pilotHistory').innerHTML, /A own question/, 'precondition: A\'s saved checks are visible');
    return p;
  };
  const bSession = reply(200, {user: {id: B, email: 'b@example.test'}, credits: 3, testOnly: true});
  // 19a. The account changes and the new history is still pending: A's checks are cleared at once.
  page = await withChecksVisible();
  let finishHistory;
  page.history = () => new Promise(r => { finishHistory = r; });
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(bSession); await tick(); await tick();
  assert.doesNotMatch(page.element('pilotHistory').innerHTML, /A own question/, "A's checks never sit under B's header while B's history is pending");
  assert.doesNotMatch(page.element('pilotEmail').textContent, /b@example.test/, "B's name is not shown until B's history is verified");
  // ...and the history that arrives belongs to A, twice: nothing of A's ever appears, and the page says why.
  finishHistory(reply(200, {checks: [aCheck], userId: A})); await tick(); await tick(); await tick();
  page.session.resolve(bSession); await tick(); await tick();
  finishHistory(reply(200, {checks: [aCheck], userId: A})); await tick(); await tick(); await tick();
  assert.doesNotMatch(page.element('pilotHistory').innerHTML, /A own question/);
  assert.equal(page.element('pilotEmail').textContent, '');
  assert.match(page.element('pilotAccountStatus').textContent, /changed in another tab/);
  // 19b. Then B's own history verifies: B's name, credits and checks appear together.
  page.history = () => reply(200, {checks: [{...aCheck, id: 'b2', question: 'B own question'}], userId: page.who});
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(bSession); await tick(); await tick(); await tick();
  assert.match(page.element('pilotHistory').innerHTML, /B own question/);
  assert.equal(page.element('pilotEmail').textContent, 'b@example.test');
  assert.equal(String(page.element('pilotCredits').textContent), '3');
  // 19c. A refresh for the same account keeps its checks visible while pending (no flicker).
  page = await withChecksVisible();
  page.history = () => new Promise(r => { finishHistory = r; });
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(signedInAs(A)); await tick(); await tick();
  assert.match(page.element('pilotHistory').innerHTML, /A own question/);
  // 19d. Signing out clears A's checks from the page, so they cannot reappear for the next account.
  page = await withChecksVisible();
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(reply(401, {error: {message: 'Sign in to continue.'}})); await tick(); await tick();
  assert.equal(page.element('pilotHistory').innerHTML, '');
  assert.equal(page.element('pilotEmail').textContent, '');
  // 19e. While no account is verified on screen, a paid check is not started (the credit count shown is blank).
  page = await withChecksVisible();
  page.history = () => reply(200, {checks: [aCheck], userId: A});
  page.element('pilotRefresh').onclick(); await tick();
  page.session.resolve(bSession); await tick(); await tick(); await tick();
  page.session.resolve(bSession); await tick(); await tick(); await tick();
  assert.match(page.element('pilotAccountStatus').textContent, /changed in another tab/);
  page.run('state.image = "data:image/png;base64,AAAA"');
  page.element('question').value = 'Should I complete this purchase?';
  const postedBefore = page.posted.length;
  page.element('go').onclick(); await tick();
  assert.equal(page.posted.length, postedBefore, 'no paid check starts while no account is verified on screen');
  assert.match(page.element('result').textContent, /still being checked/);
  console.log('PASS saved checks never appear under another account, even when the new history cannot be verified (19)');

  // 20. A save refused because a different account signed in elsewhere clears this account's details at once,
  //     then shows the account signed in now. A sign-out elsewhere clears them and shows the signed-out state.
  page = await withChecksVisible();
  page.inventory = options => (options && options.method === 'PUT')
    ? reply(409, {error: {code: 'account_changed', message: 'You are signed in as a different account in another tab.'}})
    : reply(200, {tools: [], revision: 1, userId: page.who});
  const sessionsBefore = page.sessionCalls;
  page.element('pilotSyncTools').onclick(); await tick(); await tick();
  assert.doesNotMatch(page.element('pilotHistory').innerHTML, /A own question/, "A's saved checks are cleared right after the refusal");
  assert.equal(page.element('pilotEmail').textContent, '');
  assert.match(page.element('pilotAccountStatus').textContent, /Nothing was changed/);
  assert.equal(page.sessionCalls, sessionsBefore + 1, 'a refresh asks who is signed in now');
  page.history = () => reply(200, {checks: [], userId: page.who});
  page.session.resolve(bSession); await tick(); await tick(); await tick();
  assert.equal(page.element('pilotEmail').textContent, 'b@example.test');
  page = await withChecksVisible();
  page.inventory = options => (options && options.method === 'PUT') ? reply(401, {error: {code: 'provider_rejected', message: 'The request could not be verified.'}}) : reply(200, {tools: [], revision: 1, userId: page.who});
  const before20 = page.sessionCalls;
  page.element('pilotSyncTools').onclick(); await tick(); await tick();
  assert.match(page.element('pilotHistory').innerHTML, /A own question/, 'a provider refusing one request is not a sign-out');
  assert.equal(page.sessionCalls, before20);
  page.inventory = options => (options && options.method === 'PUT') ? reply(401, {error: {code: 'session_expired', message: 'Your session ended.'}}) : reply(200, {tools: [], revision: 1, userId: page.who});
  page.element('pilotSyncTools').onclick(); await tick(); await tick();
  assert.doesNotMatch(page.element('pilotHistory').innerHTML, /A own question/);
  page.session.resolve(reply(401, {error: {message: 'Sign in to continue.'}})); await tick(); await tick();
  assert.equal(page.element('pilotGuest').hidden, false, 'shown as signed out');
  assert.equal(page.element('pilotEmail').textContent, '');
  console.log('PASS a refused save clears the stale account view and shows who is signed in now (20)');
  console.log('PASS account tool list held until the session confirms the owner: slow, failed, other-account, same-account, signed-out, unowned, storage-changed-mid-check, other-tab-after-settle, stale load, save-for-account, account-changed-while-saving, account-changed-while-loading and overlapping-refresh cases');
})().catch(err => { console.error(err); process.exitCode = 1; });
