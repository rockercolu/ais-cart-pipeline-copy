"""Separate Postgres connections must share the live public API request budget."""
import os
import threading
from pathlib import Path
import psycopg

root=Path(os.environ['APP_DIR'])
with psycopg.connect('',autocommit=True) as c:
    c.execute((root/'migrations/20261210134524_shared_api_limit.sql').read_text())
    c.execute('truncate public.api_model_usage')
barrier=threading.Barrier(30)
results=[]
def run():
    with psycopg.connect('') as c:
        c.execute('set local role service_role')
        c.execute("set local statement_timeout='10s'")
        barrier.wait(timeout=15)
        result=c.execute('select public.api_count_model_request(7)').fetchone()[0]
        c.commit();results.append(result)
threads=[threading.Thread(target=run) for _ in range(30)]
for t in threads:t.start()
for t in threads:t.join(timeout=30)
assert len(results)==30 and sum(r['allowed'] for r in results)==7,results
with psycopg.connect('') as c:
    assert c.execute('select sum(calls) from public.api_model_usage').fetchone()[0]==7
print('PASS public API limit: exactly 7 of 30 simultaneous requests on separate connections allowed')
