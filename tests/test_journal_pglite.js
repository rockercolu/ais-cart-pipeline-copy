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
 for(const file of ['001_first_user_pilot.sql','003_ad_usage_limit.sql','004_credit_history_refunds.sql','005_decision_journal.sql','20261210134524_shared_api_limit.sql','20261210134932_payment_restoration.sql'])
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
