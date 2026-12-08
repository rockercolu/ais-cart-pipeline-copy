-- Control 1: the app's reserve function with ONLY "for update" removed from the balance read.
-- The copy is generated from the live definition (pg_get_functiondef) into schema "ctl", so the app's
-- own functions are never touched. The balance CHECK constraint still stops the balance going
-- negative, but concurrent callers now collide on it and raw constraint errors reach the caller.
create schema ctl;
create function ctl.assert(ok boolean, msg text) returns void language plpgsql as
 $$ begin if not ok then raise exception '%', msg; end if; end $$;

select pg_get_functiondef('public.pilot_reserve_check(uuid,uuid,text)'::regprocedure) as def \gset
select replace(replace(:'def', 'public.pilot_reserve_check', 'ctl.reserve_without_for_update'), ' for update', '') as ndef \gset

-- Exactly one "for update" must have been removed, and nothing else.
select ctl.assert(length(:'def') - length(replace(:'def', ' for update', '')) = length(' for update'),
                  'expected exactly one "for update" in the live pilot_reserve_check');
select ctl.assert(position(' for update' in :'ndef') = 0 and position('public.pilot_reserve_check' in :'ndef') = 0,
                  'control definition was not generated as intended');
select :'ndef' \gexec

grant usage on schema ctl to service_role;
revoke all on function ctl.reserve_without_for_update(uuid,uuid,text) from public;
grant execute on function ctl.reserve_without_for_update(uuid,uuid,text) to service_role;
