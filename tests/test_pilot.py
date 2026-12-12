"""Pilot contract/security tests with isolated provider doubles; no remote accounts or charges.
SQL functions/RLS are independently exercised in test_pilot_sql.js against PGlite Postgres.
"""
import hashlib,hmac,json,os,sys,time,uuid
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parent.parent))
from aiscart import pilot
from urllib.parse import urlparse,parse_qs

OWNER='11111111-1111-4111-8111-111111111111';OTHER='22222222-2222-4222-8222-222222222222'
ENV={'SUPABASE_URL':'https://supabase.example.test','SUPABASE_ANON_KEY':'anon-test','SUPABASE_SERVICE_ROLE_KEY':'service-test',
     'PILOT_ORIGIN':'https://pilot.example.test','PILOT_ALLOWED_EMAILS':'owner@example.test,other@example.test',
     'STRIPE_SECRET_KEY':'sk_test_fixture','STRIPE_WEBHOOK_SECRET':'whsec_fixture','MOCK':'1'}
class Providers:
 def __init__(self):
  self.charges={};self.disputes={};self.reversals=[]
  self.recovered=[];self.recover_fails=False;self.passwords={};self.password_rejected=False
  self.calls=[];self.users={OWNER:'owner@example.test',OTHER:'other@example.test'};self.balances={};self.inventory={};self.history={};self.orders={};self.usage={};self.sessions={};self.keys={};self.ad_user={};self.ad_daily=0
  self.decisions=[];self.decision_calls=[];self.decisions_fail=False
 def __call__(self,method,url,headers,body=None,form=False):
  self.calls.append((method,url,body));path=urlparse(url).path;q=parse_qs(urlparse(url).query)
  if url.startswith(ENV['SUPABASE_URL']):
   auth=headers['Authorization'].removeprefix('Bearer ');uid={'token-owner':OWNER,'token-other':OTHER}.get(auth)
   if path in ('/auth/v1/signup','/auth/v1/token'):
    if body.get('refresh_token'):return {'access_token':'token-owner','refresh_token':'refresh-owner'}
    key='owner' if body.get('email')=='owner@example.test' else 'other';return {'access_token':'token-'+key,'refresh_token':'refresh-'+key}
   if path=='/auth/v1/recover':
    self.recovered.append((body.get('email'),q.get('redirect_to',[''])[0]))
    if self.recover_fails:raise pilot.PilotError(503,'provider_unavailable','Down')
    return {}
   if path=='/auth/v1/user':
    if not uid:raise pilot.PilotError(401,'expired','Expired')
    if method=='PUT':
     if self.password_rejected:raise pilot.PilotError(503,'provider_unavailable','Rejected')
     self.passwords[uid]=body['password']
    return {'id':uid,'email':self.users[uid]}
   if path=='/auth/v1/logout':return {}
   if path.startswith('/rest/v1/rpc/'):
    assert auth=='service-test','Privileged functions require service credential'
    name=path.rsplit('/',1)[-1];u=body.get('p_user');rid=body.get('p_request')
    if name=='pilot_reclaim_stale':return 0
    if name=='pilot_credit_history':
     return [{'id':1,'kind':'purchase','delta':10,'balance_after':10,'written_off':0,'note':'Bought a pack of 10 checks','created_at':'2026-12-10T00:00:00Z','question':None,'for':u}]
    if name=='pilot_reconcile_reversals':
     # The policy itself is tested against the real migration (test_pilot_sql.js and the payment kit).
     sources=body['p_sources'];disputed=any(s['kind']=='dispute' and s['status'] not in ('won','warning_closed') for s in sources)
     self.reversals.append((body['p_session'],'dispute' if disputed else 'refund',None if disputed else sum(s['amount'] for s in sources if s['kind']=='refund' and s['status'] not in ('failed','canceled'))))
     return {'status':'reversed','credits_removed':0,'written_off':0}
    if name=='pilot_count_ad_call':
     # Mirrors migrations/003: the per-user hourly count is checked before the shared daily count.
     self.ad_user[u]=self.ad_user.get(u,0)+1
     if self.ad_user[u]>body['p_hourly_limit']:return {'allowed':False,'scope':'user','calls':self.ad_user[u],'limit':body['p_hourly_limit']}
     self.ad_daily+=1
     if self.ad_daily>body['p_daily_limit']:return {'allowed':False,'scope':'daily','calls':self.ad_daily,'limit':body['p_daily_limit']}
     return {'allowed':True,'calls':self.ad_user[u],'limit':body['p_hourly_limit']}
    if name=='pilot_record_decision':
     # The answer rules are tested against the real migration in test_decision_journal_sql.js.
     self.decision_calls.append(body);check_row=self.history.get(body['p_check'])
     if body.get('p_request') and any(d.get('request_key')==body['p_request'] for d in self.decisions):
      return {'status':'recorded','replayed':True,'events':[{k:v for k,v in d.items() if k not in ('user_id','request_key')} for d in self.decisions if d['check_id']==body['p_check']]}
     if not check_row or check_row['user_id']!=u:return {'status':'not_found'}
     if any(d['check_id']==body['p_check'] and d['kind']==body['p_kind'] for d in self.decisions) and body['p_kind']!='action':
      return {'status':'already_answered','events':[d for d in self.decisions if d['check_id']==body['p_check']]}
     self.decisions.append({'check_id':body['p_check'],'user_id':u,'kind':body['p_kind'],'answer':body['p_answer'],'detail':body['p_detail'],'request_key':body.get('p_request'),'created_at':'2026-12-12T00:00:00Z'})
     return {'status':'recorded','events':[{k:v for k,v in d.items() if k not in ('user_id','request_key')} for d in self.decisions if d['check_id']==body['p_check']]}
    if name=='pilot_set_inventory':
     current=self.inventory.get(u,{'tools':[],'revision':0})
     if current['revision']!=body['p_revision']:raise pilot.PilotError(409,'conflict','Inventory changed')
     self.inventory[u]={'tools':body['p_tools'],'revision':current['revision']+1};return self.inventory[u]
    if name=='pilot_fulfill_order':
     order=self.orders[body['p_session']]
     if order['user_id']!=u or order['amount']!=body['p_amount'] or order['currency']!=body['p_currency']:raise pilot.PilotError(409,'conflict','Payment mismatch')
     if order.get('fulfilled'):return {'already_fulfilled':True}
     order['fulfilled']=True;self.balances[u]=self.balances.get(u,0)+order['credits'];return {'credits_added':order['credits']}
    if name=='pilot_reserve_check':
     old=self.usage.get(rid)
     if old:
      if old['user']!=u or old['fingerprint']!=body['p_fingerprint']:raise pilot.PilotError(409,'conflict','Payload changed')
      return {'status':old['status'],'result':self.history.get(rid,{}).get('result')}
     if self.balances.get(u,0)<1:return {'status':'no_credits'}
     self.balances[u]-=1;self.usage[rid]={'user':u,'status':'reserved','fingerprint':body['p_fingerprint']};return {'status':'reserved_new'}
    if name=='pilot_release_check':
     row=self.usage[rid]
     if row['status']=='reserved':row['status']='released';self.balances[u]+=1
     return None
    if name=='pilot_complete_check':
     row=self.usage[rid];assert row['user']==u and row['status']=='reserved';row['status']='completed'
     self.history[rid]={'id':rid,'user_id':u,'question':body['p_question'],'result':body['p_result'],'created_at':'2026-11-19T00:00:00Z'};return None
   if path=='/rest/v1/pilot_usage':
    assert auth=='service-test'
    rows=[]
    for rid,record in self.usage.items():
     if q.get('id') and 'eq.'+rid not in q['id']:continue
     if q.get('user_id') and 'eq.'+record['user'] not in q['user_id']:continue
     if q.get('fingerprint') and 'eq.'+record['fingerprint'] not in q['fingerprint']:continue
     if q.get('status') and 'eq.'+record['status'] not in q['status']:continue
     rows.append({'id':rid,'created_at':record.get('created_at',__import__('datetime').datetime.now(__import__('datetime').timezone.utc).isoformat())})
    return rows[-1:]
   if path=='/rest/v1/pilot_orders':
    assert auth=='service-test';self.orders.setdefault(body['session_id'],dict(body));return [self.orders[body['session_id']]]
   if path=='/rest/v1/pilot_accounts':
    if method=='POST':
     assert auth=='service-test';self.balances.setdefault(body['user_id'],0);return []
    return [{'credits':self.balances.get(uid,0)}]
   if path=='/rest/v1/pilot_inventory':return [self.inventory[uid]] if uid in self.inventory else []
   if path=='/rest/v1/pilot_decisions':
    if self.decisions_fail:raise pilot.PilotError(503,'provider_unavailable','Down')
    wanted=q.get('check_id',[''])[0].removeprefix('in.(').removesuffix(')').split(',')
    return [{k:v for k,v in d.items() if k not in ('user_id','request_key')} for d in self.decisions if d['user_id']==uid and d['check_id'] in wanted]
   if path=='/rest/v1/pilot_checks':
    rows=[v for v in self.history.values() if v['user_id']==uid and (not q.get('id') or 'eq.'+v['id'] in q['id'])]
    if method=='DELETE':
     for row in rows:self.history.pop(row['id'])
    return rows
  if url.startswith('https://api.stripe.com/v1/checkout/sessions'):
   assert headers['Authorization']=='Bearer sk_test_fixture'
   if method=='POST':
    idem=headers['Idempotency-Key']
    if idem in self.keys:return self.sessions[self.keys[idem]]
    assert body['line_items[0][price_data][unit_amount]']==500
    assert body['mode']=='payment';sid='cs_test_'+str(len(self.sessions)+1);self.keys[idem]=sid
    self.sessions[sid]={'id':sid,'url':'https://checkout.stripe.com/c/pay/'+sid,'livemode':False,'mode':'payment','payment_status':'unpaid',
      'amount_total':500,'currency':'usd','client_reference_id':body['client_reference_id']};return self.sessions[sid]
   if path=='/v1/checkout/sessions':   # list sessions for one payment intent
    return {'data':[v for v in self.sessions.values() if v.get('payment_intent')==q['payment_intent'][0]][:int(q['limit'][0])]}
   return self.sessions[path.rsplit('/',1)[-1]]
  if path=='/v1/refunds':
   charge=self.charges[q['charge'][0]]
   return {'has_more':False,'data':[{'id':'re_'+charge['id'],'charge':charge['id'],'amount':charge['amount_refunded'],'currency':charge['currency'],'status':'succeeded'}] if charge['amount_refunded'] else []}
  if path=='/v1/disputes':return {'has_more':False,'data':[x for x in self.disputes.values() if x.get('charge')==q['charge'][0]]}
  if url.startswith('https://api.stripe.com/v1/charges/'):return self.charges[path.rsplit('/',1)[-1]]
  if url.startswith('https://api.stripe.com/v1/disputes/'):return self.disputes[path.rsplit('/',1)[-1]]
  raise AssertionError('Unexpected provider route: '+url)

def cookie(token='token-owner'):return pilot.session_cookie({'access_token':token,'refresh_token':'refresh-owner'}).split(';')[0]

def call(action,method='GET',body=None,who=True,origin=True,extra=None):
 headers={'Origin':ENV['PILOT_ORIGIN']} if origin else {}
 if who:headers['Cookie']=cookie('token-other' if who=='other' else 'token-owner')
 if extra:headers.update(extra)
 status,h,raw=pilot.handle(method,action,headers,json.dumps(body).encode() if body is not None else b'')
 return status,h,json.loads(raw)

passed=0
def check(name,condition):
 global passed
 assert condition,name;passed+=1;print('PASS',name)

def signed(kind,obj,live=False,valid=True):
 raw=json.dumps({'type':kind,'livemode':live,'data':{'object':obj}}).encode();stamp=int(time.time())
 signature=hmac.new(ENV['STRIPE_WEBHOOK_SECRET'].encode(),str(stamp).encode()+b'.'+raw,hashlib.sha256).hexdigest()
 code,_,body=pilot.handle('POST','webhook',{'Stripe-Signature':f't={stamp},v1={signature if valid else "bad"}'},raw)
 return code,json.loads(body)

def event(provider,sid,valid=True,age=0,live=False):
 raw=json.dumps({'type':'checkout.session.completed','livemode':live,'data':{'object':{'id':sid}}}).encode();stamp=int(time.time())-age
 signature=hmac.new(ENV['STRIPE_WEBHOOK_SECRET'].encode(),str(stamp).encode()+b'.'+raw,hashlib.sha256).hexdigest()
 code,_,body=pilot.handle('POST','webhook',{'Stripe-Signature':f't={stamp},v1={signature if valid else "bad"}'},raw)
 return code,json.loads(body)

with patch.dict(os.environ,ENV,clear=True):
 provider=Providers()
 with patch.object(pilot,'request',provider):
  status,_,data=call('status',who=False);check('Status exposes no keys and labels test-only',status==200 and data['testOnly'] and 'service-test' not in json.dumps(data))
  check('Unauthenticated account is rejected',call('history',who=False)[0]==401)
  before=len(provider.calls);check('Cross-origin sign-in rejected before provider call',call('login','POST',{'email':'owner@example.test','password':'long-test-password'},who=False,extra={'Origin':'https://attacker.example'})[0]==403 and len(provider.calls)==before)
  uninvited_signup=call('signup','POST',{'email':'uninvited@example.test','password':'long-test-password'},who=False)
  status,headers,data=call('signup','POST',{'email':'owner@example.test','password':'long-test-password'},who=False)
  check('Invited and uninvited signup acknowledge alike without issuing sessions',status==200 and (status,headers,data)==uninvited_signup and 'Set-Cookie' not in headers)
  uninvited_login=call('login','POST',{'email':'uninvited@example.test','password':'long-test-password'},who=False)
  with patch('aiscart.pilot.sb',side_effect=pilot.PilotError(401,'provider_rejected','private provider details')):
   invited_wrong=call('login','POST',{'email':'owner@example.test','password':'wrong-test-password'},who=False)
  check('Wrong password and uninvited login return the same status and body',invited_wrong==uninvited_login and uninvited_login[0]==401)
  status,headers,data=call('login','POST',{'email':'owner@example.test','password':'long-test-password'},who=False)
  check('Login returns HttpOnly Secure cookie and no token JSON',status==200 and 'HttpOnly' in headers['Set-Cookie'] and 'Secure' in headers['Set-Cookie'] and 'token-owner' not in json.dumps(data))
  check('Starting balance is zero',call('session')[2]['credits']==0)
  check('No credits blocks model request',call('analyze','POST',{'requestId':str(uuid.uuid4()),'image':'iVBORw==','question':'Should I buy?'})[0]==402)
  check('Save inventory uses authenticated identity',call('inventory','PUT',{'tools':['Canva','ElevenLabs'],'revision':0,'userId':OTHER})[2]['tools']==['Canva','ElevenLabs'] and OWNER in provider.inventory and OTHER not in provider.inventory)
  check('Stale inventory update conflicts',call('inventory','PUT',{'tools':['Wrong'],'revision':0})[0]==409)
  check('Another session retrieves persisted inventory',call('inventory')[2]['revision']==1)
  # A page acting for one account while the cookie now belongs to another (switched in another tab) is refused.
  check('Inventory responses say which account they belong to',call('inventory')[2]['userId']==OWNER)
  before=json.dumps(provider.inventory,sort_keys=True)
  status,_,data=call('inventory','PUT',{'tools':['Wrong account'],'revision':1,'expectedUserId':OTHER})
  check('Saving tools for a different account than the cookie is refused, with nothing written',
        status==409 and data['error']['code']=='account_changed' and json.dumps(provider.inventory,sort_keys=True)==before)
  status,_,data=call('inventory','PUT',{'tools':['Canva','ElevenLabs'],'revision':1,'expectedUserId':OWNER})
  check('Saving tools for the signed-in account still works and names it',status==200 and data['userId']==OWNER and data['revision']==2)
  checkout_id=str(uuid.uuid4());status,_,data=call('checkout','POST',{'requestId':checkout_id,'amount':1,'credits':999})
  sid=next(iter(provider.sessions));check('Checkout uses server offer and grants no credits',status==200 and provider.balances.get(OWNER,0)==0)
  call('checkout','POST',{'requestId':checkout_id});check('Checkout request id is idempotent',len(provider.sessions)==1)
  check('Unpaid event grants no credits',event(provider,sid)[1].get('fulfilled') is False and provider.balances.get(OWNER,0)==0)
  provider.sessions[sid]['payment_status']='paid'
  check('Forged webhook rejected',event(provider,sid,valid=False)[0]==400 and provider.balances.get(OWNER,0)==0)
  check('Expired webhook rejected',event(provider,sid,age=301)[0]==400)
  check('Live webhook rejected',event(provider,sid,live=True)[0]==400)
  provider.sessions[sid]['amount_total']=501
  check('Wrong amount cannot grant credits',event(provider,sid)[0]==409 and provider.balances.get(OWNER,0)==0)
  provider.sessions[sid]['amount_total']=500
  check('Verified paid sandbox event grants pack',event(provider,sid)[0]==200 and provider.balances[OWNER]==10)
  event(provider,sid);check('Duplicate event cannot grant twice',provider.balances[OWNER]==10)
  # Refunds and disputes (migration 004): the webhook trusts only Stripe's own charge or dispute.
  provider.sessions[sid]['payment_intent']='pi_test_1'
  provider.charges['ch_1']={'id':'ch_1','livemode':False,'payment_intent':'pi_test_1','amount':500,'amount_refunded':200,'currency':'usd'}
  status,data=signed('charge.refunded',{'id':'ch_1','amount_refunded':500})
  check('A refund reverses the pilot order by what Stripe says was refunded, not the event body',
        status==200 and data['kind']=='refund' and provider.reversals[-1]==(sid,'refund',200))
  provider.disputes['dp_1']={'id':'dp_1','livemode':False,'payment_intent':'pi_test_1','charge':'ch_1','amount':500,'currency':'usd','status':'needs_response'}
  status,data=signed('charge.dispute.created',{'id':'dp_1'})
  check('A dispute reverses the whole pilot order',status==200 and provider.reversals[-1]==(sid,'dispute',None))
  done=len(provider.reversals)
  provider.charges['ch_other']={'id':'ch_other','livemode':False,'payment_intent':'pi_not_ours','amount':900,'amount_refunded':900,'currency':'usd'}
  status,data=signed('charge.refunded',{'id':'ch_other'})
  check('A refund of a payment that is not a pilot checkout is acknowledged and ignored',status==200 and data.get('ignored') and len(provider.reversals)==done)
  provider.charges['ch_live']={'id':'ch_live','livemode':True,'payment_intent':'pi_test_1','amount':500,'amount_refunded':500}
  check('A live-mode charge is refused',signed('charge.refunded',{'id':'ch_live'})[0]==400 and len(provider.reversals)==done)
  provider.charges['ch_odd']={'id':'ch_odd','livemode':False,'payment_intent':'pi_test_1','amount':999,'amount_refunded':999}
  check('A refund whose amount does not match the payment is refused',signed('charge.refunded',{'id':'ch_odd'})[0]==400 and len(provider.reversals)==done)
  check('A forged refund event is refused',signed('charge.refunded',{'id':'ch_1'},valid=False)[0]==400 and len(provider.reversals)==done)
  check('A refund event with a malformed id is refused before any lookup',signed('charge.refunded',{'id':'cs_test_1'})[0]==400 and len(provider.reversals)==done)
  with patch.dict(os.environ,{'STRIPE_SECRET_KEY':'sk_live_forbidden'}):check('Live Stripe key refused',call('checkout','POST',{'requestId':str(uuid.uuid4())})[0]==503)
  import base64
  image=base64.b64encode((Path(__file__).resolve().parent.parent/'eval/samples/checkout_03_cart.png').read_bytes()).decode()
  rid=str(uuid.uuid4());body={'requestId':rid,'image':image,'question':'Should I complete this purchase?'}
  status,_,data=call('analyze','POST',body)
  check('Full check saves result and spends one credit',status==200 and data['verdict']['decision']=='BUY' and provider.balances[OWNER]==9 and rid in provider.history)
  call('analyze','POST',body);check('Retry returns same result without spending twice',provider.balances[OWNER]==9)
  second={**body,'requestId':str(uuid.uuid4())}
  status,_,warning=call('analyze','POST',second)
  check('Repeated check needs confirmation',status==409 and warning['error']['code']=='repeat_confirmation_required' and provider.balances[OWNER]==9)
  status,_,again=call('analyze','POST',{**second,'confirmRepeat':True})
  check('Confirmed repeat uses one credit',status==200 and provider.balances[OWNER]==8)
  call('analyze','POST',body)
  check('Earlier request remains idempotent',provider.balances[OWNER]==8)
  check('Same request id cannot refer to a different question',call('analyze','POST',{**body,'question':'Different question'})[0]==409 and provider.balances[OWNER]==8)
  status,_,data=call('analyze','POST',{**body,'requestId':str(uuid.uuid4()),'question':'Switched account','expectedUserId':OTHER})
  check('A paid check for a different account than the cookie is refused before any credit is spent',
        status==409 and data['error']['code']=='account_changed' and provider.balances[OWNER]==8)
  check('Checkout for a different account than the cookie is refused',call('checkout','POST',{'requestId':str(uuid.uuid4()),'expectedUserId':OTHER})[2]['error']['code']=='account_changed')
  call('history','DELETE',{'id':rid,'expectedUserId':OTHER})
  check('Deleting history for a different account than the cookie is refused',rid in provider.history)
  check('History responses say which account they belong to',call('history')[2]['userId']==OWNER and call('history',who='other')[2]['userId']!=OWNER)
  check('Other account cannot read saved history',call('history',who='other')[2]['checks']==[])
  call('history','DELETE',{'id':rid},who='other');check('Other account cannot delete saved check',rid in provider.history)
  with patch('aiscart.analyze.analyze',side_effect=RuntimeError('fake provider failure')):
   check('Failed analysis releases credit',call('analyze','POST',{**body,'requestId':str(uuid.uuid4()),'question':'Another question'})[0]==503 and provider.balances[OWNER]==8)
  from aiscart.meta import MetaClient
  with patch('aiscart.meta.client_from_env',return_value=MetaClient('test-key')),patch('aiscart.meta.urllib.request.urlopen',side_effect=TimeoutError('model timed out')):
   check('A model network timeout releases the reserved pilot credit',call('analyze','POST',{**body,'requestId':str(uuid.uuid4()),'question':'Timeout question'})[0]==503 and provider.balances[OWNER]==8)
  # Decision Journal: optional answers saved beside a saved check (detailed rules: test_decision_journal_sql.js).
  status,_,data=call('decision','POST',{'checkId':rid,'kind':'plan','answer':'wait','detail':{'evidence':['Show the final checkout total, including any taxes and fees.',' Show the final checkout total, including any taxes and fees. '],'note':' Waiting on renewal ','extra':'dropped'},'expectedUserId':OWNER})
  check('A plan is saved beside its check, details trimmed, duplicates and unknown fields dropped',
        status==200 and data['userId']==OWNER and data['checkId']==rid and provider.decision_calls[-1]['p_detail']=={'evidence':['Show the final checkout total, including any taxes and fees.'],'note':'Waiting on renewal'} and provider.decision_calls[-1]['p_user']==OWNER)
  status,_,data=call('decision','POST',{'checkId':rid,'kind':'plan','answer':'buy'})
  check('A second plan answer is refused with a clear message',status==409 and data['error']['code']=='already_answered')
  status,_,data=call('decision','POST',{'checkId':rid,'kind':'opinion','answer':'confirmed','detail':{'note':'not kept'}})
  check('The opinion is saved separately and carries no details',status==200 and provider.decision_calls[-1]['p_detail']=={} and [e['kind'] for e in data['events']]==['plan','opinion'])
  n=len(provider.decision_calls)
  for bad,why in [({'kind':'plan','answer':'sell'},'an answer outside the options'),({'kind':'mood','answer':'wait'},'an unknown question'),
                  ({'kind':'plan','answer':'wait','detail':{'evidence':['x']*11}},'more than 10 evidence items'),({'kind':'plan','answer':'wait','detail':{'note':'x'*501}},'a note over 500 characters'),
                  ({'kind':'plan','answer':'look_elsewhere','detail':{'considering':'x'*201}},'a long "considering"'),({'kind':'plan','answer':'use_owned','detail':{'tool':'x'*61}},'a long tool name'),
                  ({'kind':'inventory','answer':'added','detail':{'tool':'  '}},'an empty tool name'),({'kind':'plan','answer':'wait','detail':['not','an','object']},'details that are not an object')]:
   check('The journal refuses '+why+' before saving',call('decision','POST',{'checkId':rid,**bad})[0]==400)
  check('Refused answers never reach the database',len(provider.decision_calls)==n)
  key=str(uuid.uuid4());rows=len(provider.decisions)
  first=call('decision','POST',{'checkId':rid,'kind':'action','answer':'not_yet','requestKey':key})
  again=call('decision','POST',{'checkId':rid,'kind':'action','answer':'not_yet','requestKey':key})
  check('A retried answer with the same request key is passed through and saved once',first[0]==again[0]==200 and provider.decision_calls[-1]['p_request']==key and len(provider.decisions)==rows+1)
  check('A request key must be a valid id',call('decision','POST',{'checkId':rid,'kind':'action','answer':'not_yet','requestKey':'retry-1'})[0]==400)
  n=len(provider.decision_calls)
  check('A journal answer needs a valid check id',call('decision','POST',{'checkId':'nope','kind':'plan','answer':'buy'})[0]==400)
  status,_,data=call('decision','POST',{'checkId':rid,'kind':'action','answer':'bought','expectedUserId':OTHER})
  check('A journal answer for a different account than the cookie is refused before saving',status==409 and data['error']['code']=='account_changed' and len(provider.decision_calls)==n)
  status,_,data=call('decision','POST',{'checkId':rid,'kind':'action','answer':'bought'},who='other')
  check('Another account cannot answer for someone else\'s check',status==404 and data['error']['code']=='check_not_found')
  check('Journal answers require sign-in',call('decision','POST',{'checkId':rid,'kind':'plan','answer':'buy'},who=False)[0]==401)
  check('Journal answers from another address are refused',call('decision','POST',{'checkId':rid,'kind':'plan','answer':'buy'},extra={'Origin':'https://preview.example.test'})[0]==403)
  check('Reading answers through the decision action is not allowed',call('decision')[0]==405)
  status,_,data=call('history')
  check('History returns the journal answers for the saved checks',status==200 and [d['kind'] for d in data['decisions']]==['plan','opinion','action'] and all(d['check_id']==rid for d in data['decisions']))
  check('Another account sees no journal answers',call('history',who='other')[2]['decisions']==[])
  provider.decisions_fail=True;status,_,data=call('history');provider.decisions_fail=False
  check('If journal answers can\'t load (or the migration isn\'t applied), history still loads and the journal is hidden',status==200 and data['decisions'] is None and data['checks'])
  with patch.object(pilot,'rpc',return_value={'status':'request_changed','events':[]}):
   status,_,data=call('decision','POST',{'checkId':rid,'kind':'plan','answer':'wait','detail':{'note':'edited'},'requestKey':str(uuid.uuid4())})
  check('An edited answer under a reused request key is reported, not shown as saved',status==409 and data['error']['code']=='already_answered' and 'change wasn’t saved' in data['error']['message'])
  check('The fourth opinion answer is accepted',call('decision','POST',{'checkId':rid,'kind':'opinion','answer':'changed_terms'})[0] in (200,409) and provider.decision_calls[-1]['p_answer']=='changed_terms')
  for code,status_name,want in [('purchase_not_recorded','purchase_not_recorded',409),('inventory_full','inventory_full',409)]:
   with patch.object(pilot,'rpc',return_value={'status':status_name}):
    status,_,data=call('decision','POST',{'checkId':rid,'kind':'inventory','answer':'added','detail':{'tool':'Cartwheel'}})
   check('The journal explains '+code.replace('_',' '),status==want and data['error']['code']==code)
  with patch.object(pilot,'rpc',return_value=None):
   check('An unexpected database answer is reported as unavailable, not as saved',call('decision','POST',{'checkId':rid,'kind':'plan','answer':'buy'})[0]==503)
  call('history','DELETE',{'id':rid});check('Owner can delete own saved check',rid not in provider.history and provider.balances[OWNER]==8)
  # Ad checks stay free but are capped in the database, per user per hour and for everyone per day (finding 11).
  ad_body={'image':image}
  with patch('aiscart.ad.extract_ad',return_value={'ad':{'product':'Test'}}) as fake_ad,patch('aiscart.meta.client_from_env',return_value=object()),\
       patch.dict(os.environ,{'PILOT_AD_LIMIT_PER_HOUR':'2','PILOT_AD_LIMIT_PER_DAY':'3'}):
   provider.ad_user={};provider.ad_daily=0
   first=call('ad','POST',ad_body);second=call('ad','POST',ad_body);third=call('ad','POST',ad_body)
   check('Ad checks run until the per-user hourly limit, then refuse before any model call',
         first[0]==200 and second[0]==200 and third[0]==429 and third[2]['error']['code']=='ad_hourly_limit' and fake_ad.call_count==2)
   check('Ad checks never spend credits',provider.balances[OWNER]==8)
   switched=call('ad','POST',{**ad_body,'expectedUserId':OTHER})
   check('An ad check for a different account than the cookie is refused without counting against either limit',
         switched[0]==409 and switched[2]['error']['code']=='account_changed' and fake_ad.call_count==2 and provider.ad_user.get(OWNER)==3)
   other=call('ad','POST',ad_body,who='other');blocked=call('ad','POST',ad_body,who='other')
   check('The shared daily ceiling stops every account once reached',other[0]==200 and blocked[0]==429 and blocked[2]['error']['code']=='ad_daily_limit' and fake_ad.call_count==3)
  with patch.dict(os.environ,{'PILOT_AD_LIMIT_PER_HOUR':'not-a-number','PILOT_AD_LIMIT_PER_DAY':'0'}):
   check('Invalid ad limits fall back to safe defaults',pilot.limit_from_env('PILOT_AD_LIMIT_PER_HOUR',60)==60 and pilot.limit_from_env('PILOT_AD_LIMIT_PER_DAY',500)==500)
  check('Ad checks require sign-in',call('ad','POST',ad_body,who=False)[0]==401)
  # A bad upload or a failed model call: the first never uses an ad check, the second says what happened.
  provider.ad_user={};provider.ad_daily=0
  with patch('aiscart.meta.client_from_env',return_value=object()):
   bad=call('ad','POST',{'image':base64.b64encode(b'not an image').decode()})
   check('An unreadable ad image is refused without using an ad check',bad[0]==400 and bad[2]['error']['code']=='invalid_image' and provider.ad_user.get(OWNER) is None)
   from aiscart.meta import MetaError
   with patch('aiscart.ad.extract_ad',side_effect=MetaError('down',503)):
    failed=call('ad','POST',ad_body)
   check('A failed ad read says so, without a payment message',failed[0]==502 and failed[2]['error']['code']=='ad_read_failed' and 'payment' not in failed[2]['error']['message'])
  with patch('aiscart.meta.client_from_env',return_value=None):
   check('Ad checks without a model configured use no ad check',call('ad','POST',ad_body)[0]==503 and provider.ad_user.get(OWNER)==1)
  status,_,data=call('credits')
  check('Credit history is read for the signed-in account only, and says whose it is',
        status==200 and data['userId']==OWNER and data['events'][0]['for']==OWNER and data['events'][0]['kind']=='purchase')
  check('Credit history requires sign-in',call('credits',who=False)[0]==401)
  status,_,data=call('inventory',who=False,extra={'Cookie':pilot.session_cookie({'access_token':'expired-token'}).split(';')[0]})
  check('An expired session with no refresh token says the session ended, distinct from other refusals',
        status==401 and data['error']['code']=='session_expired')
  # Sign-in address and password reset.
  check('Status names the one address that accepts account actions',call('status',who=False)[2]['pilotOrigin']==ENV['PILOT_ORIGIN'])
  status,_,data=call('reset','POST',{'email':'owner@example.test'},who=False)
  check('Password reset asks the account provider for a link back to the pilot page',
        status==200 and data['sent'] and provider.recovered[-1]==('owner@example.test',ENV['PILOT_ORIGIN']+'/pilot.html'))
  sent=len(provider.recovered);status,_,stranger=call('reset','POST',{'email':'uninvited@example.test'},who=False)
  check('A reset for an uninvited email gets the same answer and sends nothing',status==200 and stranger==data and len(provider.recovered)==sent)
  sent=len(provider.recovered)
  check('A reset from another address is refused before any email is sent',
        call('reset','POST',{'email':'owner@example.test'},who=False,extra={'Origin':'https://preview.example.test'})[0]==403 and len(provider.recovered)==sent)
  check('A reset needs an email',call('reset','POST',{'email':'nope'},who=False)[0]==400)
  provider.recover_fails=True;status,_,data=call('reset','POST',{'email':'owner@example.test'},who=False);provider.recover_fails=False
  check('A provider failure says to try again, without provider details',status==503 and data['error']['code']=='reset_unavailable')
  status,headers,data=call('new_password','POST',{'accessToken':'token-owner','refreshToken':'refresh-owner','password':'a-brand-new-password'},who=False)
  check('A valid reset link saves the new password and signs the person in',
        status==200 and data['passwordUpdated'] and provider.passwords[OWNER]=='a-brand-new-password' and 'HttpOnly' in headers['Set-Cookie'] and 'token-owner' not in json.dumps(data))
  status,headers,data=call('new_password','POST',{'accessToken':'expired-token','password':'a-brand-new-password'},who=False)
  check('An expired reset link is refused with a clear message and no cookie',status==400 and data['error']['code']=='reset_link_invalid' and 'Set-Cookie' not in headers)
  check('A short new password is refused before the provider is called',call('new_password','POST',{'accessToken':'token-owner','password':'short'},who=False)[0]==400)
  check('A reset without a token is refused',call('new_password','POST',{'password':'a-brand-new-password'},who=False)[2]['error']['code']=='reset_link_invalid')
  provider.password_rejected=True;status,headers,data=call('new_password','POST',{'accessToken':'token-owner','password':'a-brand-new-password'},who=False);provider.password_rejected=False
  check('A password the provider rejects is reported, with no cookie set',status==400 and data['error']['code']=='password_not_saved' and 'Set-Cookie' not in headers)
  check('Setting a new password from another address is refused',
        call('new_password','POST',{'accessToken':'token-owner','password':'a-brand-new-password'},who=False,extra={'Origin':'https://preview.example.test'})[0]==403)
  status,headers,_=call('logout','POST',{});check('Logout clears session cookie',status==200 and 'Max-Age=0' in headers['Set-Cookie'])
  status,headers,_=call('session',extra={'Cookie':cookie('expired-token')});check('Expired session refreshes server-side',status==200 and 'Set-Cookie' in headers)
with patch.dict(os.environ,{},clear=True):
 status,_,data=call('status',who=False);check('Unconfigured deployment fails closed',status==200 and not data['accountsConfigured'] and not data['checkoutConfigured'])
print(f'{passed} pilot contract checks passed; provider doubles only, no real payments.')
