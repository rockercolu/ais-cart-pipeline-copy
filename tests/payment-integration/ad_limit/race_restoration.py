"""Restoration, stale reversal snapshots and releasing a running check must conserve credits."""
import json,os,threading,uuid
import psycopg
user=str(uuid.uuid4());request=str(uuid.uuid4());sid='cs_test_restore_race_'+uuid.uuid4().hex
active=[{'id':'re_'+uuid.uuid4().hex,'kind':'refund','amount':500,'status':'succeeded'}]
failed=[{**active[0],'status':'failed'}]
with psycopg.connect('',autocommit=True) as c:
    c.execute('insert into auth.users values(%s)',(user,))
    c.execute('insert into public.pilot_accounts(user_id) values(%s)',(user,))
    c.execute("insert into public.pilot_orders(session_id,user_id,request_id,amount,currency,credits) values(%s,%s,%s,500,'usd',10)",(sid,user,str(uuid.uuid4())))
    c.execute("select public.pilot_fulfill_order(%s,%s,500,'usd')",(sid,user))
    c.execute('select public.pilot_reserve_check(%s,%s,%s)',(user,request,'a'*64))
    c.execute('select public.pilot_reconcile_reversals(%s,%s)',(sid,json.dumps(active)))
barrier=threading.Barrier(30);errors=[]
def run(i):
    try:
        with psycopg.connect('') as c:
            c.execute('set local role service_role');c.execute("set local statement_timeout='15s'")
            barrier.wait(timeout=15)
            if i%3==0:c.execute('select public.pilot_release_check(%s,%s)',(user,request))
            else:c.execute('select public.pilot_reconcile_reversals(%s,%s)',(sid,json.dumps(active if i%3==1 else failed)))
            c.commit()
    except Exception as e:errors.append(str(e))
threads=[threading.Thread(target=run,args=(i,)) for i in range(30)]
for t in threads:t.start()
for t in threads:t.join(timeout=30)
assert not errors,errors
with psycopg.connect('') as c:
    assert c.execute('select credits from pilot_accounts where user_id=%s',(user,)).fetchone()[0]==10
    assert c.execute('select credits_reversed,held,written_off from pilot_orders where session_id=%s',(sid,)).fetchone()==(0,0,0)
    assert c.execute('select sum(delta) from pilot_credit_events where user_id=%s',(user,)).fetchone()[0]==10
print('PASS restoration race: 30 duplicate/stale snapshots and check releases restore exactly 10 credits')
