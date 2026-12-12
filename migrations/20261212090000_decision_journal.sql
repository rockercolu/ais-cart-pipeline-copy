-- Decision Journal (manual version): what someone planned after a check, whether it changed their mind, what they
-- later did, and whether they added the purchase to their owned tools. Apply after 004. Safe to run again.
-- Each answer is its own dated row next to the saved check, so a later answer never overwrites an earlier one.
-- A question that is skipped leaves no row. Deleting a saved check deletes its journal rows.
begin;
create table if not exists public.pilot_decisions (
 id bigint generated always as identity primary key,
 check_id uuid not null references public.pilot_checks(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 kind text not null check (kind in ('plan','opinion','action','inventory')),
 answer text not null,
 detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail)='object' and pg_column_size(detail)<8000),
 request_key uuid,
 created_at timestamptz not null default now(),
 constraint pilot_decisions_answer check (
  (kind='plan' and answer in ('wait','look_elsewhere','use_owned','buy')) or
  (kind='opinion' and answer in ('changed_mind','changed_terms','confirmed','still_deciding')) or
  (kind='action' and answer in ('bought','not_yet','decided_not')) or
  (kind='inventory' and answer='added'))
);
alter table public.pilot_decisions add column if not exists request_key uuid;
-- Rerunning this file keeps the answer list current (the fourth opinion answer was added on 2026-12-12).
alter table public.pilot_decisions drop constraint if exists pilot_decisions_answer;
alter table public.pilot_decisions add constraint pilot_decisions_answer check (
 (kind='plan' and answer in ('wait','look_elsewhere','use_owned','buy')) or
 (kind='opinion' and answer in ('changed_mind','changed_terms','confirmed','still_deciding')) or
 (kind='action' and answer in ('bought','not_yet','decided_not')) or
 (kind='inventory' and answer='added'));
-- The plan, the opinion and the inventory confirmation are answered once per check. The follow-up can be
-- answered "Not yet" more than once before a final "bought" or "decided not to".
create unique index if not exists pilot_decisions_once on public.pilot_decisions(check_id,kind) where kind in ('plan','opinion','inventory');
create index if not exists pilot_decisions_by_check on public.pilot_decisions(check_id,id);
-- A retried save (same request key) returns the saved answer instead of adding a second row.
create unique index if not exists pilot_decisions_request on public.pilot_decisions(check_id,request_key) where request_key is not null;
alter table public.pilot_decisions enable row level security;
drop policy if exists decisions_owner_read on public.pilot_decisions;
create policy decisions_owner_read on public.pilot_decisions for select to authenticated using(user_id=auth.uid());
revoke all on public.pilot_decisions from public,anon,authenticated;
grant select on public.pilot_decisions to authenticated;
grant all on public.pilot_decisions to service_role;

create or replace function public.pilot_decision_events(p_user uuid,p_check uuid) returns jsonb
language sql stable security definer set search_path=public as $$
 select coalesce(jsonb_agg(jsonb_build_object('check_id',check_id,'kind',kind,'answer',answer,'detail',detail,'created_at',created_at) order by id),'[]'::jsonb)
 from pilot_decisions where check_id=p_check and user_id=p_user
$$;

drop function if exists public.pilot_record_decision(uuid,uuid,text,text,jsonb);
create or replace function public.pilot_record_decision(p_user uuid,p_check uuid,p_kind text,p_answer text,p_detail jsonb,p_request uuid) returns jsonb
language plpgsql security definer set search_path=public as $$
declare last_action text; tool text; owned jsonb; already boolean := false; saved jsonb := coalesce(p_detail,'{}'::jsonb); prior record;
begin
 -- Lock the check so two tabs answering at once are taken one after the other.
 perform 1 from pilot_checks where id=p_check and user_id=p_user for update;
 if not found then return jsonb_build_object('status','not_found'); end if;
 -- A retry (same request key) returns the saved answer. If the retry carries a different answer or details, it is
 -- not a retry of that save, so say so instead of quietly returning the earlier version.
 if p_request is not null then
  select kind,answer,detail into prior from pilot_decisions where check_id=p_check and request_key=p_request;
  if found then
   if prior.kind=p_kind and prior.answer=p_answer and
      (case when p_kind='inventory' then prior.detail->>'tool'=btrim(coalesce(p_detail->>'tool','')) else prior.detail=coalesce(p_detail,'{}'::jsonb) end) then
    return jsonb_build_object('status','recorded','replayed',true,'events',pilot_decision_events(p_user,p_check));
   end if;
   return jsonb_build_object('status','request_changed','events',pilot_decision_events(p_user,p_check));
  end if;
 end if;
 if p_kind in ('plan','opinion','inventory') and exists(select 1 from pilot_decisions where check_id=p_check and kind=p_kind) then
  return jsonb_build_object('status','already_answered','events',pilot_decision_events(p_user,p_check));
 end if;
 select answer into last_action from pilot_decisions where check_id=p_check and kind='action' order by id desc limit 1;
 if p_kind='action' and last_action in ('bought','decided_not') then
  return jsonb_build_object('status','already_answered','events',pilot_decision_events(p_user,p_check));
 end if;
 if p_kind='inventory' then
  if last_action is distinct from 'bought' then return jsonb_build_object('status','purchase_not_recorded'); end if;
  tool := btrim(coalesce(p_detail->>'tool',''));
  if length(tool) not between 1 and 60 then raise exception 'Invalid tool name'; end if;
  select tools into owned from pilot_inventory where user_id=p_user for update;
  if owned is null then
   insert into pilot_inventory(user_id,tools) values(p_user,jsonb_build_array(tool));
  else
   already := exists(select 1 from jsonb_array_elements_text(owned) t where lower(t)=lower(tool));
   if not already then
    if jsonb_array_length(owned)>=30 then return jsonb_build_object('status','inventory_full'); end if;
    update pilot_inventory set tools=owned||jsonb_build_array(tool),revision=revision+1,updated_at=now() where user_id=p_user;
   end if;
  end if;
  saved := jsonb_build_object('tool',tool,'already_owned',already);
 end if;
 insert into pilot_decisions(check_id,user_id,kind,answer,detail,request_key) values(p_check,p_user,p_kind,p_answer,saved,p_request);
 return jsonb_build_object('status','recorded','events',pilot_decision_events(p_user,p_check));
end $$;

revoke all on function public.pilot_decision_events(uuid,uuid), public.pilot_record_decision(uuid,uuid,text,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.pilot_decision_events(uuid,uuid), public.pilot_record_decision(uuid,uuid,text,text,jsonb,uuid) to service_role;
commit;
