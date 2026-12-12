'use strict';
const $=id=>document.getElementById(id);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let setup=null,account=null,revision=0,inventory=[],history=[],creditEvents=null;
// Decision Journal answers by saved check id; null when they can't be loaded, so the journal stays hidden.
let decisionEvents=null,currentJournal=null;
// A password reset link returns here with a short-lived recovery token in the address fragment. Take it out of the
// address bar straight away, so it isn't left in the browser history or shared by copying the link.
let recovery=(()=>{
 const hash=new URLSearchParams(String(location.hash||'').slice(1));
 const found=hash.get('type')==='recovery'&&hash.get('access_token')?{accessToken:hash.get('access_token'),refreshToken:hash.get('refresh_token')||''}
  :hash.get('error_code')?{expired:true}:null;
 if(found)try{window.history.replaceState(null,'',location.pathname+location.search);}catch{}   // window.: this file has its own `history`
 return found;
})();
// Only the configured pilot address accepts account actions. On any other address (a preview build), send people
// there before they can type anything; add ?preview to a preview link to look at the page without being moved.
function wrongAddress(){return !!setup?.pilotOrigin&&location.origin!==setup.pilotOrigin;}
let pendingCheck=null,checkoutRequest=null,renderRun=0,sessionRun=0;
// Kept request IDs (for safe retries) belong to the account they were made for; a different account gets a new one.
let pendingCheckUser='',checkoutRequestUser='';
function checkRequestIdFor(uid){if(!pendingCheck||pendingCheckUser!==uid){pendingCheck=crypto.randomUUID();pendingCheckUser=uid;}return pendingCheck;}
function checkoutRequestIdFor(uid){if(!checkoutRequest||checkoutRequestUser!==uid){checkoutRequest=crypto.randomUUID();checkoutRequestUser=uid;}return checkoutRequest;}
async function api(action,method='GET',body){
 const response=await fetch('/api/pilot?action='+action,{method,headers:{'Content-Type':'application/json'},credentials:'same-origin',...(body?{body:JSON.stringify(body)}:{})});
 const data=await response.json();
 if(!response.ok){
  const error=Object.assign(new Error(data.error?.message||'The request could not be completed.'),{status:response.status,code:data.error?.code,details:data.error||{}});
  // A refusal because the session ended or changed in another tab means this page's account view is no longer
  // valid. Clear it after the caller has shown its own message, so the old account isn't left on screen.
  if(error.code==='account_changed'||(SIGNED_OUT.includes(error.code)&&!['session','login','signup','reset','new_password'].includes(action)))setTimeout(()=>accountLost(error),0);
  throw error;
 }
 return data;
}
// Only these mean the session itself is gone. Other 401s (an account service refusing one request) are not.
const SIGNED_OUT=['sign_in_required','session_expired','invalid_identity'];
function accountLost(error){
 if(!account)return;
 const was=account.user?.email||'the previous account';
 sessionRun++;account=null;inventory=[];history=[];creditEvents=null;decisionEvents=null;currentJournal=null;renderRun++;
 $('tools').value='';$('answer').textContent='';renderHistory();renderCredits();showAccount();
 if(error.code==='account_changed'){
  message('Nothing was changed. This page was showing '+was+', but a different account is signed in in another tab. Loading that account now.');
  refresh();
 }else message('Nothing was changed. You were signed out in another tab, so this page no longer shows '+was+'. Sign in again to continue.');
}
const CREDIT_LABEL={opening_balance:'Starting balance',purchase:'Bought checks',check_used:'Used a check',check_returned:'Credit returned',refund:'Refund',dispute:'Payment disputed',adjustment:'Adjusted by CiteShare'};
function restorationText(event){
 // Keep the detailed audit note in the ledger; translate this system-generated format for customers.
 if(event.kind!=='adjustment')return null;
 const match=/^Payment reversal resolved: (\d+) unused credits restored; (\d+) spent credits remain used; (\d+) running checks released from the reversal$/.exec(event.note||'');
 if(!match)return null;
 const returned=Number(match[1]),used=Number(match[2]),running=Number(match[3]);
 let text=returned===0?'Your payment issue was resolved. No unused credits needed to be returned.':
  'Your payment issue was resolved, so '+returned+' unused '+(returned===1?'credit was':'credits were')+' returned.';
 if(used)text+=' '+used+' '+(used===1?'completed check remains':'completed checks remain')+' used.';
 if(running)text+=' '+running+' '+(running===1?'check is':'checks are')+' still running. If '+(running===1?'it does':'they do')+' not finish, '+(running===1?'its credit will':'their credits will')+' be returned.';
 return text;
}
function renderCredits(){
 const list=$('creditHistory');
 if(!creditEvents){list.innerHTML='<li><span class="what">Credit history isn’t available right now.</span></li>';return;}
 list.innerHTML=creditEvents.map(e=>{
  // The recorded note already says what happened; only hand adjustments need the label in front of it.
  const label=esc(CREDIT_LABEL[e.kind]||e.kind);
  const restored=restorationText(e);
  const what=restored?esc(restored):e.kind==='check_used'?(e.question?'Used a check: “'+esc(e.question)+'”':label):!e.note?label:e.kind==='adjustment'?label+': '+esc(e.note):esc(e.note);
  const change=e.delta>0?'+'+e.delta:e.delta<0?'−'+Math.abs(e.delta):'0';
  return '<li><span class="what">'+what+'</span><span class="change'+(e.delta<0?' down':'')+'">'+change+'</span>'+
   '<span class="when">'+esc(new Date(e.created_at).toLocaleString())+'</span><span class="after">'+esc(e.balance_after)+' left</span></li>';
 }).join('')||'<li><span class="what">No credit changes yet.</span></li>';
}
function message(text){$('message').textContent=text;$('message').hidden=false;}
function offer(){const item=setup.offer;$('offerName').textContent=item.name;$('offerCredits').textContent=item.credits;$('offerAmount').textContent=new Intl.NumberFormat('en-US',{style:'currency',currency:item.currency}).format(item.amount/100);}
function showAccount(){
 const resetting=!!recovery?.accessToken;
 $('signinCard').hidden=!!account||resetting;$('resetCard').hidden=!resetting;$('accountCard').hidden=!account;$('workbench').hidden=!account;$('historyCard').hidden=!account;
 $('checkout').disabled=!account||!setup.checkoutConfigured;
 $('checkout').textContent=!setup.checkoutConfigured?'Payment setup pending':account?'Open Stripe sandbox checkout':'Sign in to test checkout';
 $('checkoutHint').textContent=!setup.checkoutConfigured?'The sample offer is ready for review. Payment services still need connecting.':account?'Test payments only. Never enter a real card in a sandbox checkout.':'Sign in first so test credits reach your account.';
 if(account){$('who').textContent=account.user.email||'Signed in';$('credits').textContent=account.credits;$('analyze').disabled=account.credits<1;}
}
let refreshSeq=0;
async function refresh(retried=false){
 const run=sessionRun,seq=++refreshSeq;   // only the newest refresh may change the page
 try{const session=await api('session');const saved=await api('inventory');const recent=await api('history');
  if(run!==sessionRun||seq!==refreshSeq)return;
  if(saved.userId!==session.user?.id||recent.userId!==session.user?.id){if(!retried)return refresh(true);
   // Still can't tell which account this is: show no account's name, tools or saved checks until the page is refreshed.
   account=null;inventory=[];history=[];$('tools').value='';renderHistory();showAccount();message('Your account changed in another tab. Refresh this page.');return;}
  // Credit history is extra detail: if it can't load, the rest of the account still does.
  let ledger=null;try{ledger=await api('credits');}catch{}
  if(run!==sessionRun||seq!==refreshSeq)return;
  account=session;inventory=saved.tools;revision=saved.revision;$('tools').value=inventory.join('\n');history=recent.checks;decisionEvents=groupDecisions(recent.decisions);renderHistory();mountJournal();
  creditEvents=ledger&&ledger.userId===session.user?.id?ledger.events:null;renderCredits();}
 catch(error){if(run!==sessionRun||seq!==refreshSeq)return;if(error.status!==401)message(error.message);account=null;}
 showAccount();
 
}
async function authenticate(action){
 const password=$('password').value;
 if(!$('authForm').reportValidity())return;
 $('login').disabled=$('signup').disabled=true;
 try{const data=await api(action,'POST',{email:$('email').value,password});$('password').value='';message(data.confirmationRequired?data.message:'You’re signed in. Check your account details below.');if(!data.confirmationRequired)await refresh();}
 catch(error){message(error.message);}finally{$('login').disabled=$('signup').disabled=!setup.accountsConfigured;}
}
$('authForm').onsubmit=event=>{event.preventDefault();authenticate('login');};$('signup').onclick=()=>authenticate('signup');
$('forgot').onclick=async()=>{
 if(!$('email').value.trim()||!$('email').checkValidity()){message('Enter the email you signed up with, then choose Email me a reset link.');$('email').focus();return;}
 $('forgot').disabled=true;
 try{message((await api('reset','POST',{email:$('email').value.trim()})).message);}
 catch(error){message(error.message);}finally{$('forgot').disabled=!setup.accountsConfigured;}
};
$('resetForm').onsubmit=async event=>{
 event.preventDefault();if(!$('resetForm').reportValidity())return;
 $('saveNewPassword').disabled=$('newPassword').disabled=true;
 try{
  await api('new_password','POST',{...recovery,password:$('newPassword').value});
  recovery=null;$('newPassword').value='';message('Your new password is saved and you’re signed in.');await refresh();
 }catch(error){
  message(error.message);
  if(error.code==='reset_link_invalid'){recovery=null;$('newPassword').value='';showAccount();}
 }finally{$('saveNewPassword').disabled=$('newPassword').disabled=!recovery;}
};
function clearAccountBrowserTools(){try{if(localStorage.getItem('aiscart-owned-tools-owner')){localStorage.setItem('aiscart-owned-tools','[]');localStorage.setItem('aiscart-owned-tools-owner','');}}catch{}}
$('logout').onclick=async()=>{sessionRun++;try{await api('logout','POST',{});clearAccountBrowserTools();account=null;history=[];decisionEvents=null;currentJournal=null;renderRun++;$('history').textContent='';$('answer').textContent='';$('tools').value='';$('preview').hidden=true;$('screenshot').value='';pendingCheck=null;showAccount();message('Signed out.');}catch(error){message(error.message);}};
$('saveTools').onclick=async()=>{try{const tools=[...new Set($('tools').value.split('\n').map(x=>x.trim()).filter(Boolean))];const uid=account?.user?.id;const saved=await api('inventory','PUT',{tools,revision,expectedUserId:uid});if(!uid||saved.userId!==uid||account?.user?.id!==uid){message('Your account changed while saving, so this page was not updated. Refresh to see the right tools.');return;}inventory=saved.tools;revision=saved.revision;message('Tools saved to your account.');}catch(error){message(error.message+' Refresh account to load the latest saved inventory.');}};
$('importTools').onclick=()=>{try{const owner=localStorage.getItem('aiscart-owned-tools-owner')||'';if(owner&&owner!==account?.user?.id){message('The tool list in this browser belongs to another account, so it was not copied.');return;}$('tools').value=JSON.parse(localStorage.getItem('aiscart-owned-tools')||'[]').filter(x=>typeof x==='string').join('\n');message('Tools copied into the form. Press Save tools to add them to this account.');}catch{message('No readable inventory was found in this browser.');}};
$('checkout').onclick=async()=>{
 $('checkout').disabled=true;const checkoutUser=account?.user?.id;const requestId=checkoutRequestIdFor(checkoutUser);
 try{const data=await api('checkout','POST',{requestId,expectedUserId:checkoutUser});const target=new URL(data.url);if(target.protocol!=='https:'||target.hostname!=='checkout.stripe.com')throw new Error('Unexpected checkout address.');location.assign(target.href);}
 catch(error){message(error.message);showAccount();}
};
$('refresh').onclick=async()=>{const b=$('refresh');b.disabled=true;b.textContent='Refreshing…';try{await refresh();$('refreshStatus').textContent=account?'Updated '+new Date().toLocaleTimeString()+' · '+account.credits+' sandbox credits available.':'';}finally{b.disabled=false;b.textContent='Refresh account';}};
// Summarize checked evidence only; never infer totals or billing terms in the browser.
function readableFact(field){return field&&['observed','inferred'].includes(field.status)&&field.value!=null&&String(field.value).trim()?String(field.value):'';}
function purchaseInstruction(text){
 const instructions={total_due_now:'Show the final checkout total, including any taxes and fees.',renewal_terms:'Confirm the renewal price and billing frequency.',subtotal:'Confirm the subtotal before taxes and fees.',tax:'Confirm the tax amount.',discounts:'Confirm which discounts apply.',cancellation_terms:'Confirm how and when you can cancel.',trial_terms:'Confirm the trial length and when payment starts.',currency:'Confirm the currency you will be charged in.'};
 return instructions[String(text).trim()]||text;
}
const FLAG_CHECK="no BUY or TRIAL while the checkout is flagged for a missing renewal price or totals that don't add up";
function checkoutSummary(result){
 const facts=result.facts||{}, rows=[];
 for(const item of facts.line_items||[]){
  const name=readableFact(item.name),price=readableFact(item.line_total),term=readableFact(item.term);
  if(price||term)rows.push(`<li>${esc(name||'Offer')}: ${esc(price||'Price not shown')}${term?' — '+esc(term):''}${[item.line_total,item.term].some(f=>f?.status==='inferred')?' (inferred)':''}</li>`);
 }
 const known=rows.length?`<section><h3>What we could read</h3><ul>${rows.join('')}</ul><p class="hint">These are displayed offer prices and terms, not a confirmed checkout total.</p></section>`:'';
 if(result.verdict?.decision!=='WAIT')return known;
 return known+`<section><h3>What to show next</h3><ul>${nextSteps(result).map(x=>`<li>${esc(x)}</li>`).join('')}</ul></section>`;
}
const NEXT_FALLBACK='Show the terms flagged below, or verify them with the seller before paying.';
// What a WAIT result still needs, in plain words. Also the starting list for "What would help you decide?".
function nextSteps(result){
 const facts=result.facts||{};
 if(result.verdict?.decision!=='WAIT')return [];
 const next=[];
 if(!(facts.line_items||[]).some(item=>readableFact(item.line_total)))next.push('Capture the price and billing terms together in one photo.');
 if(!readableFact(facts.total_due_now))next.push('Show the final checkout total, including any taxes and fees.');
 const recurring=(facts.uncertainty_flags||[]).includes('renewal_price_not_shown')||(facts.line_items||[]).some(item=>/\b(month|year|annual|subscription|renew)/i.test(readableFact(item.term)))||!!readableFact(facts.trial_terms);
 const flagHold=(result.verdict_checks||[]).find(c=>!c.ok&&c.check===FLAG_CHECK)?.detail||'';
 const renewalFailed=(result.checks?.math||[]).some(c=>!c.ok&&c.check==='renewal price stated for a recurring or multi-year charge')||flagHold.includes('renewal_price_not_shown');
 if(recurring&&(!readableFact(facts.renewal_terms)||renewalFailed))next.push('For a subscription, show the renewal price and billing frequency. For a one-time purchase, show that it does not renew.');
 if(flagHold.includes('totals_do_not_add_up'))next.push('Show the items, discounts, taxes and total together so they can be added up.');
 if((facts.uncertainty_flags||[]).includes('text_cut_off'))next.push('Include the full terms in the frame. If text is washed out, retake the photo with less glare and check that the small print is readable.');
 if(!next.length)next.push(NEXT_FALLBACK);
 return next;
}
// Decision Journal, manual version. Each answer is optional and saved on its own, beside the saved check:
// the plan and the opinion right after the result; the follow-up and the inventory confirmation later, when the
// check is opened from history. Skipping a question saves nothing.
const PLAN_OPTIONS=[['wait','Wait for more information'],['look_elsewhere','Look at other options'],['use_owned','Use something I already own'],['buy','Buy it']];
const OPINION_OPTIONS=[['changed_mind','Yes, it changed my mind'],['changed_terms','It changed how I’ll buy it (plan, billing period or amount)'],['confirmed','No, it confirmed my decision'],['still_deciding','I’m still deciding']];
const ACTION_OPTIONS=[['bought','Yes, I bought it'],['not_yet','Not yet'],['decided_not','No, I decided not to']];
const optionLabel=(options,answer)=>(options.find(o=>o[0]===answer)||[answer,answer])[1];
function groupDecisions(rows){
 if(!Array.isArray(rows))return null;
 const out={};for(const row of rows){(out[row.check_id]=out[row.check_id]||[]).push(row);}return out;
}
function purchaseName(result){
 const facts=result?.facts||{};
 return readableFact(facts.merchant)||readableFact((facts.line_items||[])[0]?.name)||'';
}
function evidenceOptions(result){
 const fromWait=nextSteps(result).filter(x=>x!==NEXT_FALLBACK);
 const checks=(result?.verdict?.check_before_buying||[]).map(x=>purchaseInstruction(x));
 return [...new Set([...fromWait,...checks].map(x=>String(x).trim()).filter(Boolean))].slice(0,10);
}
const savedOn=row=>new Date(row.created_at).toLocaleDateString();
function choiceButtons(question,options){
 return `<div class="choices">${options.map(([value,label])=>`<button type="button" class="secondary" data-choice="${question}" data-answer="${value}" aria-pressed="false">${esc(label)}</button>`).join('')}</div>`;
}
function planSummary(row){
 const d=row.detail||{};
 let extra='';
 if(row.answer==='wait'&&(d.evidence||[]).length)extra=' Needed: '+d.evidence.join('; ')+'.';
 if(row.answer==='wait'&&d.note)extra+=' Note: '+d.note;
 if(row.answer==='look_elsewhere'&&d.considering)extra=' Considering: '+d.considering;
 if(row.answer==='use_owned'&&d.tool)extra=' Using: '+d.tool;
 return optionLabel(PLAN_OPTIONS,row.answer)+'.'+extra;
}
function journalHtml(checkId,result,events,opts={}){
 if(!checkId||!Array.isArray(events))return '';
 const name=purchaseName(result),it=name||'this';
 const plan=events.find(e=>e.kind==='plan'),opinion=events.find(e=>e.kind==='opinion'),added=events.find(e=>e.kind==='inventory');
 const actions=events.filter(e=>e.kind==='action'),last=actions[actions.length-1];
 const parts=['<h3>Your decision</h3><p class="hint">Optional. Skip any question and nothing is saved.</p>'];
 if(plan)parts.push(`<p class="saved"><strong>Your plan:</strong> ${esc(planSummary(plan))} <span class="when">Saved ${esc(savedOn(plan))}</span></p>`);
 else{
  const evidence=evidenceOptions(result);
  const owned=inventory.length?`<label>Which one?<select data-field="tool"><option value="">Choose a tool (optional)</option>${inventory.map(t=>`<option>${esc(t)}</option>`).join('')}</select></label>`
   :'<label>Which one? (optional)<input data-field="tool" maxlength="60"></label>';
  parts.push(`<fieldset data-question="plan"><legend>What do you plan to do next?</legend>${choiceButtons('plan',PLAN_OPTIONS)}
   <div data-follow="wait" hidden><p>What would help you decide?</p>${evidence.length?`<ul class="checklist">${evidence.map(x=>`<li><label><input type="checkbox" data-field="evidence" value="${esc(x)}"> ${esc(x)}</label></li>`).join('')}</ul>`:''}<label>Note (optional)<textarea data-field="note" maxlength="500" rows="2"></textarea></label></div>
   <div data-follow="look_elsewhere" hidden><label>What are you considering? (optional)<input data-field="considering" maxlength="200"></label></div>
   <div data-follow="use_owned" hidden>${owned}</div>
   <button type="button" data-save="plan" disabled>Save my plan</button></fieldset>`);
 }
 if(opinion)parts.push(`<p class="saved"><strong>Did this second opinion change your mind?</strong> ${esc(optionLabel(OPINION_OPTIONS,opinion.answer))} <span class="when">Saved ${esc(savedOn(opinion))}</span></p>`);
 else parts.push(`<fieldset data-question="opinion"><legend>Did this second opinion change your mind?</legend>${choiceButtons('opinion',OPINION_OPTIONS)}<button type="button" data-save="opinion" disabled>Save my answer</button></fieldset>`);
 if(opts.followUp){
  if(last&&last.answer!=='not_yet')parts.push(`<p class="saved"><strong>Did you buy ${esc(it)}?</strong> ${esc(optionLabel(ACTION_OPTIONS,last.answer))} <span class="when">Saved ${esc(savedOn(last))}</span></p>`);
  else parts.push(`<fieldset data-question="action"><legend>Did you buy ${esc(it)}?</legend>${last?`<p class="hint">You said not yet on ${esc(savedOn(last))}.</p>`:''}${choiceButtons('action',ACTION_OPTIONS)}<button type="button" data-save="action" disabled>Save follow-up</button></fieldset>`);
  if(last?.answer==='bought'){
   if(added)parts.push(`<p class="saved">${esc(added.detail?.tool||name)} ${added.detail?.already_owned?'was already in':'was added to'} your owned tools. <span class="when">${esc(savedOn(added))}</span></p>`);
   else if(!opts.dismissedInventory)parts.push(`<fieldset data-question="inventory"><legend>Add ${esc(it)} to your owned tools?</legend><label>Tool name<input data-field="tool" maxlength="60" value="${esc(name)}"></label><div class="buttons"><button type="button" data-save="inventory">Add to my tools</button><button type="button" class="secondary" data-dismiss="inventory">Not now</button></div></fieldset>`);
  }
 }
 parts.push('<p class="hint" data-journal-status role="status"></p>');
 return `<section class="journal">${parts.join('')}</section>`;
}
function journalRequest(box,question){
 const set=box.querySelector(`[data-question="${question}"]`);
 const answer=question==='inventory'?'added':set?.querySelector('[aria-pressed="true"]')?.dataset.answer;
 if(!answer)return null;
 const detail={};
 if(question==='plan'){
  const area=set.querySelector(`[data-follow="${answer}"]`);
  if(answer==='wait'){detail.evidence=[...area.querySelectorAll('[data-field="evidence"]:checked')].map(x=>x.value);const note=area.querySelector('[data-field="note"]').value.trim();if(note)detail.note=note;}
  if(answer==='look_elsewhere'){const v=area.querySelector('[data-field="considering"]').value.trim();if(v)detail.considering=v;}
  if(answer==='use_owned'){const v=area.querySelector('[data-field="tool"]').value.trim();if(v)detail.tool=v;}
 }
 if(question==='inventory'){const v=set.querySelector('[data-field="tool"]').value.trim();if(!v)return null;detail.tool=v;}
 return {kind:question,answer,detail};
}
const journalKeys={};
// Saving one question redraws the journal. Keep what was chosen or typed in the questions not yet saved, for the
// same check only, so an unsaved answer is never wiped and mistaken for a skipped question.
function journalDraft(box){
 const draft={};
 box.querySelectorAll('fieldset[data-question]').forEach(set=>{
  const fields={};
  set.querySelectorAll('[data-field]').forEach(el=>{
   if(el.type==='checkbox'){(fields[el.dataset.field]=fields[el.dataset.field]||[]);if(el.checked)fields[el.dataset.field].push(el.value);}
   else fields[el.dataset.field]=el.value;
  });
  draft[set.dataset.question]={answer:set.querySelector('[aria-pressed="true"]')?.dataset.answer||'',fields};
 });
 return draft;
}
function applyJournalDraft(box,draft){
 box.querySelectorAll('fieldset[data-question]').forEach(set=>{
  const saved=draft[set.dataset.question];if(!saved)return;
  if(saved.answer){
   const button=[...set.querySelectorAll('[data-choice]')].find(b=>b.dataset.answer===saved.answer);
   if(button){
    set.querySelectorAll('[data-choice]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
    set.querySelectorAll('[data-follow]').forEach(area=>area.hidden=area.dataset.follow!==saved.answer);
    const save=set.querySelector('[data-save]');if(save)save.disabled=false;
   }
  }
  set.querySelectorAll('[data-field]').forEach(el=>{
   const value=saved.fields[el.dataset.field];if(value===undefined)return;
   if(el.type==='checkbox')el.checked=Array.isArray(value)&&value.includes(el.value);
   else el.value=value;
  });
 });
}
function mountJournal(){
 const box=$('journal');if(!box||!currentJournal)return;
 const {checkId,result,opts}=currentJournal;
 const draft=box.dataset.check===checkId?journalDraft(box):{};
 box.dataset.check=checkId;
 box.innerHTML=decisionEvents?journalHtml(checkId,result,decisionEvents[checkId]||[],opts):'';
 applyJournalDraft(box,draft);
 box.querySelectorAll('[data-choice]').forEach(button=>button.onclick=()=>{
  const set=button.closest('fieldset');
  set.querySelectorAll('[data-choice]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
  set.querySelectorAll('[data-follow]').forEach(area=>area.hidden=area.dataset.follow!==button.dataset.answer);
  set.querySelector('[data-save]').disabled=false;
 });
 box.querySelectorAll('[data-dismiss]').forEach(button=>button.onclick=()=>{currentJournal.opts={...opts,dismissedInventory:true};mountJournal();});
 box.querySelectorAll('[data-save]').forEach(button=>button.onclick=async()=>{
  const request=journalRequest(box,button.dataset.save);const status=box.querySelector('[data-journal-status]');
  if(!request){status.textContent=button.dataset.save==='inventory'?'Enter a tool name first.':'Choose an answer first.';return;}
  const uid=account?.user?.id,run=renderRun;button.disabled=true;
  // One key per exact answer until it saves, so a retry after a lost response can't save it twice. An edited answer
  // (a changed note, say) gets a new key: it is a different answer, not a retry of the first.
  const keyFor=checkId+':'+JSON.stringify(request);
  const requestKey=journalKeys[keyFor]||(journalKeys[keyFor]=crypto.randomUUID());
  try{
   const saved=await api('decision','POST',{checkId,...request,requestKey,expectedUserId:uid});
   delete journalKeys[keyFor];
   if(saved.userId!==uid||account?.user?.id!==uid){message('Your account changed while saving, so this page was not updated. Refresh to see the right account.');return;}
   if(decisionEvents)decisionEvents[checkId]=saved.events;
   if(request.kind==='inventory')await refresh();   // the tool list changed on the server
   if(run===renderRun&&currentJournal?.checkId===checkId){mountJournal();renderHistory();}
  }catch(error){
   button.disabled=false;
   if(error.code==='already_answered'||error.code==='check_not_found'){await refresh();}
   const now=$('journal')?.querySelector('[data-journal-status]');if(now)now.textContent=error.message;
  }
 });
}
function journalStatus(item){
 if(!decisionEvents)return '';
 const events=decisionEvents[item.id]||[],plan=events.find(e=>e.kind==='plan'),actions=events.filter(e=>e.kind==='action'),last=actions[actions.length-1];
 const bits=[];if(plan)bits.push('Plan: '+optionLabel(PLAN_OPTIONS,plan.answer));
 bits.push(last&&last.answer!=='not_yet'?'Follow-up: '+optionLabel(ACTION_OPTIONS,last.answer):'Follow-up: open the result to answer');
 return `<p class="hint">${esc(bits.join(' · '))}</p>`;
}
function render(result,checkId,opts={}){
 const run=++renderRun;
 const v=result.verdict;
 $('answer').innerHTML=`<p class="decision">${esc({TRIAL:'TEST',REJECT:"DON’T BUY"}[v.decision]||v.decision)}</p><h2>${esc(v.headline)}</h2><p><strong>Due today:</strong> ${esc(result.facts?.total_due_now?.value||'Not shown')}</p>
 ${checkoutSummary(result)}<ul>${(v.check_before_buying||[]).map(x=>`<li>${esc(purchaseInstruction(x))}</li>`).join('')}</ul><div id="ownedOptions"></div><div id="journal"></div><details><summary>View evidence</summary><pre id="facts"></pre></details>`;
 $('facts').textContent=JSON.stringify({facts:result.facts,checks:result.checks,verdict_checks:result.verdict_checks},null,2);
 currentJournal=checkId?{checkId,result,opts}:null;mountJournal();
 fetch('/api/recommend',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pipeline:result,ownedTools:inventory})}).then(r=>r.json()).then(data=>{
  const box=$('ownedOptions');if(!box||run!==renderRun)return;
  box.textContent=data.ownedRecommendation?`You already have ${data.ownedRecommendation.toolName}.`:data.recommendation?`Related tool: ${data.recommendation.toolName}. See the existing tester for the full editorial comparison.`:'No tool in our editorial library matches this purchase.';
 }).catch(()=>{});
}
function renderHistory(){
 $('history').innerHTML=history.length?history.map((item,i)=>`<article class="historyItem"><strong>${esc(item.result.verdict?.decision)} · ${esc(item.question)}</strong><p class="hint">${esc(new Date(item.created_at).toLocaleString())}</p>${journalStatus(item)}<button class="secondary" data-open="${i}">Open result</button><button class="secondary" data-delete="${i}">Delete saved check</button></article>`).join(''):'<p>No saved checks yet. A completed check appears here automatically.</p>';
 document.querySelectorAll('[data-open]').forEach(button=>button.onclick=()=>{{const item=history[Number(button.dataset.open)];render(item.result,item.id,{followUp:true});}$('answer').scrollIntoView({block:'start'});});
 document.querySelectorAll('[data-delete]').forEach(button=>button.onclick=async()=>{if(!confirm('Delete this saved check? Credits are not changed.'))return;try{await api('history','DELETE',{id:history[Number(button.dataset.delete)].id,expectedUserId:account?.user?.id});await refresh();}catch(error){message(error.message);}});
}
const upload=$('screenshot'),dropzone=$('dropzone');
function uploadChanged(){
 pendingCheck=null;$('answer').textContent='';currentJournal=null;renderRun++;
 const file=upload.files[0];
 if(!file){$('preview').hidden=true;$('preview').removeAttribute('src');return;}
 if(!['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)||file.size>3000000){
  upload.value='';$('preview').hidden=true;$('preview').removeAttribute('src');
  message('Choose a PNG, JPG, WebP or GIF screenshot under 3 MB.');return;
 }
 const reader=new FileReader();
 reader.onload=()=>{if(upload.files[0]===file){$('preview').src=reader.result;$('preview').hidden=false;}};
 reader.readAsDataURL(file);
}
upload.addEventListener('change',uploadChanged);
['dragenter','dragover'].forEach(type=>dropzone.addEventListener(type,event=>{
 event.preventDefault();if(upload.disabled)return;
 if(event.dataTransfer)event.dataTransfer.dropEffect='copy';
 dropzone.classList.add('dragover');
}));
['dragleave','drop'].forEach(type=>dropzone.addEventListener(type,event=>{
 event.preventDefault();dropzone.classList.remove('dragover');
}));
dropzone.addEventListener('drop',event=>{
 if(upload.disabled||!event.dataTransfer)return;
 const file=[...event.dataTransfer.files].find(f=>f.type.startsWith('image/'));
 if(!file){message('Drop an image screenshot, not another file type.');return;}
 if(!['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)||file.size>3000000){
  message('Choose a PNG, JPG, WebP or GIF screenshot under 3 MB.');return;
 }
 const transfer=new DataTransfer();transfer.items.add(file);upload.files=transfer.files;
 uploadChanged();
});
$('question').oninput=()=>{pendingCheck=null;};
function showRepeatWarning(error){
 const matching=history.filter(item=>item.question===$('question').value);
 const previous=matching[0];
 $('answer').innerHTML=`<div class="duplicate" role="status"><p><strong>You've checked this screenshot and question in the last 24 hours.</strong> No additional credit was used.</p><p>Would you like to review a saved check or spend one credit to check again?</p><div class="row">${previous?'<button class="secondary" id="openPrevious" type="button">Open recent saved result</button>':''}<button class="secondary" id="cancelRepeat" type="button">Keep my credits</button><button id="checkAgain" type="button">Check again (uses 1 credit)</button></div></div>`;
 if(previous)$('openPrevious').onclick=()=>{render(previous.result,previous.id,{followUp:true});$('answer').scrollIntoView({block:'start'});};
 $('cancelRepeat').onclick=()=>{$('answer').textContent='Repeat check cancelled. No additional credit was used.';pendingCheck=null;};
 $('checkAgain').onclick=()=>submitCheck(true);
}
$('checkForm').onsubmit=event=>{event.preventDefault();submitCheck(false);};
async function submitCheck(confirmRepeat){
 const file=$('screenshot').files[0];if(!file||!account)return;
 if(file.size>3000000){message('Choose a screenshot under 3 MB for this pilot.');return;}
 const checkUser=account?.user?.id;const requestId=checkRequestIdFor(checkUser),sessionAtStart=sessionRun;
 $('analyze').disabled=true;$('screenshot').disabled=true;$('question').disabled=true;$('working').hidden=false;
 try{
  const image=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=reject;reader.readAsDataURL(file);});
  const result=await api('analyze','POST',{requestId,image,question:$('question').value,expectedUserId:checkUser,...(confirmRepeat?{confirmRepeat:true}:{})});
  if(sessionAtStart!==sessionRun)return;pendingCheck=null;
  if(account?.user?.id!==checkUser){message('Your account changed while this check was running. It was saved to the account that started it.');await refresh();return;}
  render(result,requestId);await refresh();
 }catch(error){
  if(error.status===409&&error.code==='repeat_confirmation_required'){
   await refresh();if(sessionAtStart===sessionRun)showRepeatWarning(error);
  }else{message(error.message);await refresh();}
 }finally{$('working').hidden=true;$('screenshot').disabled=false;$('question').disabled=false;$('analyze').disabled=!account||account.credits<1;}
}
(async()=>{
 try{setup=await api('status');offer();
  if(wrongAddress()){
   const target=setup.pilotOrigin+location.pathname+location.search;
   if(!new URLSearchParams(location.search).has('preview')){$('notice').textContent='Taking you to the pilot’s sign-in page…';location.replace(target);return;}
   $('notice').textContent='This is a preview build. Sign-in and account actions only work at the pilot’s address: ';
   const link=document.createElement('a');link.href=setup.pilotOrigin+location.pathname;link.textContent=setup.pilotOrigin+location.pathname;$('notice').append(link);
   showAccount();return;
  }
  $('email').disabled=$('password').disabled=$('login').disabled=$('signup').disabled=$('forgot').disabled=!setup.accountsConfigured;
  $('newPassword').disabled=$('saveNewPassword').disabled=!(setup.accountsConfigured&&recovery?.accessToken);
  if(recovery?.expired)message('That reset link has expired or was already used. Enter your email and choose Email me a reset link to get a new one.');
  $('notice').textContent=setup.accountsConfigured?'Private pilot: sandbox payments only. Credits and saved checks are tied to your account.':'The first-user pilot is built for review. Account and payment services have not been connected, so sign-up, sign-in and checkout are unavailable here.';
  if(setup.accountsConfigured&&!recovery?.accessToken)await refresh();else showAccount();
  if(new URLSearchParams(location.search).get('checkout'))message('Returned from checkout. Refresh your account to see credits confirmed by the payment service; this return URL does not prove payment.');
 }catch(error){$('notice').textContent='Pilot setup could not be checked. '+error.message;}
})();
