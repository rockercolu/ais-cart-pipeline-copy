'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const {PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();
 await db.exec('create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to service_role;');
 const migration=fs.readFileSync('migrations/20261210134524_shared_api_limit.sql','utf8');
 await db.exec(migration);await db.exec(migration);
 await db.exec("insert into api_model_usage values(date_trunc('hour',now())-interval '3 days',1);");
 await db.exec('set role service_role;');
 const call=async limit=>(await db.query('select api_count_model_request($1) as result',[limit])).rows[0].result;
 const results=await Promise.all(Array.from({length:20},()=>call(5)));
 assert.equal(results.filter(r=>r.allowed).length,5);
 assert.equal((await db.query('select sum(calls) as n from api_model_usage')).rows[0].n,5);
 await assert.rejects(()=>call(0));await assert.rejects(()=>call(null));
 await db.exec('reset role;');
 assert.equal((await db.query("select prosecdef from pg_proc where proname='api_count_model_request'")).rows[0].prosecdef,false);
 await db.exec("update api_model_usage set window_start=window_start-interval '1 hour'; set role service_role;");
 assert.equal((await call(5)).allowed,true);
 for(const role of ['anon','authenticated']){
  await db.exec('reset role; set role '+role+';');
  await assert.rejects(()=>call(5));
  await assert.rejects(()=>db.query('select * from api_model_usage'));
 }
 await db.close();console.log('PASS shared API SQL: rerun, ceiling, cleanup, new UTC hour, invalid limits and server-only access');
})().catch(e=>{console.error(e);process.exitCode=1;});
