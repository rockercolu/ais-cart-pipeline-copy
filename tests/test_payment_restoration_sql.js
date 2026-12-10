'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();const user='11111111-1111-4111-8111-111111111111';let serial=0;
 await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql stable as $$select null::uuid$$;grant usage on schema public,auth to anon,authenticated,service_role;insert into auth.users values('${user}');`);
 for(const f of ['001_first_user_pilot.sql','004_credit_history_refunds.sql','20261210134932_payment_restoration.sql','20261210134932_payment_restoration.sql'])await db.exec(fs.readFileSync('migrations/'+f,'utf8'));
 const row=async(sql,params)=>(await db.query(sql,params)).rows[0];
 const balance=async()=>(await row('select credits from pilot_accounts')).credits;
 const source=(id,status='succeeded',amount=500,kind='refund')=>({id,kind,status,amount});
 const sync=async(sid,sources)=>(await row('select pilot_reconcile_reversals($1,$2) as result',[sid,JSON.stringify(sources)])).result;
 const fresh=async(fulfill=true)=>{
  await db.exec('truncate pilot_reversal_sources,pilot_credit_events,pilot_checks,pilot_usage,pilot_orders,pilot_accounts restart identity cascade');
  const sid='cs_test_'+(++serial);
  await db.query('insert into pilot_accounts(user_id) values($1)',[user]);
  await db.query('insert into pilot_orders(session_id,user_id,request_id,amount,currency,credits) values($1,$2,$3,500,\'usd\',10)',[sid,user,crypto.randomUUID()]);
  if(fulfill)await db.query("select pilot_fulfill_order($1,$2,500,'usd')",[sid,user]);
  return sid;
 };
 let sid=await fresh();await sync(sid,[source('re_one')]);assert.equal(await balance(),0);
 await sync(sid,[source('re_one','failed')]);assert.equal(await balance(),10);
 await sync(sid,[source('re_one','failed')]);await sync(sid,[source('re_one','succeeded')]);assert.equal(await balance(),10);
 await sync(sid,[source('re_two','succeeded',100)]);assert.equal(await balance(),8);
 console.log('PASS full failure restores once; stale success cannot regress a failed refund; a later refund still works');
 sid=await fresh();await sync(sid,[source('re_partial','succeeded',200),source('dp_one','needs_response',500,'dispute')]);assert.equal(await balance(),0);
 await sync(sid,[source('dp_one','won',500,'dispute')]);assert.equal(await balance(),6);
 await sync(sid,[source('dp_one','needs_response',500,'dispute')]);assert.equal(await balance(),6);
 await sync(sid,[source('re_partial','failed',200)]);assert.equal(await balance(),10);
 console.log('PASS winning a dispute preserves a separate refund; failed refund later restores its remainder');
 for(const finish of ['released','completed','reserved']){
  sid=await fresh();await db.query("select pilot_adjust_credits($1,-6,'Six checks already used')",[user]);
  const id=crypto.randomUUID();await db.query('select pilot_reserve_check($1,$2,$3)',[user,id,'a'.repeat(64)]);
  await sync(sid,[source('re_hold')]);assert.equal(await balance(),0);
  if(finish==='released')await db.query('select pilot_release_check($1,$2)',[user,id]);
  if(finish==='completed')await db.query("select pilot_complete_check($1,$2,'q','{}')",[user,id]);
  const result=await sync(sid,[source('re_hold','failed')]);
  assert.equal(await balance(),finish==='released'?4:3);
  if(finish==='reserved'){
   assert.equal(result.holds_released,1);await db.query('select pilot_release_check($1,$2)',[user,id]);assert.equal(await balance(),4);
  }
  await sync(sid,[source('re_hold','failed')]);
  assert.equal((await row('select credits_reversed,held,written_off from pilot_orders')).credits_reversed,0);
  assert.equal(Number((await row('select sum(delta) as n from pilot_credit_events')).n),await balance());
 }
 console.log('PASS failed, completed and running held checks restore only unspent credits; histories add up');
 sid=await fresh(false);await sync(sid,[source('re_early')]);await sync(sid,[source('re_early','failed')]);
 assert.equal(await balance(),0);await db.query("select pilot_fulfill_order($1,$2,500,'usd')",[sid,user]);assert.equal(await balance(),10);
 await assert.rejects(()=>sync(sid,[source('re_early','failed',200)]));
 await assert.rejects(()=>sync(sid,[source('re_bad','unknown')]));
 await db.exec('set role anon');await assert.rejects(()=>sync(sid,[]));await assert.rejects(()=>db.query('select * from pilot_reversal_sources'));
 await db.exec('reset role;set role authenticated');await assert.rejects(()=>sync(sid,[]));
 await db.close();console.log('PASS before-fulfillment restoration, invalid source rejection and server-only access');
})().catch(e=>{console.error(e);process.exitCode=1;});
