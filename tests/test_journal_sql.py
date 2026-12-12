"""Run the real journal migration and sql/verify.sql against local Postgres.

This is the real plpgsql execution. It is skipped when no local Postgres is
reachable, so the Python contract suite still runs anywhere.
"""
import os
import shutil
import subprocess
import uuid
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
OWNER = '11111111-1111-4111-8111-111111111111'
OTHER = '22222222-2222-4222-8222-222222222222'


def _psql(args, database='postgres', check=True, stdin=None):
    base = ['psql', '-v', 'ON_ERROR_STOP=1', '-d', database] + args
    if shutil.which('psql') is None:
        pytest.skip('psql is not installed')
    result = subprocess.run(base, capture_output=True, text=True, input=stdin)
    if result.returncode != 0 and shutil.which('sudo'):
        result = subprocess.run(['sudo', '-u', 'postgres'] + base, capture_output=True, text=True, input=stdin)
    if check and result.returncode != 0:
        raise AssertionError(result.stderr or result.stdout)
    return result


def _admin(sql, database='postgres'):
    return _psql(['-c', sql], database=database)


@pytest.fixture
def database():
    name = 'journal_test_' + uuid.uuid4().hex[:12]
    try:
        _admin('drop database if exists %s' % name)
        _admin('create database %s' % name)
    except Exception as exc:  # no local server
        pytest.skip('local Postgres is not reachable: %s' % exc)
    try:
        _psql(['-c', '''
            do $$ begin
              if not exists (select 1 from pg_roles where rolname='anon') then execute 'create role anon'; end if;
              if not exists (select 1 from pg_roles where rolname='authenticated') then execute 'create role authenticated'; end if;
              if not exists (select 1 from pg_roles where rolname='service_role') then execute 'create role service_role bypassrls'; end if;
            end $$;
            create schema auth;
            create table auth.users(id uuid primary key);
            create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
            grant usage on schema public,auth to anon,authenticated,service_role;
            grant execute on function auth.uid() to authenticated;
        '''], database=name)
        for migration in ('001_first_user_pilot.sql', '003_ad_usage_limit.sql',
                          '004_credit_history_refunds.sql', '005_decision_journal.sql'):
            _psql([], database=name, stdin=(ROOT / 'migrations' / migration).read_text())
        _psql(['-c', "insert into auth.users values ('%s'),('%s')" % (OWNER, OTHER)], database=name)
        yield name
    finally:
        try:
            _admin('drop database if exists %s' % name)
        except Exception:
            pass


def test_real_postgres_journal_verify(database):
    result = _psql(['-v', 'owner=' + OWNER, '-v', 'other=' + OTHER],
                   database=database, stdin=(ROOT / 'sql' / 'verify.sql').read_text())
    assert result.returncode == 0
    assert 'ALL JOURNAL SQL CHECKS PASSED' in (result.stdout + result.stderr)
