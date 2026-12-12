-- Decision journal (Vincen MVP). Additive only: no existing table is altered.
-- Run after 001, 003 and 004. Safe to run more than once.
--
-- Three tables and one view. The header is an immutable snapshot of a real
-- completed pilot check. Entries are append-only. A purchase report is a
-- separate record; only an explicit confirm may add one tool to inventory.
begin;

create table if not exists public.journal_header (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id) on delete cascade,
 check_id uuid not null references public.pilot_checks(id) on delete cascade,
 question text not null,
 verdict text not null,
 advice_snapshot jsonb not null,
 advice_engine text,
 advice_prompt_version text,
 missing_evidence jsonb,
 created_at timestamptz not null default now(),
 version integer not null default 1,
 unique(user_id, check_id)
);
create index if not exists journal_header_user on public.journal_header(user_id, created_at desc);

create table if not exists public.journal_entry (
 id uuid primary key default gen_random_uuid(),
 journal_id uuid not null references public.journal_header(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 kind text not null check (kind in ('intention','action','task_result','note','correction')),
 value text,
 payload jsonb not null default '{}'::jsonb,
 supersedes uuid references public.journal_entry(id),
 idempotency_key text not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(journal_id, idempotency_key)
);
create index if not exists journal_entry_journal on public.journal_entry(journal_id, created_at, id);

create table if not exists public.journal_purchase (
 id uuid primary key default gen_random_uuid(),
 journal_id uuid not null references public.journal_header(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 tool_name text not null check (length(btrim(tool_name)) between 1 and 60),
 status text not null check (status in ('reported','confirmed','declined')),
 inventory_revision integer,
 idempotency_key text not null,
 result jsonb,
 created_at timestamptz not null default now(),
 resolved_at timestamptz,
 unique(journal_id, idempotency_key)
);
create index if not exists journal_purchase_journal on public.journal_purchase(journal_id, created_at desc);

alter table public.journal_header enable row level security;
alter table public.journal_entry enable row level security;
alter table public.journal_purchase enable row level security;
revoke all on public.journal_header, public.journal_entry, public.journal_purchase from public, anon, authenticated;
grant all on public.journal_header, public.journal_entry, public.journal_purchase to service_role;

-- The advice snapshot is immutable. Any UPDATE of a snapshot column raises;
-- only the version counter may move, and it moves by one.
create or replace function public.journal_header_immutable() returns trigger
language plpgsql set search_path=public as $$
begin
 if new.user_id is distinct from old.user_id
    or new.check_id is distinct from old.check_id
    or new.question is distinct from old.question
    or new.verdict is distinct from old.verdict
    or new.advice_snapshot is distinct from old.advice_snapshot
    or new.advice_engine is distinct from old.advice_engine
    or new.advice_prompt_version is distinct from old.advice_prompt_version
    or new.missing_evidence is distinct from old.missing_evidence
    or new.created_at is distinct from old.created_at then
  raise exception 'journal advice is immutable' using errcode='P0001';
 end if;
 new.version := old.version + 1;
 return new;
end $$;
drop trigger if exists journal_header_immutable on public.journal_header;
create trigger journal_header_immutable before update on public.journal_header
for each row execute function public.journal_header_immutable();

-- Entries are append-only. There is no update or delete path, even for the
-- service role; a correction is a new row that supersedes an older one.
-- Deleting the parent saved check/account still cascades through the journal.
create or replace function public.journal_entry_append_only() returns trigger
language plpgsql set search_path=public as $$
begin
 if TG_OP='DELETE' and not exists (select 1 from public.journal_header where id=OLD.journal_id) then
  return OLD;
 end if;
 raise exception 'journal entries are append-only' using errcode='P0001';
end $$;
drop trigger if exists journal_entry_append_only on public.journal_entry;
create trigger journal_entry_append_only before update or delete on public.journal_entry
for each row execute function public.journal_entry_append_only();

-- Current effective intention / action / task result per journal. A lateral
-- join picks the latest entry that no other entry supersedes. The *_silent
-- flags make "no entry" queryable as distinct from an explicit 'unknown'.
create or replace view public.journal_current as
select h.id as journal_id, h.user_id,
       i.value as intention, (i.id is null) as intention_silent, i.id as intention_entry_id,
       a.value as action, (a.id is null) as action_silent, a.id as action_entry_id,
       t.value as task_result, (t.id is null) as task_result_silent, t.id as task_result_entry_id,
       greatest(i.created_at, a.created_at, t.created_at) as latest_entry_at
from public.journal_header h
left join lateral (
 select e.* from public.journal_entry e
 where e.journal_id=h.id and e.kind='intention'
   and not exists (select 1 from public.journal_entry s where s.supersedes=e.id)
 order by e.created_at desc, e.id desc limit 1
) i on true
left join lateral (
 select e.* from public.journal_entry e
 where e.journal_id=h.id and e.kind='action'
   and not exists (select 1 from public.journal_entry s where s.supersedes=e.id)
 order by e.created_at desc, e.id desc limit 1
) a on true
left join lateral (
 select e.* from public.journal_entry e
 where e.journal_id=h.id and e.kind='task_result'
   and not exists (select 1 from public.journal_entry s where s.supersedes=e.id)
 order by e.created_at desc, e.id desc limit 1
) t on true;
revoke all on public.journal_current from public, anon, authenticated;
grant select on public.journal_current to service_role;

-- Open a journal from a real completed check. pilot_checks only contains
-- successful completions, so that table is the gate. The unique (user_id,
-- check_id) makes a replay return the same journal.
create or replace function public.journal_open(p_user uuid, p_check uuid, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare c public.pilot_checks; h public.journal_header; v_engine text; v_prompt text; v_missing jsonb;
begin
 if p_idempotency_key is null or length(btrim(p_idempotency_key))<1 or length(p_idempotency_key)>200 then
  return jsonb_build_object('ok',false,'error','invalid_request');
 end if;
 select * into c from public.pilot_checks where id=p_check and user_id=p_user;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 select * into h from public.journal_header where user_id=p_user and check_id=p_check;
 if found then return jsonb_build_object('ok',true,'journal',to_jsonb(h),'replayed',true); end if;
 select call->>'model' into v_engine
   from jsonb_array_elements(coalesce(c.result->'calls','[]'::jsonb)) call
   where call->>'step'='verdict' limit 1;
 if v_engine is null then
  select call->>'model' into v_engine
    from jsonb_array_elements(coalesce(c.result->'calls','[]'::jsonb)) call limit 1;
 end if;
 v_prompt := c.result->'versions'->>'verdict_prompt';
 v_missing := c.result->'facts'->'uncertainty_flags';
 insert into public.journal_header(user_id,check_id,question,verdict,advice_snapshot,advice_engine,advice_prompt_version,missing_evidence)
 values(p_user,p_check,c.question,coalesce(c.result->'verdict'->>'decision','UNKNOWN'),c.result,v_engine,v_prompt,v_missing)
 on conflict (user_id,check_id) do nothing
 returning * into h;
 if not found then
  select * into h from public.journal_header where user_id=p_user and check_id=p_check;
 end if;
 return jsonb_build_object('ok',true,'journal',to_jsonb(h),'replayed',false);
end $$;

create or replace function public.journal_list(p_user uuid) returns jsonb
language sql stable security definer set search_path=public as $$
 select jsonb_build_object('ok',true,'journals',coalesce(jsonb_agg(row_to_json(x) order by x.created_at desc), '[]'::jsonb))
 from (
  select h.id, h.user_id, h.check_id, h.question, h.verdict, h.advice_engine,
         h.advice_prompt_version, h.missing_evidence, h.created_at, h.version,
         v.intention, v.intention_silent, v.action, v.action_silent,
         v.task_result, v.task_result_silent,
         (select to_jsonb(p) from public.journal_purchase p
           where p.journal_id=h.id order by p.created_at desc, p.id desc limit 1) as purchase
  from public.journal_header h
  left join public.journal_current v on v.journal_id=h.id
  where h.user_id=p_user
 ) x;
$$;

create or replace function public.journal_get(p_user uuid, p_journal uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare h public.journal_header; v public.journal_current; e jsonb; p jsonb;
begin
 select * into h from public.journal_header where id=p_journal and user_id=p_user;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 select * into v from public.journal_current where journal_id=p_journal and user_id=p_user;
 select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at, x.id), '[]'::jsonb) into e
   from public.journal_entry x where x.journal_id=p_journal and x.user_id=p_user;
 select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at, x.id), '[]'::jsonb) into p
   from public.journal_purchase x where x.journal_id=p_journal and x.user_id=p_user;
 return jsonb_build_object('ok',true,'journal',jsonb_build_object(
   'header',to_jsonb(h),'current',to_jsonb(v),'entries',e,'purchases',p));
end $$;

create or replace function public.journal_set_intention(p_user uuid, p_journal uuid, p_value text, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare h public.journal_header; e public.journal_entry; prev public.journal_entry;
begin
 if p_value not in ('plan_to_buy','try_owned','wait','not_sure') then
  return jsonb_build_object('ok',false,'error','invalid_intention');
 end if;
 if p_idempotency_key is null or length(btrim(p_idempotency_key))<1 or length(p_idempotency_key)>200 then
  return jsonb_build_object('ok',false,'error','invalid_request');
 end if;
 select * into h from public.journal_header where id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 select * into e from public.journal_entry where journal_id=p_journal and idempotency_key=p_idempotency_key;
 if found then return jsonb_build_object('ok',true,'entry',to_jsonb(e),'replayed',true); end if;
 select * into prev from public.journal_entry e2
  where e2.journal_id=p_journal and e2.kind='intention'
    and not exists (select 1 from public.journal_entry s where s.supersedes=e2.id)
  order by e2.created_at desc, e2.id desc limit 1;
 insert into public.journal_entry(journal_id,user_id,kind,value,payload,supersedes,idempotency_key)
 values(p_journal,p_user,'intention',p_value,'{}'::jsonb,prev.id,p_idempotency_key)
 returning * into e;
 return jsonb_build_object('ok',true,'entry',to_jsonb(e),'replayed',false);
end $$;

-- Action and task result are independent. Either may be supplied alone; a
-- task result is accepted with no action and no intention. A correction adds
-- a new row that supersedes the old one and keeps the original.
create or replace function public.journal_record_outcome(p_user uuid, p_journal uuid, p_action text, p_task_result text, p_note text, p_idempotency_key text, p_correction boolean default false) returns jsonb
language plpgsql security definer set search_path=public as $$
declare h public.journal_header; e public.journal_entry; prev public.journal_entry; out_entries jsonb := '[]'::jsonb; k text;
begin
 if p_action is not null and p_action not in ('bought_recommended','used_owned','bought_other','postponed','took_action','no_action','unknown') then
  return jsonb_build_object('ok',false,'error','invalid_action');
 end if;
 if p_task_result is not null and p_task_result not in ('success','partly','not_success','not_tried','no_longer_needed','unknown') then
  return jsonb_build_object('ok',false,'error','invalid_task_result');
 end if;
 if p_note is not null and length(p_note)>2000 then
  return jsonb_build_object('ok',false,'error','invalid_note');
 end if;
 if p_action is null and p_task_result is null and (p_note is null or btrim(p_note)='') then
  return jsonb_build_object('ok',false,'error','empty_outcome');
 end if;
 if p_idempotency_key is null or length(btrim(p_idempotency_key))<1 or length(p_idempotency_key)>200 then
  return jsonb_build_object('ok',false,'error','invalid_request');
 end if;
 select * into h from public.journal_header where id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 if p_action is not null then
  k := p_idempotency_key || ':action';
  select * into e from public.journal_entry where journal_id=p_journal and idempotency_key=k;
  if not found then
   select * into prev from public.journal_entry e2
    where e2.journal_id=p_journal and e2.kind='action'
      and not exists (select 1 from public.journal_entry s where s.supersedes=e2.id)
    order by e2.created_at desc, e2.id desc limit 1;
   insert into public.journal_entry(journal_id,user_id,kind,value,payload,supersedes,idempotency_key)
   values(p_journal,p_user,'action',p_action,'{}'::jsonb,case when p_correction then prev.id else null end,k) returning * into e;
  end if;
  out_entries := out_entries || jsonb_build_array(to_jsonb(e));
 end if;
 if p_task_result is not null then
  k := p_idempotency_key || ':task_result';
  select * into e from public.journal_entry where journal_id=p_journal and idempotency_key=k;
  if not found then
   select * into prev from public.journal_entry e2
    where e2.journal_id=p_journal and e2.kind='task_result'
      and not exists (select 1 from public.journal_entry s where s.supersedes=e2.id)
    order by e2.created_at desc, e2.id desc limit 1;
   insert into public.journal_entry(journal_id,user_id,kind,value,payload,supersedes,idempotency_key)
   values(p_journal,p_user,'task_result',p_task_result,'{}'::jsonb,prev.id,k) returning * into e;
  end if;
  out_entries := out_entries || jsonb_build_array(to_jsonb(e));
 end if;
 if p_note is not null and btrim(p_note)<>'' then
  k := p_idempotency_key || ':note';
  select * into e from public.journal_entry where journal_id=p_journal and idempotency_key=k;
  if not found then
   insert into public.journal_entry(journal_id,user_id,kind,value,payload,supersedes,idempotency_key)
   values(p_journal,p_user,'note',btrim(p_note),'{}'::jsonb,null,k) returning * into e;
  end if;
  out_entries := out_entries || jsonb_build_array(to_jsonb(e));
 end if;
 if p_correction then
  k := p_idempotency_key || ':correction';
  select * into e from public.journal_entry where journal_id=p_journal and idempotency_key=k;
  if not found then
   insert into public.journal_entry(journal_id,user_id,kind,value,payload,supersedes,idempotency_key)
   values(p_journal,p_user,'correction','corrected',jsonb_build_object('action',p_action,'task_result',p_task_result),null,k) returning * into e;
  end if;
  out_entries := out_entries || jsonb_build_array(to_jsonb(e));
 end if;
 return jsonb_build_object('ok',true,'entries',out_entries);
end $$;

create or replace function public.journal_purchase_report(p_user uuid, p_journal uuid, p_tool_name text, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare h public.journal_header; p public.journal_purchase; v_name text;
begin
 v_name := btrim(coalesce(p_tool_name,''));
 if length(v_name)<1 then return jsonb_build_object('ok',false,'error','invalid_request'); end if;
 if length(v_name)>60 then return jsonb_build_object('ok',false,'error','name_too_long'); end if;
 if p_idempotency_key is null or length(btrim(p_idempotency_key))<1 or length(p_idempotency_key)>200 then
  return jsonb_build_object('ok',false,'error','invalid_request');
 end if;
 select * into h from public.journal_header where id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 select * into p from public.journal_purchase where journal_id=p_journal and idempotency_key=p_idempotency_key;
 if found then return jsonb_build_object('ok',true,'purchase',to_jsonb(p),'replayed',true); end if;
 insert into public.journal_purchase(journal_id,user_id,tool_name,status,idempotency_key)
 values(p_journal,p_user,v_name,'reported',p_idempotency_key) returning * into p;
 return jsonb_build_object('ok',true,'purchase',to_jsonb(p),'replayed',false);
end $$;

-- Confirm is the only path that adds a tool. It locks the journal and the
-- inventory row, checks the caller's expected revision, and calls the existing
-- pilot_set_inventory so the same 30-name / revision rules apply. A stale
-- revision returns a typed error before any write.
create or replace function public.journal_purchase_confirm(p_user uuid, p_journal uuid, p_purchase uuid, p_tool_name text, p_expected_revision integer, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare h public.journal_header; p public.journal_purchase; inv public.pilot_inventory; v_name text; v_tools jsonb; v_rev integer; v_new jsonb;
begin
 v_name := btrim(coalesce(p_tool_name,''));
 if length(v_name)<1 then return jsonb_build_object('ok',false,'error','invalid_request'); end if;
 if length(v_name)>60 then return jsonb_build_object('ok',false,'error','name_too_long'); end if;
 if p_expected_revision is null or p_expected_revision<0 then return jsonb_build_object('ok',false,'error','invalid_request'); end if;
 select * into h from public.journal_header where id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 select * into p from public.journal_purchase where id=p_purchase and journal_id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 if p.status='confirmed' then return jsonb_build_object('ok',true,'purchase',to_jsonb(p),'inventory',p.result->'inventory','replayed',true); end if;
 if p.status='declined' then return jsonb_build_object('ok',false,'error','invalid_state'); end if;
 select * into inv from public.pilot_inventory where user_id=p_user for update;
 if found then v_rev := inv.revision; v_tools := inv.tools; else v_rev := 0; v_tools := '[]'::jsonb; end if;
 if v_rev <> p_expected_revision then return jsonb_build_object('ok',false,'error','stale_revision'); end if;
 if not (v_tools ? v_name) and jsonb_array_length(v_tools) >= 30 then return jsonb_build_object('ok',false,'error','inventory_full'); end if;
 if not (v_tools ? v_name) then
  v_tools := v_tools || to_jsonb(v_name);
  v_new := public.pilot_set_inventory(p_user, v_tools, p_expected_revision);
 else
  v_new := to_jsonb(inv);
 end if;
 update public.journal_purchase set status='confirmed', tool_name=v_name, inventory_revision=(v_new->>'revision')::integer, resolved_at=now(),
   result=jsonb_build_object('purchase',jsonb_build_object('id',p.id,'journal_id',p.journal_id,'user_id',p.user_id,'tool_name',v_name,'status','confirmed','inventory_revision',(v_new->>'revision')::integer,'idempotency_key',p.idempotency_key,'created_at',p.created_at,'resolved_at',now()),'inventory',v_new)
 where id=p.id returning * into p;
 return jsonb_build_object('ok',true,'purchase',to_jsonb(p),'inventory',v_new,'replayed',false);
end $$;

create or replace function public.journal_purchase_decline(p_user uuid, p_journal uuid, p_purchase uuid, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare h public.journal_header; p public.journal_purchase;
begin
 select * into h from public.journal_header where id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 select * into p from public.journal_purchase where id=p_purchase and journal_id=p_journal and user_id=p_user for update;
 if not found then return jsonb_build_object('ok',false,'error','not_found'); end if;
 if p.status='declined' then return jsonb_build_object('ok',true,'purchase',to_jsonb(p),'replayed',true); end if;
 if p.status='confirmed' then return jsonb_build_object('ok',false,'error','invalid_state'); end if;
 update public.journal_purchase set status='declined', resolved_at=now(),
   result=jsonb_build_object('purchase',jsonb_build_object('id',p.id,'journal_id',p.journal_id,'user_id',p.user_id,'tool_name',p.tool_name,'status','declined','inventory_revision',p.inventory_revision,'idempotency_key',p.idempotency_key,'created_at',p.created_at,'resolved_at',now()))
 where id=p.id returning * into p;
 return jsonb_build_object('ok',true,'purchase',to_jsonb(p),'replayed',false);
end $$;

revoke all on function public.journal_open(uuid,uuid,text), public.journal_list(uuid), public.journal_get(uuid,uuid),
 public.journal_set_intention(uuid,uuid,text,text), public.journal_record_outcome(uuid,uuid,text,text,text,text,boolean),
 public.journal_purchase_report(uuid,uuid,text,text), public.journal_purchase_confirm(uuid,uuid,uuid,text,integer,text),
 public.journal_purchase_decline(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.journal_open(uuid,uuid,text), public.journal_list(uuid), public.journal_get(uuid,uuid),
 public.journal_set_intention(uuid,uuid,text,text), public.journal_record_outcome(uuid,uuid,text,text,text,text,boolean),
 public.journal_purchase_report(uuid,uuid,text,text), public.journal_purchase_confirm(uuid,uuid,uuid,text,integer,text),
 public.journal_purchase_decline(uuid,uuid,uuid,text) to service_role;

commit;
