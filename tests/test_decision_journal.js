'use strict';
// Decision Journal on pilot.html: the questions, the wording Lance approved, when each question appears,
// escaping, and the exact answers sent. Runs the page's own functions without booting the page.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const script=fs.readFileSync('pilot.js','utf8');
const context=vm.createContext({inventory:[]});
vm.runInContext(script.slice(script.indexOf('const esc='),script.indexOf('let setup='))+
 script.slice(script.indexOf('function readableFact('),script.indexOf('function render(result,')),context);
const run=code=>vm.runInContext(code,context);
const f=value=>({status:'observed',value,evidence:value});
const ID='a1111111-1111-4111-8111-111111111111';
const wait={verdict:{decision:'WAIT',check_before_buying:['renewal_terms','Ask about cancellation']},facts:{merchant:f('Domainly'),line_items:[{name:f('Domain, 3 years'),line_total:f('$45.00'),term:f('3 years')}],total_due_now:{status:'unknown',value:null},uncertainty_flags:['renewal_price_not_shown']}};
const html=(result,events,opts={})=>{context.r=result;context.e=events;context.o=opts;return run('journalHtml(ID,r,e,o)'.replace('ID',JSON.stringify(ID)));};
const text=s=>s.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');

// Right after the result: plan and opinion, never the follow-up.
let out=html(wait,[]);
for(const label of ['What do you plan to do next?','Wait for more information','Look at other options','Use something I already own','Buy it',
 'What would help you decide?','What are you considering? (optional)','Did this second opinion change your mind?','Yes, it changed my mind','It changed how I’ll buy it (plan, billing period or amount)','No, it confirmed my decision','I’m still deciding','Skip any question and nothing is saved'])
 assert.ok(text(out).includes(label),'shows: '+label);
assert.doesNotMatch(out,/Did you buy/,'no follow-up right after a check');
assert.doesNotMatch(out,/owned tools\?/,'no inventory question right after a check');
assert.match(out,/data-save="plan" disabled/,'saving a plan needs a choice first');
assert.match(out,/data-save="opinion" disabled/);

// "What would help you decide?" starts from the evidence WAIT already asked for.
const evidence=[...out.matchAll(/data-field="evidence" value="([^"]*)"/g)].map(m=>m[1]);
assert.ok(evidence.includes('Show the final checkout total, including any taxes and fees.'),'missing total from WAIT');
assert.ok(evidence.some(x=>/renewal price and billing frequency/.test(x)),'renewal guidance from WAIT');
assert.ok(evidence.includes('Confirm the renewal price and billing frequency.'),'bare field name translated, not shown raw');
assert.ok(evidence.includes('Ask about cancellation'));
assert.equal(new Set(evidence).size,evidence.length,'no duplicates');
assert.ok(!evidence.includes('renewal_terms'));
assert.ok(!evidence.some(x=>/Show the terms flagged below/.test(x)),'the generic fallback is not offered as evidence');

// Owned tools: a list when there are any, a free field when there are none.
assert.match(out,/<input data-field="tool" maxlength="60">/);
context.inventory=['Canva','Name<script>'];
out=html(wait,[]);
assert.match(out,/<select data-field="tool">/);
assert.match(out,/Name&lt;script&gt;/);assert.doesNotMatch(out,/Name<script>/);
context.inventory=[];

// Saved answers are shown, not asked again; the rest of the questions stay independent.
const plan={check_id:ID,kind:'plan',answer:'wait',detail:{evidence:['Show the final checkout total, including any taxes and fees.'],note:'<b>soon</b>'},created_at:'2026-12-12T08:00:00Z'};
out=html(wait,[plan]);
assert.match(text(out),/Your plan: Wait for more information\. Needed: Show the final checkout total/);
assert.match(out,/&lt;b&gt;soon&lt;\/b&gt;/,'saved notes are escaped');
assert.doesNotMatch(out,/data-question="plan"/);
assert.match(out,/data-question="opinion"/,'the opinion can still be answered after the plan');
out=html(wait,[{check_id:ID,kind:'opinion',answer:'confirmed',created_at:'2026-12-12T08:00:00Z'}]);
assert.match(out,/data-question="plan"/,'the plan can still be answered after the opinion');
assert.match(text(out),/No, it confirmed my decision/);

// Later, from history: the follow-up, by name.
out=html(wait,[plan],{followUp:true});
assert.match(text(out),/Did you buy Domainly\?/);
for(const label of ['Yes, I bought it','Not yet','No, I decided not to'])assert.ok(text(out).includes(label));
assert.doesNotMatch(out,/owned tools\?/,'no inventory question before a purchase is recorded');
assert.match(text(html({verdict:{decision:'BUY'},facts:{}},[],{followUp:true})),/Did you buy this\?/,'falls back when no name was read');
const notYet={check_id:ID,kind:'action',answer:'not_yet',created_at:'2026-12-12T09:00:00Z'};
out=html(wait,[plan,notYet],{followUp:true});
assert.match(text(out),/You said not yet on/);assert.match(out,/data-question="action"/,'"Not yet" can be updated later');
const bought={check_id:ID,kind:'action',answer:'bought',created_at:'2026-12-13T09:00:00Z'};
out=html(wait,[plan,notYet,bought],{followUp:true});
assert.doesNotMatch(out,/data-question="action"/,'"bought" is final');
assert.match(text(out),/Did you buy Domainly\? Yes, I bought it/);
assert.match(text(out),/Add Domainly to your owned tools\?/);
assert.match(out,/data-field="tool" maxlength="60" value="Domainly"/,'tool name prefilled and editable');
assert.match(text(out),/Add to my tools/);assert.match(text(out),/Not now/);
assert.doesNotMatch(html(wait,[plan,notYet,bought],{followUp:true,dismissedInventory:true}),/owned tools\?/,'"Not now" hides it and saves nothing');
out=html(wait,[plan,bought,{check_id:ID,kind:'inventory',answer:'added',detail:{tool:'Domainly',already_owned:false},created_at:'2026-12-13T09:05:00Z'}],{followUp:true});
assert.match(text(out),/Domainly was added to your owned tools/);assert.doesNotMatch(out,/data-question="inventory"/);
out=html(wait,[plan,bought,{check_id:ID,kind:'inventory',answer:'added',detail:{tool:'Domainly',already_owned:true},created_at:'2026-12-13T09:05:00Z'}],{followUp:true});
assert.match(text(out),/Domainly was already in your owned tools/);
out=html(wait,[{check_id:ID,kind:'action',answer:'decided_not',created_at:'2026-12-13T09:00:00Z'}],{followUp:true});
assert.match(text(out),/No, I decided not to/);assert.doesNotMatch(out,/owned tools\?/);

// A merchant name from the model is escaped everywhere it appears.
out=html({...wait,facts:{...wait.facts,merchant:f('<img src=x onerror=alert(1)>')}},[bought],{followUp:true});
assert.doesNotMatch(out,/<img/);assert.match(out,/&lt;img src=x onerror=alert\(1\)&gt;/);

// No journal when there is no saved check, or when answers couldn't load.
context.r=wait;assert.equal(run('journalHtml("",r,[],{})'),'');assert.equal(run(`journalHtml("${ID}",r,null,{})`),'');
assert.equal(run('groupDecisions(null)'),null,'answers that could not load stay hidden, not empty');
assert.deepEqual(JSON.parse(JSON.stringify(run(`groupDecisions([{check_id:"x",kind:"plan"},{check_id:"y",kind:"opinion"},{check_id:"x",kind:"action"}])`))).x.map(e=>e.kind),['plan','action']);

// The exact answers sent, using a minimal stand-in for the rendered questions.
function fakeBox(question,answer,fields={},checked=[]){
 const node=(attrs)=>({...attrs});
 const area={querySelectorAll:sel=>sel.includes('evidence')?checked.map(v=>node({value:v})):[],querySelector:sel=>{const k=/data-field="(\w+)"/.exec(sel)[1];return node({value:fields[k]??''});}};
 const set={querySelector:sel=>sel.includes('aria-pressed')?(answer?{dataset:{answer}}:null):sel.includes('data-follow')?area:sel.includes('data-field')?node({value:fields[/data-field="(\w+)"/.exec(sel)[1]]??''}):null};
 return {querySelector:sel=>sel===`[data-question="${question}"]`?set:null};
}
const req=(...a)=>{context.b=fakeBox(...a);return JSON.parse(JSON.stringify(run(`journalRequest(b,${JSON.stringify(a[0])})`)));};
assert.deepEqual(req('plan','wait',{note:'  ask support  '},['Show the final checkout total, including any taxes and fees.']),{kind:'plan',answer:'wait',detail:{evidence:['Show the final checkout total, including any taxes and fees.'],note:'ask support'}});
assert.deepEqual(req('plan','wait',{note:''},[]),{kind:'plan',answer:'wait',detail:{evidence:[]}},'skipped follow-up fields send nothing extra');
assert.deepEqual(req('plan','look_elsewhere',{considering:'Porkbun'}),{kind:'plan',answer:'look_elsewhere',detail:{considering:'Porkbun'}});
assert.deepEqual(req('plan','use_owned',{tool:''}),{kind:'plan',answer:'use_owned',detail:{}});
assert.deepEqual(req('plan','buy'),{kind:'plan',answer:'buy',detail:{}});
assert.deepEqual(req('opinion','changed_mind'),{kind:'opinion',answer:'changed_mind',detail:{}});
assert.deepEqual(req('action','not_yet'),{kind:'action',answer:'not_yet',detail:{}});
assert.deepEqual(req('inventory',null,{tool:' Domainly '}),{kind:'inventory',answer:'added',detail:{tool:'Domainly'}});
context.b=fakeBox('plan',null);assert.equal(run('journalRequest(b,"plan")'),null,'nothing is sent without a choice');
context.b=fakeBox('inventory',null,{tool:'  '});assert.equal(run('journalRequest(b,"inventory")'),null,'no empty tool name');

// Saving one question redraws the journal; unsaved answers in the other questions must survive (Zero's finding).
// A minimal element tree with just the selectors the draft functions use.
function el(tag,attrs={},children=[]){
 const node={tagName:tag,attrs:{...attrs},children,value:attrs.value??'',checked:!!attrs.checked,hidden:!!attrs.hidden,disabled:!!attrs.disabled,type:attrs.type||'',
  get dataset(){const d={};for(const [k,v] of Object.entries(this.attrs))if(k.startsWith('data-'))d[k.slice(5).replace(/-(\w)/g,(_,c)=>c.toUpperCase())]=v;return d;},
  setAttribute(k,v){this.attrs[k]=String(v);},
  querySelectorAll(sel){const out=[];const m=/^(\w+)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(sel);
   const walk=n=>{for(const c of n.children){if((!m[1]||c.tagName===m[1])&&(!m[2]||(m[2] in c.attrs&&(m[3]===undefined||c.attrs[m[2]]===m[3]))))out.push(c);walk(c);}};walk(this);return out;},
  querySelector(sel){return this.querySelectorAll(sel)[0]||null;}};
 return node;
}
function tree(){
 return el('div',{},[
  el('fieldset',{'data-question':'plan'},[
   el('button',{'data-choice':'plan','data-answer':'wait','aria-pressed':'false'}),el('button',{'data-choice':'plan','data-answer':'buy','aria-pressed':'false'}),
   el('div',{'data-follow':'wait',hidden:true},[el('input',{type:'checkbox','data-field':'evidence',value:'Show the total'}),el('input',{type:'checkbox','data-field':'evidence',value:'Show the renewal'}),el('textarea',{'data-field':'note'})]),
   el('div',{'data-follow':'look_elsewhere',hidden:true},[el('input',{'data-field':'considering'})]),
   el('button',{'data-save':'plan',disabled:true})]),
  el('fieldset',{'data-question':'opinion'},[el('button',{'data-choice':'opinion','data-answer':'confirmed','aria-pressed':'false'}),el('button',{'data-save':'opinion',disabled:true})])]);
}
const before=tree();
const planSet=before.querySelector('fieldset[data-question="plan"]');
planSet.querySelectorAll('[data-choice]')[0].setAttribute('aria-pressed','true');planSet.querySelector('[data-follow="wait"]').hidden=false;
planSet.querySelectorAll('[data-field]')[1].checked=true;planSet.querySelector('[data-field="note"]').value='Ask support first';
before.querySelector('fieldset[data-question="opinion"]').querySelector('[data-choice]').setAttribute('aria-pressed','true');
context.box=before;const draft=run('journalDraft(box)');
assert.deepEqual(JSON.parse(JSON.stringify(draft)),{plan:{answer:'wait',fields:{evidence:['Show the renewal'],note:'Ask support first',considering:''}},opinion:{answer:'confirmed',fields:{}}});
// After the opinion is saved, only the plan question is redrawn as unsaved.
const after=el('div',{},[tree().children[0]]);
context.box=after;context.d=draft;run('applyJournalDraft(box,d)');
const plan2=after.querySelector('fieldset[data-question="plan"]');
assert.equal(plan2.querySelector('[aria-pressed="true"]')?.dataset.answer,'wait','unsaved plan choice kept');
assert.equal(plan2.querySelector('[data-follow="wait"]').hidden,false,'its follow-up stays open');
assert.equal(plan2.querySelector('[data-follow="look_elsewhere"]').hidden,true);
assert.deepEqual(plan2.querySelectorAll('[data-field]').filter(x=>x.type==='checkbox').map(x=>x.checked),[false,true],'chosen WAIT evidence kept');
assert.equal(plan2.querySelector('[data-field="note"]').value,'Ask support first','typed note kept');
assert.equal(plan2.querySelector('[data-save]').disabled,false,'save stays available');
// Other order: after the plan is saved, the unsaved opinion survives.
const after2=el('div',{},[tree().children[1]]);context.box=after2;run('applyJournalDraft(box,d)');
assert.equal(after2.querySelector('[aria-pressed="true"]')?.dataset.answer,'confirmed','unsaved opinion kept');
assert.equal(after2.querySelector('[data-save]').disabled,false);
// An empty draft changes nothing.
const fresh=tree();context.box=fresh;context.d={};run('applyJournalDraft(box,d)');
assert.equal(fresh.querySelector('[aria-pressed="true"]'),null);assert.equal(fresh.querySelector('[data-save]').disabled,true);
assert.match(script,/const draft=box\.dataset\.check===checkId\?journalDraft\(box\):\{\};/,'drafts are kept only for the same check');
assert.match(script,/applyJournalDraft\(box,draft\);/,'every redraw restores the draft');
assert.match(script,/const keyFor=checkId\+':'\+JSON\.stringify\(request\);/,'an edited answer gets its own request key');
assert.match(text(html(wait,[{check_id:ID,kind:'opinion',answer:'changed_terms',created_at:'2026-12-12T08:00:00Z'}])),/It changed how I’ll buy it \(plan, billing period or amount\)/,'a saved fourth answer reads back in words');

console.log('Decision Journal page: approved wording, question timing, evidence from WAIT, escaping and exact answers passed');
