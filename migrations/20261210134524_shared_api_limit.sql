-- Shared fixed UTC-hour request budget for live public AI endpoints. No client/IP data stored.
-- Invoker permissions: only the server service_role can count or inspect usage.
begin;
create table if not exists public.api_model_usage (
 window_start timestamptz primary key,
 calls integer not null check (calls > 0)
);
alter table public.api_model_usage enable row level security;
revoke all on public.api_model_usage from public, anon, authenticated;
grant select, insert, update, delete on public.api_model_usage to service_role;

create or replace function public.api_count_model_request(p_limit integer) returns jsonb
language plpgsql security invoker set search_path = '' set timezone = 'UTC' as $$
declare v_window timestamptz := date_trunc('hour', now()); v_calls integer;
begin
 if p_limit is null or p_limit < 1 then raise exception 'Invalid request limit'; end if;
 insert into public.api_model_usage(window_start,calls) values(v_window,1)
 on conflict(window_start) do update set calls=public.api_model_usage.calls+1
 where public.api_model_usage.calls < p_limit
 returning calls into v_calls;
 if not found then return jsonb_build_object('allowed',false); end if;
 delete from public.api_model_usage where window_start < v_window - interval '1 day';
 return jsonb_build_object('allowed',true);
end $$;
revoke all on function public.api_count_model_request(integer) from public, anon, authenticated;
grant execute on function public.api_count_model_request(integer) to service_role;
commit;
