-- Database-backed limit for the pilot ad action (LuMATH finding 11).
-- The ad check stays free during wider testing, but is limited per user per hour and across all users
-- per day. The old in-memory counter reset on every Vercel instance; this one is shared by all of them.
-- Each count is a single insert ... on conflict ... do update statement, so simultaneous calls cannot
-- both slip under the limit. Server-only, like the credit functions in 001. Safe to run more than once.
begin;

create table if not exists public.pilot_ad_usage(
 user_id uuid not null references auth.users(id) on delete cascade,
 window_start timestamptz not null,
 calls integer not null default 0 check(calls>=0),
 primary key(user_id,window_start));

create table if not exists public.pilot_ad_daily(
 day date primary key,
 calls integer not null default 0 check(calls>=0));

alter table public.pilot_ad_usage enable row level security;
alter table public.pilot_ad_daily enable row level security;
revoke all on public.pilot_ad_usage, public.pilot_ad_daily from anon, authenticated;
grant all on public.pilot_ad_usage, public.pilot_ad_daily to service_role;

-- Counts one ad call and says whether it may run. A user over the hourly limit is refused without
-- touching the daily total, so one busy tester cannot use up everyone's allowance.
create or replace function public.pilot_count_ad_call(p_user uuid,p_hourly_limit integer,p_daily_limit integer) returns jsonb
language plpgsql security definer set search_path=public as $$
declare v_window timestamptz := date_trunc('hour',now()); v_day date := (now() at time zone 'utc')::date; v_user integer; v_all integer;
begin
 if p_hourly_limit is null or p_hourly_limit<1 or p_daily_limit is null or p_daily_limit<1 then raise exception 'Invalid ad limits'; end if;
 insert into pilot_ad_usage(user_id,window_start,calls) values(p_user,v_window,1)
 on conflict(user_id,window_start) do update set calls=pilot_ad_usage.calls+1
 returning calls into v_user;
 if v_user>p_hourly_limit then
  return jsonb_build_object('allowed',false,'scope','user','calls',v_user,'limit',p_hourly_limit);
 end if;
 insert into pilot_ad_daily(day,calls) values(v_day,1)
 on conflict(day) do update set calls=pilot_ad_daily.calls+1
 returning calls into v_all;
 if v_all>p_daily_limit then
  return jsonb_build_object('allowed',false,'scope','daily','calls',v_all,'limit',p_daily_limit);
 end if;
 delete from pilot_ad_usage where user_id=p_user and window_start<v_window-interval '1 day';
 return jsonb_build_object('allowed',true,'calls',v_user,'limit',p_hourly_limit);
end $$;

revoke all on function public.pilot_count_ad_call(uuid,integer,integer) from public, anon, authenticated;
grant execute on function public.pilot_count_ad_call(uuid,integer,integer) to service_role;

commit;
