'use strict';
// Decision Journal migration against a real Postgres engine (PGlite): answers, order rules, inventory confirmation,
// ownership, deletion and row-level security. No doubles for the database logic.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');
const OWNER='11111111-1111-4111-8111-111111111111', OTHER='22222222-2222-4222-8222-222222222222';
const CHECK='a1111111-1111-4111-8111-111111111111', CHECK2='a2222222-2222-4222-8222-222222222222', THEIRS='b1111111-1111-4111-8111-111111111111';
(async()=>{
 const db=new PGlite();let passed=0;
 const ok=(name,value)=>{assert.ok(value,name);passed++;console.log('PASS',name);};
 const q=(sql,params)=>db.query(sql,params);
 const row=async(sql,params)=>(await q(sql,params)).rows[0];
 await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
 create schema auth; create table auth.users(id uuid primary key);
 create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
 grant usage on schema public,auth to anon,authenticated,service_role; grant execute on function auth.uid() to authenticated;
 insert into auth.users values('${OWNER}'),('${OTHER}');`);
 for(const f of ['001_first_user_pilot.sql','003_ad_usage_limit.sql','004_credit_history_refunds.sql','20261210134932_payment_restoration.sql'])
  await db.exec(fs.readFileSync('migrations/'+f,'utf8'));
 const migration=fs.readFileSync('migrations/20261212090000_decision_journal.sql','utf8');
 await db.exec(migration);await db.exec(migration);
 ok('Decision Journal migration applies after the existing ones and is safe to run again',true);
 const save=(check,kind,answer,detail={},user=OWNER,key=null)=>row('select pilot_record_decision($1,$2,$3,$4,$5,$6) as v',[user,check,kind,answer,JSON.stringify(detail),key]).then(r=>r.v);
 for(const [id,user] of [[CHECK,OWNER],[CHECK2,OWNER],[THEIRS,OTHER]])
  await q('insert into pilot_checks(id,user_id,question,result) values($1,$2,$3,$4)',[id,user,'Should I buy?',JSON.stringify({verdict:{decision:'WAIT'},facts:{merchant:{status:'observed',value:'Domainly'}}})]);

 let r=await save(CHECK,'plan','wait',{evidence:['Show the final checkout total, including any taxes and fees.'],note:'Waiting on the renewal price'});
 ok('A plan is saved beside its check with its details',r.status==='recorded'&&r.events.length===1&&r.events[0].kind==='plan'&&r.events[0].detail.evidence.length===1&&r.events[0].detail.note==='Waiting on the renewal price');
 r=await save(CHECK,'plan','buy');
 ok('The plan is answered once; a second answer is refused and the first stays',r.status==='already_answered'&&r.events.filter(e=>e.kind==='plan').length===1&&r.events[0].answer==='wait');
 r=await save(CHECK,'opinion','still_deciding');
 ok('The opinion is saved separately from the plan',r.status==='recorded'&&r.events.map(e=>e.kind).join()==='plan,opinion');
 ok('The opinion is answered once',(await save(CHECK,'opinion','confirmed')).status==='already_answered');
 ok('Nothing is recorded for a check whose questions were skipped',(await row('select count(*)::int n from pilot_decisions where check_id=$1',[CHECK2])).n===0);

 ok('Adding to owned tools is refused before a purchase is recorded',(await save(CHECK,'inventory','added',{tool:'Domainly'})).status==='purchase_not_recorded');
 r=await save(CHECK,'action','not_yet');
 ok('"Not yet" is saved as a follow-up',r.status==='recorded'&&r.events.at(-1).answer==='not_yet');
 ok('"Not yet" does not allow adding to owned tools',(await save(CHECK,'inventory','added',{tool:'Domainly'})).status==='purchase_not_recorded');
 r=await save(CHECK,'action','not_yet');
 ok('"Not yet" can be answered again later, each as its own dated row',r.status==='recorded'&&r.events.filter(e=>e.kind==='action').length===2);
 const KEY='d1111111-1111-4111-8111-111111111111';
 r=await save(CHECK,'action','not_yet',{},OWNER,KEY);
 const before=(await row('select count(*)::int n from pilot_decisions where check_id=$1',[CHECK])).n;
 r=await save(CHECK,'action','not_yet',{},OWNER,KEY);
 ok('A retried save with the same request key returns the saved answers and adds nothing',r.status==='recorded'&&r.replayed===true&&(await row('select count(*)::int n from pilot_decisions where check_id=$1',[CHECK])).n===before);
 r=await save(CHECK,'plan','buy',{},OWNER,'d2222222-2222-4222-8222-222222222222');
 ok('A new key does not get around the once-only rules',r.status==='already_answered');
 // Zero's finding: a retry that reuses the key but changed the answer must not quietly return the earlier version.
 const EDIT_KEY='d3333333-3333-4333-8333-333333333333';
 await save(CHECK2,'plan','wait',{evidence:[],note:'Ask support'},OWNER,EDIT_KEY);
 r=await save(CHECK2,'plan','wait',{evidence:[],note:'Ask support about the renewal price'},OWNER,EDIT_KEY);
 const plans=(await q('select detail from pilot_decisions where check_id=$1 and kind=$2',[CHECK2,'plan'])).rows;
 ok('An edited answer sent with the old request key is reported as changed, not as saved',r.status==='request_changed'&&plans.length===1&&plans[0].detail.note==='Ask support');
 r=await save(CHECK2,'plan','buy',{},OWNER,EDIT_KEY);
 ok('A different answer under the old request key is reported as changed too',r.status==='request_changed');
 r=await save(CHECK2,'plan','wait',{evidence:[],note:'Ask support'},OWNER,EDIT_KEY);
 ok('The exact same retry still returns the saved answer',r.status==='recorded'&&r.replayed===true);
 await q('delete from pilot_decisions where check_id=$1',[CHECK2]);
 r=await save(CHECK,'opinion','changed_terms');
 ok('The fourth opinion answer is accepted by the database (here refused only because this check already has an opinion)',r.status==='already_answered');
 r=await save(CHECK2,'opinion','changed_terms');
 ok('"It changed how I\'ll buy it" is saved as its own answer',r.status==='recorded'&&r.events.at(-1).answer==='changed_terms');
 await q('delete from pilot_decisions where check_id=$1',[CHECK2]);
 r=await save(CHECK,'action','bought');
 ok('A later "Yes, I bought it" is added without changing the earlier answers',r.status==='recorded'&&r.events.map(e=>e.answer).join()==='wait,still_deciding,not_yet,not_yet,not_yet,bought');
 ok('After "bought", the follow-up is final',(await save(CHECK,'action','decided_not')).status==='already_answered');
 ok('Nothing was added to owned tools by the purchase answer alone',(await row('select count(*)::int n from pilot_inventory where user_id=$1',[OWNER])).n===0);

 r=await save(CHECK,'inventory','added',{tool:'  Domainly  '});
 const inv=await row('select tools,revision from pilot_inventory where user_id=$1',[OWNER]);
 ok('The explicit confirmation adds the tool, creating the inventory if needed',r.status==='recorded'&&JSON.stringify(inv.tools)==='["Domainly"]'&&inv.revision===1&&r.events.at(-1).detail.tool==='Domainly'&&r.events.at(-1).detail.already_owned===false);
 ok('The inventory confirmation is recorded once',(await save(CHECK,'inventory','added',{tool:'Domainly'})).status==='already_answered');
 const INV_KEY='d4444444-4444-4444-8444-444444444444';
 await q('delete from pilot_decisions where check_id=$1 and kind=$2',[CHECK,'inventory']);
 await save(CHECK,'inventory','added',{tool:' Domainly '},OWNER,INV_KEY);
 ok('An inventory retry with the same name (spacing aside) is a retry',(await save(CHECK,'inventory','added',{tool:'Domainly'},OWNER,INV_KEY)).replayed===true);
 ok('An inventory retry with an edited name under the old key is reported as changed',(await save(CHECK,'inventory','added',{tool:'Domainly Domains'},OWNER,INV_KEY)).status==='request_changed');

 await save(CHECK2,'action','bought');
 await q('update pilot_inventory set tools=$2 where user_id=$1',[OWNER,JSON.stringify(['domainly','Canva'])]);
 r=await save(CHECK2,'inventory','added',{tool:'DOMAINLY'});
 const inv2=await row('select tools,revision from pilot_inventory where user_id=$1',[OWNER]);
 ok('A tool already owned (any letter case) is not added twice, and that is recorded',r.status==='recorded'&&JSON.stringify(inv2.tools)==='["domainly","Canva"]'&&inv2.revision===1&&r.events.at(-1).detail.already_owned===true);
 await q('delete from pilot_decisions where check_id=$1 and kind=$2',[CHECK2,'inventory']);
 await q('update pilot_inventory set tools=$2 where user_id=$1',[OWNER,JSON.stringify(Array.from({length:30},(_,i)=>'Tool '+i))]);
 ok('A full tool list (30) refuses a new tool without saving the confirmation',(await save(CHECK2,'inventory','added',{tool:'New tool'})).status==='inventory_full'
  &&(await row('select count(*)::int n from pilot_decisions where check_id=$1 and kind=$2',[CHECK2,'inventory'])).n===0);
 await q('update pilot_inventory set tools=$2,revision=5 where user_id=$1',[OWNER,JSON.stringify(['Canva'])]);
 await save(CHECK2,'inventory','added',{tool:'Notion'});
 ok('Adding a tool moves the inventory revision on, so an open tab with the old list must reload before saving',(await row('select revision from pilot_inventory where user_id=$1',[OWNER])).revision===6);
 await assert.rejects(()=>q('select pilot_set_inventory($1,$2,5)',[OWNER,JSON.stringify(['Canva'])]));
 ok('A stale inventory save after the confirmation is refused rather than dropping the new tool',true);

 ok('Another account\'s check is not found',(await save(THEIRS,'plan','buy',{},OWNER)).status==='not_found');
 ok('An unknown check is not found',(await save('c1111111-1111-4111-8111-111111111111','plan','buy')).status==='not_found');
 await assert.rejects(()=>q('insert into pilot_decisions(check_id,user_id,kind,answer) values($1,$2,$3,$4)',[CHECK2,OWNER,'plan','sell']));
 ok('Answers outside the options are refused by the table',true);
 await assert.rejects(()=>save(THEIRS,'action','maybe',{},OTHER));
 ok('The function refuses answers outside the options too',true);
 await assert.rejects(()=>q('insert into pilot_decisions(check_id,user_id,kind,answer,detail) values($1,$2,$3,$4,$5)',[CHECK2,OWNER,'opinion','confirmed','[]']));
 ok('Answer details must be an object',true);

 await save(THEIRS,'plan','look_elsewhere',{considering:'A cheaper registrar'},OTHER);
 await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${OTHER}',false);`);
 const seen=(await q('select check_id from pilot_decisions')).rows;
 ok('Row-level security: an account reads only its own journal',seen.length===1&&seen[0].check_id===THEIRS);
 await assert.rejects(()=>q('insert into pilot_decisions(check_id,user_id,kind,answer) values($1,$2,$3,$4)',[THEIRS,OTHER,'opinion','confirmed']));
 ok('Signed-in browsers cannot write journal rows directly',true);
 await assert.rejects(()=>q('select pilot_record_decision($1,$2,$3,$4,$5,null)',[OTHER,THEIRS,'opinion','confirmed','{}']));
 ok('Signed-in browsers cannot call the journal function',true);
 await db.exec('reset role; set role anon;');
 await assert.rejects(()=>q('select * from pilot_decisions'));
 await assert.rejects(()=>q('select pilot_decision_events($1,$2)',[OWNER,CHECK]));
 ok('Anonymous callers can neither read the table nor call its functions',true);
 await db.exec('reset role;');

 await q('delete from pilot_checks where id=$1',[CHECK]);
 ok('Deleting a saved check deletes its journal answers',(await row('select count(*)::int n from pilot_decisions where check_id=$1',[CHECK])).n===0);
 console.log(`\n${passed} Decision Journal database checks passed`);
})().catch(e=>{console.error(e);process.exit(1);});
