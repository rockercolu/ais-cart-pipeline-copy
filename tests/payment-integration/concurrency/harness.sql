-- Test harness for the race scenarios. Everything lives in schema "harness"; nothing here is app code.
-- Loaded after the migration. Each race starts N sessions that all wait on one advisory lock and are
-- released together, so the credit functions really run at the same moment on separate connections.
create schema harness;

-- Scenario catalogue. Scenarios 1-11 are safety checks; 90 is a control that is meant to break.
create table harness.scenario(scn int primary key, name text not null, clients int not null, is_control boolean not null);
insert into harness.scenario values
 (1,  'reserve_20x_one_credit',        20, false),
 (2,  'reserve_20x_three_credits',     20, false),
 (3,  'reserve_same_request_20x',      20, false),
 (4,  'fulfill_same_order_20x',        20, false),
 (5,  'complete_vs_release',            2, false),
 (6,  'reclaim_vs_complete',            2, false),
 (7,  'release_twice',                  2, false),
 (8,  'complete_twice',                 2, false),
 (9,  'new_account_5_fulfils',          5, false),
 (10, 'fulfil_while_reserving',        16, false),
 (11, 'same_session_two_users',         2, false),
 (90, 'reserve_without_for_update',    20, true);

create table harness.ctx(scn int, run int, start_credits int, n int);
create table harness.plan(scn int, client int, op text, usr uuid, req uuid, session_id text, primary key(scn,client));
create table harness.log(id bigserial primary key, scn int, run int, client int, op text, role_name text,
  pid int, t0 timestamptz, t1 timestamptz, outcome text, ok boolean);
create table harness.gate_log(scn int, run int, expected int, waiting_pg_locks int, waiting_pg_stat_activity int, waited_ms int);
create table harness.minseen(scn int, run int, min_credits int, max_credits int);
create table harness.runs(scn int, run int, n int, start_credits int, credits_now int, reserved int, completed int, released int,
  checks int, usage_rows int, orders_fulfilled int, purchased int, invariant_ok boolean, expectation_ok boolean,
  gate_waiting int, gate_ok boolean, max_overlap int, errors int, outcomes jsonb, primary key(scn,run));
grant usage on schema harness to service_role;
grant select on harness.ctx, harness.plan to service_role;
grant insert on harness.log to service_role;
grant usage on sequence harness.log_id_seq to service_role;

-- The two users every scenario uses (auth.users is the stand-in table from lib/bootstrap.sql).
insert into auth.users values ('11111111-1111-4111-8111-111111111111'), ('22222222-2222-4222-8222-222222222222');

-- One racing call. It runs in the worker session as service_role, the role the app uses, so the
-- migration's own grants are exercised. Errors are recorded, not raised, so one failure cannot hide the others.
create function harness.go(p_scn int, p_client int) returns text language plpgsql as $$
declare pl harness.plan; t0 timestamptz; out text; r jsonb; fp constant text := repeat('a',64);
begin
 select * into pl from harness.plan where scn=p_scn and client=p_client;
 t0 := clock_timestamp();
 begin
  case pl.op
   when 'reserve'         then r := public.pilot_reserve_check(pl.usr,pl.req,fp); out := r::text;
   when 'reserve_control' then r := ctl.reserve_without_for_update(pl.usr,pl.req,fp); out := r::text;
   when 'release'  then perform public.pilot_release_check(pl.usr,pl.req); out := 'void';
   when 'complete' then perform public.pilot_complete_check(pl.usr,pl.req,'Should I buy?','{"verdict":{"decision":"WAIT"}}'::jsonb); out := 'void';
   when 'fulfill'  then r := public.pilot_fulfill_order(pl.session_id,pl.usr,500,'usd'); out := r::text;
   when 'reclaim'  then out := 'restored=' || public.pilot_reclaim_stale(pl.usr);
   when 'insert_order' then
     -- Same insert as aiscart/pilot.py checkout() (line 197): on conflict the second writer is ignored.
     insert into public.pilot_orders(session_id,user_id,request_id,amount,currency,credits)
       values(pl.session_id,pl.usr,pl.req,500,'usd',10) on conflict(session_id) do nothing;
     out := 'inserted=' || found;
  end case;
 exception when others then out := 'ERR ' || sqlstate || ': ' || sqlerrm;
 end;
 insert into harness.log(scn,run,client,op,role_name,pid,t0,t1,outcome,ok)
  select p_scn,(select run from harness.ctx),p_client,pl.op,current_user,pg_backend_pid(),t0,clock_timestamp(),out,out not like 'ERR%';
 return out;
end $$;

-- Reset data and build the plan for one run. Run as the superuser.
create function harness.setup(p_scn int, p_run int) returns void language plpgsql as $$
declare u1 constant uuid := '11111111-1111-4111-8111-111111111111'; u2 constant uuid := '22222222-2222-4222-8222-222222222222';
 fp constant text := repeat('a',64); resv constant uuid := 'aaaaaaaa-0000-4000-8000-000000000001';
 cr int; n int;
begin
 -- Journal FKs join saved checks; reset the explicitly named dependent test
 -- tables in the same statement. Keep compatibility with pre-journal APP_DIRs.
 if to_regclass('public.journal_header') is not null then
  execute 'truncate public.journal_purchase, public.journal_entry, public.journal_header, public.pilot_reversal_sources, public.pilot_accounts, public.pilot_inventory, public.pilot_checks, public.pilot_usage, public.pilot_orders';
 else
  truncate public.pilot_reversal_sources, public.pilot_accounts, public.pilot_inventory, public.pilot_checks, public.pilot_usage, public.pilot_orders;
 end if;
 truncate harness.ctx, harness.plan;
 select clients into n from harness.scenario where scn = p_scn;
 -- Credits the account starts with. Scenarios 9 and 11 start with no account row at all.
 cr := case p_scn when 1 then 1 when 2 then 3 when 3 then 5 when 90 then 1 when 4 then 0 when 10 then 0 when 9 then 0 when 11 then 0 else 1 end;
 insert into harness.ctx values(p_scn,p_run,cr,n);
 if p_scn not in (9,11) then insert into public.pilot_accounts(user_id,credits) values(u1,cr); end if;

 if p_scn in (1,2,90) then          -- n different requests compete for the credits
  insert into harness.plan select p_scn,i,case p_scn when 90 then 'reserve_control' else 'reserve' end,u1,
   ('bbbbbbbb-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,null from generate_series(0,n-1) i;
 elsif p_scn = 3 then               -- the same request id, n times
  insert into harness.plan select 3,i,'reserve',u1,'bbbbbbbb-0000-4000-8000-000000000099'::uuid,null from generate_series(0,n-1) i;
 elsif p_scn = 4 then               -- one pending order fulfilled n times
  -- Columns as aiscart/pilot.py checkout() (line 196): session_id,user_id,request_id,amount,currency,credits.
  insert into public.pilot_orders(session_id,user_id,request_id,amount,currency,credits)
   values('cs_test_race',u1,'cccccccc-0000-4000-8000-000000000001',500,'usd',10);
  insert into harness.plan select 4,i,'fulfill',u1,null,'cs_test_race' from generate_series(0,n-1) i;
 elsif p_scn in (5,6,7,8) then      -- two calls compete for one reservation
  perform public.pilot_reserve_check(u1,resv,fp);
  if p_scn = 6 then update public.pilot_usage set created_at = now() - interval '20 minutes' where id = resv; end if;
  insert into harness.plan values
   (p_scn,0,case p_scn when 5 then 'complete' when 6 then 'reclaim' when 7 then 'release' else 'complete' end,u1,resv,null),
   (p_scn,1,case p_scn when 5 then 'release' when 6 then 'complete' when 7 then 'release' else 'complete' end,u1,resv,null);
 elsif p_scn = 9 then               -- brand-new account (no pilot_accounts row), five pending orders paid at once
  insert into public.pilot_orders(session_id,user_id,request_id,amount,currency,credits)
   select 'cs_test_new_'||i,u1,('cccccccc-1000-4000-8000-'||lpad(i::text,12,'0'))::uuid,500,'usd',10 from generate_series(1,5) i;
  insert into harness.plan select 9,i-1,'fulfill',u1,null,'cs_test_new_'||i from generate_series(1,5) i;
 elsif p_scn = 10 then              -- a 10-credit order is fulfilled while 15 checks try to reserve
  insert into public.pilot_orders(session_id,user_id,request_id,amount,currency,credits)
   values('cs_test_spend',u1,'cccccccc-2000-4000-8000-000000000001',500,'usd',10);
  insert into harness.plan values(10,0,'fulfill',u1,null,'cs_test_spend');
  insert into harness.plan select 10,i,'reserve',u1,('bbbbbbbb-2000-4000-8000-'||lpad(i::text,12,'0'))::uuid,null from generate_series(1,15) i;
 elsif p_scn = 11 then              -- two users insert an order with the same Stripe session id
  insert into harness.plan values
   (11,0,'insert_order',u1,'cccccccc-3000-4000-8000-000000000001','cs_test_same'),
   (11,1,'insert_order',u2,'cccccccc-3000-4000-8000-000000000002','cs_test_same');
 end if;
end $$;

-- Wait until p_n sessions are blocked on the advisory lock, record how many really were (the evidence
-- that the calls start together), then release them all at once.
create function harness.gate(p_n int, p_timeout_s int) returns int language plpgsql as $$
declare c int := 0; a int := 0; t timestamptz := clock_timestamp(); s int; r int;
 db oid := (select oid from pg_database where datname = current_database());
begin
 loop
  select count(*) into c from pg_locks where locktype='advisory' and database=db and objid=4242 and classid=0 and not granted;
  exit when c >= p_n or clock_timestamp() > t + make_interval(secs => p_timeout_s);
  perform pg_sleep(0.02);
 end loop;
 perform pg_stat_clear_snapshot();
 select count(*) into a from pg_stat_activity
  where datname=current_database() and application_name='race' and wait_event_type='Lock' and wait_event='advisory' and state='active';
 select scn,run into s,r from harness.ctx;
 insert into harness.gate_log values(s,r,p_n,c,a,round(extract(epoch from clock_timestamp()-t)*1000)::int);
 perform pg_advisory_unlock(4242);
 return c;
end $$;

-- Samples the balance while a race runs, to catch a transient negative value (scenario 10).
create function harness.watch_balance(p_seconds int) returns void language plpgsql as $$
declare t timestamptz := clock_timestamp(); mn int; mx int; lo int; hi int; s int; r int;
begin
 select scn,run into s,r from harness.ctx;
 loop
  select min(credits),max(credits) into lo,hi from public.pilot_accounts;
  if lo is not null then mn := least(coalesce(mn,lo),lo); mx := greatest(coalesce(mx,hi),hi); end if;
  exit when clock_timestamp() > t + make_interval(secs => p_seconds);
  perform pg_sleep(0.002);
 end loop;
 insert into harness.minseen values(s,r,mn,mx);
end $$;

-- Check the accounting invariant and the scenario's expected outcome for the run just executed.
-- Invariant: start + credits bought - credits now = credits held by reservations (reserved + completed),
-- one saved check per completed reservation, and the balance never below zero.
create function harness.verify() returns void language plpgsql as $$
declare x harness.ctx; cn int; rs int; cp int; rl int; ck int; ur int; of int; pu int; nord int; nacc int;
 inv boolean; ex boolean; gw int; gok boolean; mo int; er int; oc jsonb; nnew int; nful int; nno int; mn int;
begin
 select * into x from harness.ctx;
 select count(*),min(credits) into nacc,cn from public.pilot_accounts;
 select count(*) filter(where status='reserved'),count(*) filter(where status='completed'),count(*) filter(where status='released'),count(*)
  into rs,cp,rl,ur from public.pilot_usage;
 select count(*) into ck from public.pilot_checks;
 select count(*) filter(where fulfilled),coalesce(sum(credits) filter(where fulfilled),0),count(*) into of,pu,nord from public.pilot_orders;
 inv := (x.start_credits + pu - coalesce(cn,0) = rs + cp) and ck = cp and coalesce(cn,0) >= 0;
 select waiting_pg_locks, coalesce(waiting_pg_locks >= x.n and waiting_pg_stat_activity >= x.n, false) into gw,gok
  from harness.gate_log where scn=x.scn and run=x.run;
 gok := coalesce(gok,false);
 -- Peak number of calls in flight at the same time, from the call start/end timestamps.
 select coalesce(max(c),0) into mo from (select sum(d) over (order by t,d) c from
   (select t0 t,1 d from harness.log where scn=x.scn and run=x.run union all select t1,-1 from harness.log where scn=x.scn and run=x.run) e) q;
 select jsonb_object_agg(k,v) into oc from (select op||':'||outcome k,count(*) v from harness.log where scn=x.scn and run=x.run group by 1) g;
 select count(*) filter(where not ok) into er from harness.log where scn=x.scn and run=x.run;
 select count(*) filter(where outcome like '%reserved_new%'), count(*) filter(where outcome like '%"already_fulfilled": false%'),
        count(*) filter(where outcome like '%no_credits%')
  into nnew,nful,nno from harness.log where scn=x.scn and run=x.run;
 select min_credits into mn from harness.minseen where scn=x.scn and run=x.run;
 ex := case x.scn
  -- Reserve scenarios are also "clean": every loser gets a normal no_credits answer, never a raw
  -- database error (er=0). Without the row lock the balance CHECK still prevents a negative balance,
  -- but callers hit constraint errors, which is the regression this catches.
  when 1  then nnew=1 and nno=x.n -1 and cn=0 and ur=1 and er=0   -- 1 credit, 20 reserves: 1 succeeds, 19 no_credits
  when 2  then nnew=3 and nno=x.n -3 and cn=0 and ur=3 and er=0   -- 3 credits: 3 succeed, 17 no_credits
  when 3  then nnew=1 and cn=4 and ur=1 and er=0                           -- same request id x20: charged once
  when 4  then nful=1 and cn=10 and of=1                   -- one order, 20 fulfils: credited once
  when 5  then (cp=1 and cn=0 and ck=1 and rl=0 and er=0)  -- complete won; release did nothing
            or (rl=1 and cn=1 and ck=0 and cp=0 and er=1)  -- release won; complete found no reservation
  when 6  then er<=1 and ((rl=1 and cn=1 and ck=0 and cp=0 and exists(select 1 from harness.log where scn=6 and run=x.run and outcome='restored=1'))
                       or (cp=1 and cn=0 and ck=1 and rl=0 and exists(select 1 from harness.log where scn=6 and run=x.run and outcome='restored=0')))
  when 7  then er=0 and cn=1 and rl=1 and cp=0 and ck=0    -- two releases refund once
  when 8  then er=1 and cn=0 and cp=1 and ck=1 and rl=0    -- two completes: one wins, one raises
  when 9  then er=0 and nacc=1 and cn=50 and of=5 and nful=5 and nord=5
  when 10 then er=0 and nnew<=10 and cn>=0 and cn=10-nnew and inv and coalesce(mn,0)>=0 and ur=nnew
  when 11 then (select count(*) from public.pilot_orders where session_id='cs_test_same')=1 and er=0
  when 90 then nnew=1 and nno=x.n -1 and cn=0 and ur=1 and er=0   -- same clean check as scenario 1; the control must fail it
 end;
 insert into harness.runs values(x.scn,x.run,x.n,x.start_credits,cn,rs,cp,rl,ck,ur,of,pu,inv,coalesce(ex,false),gw,gok,mo,er,oc);
end $$;

-- One result line per scenario: status and text. A race whose gate did not hold N waiters at release
-- did not run simultaneously, so it counts as a failure even if the numbers add up.
create function harness.summary(p_controls boolean) returns table(status text, line text) language sql as $$
 with a as (
  select s.scn, s.name, s.is_control, count(r.*) runs,
         count(*) filter (where r.invariant_ok) inv_ok, count(*) filter (where r.expectation_ok) exp_ok,
         count(*) filter (where r.gate_ok) gate_ok, min(r.gate_waiting) min_wait, min(r.max_overlap) min_overlap,
         max(r.errors) max_err, s.clients
  from harness.scenario s left join harness.runs r using (scn)
  where s.is_control = p_controls group by s.scn, s.name, s.is_control, s.clients)
 select case
   when runs = 0 then 'FAIL'
   when not is_control then case when inv_ok=runs and exp_ok=runs and gate_ok=runs then 'PASS' else 'FAIL' end
   else case when inv_ok=runs and exp_ok<runs and max_err>0 then 'CONTROL OK' else 'FAIL' end end,
  case
   when runs = 0 then format('%s: no runs recorded', name)
   when not is_control then format('%-30s %s/%s runs ok | released with %s/%s calls waiting, overlap min %s | most calls that raised an error in one run: %s | invariant held %s/%s',
        name, exp_ok, runs, min_wait, clients, min_overlap, max_err, inv_ok, runs)
   when inv_ok=runs and exp_ok<runs and max_err>0 then
        format('%-30s broke as expected: balance rule held in %s/%s runs, clean-behaviour check failed in %s/%s (raw errors up to %s); released with %s/%s waiting',
        name, inv_ok, runs, runs-exp_ok, runs, max_err, min_wait, clients)
   else format('%-30s did NOT break as expected (invariant held %s/%s, clean check failed %s/%s, max errors %s): the tests may be blind',
        name, inv_ok, runs, runs-exp_ok, runs, max_err) end
 from a order by scn;
$$;
