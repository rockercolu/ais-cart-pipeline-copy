'use strict';
// Exercise page handlers with a small DOM double. HTTP behavior is covered separately.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const page = fs.readFileSync('index.html', 'utf8');
const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, dataset: {},
    classList: {add() {}, remove() {}, toggle() {}}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    querySelectorAll() { return []; }, focus() {}, scrollIntoView() {},
    insertAdjacentHTML(_pos, text) { this.innerHTML += text; },
  });
  return elements.get(id);
}
let pending, posted;
const storage = new Map();
const ctx = vm.createContext({
  document: {getElementById: element, querySelectorAll() { return []; }, querySelector: element},
  localStorage: {getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v)},
  sessionStorage: {getItem() { return null; }, setItem() {}},
  location: {search: ''}, URLSearchParams, AbortController,
  matchMedia: () => ({matches: false}), console, setInterval, clearInterval,
  fetch: async (url, options) => {
    if (url === '/api/health') return {json: async () => ({mode: 'mock'})};
    if (!options) return {json: async () => ({tools: ['Canva']})};
    posted = JSON.parse(options.body);
    return new Promise(resolve => { pending = resolve; });
  },
});
vm.runInContext(script, ctx);
const run = code => vm.runInContext(code, ctx);
const spotifyAd = run(`adOwnedComparison({
  product: "Display Ads on Spotify",
  claims: [{text: "Reach your audience with display ads on Spotify"}, {text: "Unlock Incremental Reach"}]
}, "Reach early-stage founders", ["Squarespace"])`);
assert.match(spotifyAd, /paid advertising \(display, audio, video or podcast\)/);
assert.match(spotifyAd, /targeting options, minimum spend/);
assert.doesNotMatch(spotifyAd, /Squarespace|email marketing/);
const newsletterAd = run(`adOwnedComparison({product: "Example", claims: [{text: "Send email newsletters"}]}, "", ["Squarespace"])`);
assert.match(newsletterAd, /email marketing and audience growth/);
assert.match(newsletterAd, /Squarespace/);
// Paid-ad guidance covers display, audio, video and podcast placements; tools that *make* ads are not placements.
const capabilitiesOf = (product, text) => JSON.parse(run(`JSON.stringify(AD_CAPABILITIES.filter(c => adCapabilityMatches(c, ${JSON.stringify(text)}, ${JSON.stringify(product)})).map(c => c.label))`));
const PAID = 'paid advertising (display, audio, video or podcast)', EMAIL = 'email marketing and audience growth';
for (const text of ['Reach your audience with audio ads on Spotify', 'Advertise on Spotify with video ads', 'Podcast ads that reach new listeners', 'Spotify Ad Studio', 'Run display ads across the web'])
  assert.ok(capabilitiesOf('Spotify', text).includes(PAID), 'paid-ad guidance for: ' + text);
assert.ok(!capabilitiesOf('Canva', 'Create video ads in minutes').includes(PAID), 'a tool that makes ads is not an ad placement');
const audioAd = run(`adOwnedComparison({product: "Spotify Ad Studio", claims: [{text: "Reach your audience with audio ads"}]}, "", ["Squarespace", "Mailchimp"])`);
assert.match(audioAd, /targeting options, minimum spend/);
assert.doesNotMatch(audioAd, /email marketing|Mailchimp|Squarespace/, 'Spotify stays a negative case for email marketing');
// "Audience" and "subscribers" count for email marketing only with email, newsletters or a recognized email tool.
assert.ok(capabilitiesOf('beehiiv', 'Grow your audience with beehiiv').includes(EMAIL), 'beehiiv is a positive case');
const beehiivAd = run(`adOwnedComparison({product: "beehiiv", claims: [{text: "Grow your audience"}]}, "", ["Mailchimp"])`);
assert.match(beehiivAd, /email marketing and audience growth/);
assert.match(beehiivAd, /Mailchimp/);
assert.ok(capabilitiesOf('Kit', 'Grow your audience').includes(EMAIL), 'Kit counts as an email tool by product name');
assert.ok(capabilitiesOf('Example', 'Turn readers into email subscribers').includes(EMAIL));
assert.ok(!capabilitiesOf('Example', 'Turn readers into subscribers').includes(EMAIL), 'subscribers alone is not email marketing');
assert.ok(!capabilitiesOf('Starter kit', 'Grow your audience with our starter kit').includes(EMAIL), 'the word kit is not the Kit email tool');

(async () => {
  run('setMode("description")');
  assert.equal(element('descriptionSteps').hidden, false);
  assert.equal(element('shotSteps').hidden, true);
  element('descriptionText').value = 'Canva video subscription';
  element('descriptionText').oninput();
  assert.equal(element('goDescription').disabled, false);
  element('ownedInput').value = 'Canva';
  element('ownedForm').onsubmit({preventDefault() {}});
  assert.deepEqual(JSON.parse(storage.get('aiscart-owned-tools')), ['Canva']);
  let request = element('goDescription').onclick();
  assert.equal(posted.mode, 'description');
  assert.deepEqual(posted.ownedTools, ['Canva']);
  const before = element('result').innerHTML;
  element('descriptionText').value = 'Portable washing machine';
  element('descriptionText').oninput();
  pending({ok: true, json: async () => ({})});
  await request;
  assert.notEqual(element('result').innerHTML, before);
  assert.match(element('result').innerHTML, /Compare a purchase/);
  // Switching tabs also discards an old response and restores the buttons.
  request = element('goDescription').onclick();
  run('setMode("goal")');
  pending({ok: true, json: async () => ({})});
  await request;
  assert.match(element('result').innerHTML, /Where to start/);
  assert.equal(element('goDescription').disabled, false);
  run('resetAll()');
  assert.equal(element('descriptionText').value, '');
  assert.equal(element('goDescription').disabled, true);
  assert.deepEqual(JSON.parse(storage.get('aiscart-owned-tools')), ['Canva']);
  const api = require('../api/recommend');
  const data = await new Promise(resolve => api({method:'POST',body:{mode:'description',description:'Canva video editing subscription',shopperGoal:'make a short promo video with AI narration',ownedTools:['Canva','ElevenLabs']}},
    {setHeader(){},status(){return this;},json:resolve}));
  ctx.workflowResult = data;
  run('renderGoal(workflowResult, "make a short promo video with AI narration")');
  const rendered = element('result').innerHTML;
  assert.match(rendered, /You have \(Video editing and assembly\): Canva/);
  assert.match(rendered, /You have \(Narration and voice tracks\): ElevenLabs/);
  assert.match(rendered, /Provided narration in SongWrite and FloodHive workflows/);
  assert.match(rendered, /elevenlabs-narration/);
  console.log('PASS page entry modes, shared inventory, late-response rejection, reset preserves inventory, evidence for both owned tools');
})().catch(err => { console.error(err); process.exitCode = 1; });
