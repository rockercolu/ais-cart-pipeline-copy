-- Reconcile canonical Stripe sources without restoring spent credits or duplicating running credits.
-- Apply after 004. No existing reversals are modified by this migration.
begin;
create table if not exists public.pilot_reversal_sources (
 object_id text primary key,
 session_id text not null references public.pilot_orders(session_id),
 kind text not null check(kind in ('refund','dispute')),
 amount integer not null check(amount>0),
 status text not null,
 rank integer not null check(rank between 0 and 2)
);
alter table public.pilot_reversal_sources enable row level security;
revoke all on public.pilot_reversal_sources from public,anon,authenticated;
grant all on public.pilot_reversal_sources to service_role;

create or replace function public.pilot_reconcile_reversals(p_session text,p_sources jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r pilot_orders; owner uuid; item jsonb; previous pilot_reversal_sources;
 k text; s text; oid text; amt integer; stage integer; refunded bigint; disputed boolean;
 target integer; undo integer; unwrite integer; unhold integer; restore integer; changed integer; note text; outcome jsonb;
begin
 if jsonb_typeof(p_sources) is distinct from 'array' then raise exception 'Invalid reversal sources'; end if;
 select user_id into owner from pilot_orders where session_id=p_session;
 if not found then return jsonb_build_object('status','unknown_order'); end if;
 perform 1 from pilot_accounts where user_id=owner for update;
 select * into r from pilot_orders where session_id=p_session for update;
 for item in select value from jsonb_array_elements(p_sources) loop
  k:=item->>'kind'; s:=item->>'status'; oid:=item->>'id'; amt:=(item->>'amount')::integer;
  if k is null or s is null or oid is null or length(oid)>255 or amt is null or amt<1 or amt>r.amount then raise exception 'Invalid source'; end if;
  if k='refund' and oid like 're\_%' escape '\' and s in ('pending','requires_action','succeeded','failed','canceled') then
   stage:=case when s in ('failed','canceled') then 2 when s='succeeded' then 1 else 0 end;
  elsif k='dispute' and (oid like 'dp\_%' escape '\' or oid like 'du\_%' escape '\') and s in ('needs_response','under_review','warning_needs_response','warning_under_review','won','lost','warning_closed') then
   stage:=case when s in ('won','lost','warning_closed') then 2 else 0 end;
  else raise exception 'Invalid source state'; end if;
  insert into pilot_reversal_sources(object_id,session_id,kind,amount,status,rank) values(oid,p_session,k,amt,s,stage)
  on conflict(object_id) do nothing;
  select * into previous from pilot_reversal_sources where object_id=oid for update;
  if previous.session_id<>p_session or previous.kind<>k or previous.amount<>amt then raise exception 'Source changed identity'; end if;
  update pilot_reversal_sources set status=s,rank=stage where object_id=oid and rank<stage;
 end loop;
 select coalesce(sum(amount) filter(where kind='refund' and status not in ('failed','canceled')),0),
        coalesce(bool_or(kind='dispute' and status not in ('won','warning_closed')),false)
 into refunded,disputed from pilot_reversal_sources where session_id=p_session;
 if refunded>r.amount then raise exception 'Refunds exceed payment'; end if;
 target:=case when disputed then r.credits else ceil(r.credits::numeric*refunded/r.amount)::integer end;
 if target>=r.credits_reversed then
  outcome:=pilot_reverse_order(p_session,case when disputed then 'dispute' else 'refund' end,refunded::integer);
  return outcome;
 end if;
 undo:=r.credits_reversed-target;
 if not r.fulfilled then
  update pilot_orders set credits_reversed=target where session_id=p_session;
  return jsonb_build_object('status','restored_before_fulfillment','credits_restored',0);
 end if;
 -- Cancel write-offs first: those checks were consumed, so they must not become spendable again.
 unwrite:=least(undo,r.written_off);
 unhold:=least(undo-unwrite,r.held);
 restore:=undo-unwrite-unhold;
 with picked as (
  select id from pilot_usage where held_by=p_session and user_id=owner and status='reserved' order by created_at,id limit unhold for update
 ) update pilot_usage set held_by=null where id in (select id from picked);
 get diagnostics changed=row_count;
 if changed<>unhold then raise exception 'Held check mismatch'; end if;
 update pilot_orders set credits_reversed=target,written_off=written_off-unwrite,held=held-unhold where session_id=p_session;
 note:='Payment reversal resolved: '||restore||' unused credits restored; '||unwrite||' spent credits remain used; '||unhold||' running checks released from the reversal';
 if restore>0 then
  perform pilot_credit_reason('adjustment',p_session,note);
  update pilot_accounts set credits=credits+restore where user_id=owner;
  perform pilot_credit_reason(null,null,null);
 else
  insert into pilot_credit_events(user_id,kind,delta,balance_after,reference,note)
  select owner,'adjustment',0,credits,p_session,note from pilot_accounts where user_id=owner;
 end if;
 return jsonb_build_object('status','restored','credits_restored',restore,'holds_released',unhold,'writeoffs_cleared',unwrite);
end $$;
revoke all on function public.pilot_reconcile_reversals(text,jsonb) from public,anon,authenticated;
grant execute on function public.pilot_reconcile_reversals(text,jsonb) to service_role;
commit;
