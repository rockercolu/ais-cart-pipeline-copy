'use strict';
// Execute production SQL without requiring a separately installed Postgres server.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');
const OWNER='11111111-1111-4111-8111-111111111111', OTHER='22222222-2222-4222-8222-222222222222';
(async()=>{
 const db=new PGlite();
 try {
 await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
 create schema auth; create table auth.users(id uuid primary key);
 create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
 grant usage on schema public,auth to anon,authenticated,service_role; grant execute on function auth.uid() to authenticated;
 insert into auth.users values('${OWNER}'),('${OTHER}');`);
 for(const file of ['001_first_user_pilot.sql','003_ad_usage_limit.sql','004_credit_history_refunds.sql','005_decision_journal.sql','006_practical_return_note.sql','20261210134524_shared_api_limit.sql','20261210134932_payment_restoration.sql'])
  await db.exec(fs.readFileSync('migrations/'+file,'utf8'));
 let verify=fs.readFileSync('sql/verify.sql','utf8').replace(/^\\set.*$/mg,'').replaceAll(":'owner'",`'${OWNER}'`).replaceAll(":'other'",`'${OTHER}'`);
 await db.exec(verify);
 console.log('PASS original journal SQL verifier executes');
 const check='33333333-3333-4333-8333-333333333333';
 await db.query('insert into pilot_checks(id,user_id,question,result) values($1,$2,$3,$4)',[check,OWNER,'A task',JSON.stringify({verdict:{decision:'WAIT'}})]);
 const opened=(await db.query('select journal_open($1,$2,$3) as data',[OWNER,check,'open'])).rows[0].data;
 const journal=opened.journal.id;
 for(const [action,task] of [['used_owned','partly'],['bought_other','not_tried'],['postponed','no_longer_needed']]){
  const result=(await db.query('select journal_record_outcome($1,$2,$3,$4,null,$5,false) as data',[OWNER,journal,action,task,action])).rows[0].data;
  assert.equal(result.ok,true);
 }
 assert.equal((await db.query('select count(*)::int as n from journal_entry where journal_id=$1',[journal])).rows[0].n,6);
 assert.equal((await db.query("select count(*)::int as n from journal_entry where journal_id=$1 and kind='action' and supersedes is null",[journal])).rows[0].n,3);
 const current=(await db.query('select action,task_result from journal_current where journal_id=$1',[journal])).rows[0];
 assert.equal(current.action,'postponed');assert.equal(current.task_result,'no_longer_needed');
 console.log('PASS successive actions remain distinct; latest report is shown');
 console.log('PASS specific action/task reports preserve event history');
 await assert.rejects(()=>db.query('delete from journal_entry where journal_id=$1',[journal]),/append-only/);
 await assert.rejects(()=>db.query("update journal_entry set value='changed' where journal_id=$1",[journal]),/append-only/);
 console.log('PASS direct edits and deletes refused');
 // Manus: only an explicitly kept note for the same chosen task travels.
 const later='44444444-4444-4444-8444-444444444444';
 await db.query('insert into pilot_checks(id,user_id,question,result) values($1,$2,$3,$4)',[later,OWNER,'A different purchase',JSON.stringify({verdict:{decision:'BUY'}})]);
 const keep=async(user,jid,label,note,key)=>(await db.query('select journal_practical_note($1,$2,$3,$4,$5) as d',[user,jid,label,note,key])).rows[0].d;
 const context=async(user,id,label)=>(await db.query('select journal_context($1,$2,$3) as d',[user,id,label])).rows[0].d;
 const before=(await db.query('select advice_snapshot from journal_header where id=$1',[journal])).rows[0].advice_snapshot;
 const actionsBefore=(await db.query("select count(*)::int as n from journal_entry where kind in ('action','task_result')")).rows[0].n;
 assert.equal((await context(OWNER,later,'Export client video')).context,null);
 assert.equal((await keep(OTHER,journal,'Export client video','bad','cross-note')).error,'not_found');
 assert.equal((await keep(OWNER,journal,'Export client video','Test the export today','keep-1')).ok,true);
 await keep(OWNER,journal,'Export client video','Test the export today','keep-1');
 assert.equal((await db.query("select count(*)::int as n from journal_entry where payload->>'purpose'='practical_return'")).rows[0].n,1);
 const recalled=(await context(OWNER,later,'  EXPORT   client video  ')).context;
 assert.equal(recalled.note,'Test the export today');assert.equal(recalled.checkId,check);assert.ok(recalled.recordedAt);
 assert.equal((await context(OTHER,later,'Export client video')).error,'not_found');
 assert.equal((await context(OWNER,check,'Export client video')).context,null);
 assert.equal((await context(OWNER,later,'Export a different job')).context,null);
 assert.equal((await context(OWNER,later,'')).context,null);
 // An ordinary reflection note must never be promoted into contextual advice.
 await db.query('select journal_record_outcome($1,$2,null,null,$3,$4,false)',[OWNER,journal,'Ordinary reflection','reflection-1']);
 assert.equal((await context(OWNER,later,'Export client video')).context.note,'Test the export today');
 await keep(OWNER,journal,'Export client video','', 'retire-1');
 assert.equal((await context(OWNER,later,'Export client video')).context,null);
 assert.equal((await keep(OWNER,journal,'x','a'.repeat(281),'long')).error,'invalid_request');
 assert.deepEqual((await db.query('select advice_snapshot from journal_header where id=$1',[journal])).rows[0].advice_snapshot,before);
 assert.equal((await db.query("select count(*)::int as n from journal_entry where kind in ('action','task_result')")).rows[0].n,actionsBefore);
 assert.equal((await db.query('select count(*)::int as n from pilot_inventory')).rows[0].n,0);
 await db.exec('set role authenticated');
 await assert.rejects(()=>context(OWNER,later,'Export client video'),/permission denied/);
 await db.exec('reset role');
 await db.exec(fs.readFileSync('migrations/006_practical_return_note.sql','utf8'));
 console.log('PASS kept task note: exact opt-in scope, ownership, idempotence, retirement and no inferred outcomes');
 await db.query('delete from pilot_checks where id=$1',[check]);
 assert.equal((await db.query('select count(*)::int as n from journal_header where id=$1',[journal])).rows[0].n,0);
 assert.equal((await db.query('select count(*)::int as n from journal_entry where journal_id=$1',[journal])).rows[0].n,0);
 console.log('PASS saved-check deletion cascades through immutable journal');
 await db.query('delete from auth.users'); // harness supplies its own users
 await db.exec(fs.readFileSync('tests/payment-integration/concurrency/harness.sql','utf8'));
 await db.query('select harness.setup(1,1)');
 console.log('PASS payment race harness resets with journal foreign keys present');
 } finally {await db.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
