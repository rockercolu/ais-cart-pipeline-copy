-- Credit history and refunds (LuMATH findings 2 and 3). Run after 001 and 003. Safe to run more than once.
--
-- Every change to a balance is recorded in pilot_credit_events with the balance after it, so any balance can be
-- explained line by line. The pilot's own functions say why a balance changed; a change made any other way (for
-- example by hand in the SQL editor) is still recorded, as an adjustment with no reason given. Use
-- pilot_adjust_credits() to add or remove credits by hand with a reason.
--
-- Refund policy: a balance never goes below zero. A refund or dispute removes the pack's credits up to what is
-- left; anything already spent is recorded as written off. Refunds CiteShare issues cover unused credits by
-- default: pilot_refund_quote() gives the amount to refund for an order.
begin;

create table if not exists public.pilot_credit_events (
 id bigint generated always as identity primary key,
 user_id uuid not null references auth.users(id) on delete cascade,
 kind text not null check (kind in ('opening_balance','purchase','check_used','check_returned','refund','dispute','adjustment')),
 delta integer not null,
 balance_after integer not null check (balance_after >= 0),
 written_off integer not null default 0 check (written_off >= 0),
 reference text,
 note text,
 created_at timestamptz not null default now()
);
create index if not exists pilot_credit_events_user on public.pilot_credit_events(user_id, id desc);
alter table public.pilot_credit_events enable row level security;
drop policy if exists credit_events_owner_read on public.pilot_credit_events;
create policy credit_events_owner_read on public.pilot_credit_events for select to authenticated using (user_id = auth.uid());
revoke all on public.pilot_credit_events from anon, authenticated;
grant select on public.pilot_credit_events to authenticated;
grant all on public.pilot_credit_events to service_role;

-- How much of each order has been taken back by refunds or disputes, in credits, and how much of that was
-- already spent (written off).
alter table public.pilot_orders add column if not exists credits_reversed integer not null default 0 check (credits_reversed >= 0);
alter table public.pilot_orders add column if not exists written_off integer not null default 0 check (written_off >= 0);
-- Credits a refund or dispute is still owed from checks that were running when it arrived. Those credits were
-- already reserved, so the refund can't take them from the balance; pilot_usage.held_by marks which checks. If a
-- held check fails or is abandoned, its credit goes to the refund instead of back to the balance; if it finishes,
-- the credit was used and is written off on the order.
alter table public.pilot_orders add column if not exists held integer not null default 0 check (held >= 0);
alter table public.pilot_usage add column if not exists held_by text references public.pilot_orders(session_id);

-- Balances that existed before this migration get one opening line, so their history adds up. The lock holds
-- every balance still until the trigger below is in place, so no change can land between the two unrecorded.
lock table public.pilot_accounts in share row exclusive mode;
insert into public.pilot_credit_events(user_id, kind, delta, balance_after, note)
select a.user_id, 'opening_balance', a.credits, a.credits, 'Balance when credit history started'
from public.pilot_accounts a
where a.credits > 0 and not exists (select 1 from public.pilot_credit_events e where e.user_id = a.user_id);

-- The reason for the next balance change in this transaction. The trigger below reads it once and clears it.
create or replace function public.pilot_credit_reason(p_kind text, p_reference text, p_note text, p_written_off integer default 0)
returns void language sql set search_path = public as $$
 select set_config('pilot.credit_reason',
   case when p_kind is null then '' else jsonb_build_object('kind', p_kind, 'reference', p_reference, 'note', p_note, 'written_off', p_written_off)::text end, true);
$$;

create or replace function public.pilot_record_credit_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare change integer; reason jsonb;
begin
 change := new.credits - case when tg_op = 'INSERT' then 0 else old.credits end;
 if change = 0 then return new; end if;
 reason := nullif(current_setting('pilot.credit_reason', true), '')::jsonb;
 perform set_config('pilot.credit_reason', '', true);
 insert into pilot_credit_events(user_id, kind, delta, balance_after, written_off, reference, note)
 values (new.user_id, coalesce(reason->>'kind', 'adjustment'), change, new.credits, coalesce((reason->>'written_off')::integer, 0),
         reason->>'reference', coalesce(reason->>'note', case when reason is null then 'Changed directly in the database, with no reason recorded' end));
 return new;
end $$;
drop trigger if exists pilot_record_credit_change on public.pilot_accounts;
create trigger pilot_record_credit_change after insert or update of credits on public.pilot_accounts
for each row execute function public.pilot_record_credit_change();

-- The existing credit functions, unchanged except that each now says why the balance moved.
create or replace function public.pilot_reserve_check(p_user uuid,p_request uuid,p_fingerprint text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare balance integer; previous pilot_usage; saved pilot_checks;
begin
 insert into pilot_accounts(user_id) values(p_user) on conflict do nothing;
 select credits into balance from pilot_accounts where user_id=p_user for update;
 select * into previous from pilot_usage where id=p_request;
 if found then
  if previous.user_id<>p_user or previous.fingerprint<>p_fingerprint then raise exception 'Request conflict'; end if;
  if previous.status='completed' then
   select * into saved from pilot_checks where id=p_request and user_id=p_user;
   return jsonb_build_object('status','completed','result',saved.result);
  end if;
  return jsonb_build_object('status',previous.status);
 end if;
 if balance<1 then return jsonb_build_object('status','no_credits'); end if;
 perform pilot_credit_reason('check_used', p_request::text, null);
 update pilot_accounts set credits=credits-1 where user_id=p_user;
 insert into pilot_usage(id,user_id,status,fingerprint) values(p_request,p_user,'reserved',p_fingerprint);
 return jsonb_build_object('status','reserved_new');
end $$;

-- A held check's credit settles its refund instead of returning to the balance (see pilot_orders.held).
create or replace function public.pilot_settle_held(p_user uuid, p_session text, p_count integer, p_used boolean) returns void
language plpgsql security definer set search_path=public as $$
declare balance integer;
begin
 update pilot_orders set held=held-p_count, written_off=written_off+case when p_used then p_count else 0 end where session_id=p_session;
 select credits into balance from pilot_accounts where user_id=p_user;
 insert into pilot_credit_events(user_id, kind, delta, balance_after, written_off, reference, note)
 values (p_user, 'refund', 0, balance, case when p_used then p_count else 0 end, p_session,
   case when p_used then
     case when p_count=1 then 'A check that was running when its pack was refunded finished; its credit is written off'
          else p_count||' checks that were running when their pack was refunded finished; their credits are written off' end
   else
     case when p_count=1 then 'A check that was running when its pack was refunded didn''t finish; its credit stays with the refund'
          else p_count||' checks that were running when their pack was refunded didn''t finish; their credits stay with the refund' end
   end);
end $$;

create or replace function public.pilot_release_check(p_user uuid,p_request uuid) returns void
language plpgsql security definer set search_path=public as $$
declare holder text;
begin
 -- Same lock order as reservation, completion and payment fulfillment.
 perform 1 from pilot_accounts where user_id=p_user for update;
 update pilot_usage set status='released' where id=p_request and user_id=p_user and status='reserved' returning held_by into holder;
 if found then
  if holder is not null then perform pilot_settle_held(p_user, holder, 1, false);
  else
   perform pilot_credit_reason('check_returned', p_request::text, 'The check did not finish, so its credit was returned');
   update pilot_accounts set credits=credits+1 where user_id=p_user;
  end if;
 end if;
 perform pilot_credit_reason(null, null, null);
end $$;

create or replace function public.pilot_complete_check(p_user uuid,p_request uuid,p_question text,p_result jsonb) returns void
language plpgsql security definer set search_path=public as $$
declare holder text;
begin
 perform 1 from pilot_accounts where user_id=p_user for update;
 update pilot_usage set status='completed' where id=p_request and user_id=p_user and status='reserved' returning held_by into holder;
 if not found then raise exception 'No active reservation'; end if;
 insert into pilot_checks(id,user_id,question,result) values(p_request,p_user,p_question,p_result);
 if holder is not null then perform pilot_settle_held(p_user, holder, 1, true); end if;
end $$;

create or replace function public.pilot_reclaim_stale(p_user uuid) returns integer
language plpgsql security definer set search_path=public as $$
declare restored integer; reclaimed integer; holders text[]; h record;
begin
 perform 1 from pilot_accounts where user_id=p_user for update;
 with released as (
  update pilot_usage set status='released' where user_id=p_user and status='reserved' and created_at<now()-interval '15 minutes' returning held_by
 ) select count(*), count(*) filter (where held_by is null), array_agg(held_by) filter (where held_by is not null)
   into reclaimed, restored, holders from released;
 for h in select holder, count(*)::integer as n from unnest(coalesce(holders, '{}')) as holder group by holder loop
  perform pilot_settle_held(p_user, h.holder, h.n, false);
 end loop;
 if restored>0 then
  perform pilot_credit_reason('check_returned', null,
    case when restored=1 then 'A check was interrupted, so its credit was returned' else restored||' checks were interrupted, so their credits were returned' end);
  update pilot_accounts set credits=credits+restored where user_id=p_user;
 end if;
 perform pilot_credit_reason(null, null, null);
 return reclaimed;
end $$;

-- Fulfillment adds the pack's credits, less any already taken back by a refund that arrived first.
create or replace function public.pilot_fulfill_order(p_session text,p_user uuid,p_amount integer,p_currency text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r pilot_orders; added integer;
begin
 insert into pilot_accounts(user_id) values(p_user) on conflict do nothing;
 perform 1 from pilot_accounts where user_id=p_user for update;
 select * into r from pilot_orders where session_id=p_session for update;
 if not found or r.user_id is distinct from p_user or r.amount is distinct from p_amount or r.currency is distinct from p_currency then raise exception 'Payment does not match order'; end if;
 if r.fulfilled then return jsonb_build_object('already_fulfilled',true); end if;
 added := r.credits - r.credits_reversed;
 update pilot_orders set fulfilled=true where session_id=p_session;
 if added>0 then
  perform pilot_credit_reason('purchase', p_session, 'Bought a pack of '||r.credits||' checks'
    || case when r.credits_reversed>0 then '; '||r.credits_reversed||' already refunded' else '' end);
  update pilot_accounts set credits=credits+added where user_id=p_user;
  perform pilot_credit_reason(null, null, null);
 else
  -- Refunded in full before the payment was processed: nothing to add, but the purchase still shows in the history.
  insert into pilot_credit_events(user_id, kind, delta, balance_after, reference, note)
  select p_user, 'purchase', 0, credits, p_session, 'Bought a pack of '||r.credits||' checks; refunded before the credits were added'
  from pilot_accounts where user_id=p_user;
 end if;
 return jsonb_build_object('already_fulfilled',false,'credits_added',added);
end $$;

-- A refund (p_refunded = total refunded so far, in cents) or a dispute (the whole pack) for one order.
-- Takes back the pack's credits in proportion to what was refunded, never below a zero balance; whatever was
-- already spent is recorded as written off. Repeated or replayed events change nothing.
create or replace function public.pilot_reverse_order(p_session text, p_kind text, p_refunded integer) returns jsonb
language plpgsql security definer set search_path=public as $$
declare owner uuid; r pilot_orders; balance integer; target integer; owed integer; removed integer; lost integer; kept integer; note text;
begin
 if p_kind not in ('refund','dispute') then raise exception 'Unknown reversal kind'; end if;
 select user_id into owner from pilot_orders where session_id=p_session;
 if not found then return jsonb_build_object('status','unknown_order'); end if;
 -- Same lock order as fulfillment: the account, then the order.
 select credits into balance from pilot_accounts where user_id=owner for update;
 select * into r from pilot_orders where session_id=p_session for update;
 if p_kind='dispute' then target := r.credits;
 else
  if p_refunded is null or p_refunded<0 or p_refunded>r.amount then raise exception 'Refund amount does not match order'; end if;
  target := least(r.credits, ceil(r.credits::numeric*p_refunded/r.amount)::integer);
 end if;
 owed := target - r.credits_reversed;
 if owed<=0 then return jsonb_build_object('status','already_reversed','credits_reversed',r.credits_reversed); end if;
 if not r.fulfilled then
  -- The refund arrived before the payment was fulfilled: fulfillment will add only what is left.
  update pilot_orders set credits_reversed=target where session_id=p_session;
  return jsonb_build_object('status','reversed_before_fulfillment','credits_reversed',target);
 end if;
 removed := least(owed, coalesce(balance,0));
 -- What the balance can't cover may still be reserved by running checks: hold those checks for this order
 -- (each check at most once, across all orders). Only the rest is written off now.
 with picked as (
  select id from pilot_usage where user_id=owner and status='reserved' and held_by is null order by created_at limit (owed-removed) for update
 ) update pilot_usage set held_by=p_session where id in (select id from picked);
 get diagnostics kept = row_count;
 lost := owed - removed - kept;
 update pilot_orders set credits_reversed=target, written_off=written_off+lost, held=held+kept where session_id=p_session;
 note := case when p_kind='dispute' then 'Payment disputed with the bank' else 'Refund for a pack of '||r.credits||' checks' end
   || case when kept>0 then '; '||kept||' still in running checks, held for the refund' else '' end
   || case when lost>0 then '; '||lost||' already used, written off' else '' end;
 if removed>0 then
  perform pilot_credit_reason(p_kind, p_session, note, lost);
  update pilot_accounts set credits=credits-removed where user_id=owner;
  perform pilot_credit_reason(null, null, null);
 else
  insert into pilot_credit_events(user_id, kind, delta, balance_after, written_off, reference, note)
  values (owner, p_kind, 0, coalesce(balance,0), lost, p_session, note);
 end if;
 return jsonb_build_object('status','reversed','credits_removed',removed,'held',kept,'written_off',lost);
end $$;

-- For refunds CiteShare issues: how many of an order's credits are unused, and the matching refund in cents.
-- Credits aren't tracked per pack, so "unused" is the smaller of what's left of the pack and the balance.
create or replace function public.pilot_refund_quote(p_session text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare r pilot_orders; balance integer; unused integer;
begin
 select * into r from pilot_orders where session_id=p_session;
 if not found then raise exception 'Unknown order'; end if;
 select credits into balance from pilot_accounts where user_id=r.user_id;
 unused := greatest(0, least(r.credits - r.credits_reversed, coalesce(balance,0)));
 return jsonb_build_object('session', r.session_id, 'pack_credits', r.credits, 'paid_cents', r.amount, 'currency', r.currency,
   'already_reversed', r.credits_reversed, 'balance', coalesce(balance,0), 'unused_credits', unused,
   'refund_cents', floor(r.amount::numeric*unused/r.credits)::integer);
end $$;

-- Add or remove credits by hand, with a reason. A balance can't go below zero.
create or replace function public.pilot_adjust_credits(p_user uuid, p_delta integer, p_note text) returns jsonb
language plpgsql security definer set search_path=public as $$
declare balance integer;
begin
 if p_delta=0 or p_note is null or length(trim(p_note))<3 then raise exception 'Give a non-zero change and a reason'; end if;
 insert into pilot_accounts(user_id) values(p_user) on conflict do nothing;
 select credits into balance from pilot_accounts where user_id=p_user for update;
 if balance+p_delta<0 then raise exception 'Balance cannot go below zero'; end if;
 perform pilot_credit_reason('adjustment', null, trim(p_note));
 update pilot_accounts set credits=credits+p_delta where user_id=p_user;
 perform pilot_credit_reason(null, null, null);
 return jsonb_build_object('balance', balance+p_delta);
end $$;

-- An account's credit history, newest first, with the question of each check where it is still saved.
create or replace function public.pilot_credit_history(p_user uuid, p_limit integer default 50) returns jsonb
language sql stable security definer set search_path=public as $$
 select coalesce(jsonb_agg(row_to_json(h) order by h.id desc), '[]'::jsonb) from (
  select e.id, e.kind, e.delta, e.balance_after, e.written_off, e.note, e.created_at,
         case when e.kind in ('check_used','check_returned') then c.question end as question
  from pilot_credit_events e
  left join pilot_checks c on c.user_id=e.user_id and c.id::text=e.reference
  where e.user_id=p_user order by e.id desc limit least(greatest(p_limit,1),200)) h;
$$;

revoke all on function public.pilot_credit_reason(text,text,text,integer), public.pilot_record_credit_change(),
 public.pilot_settle_held(uuid,text,integer,boolean), public.pilot_complete_check(uuid,uuid,text,jsonb),
 public.pilot_reverse_order(text,text,integer), public.pilot_refund_quote(text), public.pilot_adjust_credits(uuid,integer,text),
 public.pilot_credit_history(uuid,integer), public.pilot_reserve_check(uuid,uuid,text), public.pilot_release_check(uuid,uuid),
 public.pilot_reclaim_stale(uuid), public.pilot_fulfill_order(text,uuid,integer,text) from public, anon, authenticated;
grant execute on function public.pilot_reverse_order(text,text,integer), public.pilot_refund_quote(text), public.pilot_adjust_credits(uuid,integer,text),
 public.pilot_credit_history(uuid,integer), public.pilot_reserve_check(uuid,uuid,text), public.pilot_release_check(uuid,uuid),
 public.pilot_reclaim_stale(uuid), public.pilot_fulfill_order(text,uuid,integer,text), public.pilot_complete_check(uuid,uuid,text,jsonb) to service_role;

commit;
