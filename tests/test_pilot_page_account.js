'use strict';
// Regression test for pilot.html (pilot.js): answers that arrive after the signed-in account changed.
// Runs the real pilot.js against a DOM double with the session, inventory and save requests held open.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const script = fs.readFileSync('pilot.js', 'utf8');
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const tick = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const reply = (status, data) => ({ok: status >= 200 && status < 300, status, json: async () => data});
const session = id => reply(200, {user: {id, email: id === A ? 'a@example.test' : 'b@example.test'}, credits: 5, testOnly: true});

function openPage() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, dataset: {}, files: [],
      classList: {add() {}, remove() {}, toggle() {}}, setAttribute() {}, addEventListener() {},
      querySelectorAll() { return []; }, reportValidity() { return true; }, focus() {},
    });
    return elements.get(id);
  };
  // Every request is queued; the test answers each one when it chooses.
  const page = {element, requests: []};
  const ctx = vm.createContext({
    document: {getElementById: element, querySelectorAll() { return []; }},
    localStorage: {getItem() { return null; }, setItem() {}},
    location: {search: '', assign() {}}, URLSearchParams, Intl, console, setTimeout, clearTimeout,
    crypto: {randomUUID: () => 'req-' + Math.random()}, confirm: () => true,
    FileReader: function () { this.readAsDataURL = () => { this.result = 'data:image/png;base64,AAAA'; this.onload(); }; },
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
  page.next = async action => {   // the oldest unanswered request for this action
    await tick();
    const i = page.requests.findIndex(r => r.action === action);
    assert.ok(i >= 0, 'expected a pending ' + action + ' request');
    return page.requests.splice(i, 1)[0];
  };
  return page;
}

async function signedIn(uid, tools) {
  const page = openPage();
  (await page.next('status')).resolve(reply(200, {accountsConfigured: true, checkoutConfigured: true, testOnly: true,
    offer: {name: 'Pack', credits: 10, amount: 500, currency: 'usd'}}));
  (await page.next('session')).resolve(session(uid));
  (await page.next('inventory')).resolve(reply(200, {tools, revision: 1, userId: uid}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: uid}));
  await tick();
  assert.equal(page.run('account && account.user.id'), uid);
  return page;
}

(async () => {
  // 1. The account changes while a save is pending: A's answer is not applied under B.
  let page = await signedIn(A, ['Descript']);
  page.element('tools').value = 'Descript\nNotion';
  page.element('saveTools').onclick();
  const save = await page.next('inventory');
  assert.equal(save.method, 'PUT');
  assert.equal(save.body.expectedUserId, A);
  page.element('refresh').onclick();   // meanwhile a refresh finds B signed in (switched in another tab)
  (await page.next('session')).resolve(session(B));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Runway'], revision: 9, userId: B}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: B}));
  await tick();
  assert.equal(page.run('account.user.id'), B);
  save.resolve(reply(200, {tools: ['Descript', 'Notion'], revision: 2, userId: A}));
  await tick();
  assert.equal(page.run('JSON.stringify(inventory)'), JSON.stringify(['Runway']), "A's saved tools are not applied under B");
  assert.equal(page.run('revision'), 9, "B's revision is not replaced by A's");
  assert.match(page.element('message').textContent, /changed while saving/);

  // 2. No change while the save is pending: the answer is applied.
  page = await signedIn(A, ['Descript']);
  page.element('tools').value = 'Descript\nNotion';
  page.element('saveTools').onclick();
  (await page.next('inventory')).resolve(reply(200, {tools: ['Descript', 'Notion'], revision: 2, userId: A}));
  await tick();
  assert.equal(page.run('JSON.stringify(inventory)'), JSON.stringify(['Descript', 'Notion']));
  assert.equal(page.run('revision'), 2);
  assert.match(page.element('message').textContent, /saved to your account/);

  // 3. Two refreshes overlap and the older one finishes last: the page keeps the newer account.
  page = await signedIn(A, ['Descript']);
  page.element('refresh').onclick();
  const olderSession = await page.next('session');
  page.element('refresh').onclick();
  (await page.next('session')).resolve(session(B));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Runway'], revision: 9, userId: B}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: B}));
  await tick();
  olderSession.resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Descript'], revision: 1, userId: A}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: A}));
  await tick();
  assert.equal(page.run('account.user.id'), B, 'an older, slower refresh must not switch the page back');
  assert.equal(page.element('tools').value, 'Runway');

  // 4. The cookie changes between the session request and the inventory request: the page checks again.
  page = await signedIn(A, ['Descript']);
  page.element('refresh').onclick();
  (await page.next('session')).resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Runway'], revision: 9, userId: B}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: B}));
  (await page.next('session')).resolve(session(B));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Runway'], revision: 9, userId: B}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: B}));
  await tick();
  assert.equal(page.run('account.user.id'), B);
  assert.equal(page.element('tools').value, 'Runway', "B's tools are never shown under A's account");

  // 5. Saved checks stay with the account shown: a history answer for another account is never rendered.
  page = await signedIn(A, ['Descript']);
  page.element('refresh').onclick();
  (await page.next('session')).resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Descript'], revision: 1, userId: A}));
  (await page.next('history')).resolve(reply(200, {checks: [{id: 'b1', question: 'B private question', result: {}}], userId: B}));
  (await page.next('session')).resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Descript'], revision: 1, userId: A}));
  (await page.next('history')).resolve(reply(200, {checks: [{id: 'a1', question: 'A own question', result: {}}], userId: A}));
  await tick();
  assert.equal(page.run('JSON.stringify(history.map(c => c.question))'), JSON.stringify(['A own question']), "B's saved checks are never kept under A");

  // 6. Kept request IDs (paid check and checkout) belong to the account they were made for.
  page = await signedIn(A, ['Descript']);
  for (const helper of ['checkRequestIdFor', 'checkoutRequestIdFor']) {
    const first = page.run(`${helper}('${A}')`);
    assert.equal(page.run(`${helper}('${A}')`), first, helper + ': a retry for the same account reuses its ID');
    assert.notEqual(page.run(`${helper}('${B}')`), first, helper + ': another account never reuses it');
  }

  // 7. A paid check finishes after the account changed: its result is not shown on the other account's page.
  const paidCheck = async switchMidway => {
    const p = await signedIn(A, ['Descript']);
    p.element('screenshot').files = [{size: 1000, type: 'image/png'}];
    p.element('question').value = 'Should I complete this purchase?';
    p.run('submitCheck(false)');
    const analyze = await p.next('analyze');
    assert.equal(analyze.body.expectedUserId, A);
    if (switchMidway) {
      p.element('refresh').onclick();
      (await p.next('session')).resolve(session(B));
      (await p.next('inventory')).resolve(reply(200, {tools: ['Runway'], revision: 9, userId: B}));
      (await p.next('history')).resolve(reply(200, {checks: [], userId: B}));
      await tick();
    }
    analyze.resolve(reply(200, {verdict: {decision: 'WAIT', headline: 'A private headline', reasons: [], check_before_buying: []}, facts: {}, checks: []}));
    await tick();
    for (const action of ['session', 'inventory', 'history']) {   // the refresh that follows a check
      const i = p.requests.findIndex(r => r.action === action);
      if (i >= 0) p.requests.splice(i, 1)[0].resolve(action === 'session' ? session(switchMidway ? B : A)
        : reply(200, action === 'inventory' ? {tools: [], revision: 1, userId: switchMidway ? B : A} : {checks: [], userId: switchMidway ? B : A}));
    }
    await tick();
    return p;
  };
  page = await paidCheck(true);
  assert.doesNotMatch(page.element('answer').innerHTML + page.element('answer').textContent, /A private headline/, "A's result is not shown on B's page");
  assert.match(page.element('message').textContent, /changed while this check was running/);
  page = await paidCheck(false);
  assert.match(page.element('answer').innerHTML + page.element('answer').textContent, /A private headline|WAIT/, 'without a switch the result is shown');

  // 8. Saved checks already on screen never appear under another account, even when the new history can't be verified.
  page = openPage();
  (await page.next('status')).resolve(reply(200, {accountsConfigured: true, checkoutConfigured: true, testOnly: true,
    offer: {name: 'Pack', credits: 10, amount: 500, currency: 'usd'}}));
  (await page.next('session')).resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Descript'], revision: 1, userId: A}));
  const aCheck = {id: 'a1', question: 'A own question', created_at: '2026-12-01T10:00:00Z', result: {verdict: {decision: 'WAIT'}}};
  (await page.next('history')).resolve(reply(200, {checks: [aCheck], userId: A}));
  await tick();
  assert.match(page.element('history').innerHTML, /A own question/, "precondition: A's saved checks are visible");
  page.element('refresh').onclick();
  for (let i = 0; i < 2; i++) {   // B's session, but the history keeps coming back for A
    (await page.next('session')).resolve(session(B));
    (await page.next('inventory')).resolve(reply(200, {tools: ['Descript'], revision: 1, userId: A}));
    (await page.next('history')).resolve(reply(200, {checks: [aCheck], userId: A}));
    assert.notEqual(page.element('who').textContent, 'b@example.test', "B's name never sits over A's checks");
  }
  await tick();
  assert.doesNotMatch(page.element('history').innerHTML, /A own question/, "A's checks are cleared once the account can't be verified");
  assert.notEqual(page.element('who').textContent, 'b@example.test');
  assert.equal(page.element('tools').value, '');
  assert.equal(page.element('historyCard').hidden, true);
  console.log('PASS saved checks never appear under another account on pilot.html, even when the new history cannot be verified (8)');

  // 9. Credit history: every change is listed in plain words, newest first, and only for the account shown.
  page = openPage(); page.holdCredits = true;
  (await page.next('status')).resolve(reply(200, {accountsConfigured: true, checkoutConfigured: true, testOnly: true,
    offer: {name: 'Pack', credits: 10, amount: 500, currency: 'usd'}}));
  (await page.next('session')).resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: [], revision: 1, userId: A}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: A}));
  (await page.next('credits')).resolve(reply(200, {userId: A, events: [
    {kind: 'refund', delta: -8, balance_after: 0, written_off: 12, note: 'Refund for a pack of 20 checks; 12 already used, written off', created_at: '2026-12-10T10:00:00Z'},
    {kind: 'check_used', delta: -1, balance_after: 8, question: 'Is <b>this</b> worth it?', created_at: '2026-12-10T09:00:00Z'},
    {kind: 'check_returned', delta: 1, balance_after: 9, note: 'The check did not finish, so its credit was returned', created_at: '2026-12-10T08:30:00Z'},
    {kind: 'purchase', delta: 10, balance_after: 10, note: 'Bought a pack of 10 checks', created_at: '2026-12-10T08:00:00Z'}]}));
  await tick();
  const ledger = page.element('creditHistory').innerHTML;
  assert.match(ledger, /Refund for a pack of 20 checks; 12 already used, written off/);
  assert.doesNotMatch(ledger, /Refund: Refund/, 'no repeated labels');
  assert.match(ledger, /Used a check: “Is &lt;b&gt;this&lt;\/b&gt; worth it\?”/, 'questions are escaped');
  assert.match(ledger, /Bought a pack of 10 checks/);
  assert.match(ledger, /−8/); assert.match(ledger, /\+10/); assert.match(ledger, /0 left/);
  assert.ok(ledger.indexOf('Refund for') < ledger.indexOf('Bought a pack'), 'newest first');
  page.element('refresh').onclick();
  (await page.next('session')).resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: [], revision: 1, userId: A}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: A}));
  (await page.next('credits')).resolve(reply(200, {userId: B, events: [{kind: 'purchase', delta: 10, balance_after: 10, note: 'B private purchase', created_at: '2026-12-10T08:00:00Z'}]}));
  await tick();
  assert.doesNotMatch(page.element('creditHistory').innerHTML, /B private purchase/, "another account's credit history is never shown");
  assert.match(page.element('creditHistory').innerHTML, /isn’t available/);

  // Restoration notes remain detailed in storage, but customers see the returned/used/running outcome.
  page.run(`creditEvents = [
    {kind:'adjustment',delta:4,balance_after:4,note:'Payment reversal resolved: 4 unused credits restored; 0 spent credits remain used; 0 running checks released from the reversal',created_at:'2026-12-10T10:00:00Z'},
    {kind:'adjustment',delta:1,balance_after:1,note:'Payment reversal resolved: 1 unused credits restored; 1 spent credits remain used; 1 running checks released from the reversal',created_at:'2026-12-10T09:00:00Z'},
    {kind:'adjustment',delta:0,balance_after:0,note:'Payment reversal resolved: 0 unused credits restored; 2 spent credits remain used; 2 running checks released from the reversal',created_at:'2026-12-10T08:00:00Z'},
    {kind:'adjustment',delta:1,balance_after:1,note:'Manual <b>correction</b>',created_at:'2026-12-10T07:00:00Z'}
  ]; renderCredits()`);
  const restoredLedger = page.element('creditHistory').innerHTML;
  assert.match(restoredLedger, /Your payment issue was resolved, so 4 unused credits were returned\./);
  assert.match(restoredLedger, /1 unused credit was returned\. 1 completed check remains used\. 1 check is still running\. If it does not finish, its credit will be returned\./);
  assert.match(restoredLedger, /No unused credits needed to be returned\. 2 completed checks remain used\. 2 checks are still running\./);
  assert.doesNotMatch(restoredLedger, /reversal|0 spent|0 running/);
  assert.match(restoredLedger, /Adjusted by CiteShare: Manual &lt;b&gt;correction&lt;\/b&gt;/);
  assert.match(page.run('creditEvents[0].note'), /^Payment reversal resolved:/, 'the audit record stays intact');

  // 10. A save refused because a different account signed in elsewhere clears this account's view at once,
  //     says nothing was changed, and loads the account that is signed in now.
  page = await signedIn(B, ['Descript']);
  page.run("history = [{id: 'b1', question: 'B private question', result: {}}]; renderHistory()");
  page.element('saveTools').onclick();
  (await page.next('inventory')).resolve(reply(409, {error: {code: 'account_changed', message: 'You are signed in as a different account in another tab. Refresh this page before continuing.'}}));
  await tick(6);
  assert.equal(page.run('account'), null, 'the old account is no longer treated as signed in');
  assert.equal(page.element('tools').value, '');
  assert.doesNotMatch(page.element('history').innerHTML, /B private question/);
  assert.equal(page.element('accountCard').hidden, true);
  assert.match(page.element('message').textContent, /Nothing was changed\. This page was showing b@example\.test/);
  (await page.next('session')).resolve(session(A));
  (await page.next('inventory')).resolve(reply(200, {tools: ['Canva'], revision: 3, userId: A}));
  (await page.next('history')).resolve(reply(200, {checks: [], userId: A}));
  await tick();
  assert.equal(page.run('account && account.user.id'), A, 'then the account signed in now is loaded, all together');
  assert.equal(page.element('tools').value, 'Canva');

  // 11a. A 401 that isn't about the session (an account service refusing one request) leaves the account alone.
  page = await signedIn(A, ['Canva']);
  page.element('saveTools').onclick();
  (await page.next('inventory')).resolve(reply(401, {error: {code: 'provider_rejected', message: 'The request could not be verified.'}}));
  await tick(6);
  assert.equal(page.run('account && account.user.id'), A, 'not treated as a sign-out');
  assert.equal(page.element('tools').value, 'Canva');
  assert.match(page.element('message').textContent, /could not be verified/);
  // 11. A save refused because this account signed out elsewhere clears the view and asks to sign in again.
  page = await signedIn(A, ['Canva']);
  page.element('saveTools').onclick();
  (await page.next('inventory')).resolve(reply(401, {error: {code: 'session_expired', message: 'Sign in to use your account.'}}));
  await tick(6);
  assert.equal(page.run('account'), null);
  assert.equal(page.element('tools').value, '');
  assert.equal(page.element('signinCard').hidden, false);
  assert.equal(page.element('accountCard').hidden, true);
  assert.match(page.element('message').textContent, /signed out in another tab/);
  assert.equal(page.requests.filter(r => r.action === 'session').length, 0, 'no account is loaded after a sign-out');
  console.log('PASS pilot.html shows credit history for the account shown, and clears a stale account view after a refusal (9-11)');

  // A journal response for A must not be displayed after switching to B.
  page = await signedIn(A, ['Canva']);
  page.run("loadJournal('old-journal')");
  const lateJournal = await page.next('journal_get');
  page.run("sessionRun++;account={user:{id:'"+B+"'}};currentJournal=null");
  lateJournal.resolve(reply(200, {journal: {header: {id:'old-journal'}}}));
  await tick();
  assert.equal(page.run('currentJournal'), null);
  // A mutation must retain its original target and stop before reloading it under B.
  page.run("account={user:{id:'"+A+"'}};currentJournal={header:{id:'old-journal'}};saveIntention('wait')");
  const lateSave = await page.next('journal_intention');
  assert.equal(lateSave.body.expectedUserId, A);
  page.run("sessionRun++;account={user:{id:'"+B+"'}};currentJournal=null");
  lateSave.resolve(reply(200, {}));
  await tick();
  assert.equal(page.requests.filter(r=>r.action==='journal_get').length, 0);
  console.log('PASS journal reads and mutations discard late account responses');

  // Manus note retrieval is opt-in, read-only, escaped, and bound to the current view.
  page = await signedIn(A, ['Canva']);
  page.element('taskLabel').value='';
  page.run("loadPracticalContext('check',renderRun,account.user.id)");
  await tick();assert.equal(page.requests.filter(r=>r.action==='journal_context').length,0);
  page.element('taskLabel').value='Export client video';
  page.run("loadPracticalContext('check',renderRun,account.user.id)");
  const noteRead=await page.next('journal_context');
  assert.equal(noteRead.body.expectedUserId,A);assert.equal(noteRead.body.taskLabel,'Export client video');
  noteRead.resolve(reply(200,{context:{taskLabel:'Export client video',note:'<img src=x onerror=alert(1)>',recordedAt:'2026-12-11T12:00:00Z'}}));
  await tick();
  assert.match(page.element('practicalContext').innerHTML,/&lt;img/);
  assert.match(page.element('practicalContext').innerHTML,/Availability may have changed/);
  page.element('dismissPractical').onclick();
  assert.equal(page.element('practicalContext').hidden,true);
  assert.equal(page.requests.length,0,'reading/dismissing does not record an outcome or call a model');
  page.run("loadPracticalContext('check',renderRun,account.user.id)");
  const staleNote=await page.next('journal_context');
  page.run("sessionRun++;account={user:{id:'"+B+"'}}");
  staleNote.resolve(reply(200,{context:{taskLabel:'Export client video',note:'PRIVATE NOTE',recordedAt:'2026-12-11T12:00:00Z'}}));
  await tick();assert.doesNotMatch(page.element('practicalContext').innerHTML,/PRIVATE NOTE/);
  console.log('PASS contextual note opt-in, escaping, dismissal, no write and account isolation');

  console.log('PASS pilot.html applies answers only for the account that asked: pending save, overlapping refresh, mid-refresh account change and history for another account');
})().catch(err => { console.error(err); process.exitCode = 1; });
