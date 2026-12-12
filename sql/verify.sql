-- One-command verification for the decision-journal migration.
-- Run against a real Postgres after migrations 001, 003, 004 and 005:
--   psql "$DATABASE_URL" -v owner='<existing auth.users id>' -v other='<existing auth.users id>' -f sql/verify.sql
-- Everything runs in one transaction and is rolled back. No existing row is altered.
\set ON_ERROR_STOP on
begin;

create temp table verify_ids(owner uuid, other uuid);
insert into verify_ids values (:'owner', :'other');

do $$
declare
  v_owner uuid;
  v_other uuid;
  v_check_a uuid := gen_random_uuid();
  v_check_b uuid := gen_random_uuid();
  v_journal_a uuid;
  v_journal_b uuid;
  v_purchase uuid;
  v_result jsonb;
  v_tools jsonb;
  v_rev integer;
  v_count integer;
  v_action text;
  v_task text;
  v_action_silent boolean;
  v_task_silent boolean;
  v_original uuid;
  v_new uuid;
  v_before jsonb;
  v_after jsonb;
  v_advice jsonb;
  v_ts timestamptz;
  v_usage_before integer;
  v_events_before integer;
  v_orders_before integer;
  v_balance_before integer;
begin
  select owner, other into v_owner, v_other from verify_ids;
  insert into public.pilot_checks(id,user_id,question,result) values
    (v_check_a,v_owner,'Should I buy?',
     '{"verdict":{"decision":"WAIT","headline":"Renewal missing"},"facts":{"merchant":{"value":"Acme"},"line_items":[{"name":{"value":"Acme Pro"}}],"uncertainty_flags":["renewal_price_not_shown"]},"calls":[{"step":"verdict","model":"muse-spark-1.3"}],"versions":{"verdict_prompt":"abc123"}}'::jsonb),
    (v_check_b,v_owner,'Should I buy the second one?',
     '{"verdict":{"decision":"BUY","headline":"Looks complete"},"facts":{"merchant":{"value":"Beta"},"line_items":[{"name":{"value":"Beta Pro"}}]},"calls":[{"step":"verdict","model":"muse-spark-1.3"}],"versions":{"verdict_prompt":"def456"}}'::jsonb);

  v_result := public.journal_open(v_owner,v_check_a,'k1');
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL open A'; end if;
  v_journal_a := (v_result->'journal'->>'id')::uuid;
  if (v_result->'journal'->>'advice_engine') <> 'muse-spark-1.3' then raise exception 'FAIL engine snapshot'; end if;
  if (v_result->'journal'->>'advice_prompt_version') <> 'abc123' then raise exception 'FAIL prompt snapshot'; end if;
  if (v_result->'journal'->'missing_evidence') <> '["renewal_price_not_shown"]'::jsonb then raise exception 'FAIL missing evidence'; end if;
  raise notice 'PASS open snapshots advice, engine, prompt and missing evidence';

  v_result := public.journal_open(v_owner,v_check_b,'k2');
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL open B'; end if;
  v_journal_b := (v_result->'journal'->>'id')::uuid;

  v_result := public.journal_open(v_other,v_check_a,'k3');
  if (v_result->>'error') <> 'not_found' then raise exception 'FAIL cross-user check'; end if;
  raise notice 'PASS cross-user check id is not found';

  v_result := public.journal_get(v_other,v_journal_a);
  if (v_result->>'error') <> 'not_found' then raise exception 'FAIL cross-user journal'; end if;
  raise notice 'PASS cross-user journal id is not found';

  v_result := public.journal_open(v_owner,v_check_a,'k1');
  if (v_result->'journal'->>'id')::uuid <> v_journal_a then raise exception 'FAIL open idempotency'; end if;
  raise notice 'PASS opening twice returns the same journal';

  select advice_snapshot into v_advice from public.journal_header where id=v_journal_a;
  begin
    update public.journal_header set advice_snapshot='{"x":1}'::jsonb where id=v_journal_a;
    raise exception 'FAIL advice update did not raise';
  exception when others then
    if sqlerrm <> 'journal advice is immutable' then raise; end if;
  end;
  if (select advice_snapshot from public.journal_header where id=v_journal_a) <> v_advice then
    raise exception 'FAIL advice changed';
  end if;
  raise notice 'PASS advice snapshot cannot be updated';

  v_result := public.journal_set_intention(v_owner,v_journal_a,'wait','i1');
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL intention'; end if;
  select intention, intention_silent into v_action, v_action_silent from public.journal_current where journal_id=v_journal_a;
  if v_action <> 'wait' or v_action_silent then raise exception 'FAIL intention view'; end if;
  raise notice 'PASS intention is accepted';

  v_result := public.journal_record_outcome(v_owner,v_journal_a,null,'success',null,'o1',false);
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL task only'; end if;
  select action, action_silent, task_result, task_result_silent
    into v_action, v_action_silent, v_task, v_task_silent
    from public.journal_current where journal_id=v_journal_a;
  if v_task <> 'success' or v_task_silent then raise exception 'FAIL task only view'; end if;
  if v_action is not null or not v_action_silent then raise exception 'FAIL action inferred'; end if;
  raise notice 'PASS task result alone leaves action silent (unknown, not no)';

  v_result := public.journal_record_outcome(v_owner,v_journal_b,'took_action',null,null,'o2',false);
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL action only'; end if;
  select action, action_silent, task_result, task_result_silent
    into v_action, v_action_silent, v_task, v_task_silent
    from public.journal_current where journal_id=v_journal_b;
  if v_action <> 'took_action' or v_action_silent then raise exception 'FAIL action only view'; end if;
  if v_task is not null or not v_task_silent then raise exception 'FAIL task inferred'; end if;
  raise notice 'PASS action alone leaves task result silent';

  v_result := public.journal_record_outcome(v_owner,v_journal_b,'no_action',null,null,'o3',false);
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL explicit no action'; end if;
  select action, action_silent into v_action, v_action_silent from public.journal_current where journal_id=v_journal_b;
  if v_action <> 'no_action' or v_action_silent then raise exception 'FAIL explicit no action view'; end if;
  raise notice 'PASS explicit no action is distinct from silence';

  select id into v_original from public.journal_entry
    where journal_id=v_journal_b and kind='action' and value='took_action';
  v_result := public.journal_record_outcome(v_owner,v_journal_b,'no_action',null,null,'o4',true);
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL correction'; end if;
  select action into v_action from public.journal_current where journal_id=v_journal_b;
  if v_action <> 'no_action' then raise exception 'FAIL correction view'; end if;
  select count(*) into v_count from public.journal_entry where journal_id=v_journal_b and kind='action';
  if v_count <> 3 then raise exception 'FAIL correction kept original'; end if;
  select id into v_new from public.journal_entry
    where journal_id=v_journal_b and kind='action' and idempotency_key='o4:action';
  if v_new is null then raise exception 'FAIL correction row missing'; end if;
  if (select supersedes from public.journal_entry where id=v_new) is null then
    raise exception 'FAIL correction supersedes link';
  end if;
  if not exists (select 1 from public.journal_entry where id=v_original and value='took_action') then
    raise exception 'FAIL original action was not retained';
  end if;
  raise notice 'PASS correction supersedes and keeps the original';

  insert into public.pilot_inventory(user_id,tools,revision) values(v_owner,'["Canva"]'::jsonb,1)
    on conflict(user_id) do update set tools=excluded.tools, revision=excluded.revision;
  v_result := public.journal_purchase_report(v_owner,v_journal_b,'ElevenLabs','p1');
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL purchase report'; end if;
  v_purchase := (v_result->'purchase'->>'id')::uuid;
  v_before := (select to_jsonb(i) from public.pilot_inventory i where user_id=v_owner);
  v_result := public.journal_purchase_decline(v_owner,v_journal_b,v_purchase,'p1');
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL decline'; end if;
  v_after := (select to_jsonb(i) from public.pilot_inventory i where user_id=v_owner);
  if v_before <> v_after then raise exception 'FAIL decline changed inventory'; end if;
  raise notice 'PASS decline leaves inventory byte-identical';

  v_result := public.journal_purchase_report(v_owner,v_journal_b,'ElevenLabs','p2');
  v_purchase := (v_result->'purchase'->>'id')::uuid;
  v_result := public.journal_purchase_confirm(v_owner,v_journal_b,v_purchase,'ElevenLabs',1,'p2');
  if (v_result->>'ok')::boolean is not true then raise exception 'FAIL confirm'; end if;
  select tools, revision into v_tools, v_rev from public.pilot_inventory where user_id=v_owner;
  if v_tools <> '["Canva","ElevenLabs"]'::jsonb or v_rev <> 2 then raise exception 'FAIL confirm inventory'; end if;
  v_result := public.journal_purchase_confirm(v_owner,v_journal_b,v_purchase,'ElevenLabs',1,'p2');
  if (v_result->>'replayed')::boolean is not true then raise exception 'FAIL confirm replay'; end if;
  select tools, revision into v_tools, v_rev from public.pilot_inventory where user_id=v_owner;
  if v_tools <> '["Canva","ElevenLabs"]'::jsonb or v_rev <> 2 then raise exception 'FAIL duplicate confirm added'; end if;
  raise notice 'PASS duplicate confirm adds exactly one name and replays the original';

  v_result := public.journal_purchase_report(v_owner,v_journal_b,'Stale Tool','p3');
  v_purchase := (v_result->'purchase'->>'id')::uuid;
  v_before := (select to_jsonb(i) from public.pilot_inventory i where user_id=v_owner);
  v_result := public.journal_purchase_confirm(v_owner,v_journal_b,v_purchase,'Stale Tool',0,'p3');
  if (v_result->>'error') <> 'stale_revision' then raise exception 'FAIL stale revision'; end if;
  v_after := (select to_jsonb(i) from public.pilot_inventory i where user_id=v_owner);
  if v_before <> v_after then raise exception 'FAIL stale revision changed inventory'; end if;
  if (select status from public.journal_purchase where id=v_purchase) <> 'reported' then raise exception 'FAIL stale revision confirmed'; end if;
  raise notice 'PASS stale revision fails atomically';

  v_result := public.journal_purchase_report(v_owner,v_journal_b,repeat('x',61),'p4');
  if (v_result->>'error') <> 'name_too_long' then raise exception 'FAIL name too long'; end if;
  raise notice 'PASS name over 60 is refused';

  insert into public.pilot_inventory(user_id,tools,revision) values(v_owner,
    (select jsonb_agg('Tool '||g) from generate_series(1,30) g),3)
    on conflict(user_id) do update set tools=excluded.tools, revision=excluded.revision;
  v_result := public.journal_purchase_report(v_owner,v_journal_b,'New Tool','p5');
  v_purchase := (v_result->'purchase'->>'id')::uuid;
  v_result := public.journal_purchase_confirm(v_owner,v_journal_b,v_purchase,'New Tool',3,'p5');
  if (v_result->>'error') <> 'inventory_full' then raise exception 'FAIL inventory full'; end if;
  if jsonb_array_length((select tools from public.pilot_inventory where user_id=v_owner)) <> 30 then
    raise exception 'FAIL inventory full changed inventory';
  end if;
  raise notice 'PASS 31st name is refused';

  select count(*) into v_usage_before from public.pilot_usage;
  select count(*) into v_events_before from public.pilot_credit_events;
  select count(*) into v_orders_before from public.pilot_orders;
  select coalesce(credits,0) into v_balance_before from public.pilot_accounts where user_id=v_owner;
  v_result := public.journal_list(v_owner);
  v_result := public.journal_get(v_owner,v_journal_a);
  v_result := public.journal_set_intention(v_owner,v_journal_a,'not_sure','i9');
  v_result := public.journal_record_outcome(v_owner,v_journal_a,'no_action','not_success','note','o9',false);
  v_result := public.journal_purchase_report(v_owner,v_journal_a,'Acme Pro','p9');
  v_purchase := (v_result->'purchase'->>'id')::uuid;
  v_result := public.journal_purchase_decline(v_owner,v_journal_a,v_purchase,'p9');
  if (select count(*) from public.pilot_usage) <> v_usage_before then raise exception 'FAIL usage side effect'; end if;
  if (select count(*) from public.pilot_credit_events) <> v_events_before then raise exception 'FAIL credit event side effect'; end if;
  if (select count(*) from public.pilot_orders) <> v_orders_before then raise exception 'FAIL order side effect'; end if;
  if (select coalesce(credits,0) from public.pilot_accounts where user_id=v_owner) <> v_balance_before then
    raise exception 'FAIL balance side effect';
  end if;
  raise notice 'PASS journal actions write no usage, credit event, order or balance';

  select created_at into v_ts from public.journal_header where id=v_journal_a;
  if v_ts is null then raise exception 'FAIL header timestamp'; end if;
  select count(*) into v_count from public.journal_entry where journal_id=v_journal_a and created_at is null;
  if v_count <> 0 then raise exception 'FAIL entry timestamp'; end if;
  select count(*) into v_count from public.journal_purchase where journal_id=v_journal_b and status='confirmed' and resolved_at is null;
  if v_count <> 0 then raise exception 'FAIL purchase timestamp'; end if;
  raise notice 'PASS happy path timestamps are populated';

  select count(*) into v_count from public.journal_entry where journal_id=v_journal_a;
  v_result := public.journal_record_outcome(v_owner,v_journal_a,null,'success',null,'o1',false);
  if (select count(*) from public.journal_entry where journal_id=v_journal_a) <> v_count then
    raise exception 'FAIL idempotent replay duplicated';
  end if;
  raise notice 'PASS idempotent replay does not create a second audit entry';

  raise notice 'ALL JOURNAL SQL CHECKS PASSED';
end $$;

rollback;
