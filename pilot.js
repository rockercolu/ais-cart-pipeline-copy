'use strict';
const $=id=>document.getElementById(id);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let setup=null,account=null,revision=0,inventory=[],history=[],creditEvents=null,journals=[],currentJournal=null;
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
  if(error.code==='account_changed'||error.code==='account_mismatch'||(SIGNED_OUT.includes(error.code)&&!['session','login','signup','reset','new_password'].includes(action)))setTimeout(()=>accountLost(error),0);
  throw error;
 }
 return data;
}
// Only these mean the session itself is gone. Other 401s (an account service refusing one request) are not.
const SIGNED_OUT=['sign_in_required','session_expired','invalid_identity'];
function accountLost(error){
 if(!account)return;
 const was=account.user?.email||'the previous account';
 sessionRun++;account=null;inventory=[];history=[];creditEvents=null;journals=[];currentJournal=null;renderRun++;
 $('taskLabel').value='';$('tools').value='';$('answer').textContent='';$('journalList').textContent='';$('journalDetail').hidden=true;renderHistory();renderJournalList();renderCredits();showAccount();
 if(error.code==='account_changed'||error.code==='account_mismatch'){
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
 $('signinCard').hidden=!!account||resetting;$('resetCard').hidden=!resetting;$('accountCard').hidden=!account;$('workbench').hidden=!account;$('historyCard').hidden=!account;$('journalCard').hidden=!account;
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
  // Credit history and the journal list are extra detail: if either can't load, the rest of the account still does.
  let ledger=null;try{ledger=await api('credits');}catch{}
  let journalList=null;try{journalList=await api('journal_list','POST',{expectedUserId:session.user?.id});}catch{}
  if(run!==sessionRun||seq!==refreshSeq)return;
  if(account&&account.user?.id!==session.user?.id){sessionRun++;renderRun++;currentJournal=null;$('journalDetail').hidden=true;$('answer').textContent='';$('taskLabel').value='';}
  account=session;inventory=saved.tools;revision=saved.revision;$('tools').value=inventory.join('\n');history=recent.checks;
  journals=journalList?.journals||[];renderHistory();renderJournalList();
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
$('logout').onclick=async()=>{sessionRun++;try{await api('logout','POST',{});clearAccountBrowserTools();$('taskLabel').value='';account=null;history=[];journals=[];currentJournal=null;renderRun++;$('history').textContent='';$('journalList').textContent='';$('journalDetail').hidden=true;$('answer').textContent='';$('tools').value='';$('preview').hidden=true;$('screenshot').value='';pendingCheck=null;showAccount();message('Signed out.');}catch(error){message(error.message);}};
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
 const next=[];
 if(!(facts.line_items||[]).some(item=>readableFact(item.line_total)))next.push('Capture the price and billing terms together in one photo.');
 if(!readableFact(facts.total_due_now))next.push('Show the final checkout total, including any taxes and fees.');
 const recurring=(facts.uncertainty_flags||[]).includes('renewal_price_not_shown')||(facts.line_items||[]).some(item=>/\b(month|year|annual|subscription|renew)/i.test(readableFact(item.term)))||!!readableFact(facts.trial_terms);
 const flagHold=(result.verdict_checks||[]).find(c=>!c.ok&&c.check===FLAG_CHECK)?.detail||'';
 const renewalFailed=(result.checks?.math||[]).some(c=>!c.ok&&c.check==='renewal price stated for a recurring or multi-year charge')||flagHold.includes('renewal_price_not_shown');
 if(recurring&&(!readableFact(facts.renewal_terms)||renewalFailed))next.push('For a subscription, show the renewal price and billing frequency. For a one-time purchase, show that it does not renew.');
 if(flagHold.includes('totals_do_not_add_up'))next.push('Show the items, discounts, taxes and total together so they can be added up.');
 if((facts.uncertainty_flags||[]).includes('text_cut_off'))next.push('Include the full terms in the frame. If text is washed out, retake the photo with less glare and check that the small print is readable.');
 if(!next.length)next.push('Show the terms flagged below, or verify them with the seller before paying.');
 return known+`<section><h3>What to show next</h3><ul>${next.map(x=>`<li>${esc(x)}</li>`).join('')}</ul></section>`;
}
function render(result){
 const checkId=arguments[1];
 const run=++renderRun;
 const v=result.verdict;
 $('answer').innerHTML=`<p class="decision">${esc({TRIAL:'TEST',REJECT:"DON’T BUY"}[v.decision]||v.decision)}</p><h2>${esc(v.headline)}</h2><p><strong>Due today:</strong> ${esc(result.facts?.total_due_now?.value||'Not shown')}</p>
 ${checkoutSummary(result)}<ul>${(v.check_before_buying||[]).map(x=>`<li>${esc(purchaseInstruction(x))}</li>`).join('')}</ul><div id="ownedOptions"></div><div id="practicalContext" hidden></div>${checkId?'<button type="button" class="secondary" id="resultJournal">Save to Decision Journal (optional)</button>':''}<details><summary>View evidence</summary><pre id="facts"></pre></details>`;
 if(checkId){$('resultJournal').onclick=()=>openJournal(checkId);loadPracticalContext(checkId,run,journalUid());}
 $('facts').textContent=JSON.stringify({facts:result.facts,checks:result.checks,verdict_checks:result.verdict_checks},null,2);
 fetch('/api/recommend',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pipeline:result,ownedTools:inventory})}).then(r=>r.json()).then(data=>{
  const box=$('ownedOptions');if(!box||run!==renderRun)return;
  box.textContent=data.ownedRecommendation?`You already have ${data.ownedRecommendation.toolName}.`:data.recommendation?`Related tool: ${data.recommendation.toolName}. See the existing tester for the full editorial comparison.`:'No tool in our editorial library matches this purchase.';
 }).catch(()=>{});
}
function renderHistory(){
 const journalFor=item=>journals.find(j=>j.check_id===item.id);
 $('history').innerHTML=history.length?history.map((item,i)=>`<article class="historyItem"><strong>${esc(item.result.verdict?.decision)} · ${esc(item.question)}</strong><p class="hint">${esc(new Date(item.created_at).toLocaleString())}</p><button class="secondary" data-open="${i}">Open result</button><button class="secondary" data-journal="${i}">${journalFor(item)?'Open journal':'Save to journal'}</button><button class="secondary" data-delete="${i}">Delete saved check</button></article>`).join(''):'<p>No saved checks yet. A completed check appears here automatically.</p>';
 document.querySelectorAll('[data-open]').forEach(button=>button.onclick=()=>{render(history[Number(button.dataset.open)].result,history[Number(button.dataset.open)].id);$('answer').scrollIntoView({block:'start'});});
 document.querySelectorAll('[data-journal]').forEach(button=>button.onclick=()=>openJournal(history[Number(button.dataset.journal)].id));
 document.querySelectorAll('[data-delete]').forEach(button=>button.onclick=async()=>{if(!confirm('Delete this saved check? Credits are not changed.'))return;try{await api('history','DELETE',{id:history[Number(button.dataset.delete)].id,expectedUserId:account?.user?.id});currentJournal=null;journalLoadSeq++;$('journalDetail').hidden=true;await refresh();}catch(error){message(error.message);}});
}
const upload=$('screenshot'),dropzone=$('dropzone');
function uploadChanged(){
 pendingCheck=null;$('answer').textContent='';renderRun++;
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
 if(previous)$('openPrevious').onclick=()=>{render(previous.result);$('answer').scrollIntoView({block:'start'});};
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
  if(sessionAtStart!==sessionRun){if(account&&account.user?.id!==checkUser)message('Your account changed while this check was running. It was saved to the account that started it.');return;}pendingCheck=null;
  if(account?.user?.id!==checkUser){message('Your account changed while this check was running. It was saved to the account that started it.');await refresh();return;}
  render(result,requestId);await refresh();
 }catch(error){
  if(error.status===409&&error.code==='repeat_confirmation_required'){
   await refresh();if(sessionAtStart===sessionRun)showRepeatWarning(error);
  }else{message(error.message);await refresh();}
 }finally{$('working').hidden=true;$('screenshot').disabled=false;$('question').disabled=false;$('analyze').disabled=!account||account.credits<1;}
}
const journalKeys={};
function journalKey(scope){if(!journalKeys[scope])journalKeys[scope]=crypto.randomUUID();return journalKeys[scope];}
function clearJournalKey(scope){delete journalKeys[scope];}
function journalUid(){return account?.user?.id;}
function suggestedToolName(journal){
 const facts=journal?.header?.advice_snapshot?.facts||{};
 const item=(facts.line_items||[])[0];
 return (item?.name?.value||facts.merchant?.value||'').toString();
}
function renderJournalList(){
 const box=$('journalList');
 if(!journals.length){box.innerHTML='<p class="hint">No journals yet. Use “Save to journal” on a completed check.</p>';return;}
 box.innerHTML=journals.map(j=>`<button class="journalListItem" type="button" data-journal-open="${esc(j.id)}"><strong>${esc(j.verdict)}</strong> · ${esc(j.question)}<span class="hint">${esc(new Date(j.created_at).toLocaleString())}</span></button>`).join('');
 document.querySelectorAll('[data-journal-open]').forEach(b=>b.onclick=()=>loadJournal(b.dataset.journalOpen));
}
async function openJournal(checkId){
 const run=sessionRun,uid=journalUid();
 try{const data=await api('journal_open','POST',{checkId,idempotencyKey:journalKey('open:'+checkId),expectedUserId:journalUid()});if(run!==sessionRun||uid!==journalUid())return;await loadJournal(data.journal.id);}
 catch(error){message(error.message);}
}
let journalLoadSeq=0;
async function loadJournal(journalId){
 const run=sessionRun,uid=journalUid(),seq=++journalLoadSeq;
 try{const data=await api('journal_get','POST',{journalId,expectedUserId:journalUid()});if(run!==sessionRun||uid!==journalUid()||seq!==journalLoadSeq)return;currentJournal=data.journal;renderJournalDetail();$('journalCard').hidden=false;$('journalDetail').hidden=false;$('journalCard').scrollIntoView({block:'start'});}
 catch(error){message(error.message);}
}
function renderJournalDetail(){
 const j=currentJournal;if(!j)return;
 const h=j.header||{}, c=j.current||{};
 const missing=h.missing_evidence;
 const missingHtml=missing==null?'<p class="state-unknown">Missing evidence: not recorded in the saved analysis.</p>':(Array.isArray(missing)&&missing.length?`<p>Missing evidence recorded in the saved analysis: ${missing.map(esc).join(', ')}</p>`:'<p class="state-unknown">Missing evidence: none recorded in the saved analysis.</p>');
 $('journalAdvice').innerHTML=`<p class="tag advice">● AisCart advice</p><p class="decision">${esc(h.verdict)}</p><h3>${esc(h.question)}</h3><p class="hint">Engine: ${esc(h.advice_engine||'not recorded')} · Prompt: ${esc(h.advice_prompt_version||'not recorded')} · Saved ${esc(new Date(h.created_at).toLocaleString())}</p>${missingHtml}<p class="hint">Evidence retained with this check: prices and terms are as seen then, not verified current.</p><details><summary>Preserved advice snapshot</summary><pre>${esc(JSON.stringify(h.advice_snapshot,null,2))}</pre></details>`;
 renderDecisionThread(j);renderIntention(c);renderPracticalNote(j);renderOutcome(c);renderPurchase(j);renderAudit(j);
}
// Claude walkthrough adaptation: readable evidence timeline; colours from OpenArt.
function decisionThreadHtml(j){
 const labels={intention:{plan_to_buy:'Planned to buy',try_owned:'Planned to try an owned tool',wait:'Planned to wait',not_sure:'Was not sure yet'},action:{bought_recommended:'Bought the recommended tool',used_owned:'Used an owned tool',bought_other:'Bought something else',postponed:'Postponed',took_action:'Reported another action',no_action:'Took no action',unknown:'Action unknown'},task_result:{success:'Task done',partly:'Task partly done',not_success:'Task not done',not_tried:'Task not tried yet',no_longer_needed:'Task no longer needed',unknown:'Task result unknown'}};
 const styles={intention:['intention','◆'],action:['action','✓'],task_result:['task','▲']};
 const entries=(j.entries||[]).filter(e=>styles[e.kind]);
 const corrected=new Set((j.entries||[]).filter(e=>e.supersedes).map(e=>e.supersedes));
 const stamp=value=>{const d=new Date(value||'');return Number.isNaN(d.getTime())?'Date not recorded':'Recorded '+d.toLocaleString();};
 const c=j.current||{};
 const missing=[];
 if(c.intention_silent??!entries.some(e=>e.kind==='intention'))missing.push('Intention not recorded');
 if(c.action_silent??!entries.some(e=>e.kind==='action'))missing.push('Action not recorded');
 if(c.task_result_silent??!entries.some(e=>e.kind==='task_result'))missing.push('Task result not recorded');
 return `<h3>Your decision thread</h3><p class="hint">Reports are dated when recorded. A plan is not an action; a purchase is not task success.</p><ol class="decisionThread"><li><span class="tag advice">● Original advice: ${esc(j.header?.verdict||'Not recorded')}</span><p class="hint">${esc(stamp(j.header?.created_at))}. Preserved as given, not a correctness score.</p></li>${entries.map(e=>`<li><span class="tag ${styles[e.kind][0]}">${styles[e.kind][1]} ${esc(labels[e.kind][e.value]||e.value||'Not recorded')}</span><p class="hint">${e.kind==='intention'?'Intention only':'Reported by you'} · ${esc(stamp(e.created_at))}${corrected.has(e.id)?' · Later revised; original kept':''}</p></li>`).join('')}${missing.map(text=>`<li><span class="tag unknown">? ${text}</span></li>`).join('')}</ol>`;
}
function renderDecisionThread(j){$('journalThread').innerHTML=decisionThreadHtml(j);}
// Manus V2: carry one voluntary, dated note; never infer availability or close-out.
function practicalNote(j){return (j.entries||[]).filter(e=>e.kind==='note'&&e.payload?.purpose==='practical_return').at(-1);}
function renderPracticalNote(j){
 const saved=practicalNote(j),active=saved?.payload?.active===true;
 const label=saved?.payload?.task_label||$('taskLabel').value.trim();
 $('practicalNotePanel').innerHTML=`<details><summary>A practical note for next time (optional)</summary><p class="hint">Owning a tool does not tell us whether you can use it today. Keep a short check for the same task, such as “Test the export before the deadline”. This does not record an outcome.</p><label>Task name<input id="practicalTask" maxlength="120" value="${esc(label)}"></label><label>Your note<input id="practicalText" maxlength="280" value="${esc(active?saved.value:'')}" placeholder="Check I can export today"></label><button type="button" id="keepPractical">Keep this note</button>${active?'<button type="button" class="secondary" id="retirePractical">Stop carrying this note</button>':''}</details>`;
 $('keepPractical').onclick=()=>savePracticalNote(false);
 if(active)$('retirePractical').onclick=()=>savePracticalNote(true);
}
async function savePracticalNote(retire){
 const run=sessionRun,uid=journalUid(),journalId=currentJournal?.header?.id;
 if(!uid||!journalId)return;
 const taskLabel=$('practicalTask').value.trim(),note=retire?'':$('practicalText').value.trim();
 if(!taskLabel||(!retire&&!note)){message('Add a task name and a short note, or leave this optional step.');return;}
 try{await api('journal_practical_note','POST',{journalId,taskLabel,note,idempotencyKey:journalKey('practical:'+journalId),expectedUserId:uid});
  if(run!==sessionRun||uid!==journalUid())return;
  clearJournalKey('practical:'+journalId);await loadJournal(journalId);
 }catch(error){if(run===sessionRun&&uid===journalUid())message(error.message);}
}
async function loadPracticalContext(checkId,renderAtStart,uid){
 const run=sessionRun,taskLabel=$('taskLabel').value.trim();
 if(!uid||!taskLabel)return;
 try{const data=await api('journal_context','POST',{checkId,taskLabel,expectedUserId:uid});
  if(run!==sessionRun||uid!==journalUid()||renderAtStart!==renderRun||taskLabel!==$('taskLabel').value.trim())return;
  const box=$('practicalContext'),c=data.context;if(!box||!c)return;
  box.innerHTML=`<details><summary>A note you kept for ${esc(c.taskLabel)}</summary><p>${esc(c.note)}</p><p class="hint">Kept by you on ${esc(new Date(c.recordedAt).toLocaleDateString())}. Availability may have changed. This note does not change the verdict or confirm current credits, billing, or task success.</p><button type="button" class="secondary" id="dismissPractical">Dismiss note</button></details>`;
  box.hidden=false;$('dismissPractical').onclick=()=>{box.hidden=true;};
 }catch{} // The current verdict remains usable if historical context is unavailable.
}
function renderIntention(c){
 const labels={plan_to_buy:'Plan to buy',try_owned:'Try owned',wait:'Wait',not_sure:'Not sure'};
 const current=c.intention;
 $('intentionPanel').innerHTML=`<h3>Your intention <span class="tag intention">◆ Amber</span></h3><p class="hint">Optional. Labels are proposed pending review. ${c.intention_silent?'No intention recorded yet.':'Current: '+esc(labels[current]||current)}</p><div class="chips">${Object.entries(labels).map(([v,l])=>`<button type="button" class="chip${current===v?' selected':''}" data-intention="${v}">${l}</button>`).join('')}</div>`;
 document.querySelectorAll('[data-intention]').forEach(b=>b.onclick=()=>saveIntention(b.dataset.intention));
}
function renderOutcome(c){
 const actionOptions=[['','Not answered'],['bought_recommended','Bought the recommended tool'],['used_owned','Used a tool I own'],['bought_other','Bought something else'],['postponed','Postponed'],['no_action','No action'],['took_action','Other action'],['unknown','Unknown']];
 const taskOptions=[['','Not answered'],['success','The task worked'],['partly','Partly done'],['not_success','Not done'],['not_tried','Not tried yet'],['no_longer_needed','No longer needed'],['unknown','Unknown']];
 const actionValue='';
 const taskValue='';
 $('outcomePanel').innerHTML=`<h3>Outcome <span class="tag action">✓ Green action</span> <span class="tag task">▲ Violet task result</span></h3><p class="hint">Action and task result are independent and optional. Last reported action: ${esc(c.action_silent?'Not recorded':c.action)}. Task result: ${esc(c.task_result_silent?'Not recorded':c.task_result)}. Choose only what you want to update; “Not answered” records nothing.</p><div class="outcomeGrid"><label>Action<select id="outcomeAction">${actionOptions.map(([v,l])=>`<option value="${v}"${v===actionValue?' selected':''}>${l}</option>`).join('')}</select></label><label>Task result<select id="outcomeTask">${taskOptions.map(([v,l])=>`<option value="${v}"${v===taskValue?' selected':''}>${l}</option>`).join('')}</select></label></div><label>Note (optional)<textarea id="outcomeNote" rows="2" maxlength="2000"></textarea></label><div class="buttons"><button type="button" id="saveOutcome">Save outcome</button><button type="button" class="secondary" id="correctOutcome">Save as correction</button></div>`;
 $('saveOutcome').onclick=()=>saveOutcome(false);
 $('correctOutcome').onclick=()=>saveOutcome(true);
}
function renderPurchase(j){
 const purchases=j.purchases||[];
 const latest=purchases[purchases.length-1];
 const name=latest?.tool_name||suggestedToolName(j);
 const status=latest?`<p class="hint">Latest report: ${esc(latest.status)}${latest.resolved_at?' · '+esc(new Date(latest.resolved_at).toLocaleString()):''}</p>`:'';
 const actions=latest&&latest.status==='reported'?`<div class="buttons"><button type="button" id="confirmPurchase">Confirm Add</button><button type="button" class="secondary" id="declinePurchase">Not now</button></div>`:`<div class="buttons"><button type="button" id="reportPurchase">Report purchase</button></div>`;
 $('purchasePanel').innerHTML=`<h3>Purchase report <span class="tag action">✓ Green reported action</span></h3><p class="hint">This is a separate step. Reporting does not add anything to your inventory; only Confirm Add does.</p><label>Tool name<input id="purchaseTool" maxlength="60" value="${esc(name)}"></label>${status}${actions}`;
 if($('reportPurchase'))$('reportPurchase').onclick=()=>reportPurchase();
 if($('confirmPurchase'))$('confirmPurchase').onclick=()=>confirmPurchase(latest);
 if($('declinePurchase'))$('declinePurchase').onclick=()=>declinePurchase(latest);
}
function renderAudit(j){
 const entries=j.entries||[];
 $('journalAudit').innerHTML=`<details><summary>Journal audit (${entries.length} entries, append-only)</summary><ol class="ledger">${entries.map(e=>`<li><span class="what">${esc(e.kind)}${e.value?': '+esc(e.value):''}${e.supersedes?' (supersedes '+esc(e.supersedes)+')':''}</span><span class="when">${esc(new Date(e.created_at).toLocaleString())}</span></li>`).join('')}</ol></details>`;
}
async function saveIntention(value){
 const run=sessionRun,uid=journalUid(),journalId=currentJournal?.header?.id;
 if(!uid||!journalId)return;
 try{await api('journal_intention','POST',{journalId:journalId,value,idempotencyKey:journalKey('intention:'+journalId),expectedUserId:uid});if(run!==sessionRun||uid!==journalUid())return;clearJournalKey('intention:'+journalId);await loadJournal(journalId);}
 catch(error){if(run!==sessionRun||uid!==journalUid())return;message(error.message);}
}
async function saveOutcome(correction){
 const run=sessionRun,uid=journalUid(),journalId=currentJournal?.header?.id;
 if(!uid||!journalId)return;
 const action=$('outcomeAction').value||null, taskResult=$('outcomeTask').value||null, note=$('outcomeNote').value.trim()||null;
 if(!action&&!taskResult&&!note){message('Record an action, a task result, or a note.');return;}
 try{await api('journal_outcome','POST',{journalId:journalId,action,taskResult,note,correction,idempotencyKey:journalKey('outcome:'+journalId),expectedUserId:uid});if(run!==sessionRun||uid!==journalUid())return;clearJournalKey('outcome:'+journalId);await loadJournal(journalId);}
 catch(error){if(run!==sessionRun||uid!==journalUid())return;message(error.message);}
}
async function reportPurchase(){
 const run=sessionRun,uid=journalUid(),journalId=currentJournal?.header?.id;
 if(!uid||!journalId)return;
 const toolName=$('purchaseTool').value.trim();
 if(!toolName){message('Enter a tool name.');return;}
 try{await api('journal_purchase_report','POST',{journalId:journalId,toolName,idempotencyKey:journalKey('purchase:'+journalId),expectedUserId:uid});if(run!==sessionRun||uid!==journalUid())return;await loadJournal(journalId);}
 catch(error){if(run!==sessionRun||uid!==journalUid())return;message(error.message);}
}
async function confirmPurchase(purchase){
 const run=sessionRun,uid=journalUid(),journalId=currentJournal?.header?.id;
 if(!uid||!journalId)return;
 const toolName=$('purchaseTool').value.trim();
 if(!toolName){message('Enter a tool name.');return;}
 try{await api('journal_purchase_confirm','POST',{journalId:journalId,purchaseId:purchase.id,toolName,expectedRevision:revision,idempotencyKey:journalKey('purchase:'+journalId),expectedUserId:uid});if(run!==sessionRun||uid!==journalUid())return;clearJournalKey('purchase:'+journalId);await refresh();if(run!==sessionRun||uid!==journalUid())return;await loadJournal(journalId);}
 catch(error){if(run!==sessionRun||uid!==journalUid())return;message(error.message);if(error.code==='stale_revision')await refresh();}
}
async function declinePurchase(purchase){
 const run=sessionRun,uid=journalUid(),journalId=currentJournal?.header?.id;
 if(!uid||!journalId)return;
 try{await api('journal_purchase_decline','POST',{journalId:journalId,purchaseId:purchase.id,idempotencyKey:journalKey('purchase:'+journalId),expectedUserId:uid});if(run!==sessionRun||uid!==journalUid())return;clearJournalKey('purchase:'+journalId);await loadJournal(journalId);}
 catch(error){if(run!==sessionRun||uid!==journalUid())return;message(error.message);}
}
$('journalClose').onclick=()=>{journalLoadSeq++;$('journalDetail').hidden=true;};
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
