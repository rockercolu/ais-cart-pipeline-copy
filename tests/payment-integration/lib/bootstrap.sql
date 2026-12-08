-- Minimal stand-in for the parts of Supabase that the migration depends on: three roles, the auth
-- schema with auth.users, and auth.uid(). It mirrors tests/test_pilot_sql.js:12-16 in the app, but
-- targets a real server, so roles are created only if missing (roles are cluster-wide and survive
-- when a test database is dropped). Needs a superuser: service_role is created with BYPASSRLS.
do $$ begin
 if not exists (select 1 from pg_roles where rolname='anon') then create role anon; end if;
 if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
 if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users(id uuid primary key);
create or replace function auth.uid() returns uuid language sql stable as
 $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
grant usage on schema public,auth to anon,authenticated,service_role;
grant execute on function auth.uid() to authenticated;
