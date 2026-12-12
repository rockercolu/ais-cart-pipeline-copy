"""Private first-user pilot: managed Supabase auth/data and Stripe TEST checkout.
No local password database, card handling, or in-memory billing/credit counters.
"""
import base64
import hashlib
import hmac
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.cookies import SimpleCookie

COOKIE = 'aiscart_pilot'
OFFER = {'id':'pilot_checks','name':"AI’sCart pilot — 10 screenshot checks",'amount':500,'currency':'usd','credits':10,
         'billing':'one_time','renewal':'None','expiry':'No expiry in this pilot','testOnly':True,
         'pricingNote':'Sample sandbox price, not an approved public offer.'}

AD_LIMIT_PER_HOUR_DEFAULT=60
AD_LIMIT_PER_DAY_DEFAULT=500


def limit_from_env(name,default):
    try:value=int(os.environ.get(name,'').strip() or default)
    except ValueError:return default
    return value if value>=1 else default


def check_ad_limit(uid):
    """The ad check is free during wider testing, so its model cost is capped in the database: per user per
    hour, and across all users per day. Shared by every Vercel instance (LuMATH finding 11)."""
    hourly=limit_from_env('PILOT_AD_LIMIT_PER_HOUR',AD_LIMIT_PER_HOUR_DEFAULT)
    daily=limit_from_env('PILOT_AD_LIMIT_PER_DAY',AD_LIMIT_PER_DAY_DEFAULT)
    result=rpc('pilot_count_ad_call',{'p_user':uid,'p_hourly_limit':hourly,'p_daily_limit':daily}) or {}
    if result.get('allowed') is True:return
    scope='daily' if result.get('scope')=='daily' else 'user'
    print(json.dumps({'event':'pilot_ad_limit_refused','scope':scope,'calls':result.get('calls'),'limit':result.get('limit')}),flush=True)
    if scope=='daily':raise PilotError(429,'ad_daily_limit','The pilot has reached today’s limit for ad checks. Please try again tomorrow.')
    raise PilotError(429,'ad_hourly_limit','You’ve reached the hourly limit for ad checks. Please try again in a little while.')


class PilotError(Exception):
    def __init__(self,status,code,message): self.status,self.code,self.message=status,code,message


def config():
    return {k:os.environ.get(k,'').strip() for k in ('SUPABASE_URL','SUPABASE_ANON_KEY','SUPABASE_SERVICE_ROLE_KEY','PILOT_ORIGIN','STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET','PILOT_ALLOWED_EMAILS')}


def request(method,url,headers,body=None,form=False):
    raw=urllib.parse.urlencode(body).encode() if form else json.dumps(body).encode() if body is not None else None
    req=urllib.request.Request(url,method=method,data=raw,headers={**headers,'Content-Type':'application/x-www-form-urlencoded' if form else 'application/json'})
    try:
        with urllib.request.urlopen(req,timeout=25) as r:
            raw=r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        # Provider bodies may contain secrets or personal details; never pass them through.
        if e.code==409:raise PilotError(409,'conflict','This record changed or is already being processed. Refresh before retrying.')
        if e.code in (400,401,403): raise PilotError(401,'provider_rejected','The request could not be verified. Check your sign-in or account confirmation.')
        raise PilotError(503,'provider_unavailable','The account or payment service is temporarily unavailable.')
    except (OSError,ValueError): raise PilotError(503,'provider_unavailable','The account or payment service could not be reached.')


def required(*keys):
    c=config()
    if not all(c[k] for k in keys): raise PilotError(503,'setup_required','The pilot services are not connected yet. See pilot setup status.')
    return c


def sb(path,method='GET',body=None,token=None,privileged=False,prefer=None):
    c=required('SUPABASE_URL','SUPABASE_ANON_KEY')
    key=required('SUPABASE_SERVICE_ROLE_KEY')['SUPABASE_SERVICE_ROLE_KEY'] if privileged else c['SUPABASE_ANON_KEY']
    headers={'apikey':key,'Authorization':'Bearer '+(key if privileged else token or key)}
    if prefer:headers['Prefer']=prefer
    # REST responses may intentionally be empty (DELETE/upsert).
    return request(method,c['SUPABASE_URL'].rstrip('/')+path,headers,body)


def rpc(name,body): return sb('/rest/v1/rpc/'+name,'POST',body,privileged=True)

def stripe(path,body=None,idempotency=None):
    key=required('STRIPE_SECRET_KEY')['STRIPE_SECRET_KEY']
    if not key.startswith('sk_test_'):raise PilotError(503,'sandbox_only','This pilot only accepts a Stripe test secret key. Live payments are disabled.')
    headers={'Authorization':'Bearer '+key,'Stripe-Version':'2025-02-24.acacia'}
    if idempotency:headers['Idempotency-Key']=idempotency
    return request('POST' if body is not None else 'GET','https://api.stripe.com/v1'+path,headers,body,form=body is not None)


def allowed_email(email):
    allowed={e.strip().lower() for e in required('PILOT_ALLOWED_EMAILS')['PILOT_ALLOWED_EMAILS'].split(',') if e.strip()}
    if str(email).strip().lower() not in allowed:raise PilotError(403,'invite_required','This private pilot is limited to invited accounts.')


def session_cookie(session,clear=False):
    value='' if clear else base64.urlsafe_b64encode(json.dumps({'access_token':session['access_token'],'refresh_token':session.get('refresh_token','')},separators=(',',':')).encode()).decode()
    # Secure is mandatory on the deployed app; local loopback tests can use HTTP.
    secure='' if config()['PILOT_ORIGIN'].startswith('http://127.0.0.1:') else '; Secure'
    return f'{COOKIE}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={0 if clear else 604800}'+secure


def identity(headers):
    try:
        cookie=SimpleCookie();cookie.load(headers.get('cookie',''))
        session=json.loads(base64.urlsafe_b64decode(cookie[COOKIE].value))
        token=session['access_token']
    except (ValueError,KeyError,TypeError):raise PilotError(401,'sign_in_required','Sign in to use your account.')
    updated=None
    try:
        try:user=sb('/auth/v1/user',token=token)
        except PilotError as e:
            if e.status!=401 or not session.get('refresh_token'):raise
            session=sb('/auth/v1/token?grant_type=refresh_token','POST',{'refresh_token':session['refresh_token']})
            token=session['access_token'];user=sb('/auth/v1/user',token=token);updated=session_cookie(session)
    except PilotError as e:
        # The session itself is gone (signed out elsewhere, expired, revoked). Pages treat only sign-in codes as
        # "this account view is no longer valid"; other 401s (a provider refusing one request) are not.
        if e.status==401:raise PilotError(401,'session_expired','Your session ended. Sign in again to continue.')
        raise
    try:uuid.UUID(user['id'])
    except (KeyError,ValueError):raise PilotError(401,'invalid_identity','The account identity could not be verified.')
    allowed_email(user.get('email'))
    return user,token,updated


def verify_origin(headers):
    origin=required('PILOT_ORIGIN')['PILOT_ORIGIN'].rstrip('/')
    if headers.get('origin','').rstrip('/')!=origin:raise PilotError(403,'origin_mismatch','Open the pilot from its configured address and try again.')


def valid_id(value):
    try:return str(uuid.UUID(str(value)))
    except (TypeError,ValueError):raise PilotError(400,'invalid_request','A valid request identifier is required.')


def handle(method,action,headers,raw):
    headers={k.lower():v for k,v in headers.items()}
    response_headers={'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
    def response(code,obj):return code,response_headers,json.dumps(obj).encode()
    try:
        if len(raw)>4400000:raise PilotError(413,'too_large','The request is too large.')
        if action=='status' and method=='GET':
            c=config();account_keys=('SUPABASE_URL','SUPABASE_ANON_KEY','SUPABASE_SERVICE_ROLE_KEY','PILOT_ORIGIN','PILOT_ALLOWED_EMAILS')
            # pilotOrigin is the one public address that accepts account actions; pages on any other address
            # (a preview build) send people there before they type anything.
            return response(200,{'testOnly':True,'offer':OFFER,'accountsConfigured':all(c[k] for k in account_keys),
                'pilotOrigin':c['PILOT_ORIGIN'].rstrip('/') or None,
                'checkoutConfigured':all(c[k] for k in account_keys) and c['STRIPE_SECRET_KEY'].startswith('sk_test_') and bool(c['STRIPE_WEBHOOK_SECRET']),
                'checkoutSetupChecks':{'accountSettingsPresent':all(c[k] for k in account_keys),'stripeTestKeyFormat':c['STRIPE_SECRET_KEY'].startswith('sk_test_') and len(c['STRIPE_SECRET_KEY'])>12,'webhookSecretFormat':c['STRIPE_WEBHOOK_SECRET'].startswith('whsec_') and len(c['STRIPE_WEBHOOK_SECRET'])>12},
                'missing':[k for k,v in c.items() if not v]})
        if action=='webhook' and method=='POST':return response(200,webhook(headers,raw))
        allowed={'signup':{'POST'},'login':{'POST'},'reset':{'POST'},'new_password':{'POST'},'logout':{'POST'},'session':{'GET'},'inventory':{'GET','PUT'},'history':{'GET','DELETE'},'decision':{'POST'},'credits':{'GET'},'checkout':{'POST'},'analyze':{'POST'},'ad':{'POST'}}
        if action not in allowed or method not in allowed[action]:raise PilotError(405,'method_not_allowed','That action or method is not supported.')
        if method!='GET':verify_origin(headers)
        try:body=json.loads(raw or b'{}')
        except ValueError:raise PilotError(400,'bad_request','Send a JSON object.')
        if not isinstance(body,dict):raise PilotError(400,'bad_request','Send a JSON object.')
        if action in ('signup','login'):
            required('SUPABASE_URL','SUPABASE_ANON_KEY','SUPABASE_SERVICE_ROLE_KEY','PILOT_ORIGIN','PILOT_ALLOWED_EMAILS')
            email=body.get('email','');password=body.get('password','')
            if not isinstance(email,str) or not isinstance(password,str) or '@' not in email or len(email)>254 or not 12<=len(password)<=128:
                raise PilotError(400,'invalid_credentials','Use a valid email and a password of 12–128 characters.')
            try:allowed_email(email);invited=True
            except PilotError as e:
                if e.code!='invite_required':raise
                invited=False
            path='/auth/v1/signup' if action=='signup' else '/auth/v1/token?grant_type=password'
            signup_ack={'confirmationRequired':True,'message':'If signup can proceed, check your email for any confirmation request, then sign in. Use your original signup email, or ask CiteShare for help.'}
            if not invited:
                if action=='signup':return response(200,signup_ack)
                raise PilotError(401,'invalid_credentials','Unable to sign in. Check your email and password, or ask CiteShare for help with pilot access.')
            try:data=sb(path,'POST',{'email':email.strip(),'password':password})
            except PilotError as e:
                if e.status!=401:raise
                if action=='signup':return response(200,signup_ack)
                raise PilotError(401,'invalid_credentials','Unable to sign in. Check your email and password, or ask CiteShare for help with pilot access.')
            # All signup attempts acknowledge alike; never reveal an invitation through an immediate session.
            if action=='signup':return response(200,signup_ack)
            if not data.get('access_token'):raise PilotError(401,'invalid_credentials','Unable to sign in. Check your email and password, or ask CiteShare for help with pilot access.')
            # GoTrue is authoritative for identity; never accept a caller-supplied user id.
            response_headers['Set-Cookie']=session_cookie(data)
            return response(200,{'signedIn':True})
        if action=='reset':
            # Same answer whether or not the email has an account, so the form can't be used to discover accounts.
            c=required('SUPABASE_URL','SUPABASE_ANON_KEY','PILOT_ORIGIN','PILOT_ALLOWED_EMAILS')
            email=body.get('email','')
            if not isinstance(email,str) or '@' not in email or len(email)>254:raise PilotError(400,'invalid_email','Enter the email you signed up with.')
            try:allowed_email(email);invited=True
            except PilotError:invited=False
            if invited:
                back=urllib.parse.quote(c['PILOT_ORIGIN'].rstrip('/')+'/pilot.html',safe='')
                try:sb('/auth/v1/recover?redirect_to='+back,'POST',{'email':email.strip()})
                except PilotError:raise PilotError(503,'reset_unavailable','We couldn’t send a reset email right now. Wait a minute, then try again.')
            return response(200,{'sent':True,'message':'If that email has a pilot account, a reset link is on its way. Use the email you first signed up with. If nothing arrives in a few minutes, check your spam folder, or ask CiteShare which email your pilot account uses.'})
        if action=='new_password':
            # The reset link signs the person in with a short-lived recovery token. Check it with the account
            # provider, save the new password with it, then keep them signed in.
            required('SUPABASE_URL','SUPABASE_ANON_KEY','PILOT_ORIGIN','PILOT_ALLOWED_EMAILS')
            access=body.get('accessToken');refresh_token=body.get('refreshToken','');password=body.get('password','')
            if not isinstance(access,str) or not access or len(access)>8192 or not isinstance(refresh_token,str) or len(refresh_token)>8192:
                raise PilotError(400,'reset_link_invalid','That reset link is incomplete. Request a new one.')
            if not isinstance(password,str) or not 12<=len(password)<=128:raise PilotError(400,'invalid_credentials','Use a password of 12–128 characters.')
            try:user=sb('/auth/v1/user',token=access)
            except PilotError as e:
                if e.status==401:raise PilotError(400,'reset_link_invalid','That reset link has expired or was already used. Request a new one.')
                raise
            allowed_email(user.get('email'))
            try:sb('/auth/v1/user','PUT',{'password':password},token=access)
            except PilotError as e:
                if e.status==401:raise PilotError(400,'reset_link_invalid','That reset link has expired or was already used. Request a new one.')
                raise PilotError(400,'password_not_saved','The new password wasn’t saved. Try a different password, or try again in a minute.')
            response_headers['Set-Cookie']=session_cookie({'access_token':access,'refresh_token':refresh_token})
            return response(200,{'passwordUpdated':True})
        if action=='logout':
            try:
                user,token,_=identity(headers);sb('/auth/v1/logout','POST',{},token=token)
            except PilotError:pass
            response_headers['Set-Cookie']=session_cookie({},clear=True)
            return response(200,{'signedOut':True})
        user,token,new_cookie=identity(headers);uid=user['id']
        if new_cookie:response_headers['Set-Cookie']=new_cookie
        # A page sends the account it is showing. If the cookie now belongs to someone else (another tab
        # signed in as a different account), refuse rather than write to or charge the wrong account. This
        # value is only ever used to refuse; the cookie stays the sole source of identity.
        expected=body.get('expectedUserId')
        if expected is not None and expected!=uid:
            raise PilotError(409,'account_changed','You are signed in as a different account in another tab. Refresh this page before continuing.')
        if action=='session':
            # First authenticated session provisions a zero-credit account without manual SQL.
            sb('/rest/v1/pilot_accounts?on_conflict=user_id','POST',{'user_id':uid},privileged=True,prefer='resolution=ignore-duplicates,return=minimal')
            rpc('pilot_reclaim_stale',{'p_user':uid})
            rows=sb('/rest/v1/pilot_accounts?user_id=eq.'+uid+'&select=credits',token=token)
            return response(200,{'user':{'id':uid,'email':user.get('email')},'credits':rows[0]['credits'] if rows else 0,'testOnly':True})
        if action=='inventory':
            if method=='GET':
                rows=sb('/rest/v1/pilot_inventory?user_id=eq.'+uid+'&select=tools,revision',token=token)
                return response(200,{**(rows[0] if rows else {'tools':[],'revision':0}),'userId':uid})
            tools=body.get('tools');revision=body.get('revision')
            if not isinstance(tools,list) or len(tools)>30 or any(not isinstance(t,str) or not t.strip() or len(t)>60 for t in tools) or type(revision)!=int or revision<0:
                raise PilotError(400,'invalid_inventory','Use up to 30 tool names and the current inventory revision.')
            saved=rpc('pilot_set_inventory',{'p_user':uid,'p_tools':list(dict.fromkeys(t.strip() for t in tools)),'p_revision':revision})
            return response(200,{**saved,'userId':uid})
        if action=='history':
            if method=='DELETE':
                record=valid_id(body.get('id'))
                sb('/rest/v1/pilot_checks?id=eq.'+record+'&user_id=eq.'+uid,'DELETE',token=token,prefer='return=representation')
                return response(200,{'deleted':True})
            checks=sb('/rest/v1/pilot_checks?user_id=eq.'+uid+'&select=id,question,result,created_at&order=created_at.desc&limit=30',token=token)
            # Decision Journal answers are extra detail: if they can't load (or the migration isn't applied yet),
            # history still loads and the page hides the journal.
            decisions=[]
            if checks:
                try:decisions=sb('/rest/v1/pilot_decisions?user_id=eq.'+uid+'&check_id=in.('+','.join(c['id'] for c in checks)+')&select=check_id,kind,answer,detail,created_at&order=id.asc&limit=1000',token=token)
                except PilotError:decisions=None
            return response(200,{'checks':checks,'decisions':decisions,'userId':uid})
        if action=='decision':
            return response(200,{**record_decision(uid,body),'userId':uid})
        if action=='credits':
            # Every change to this account's balance, newest first (migration 004), so the balance can be explained.
            return response(200,{'events':rpc('pilot_credit_history',{'p_user':uid,'p_limit':50}) or [],'userId':uid})
        if action=='checkout':return response(200,checkout(uid,valid_id(body.get('requestId'))))
        if action=='ad':
            from .web import _decode_image
            from .ad import extract_ad
            from .meta import client_from_env,MetaError
            # Check the upload and setup first, so a bad image or missing setup never uses up an ad check.
            try:image,mime=_decode_image(body.get('image'))
            except ValueError as e:raise PilotError(400,'invalid_image',str(e))
            client=client_from_env()
            if client is None:raise PilotError(503,'model_not_configured','Advertisement extraction is not configured.')
            check_ad_limit(uid)
            try:return response(200,extract_ad(image,mime,client))
            except MetaError:raise PilotError(502,'ad_read_failed','The ad couldn’t be read right now. Please try again in a moment.')
        if action=='analyze':return response(200,run_check(uid,body))
    except PilotError as e:return response(e.status,{'error':{'code':e.code,'message':e.message}})
    except Exception:
        # Unexpected provider failures must fail closed without leaking provider credentials.
        return response(503,{'error':{'code':'pilot_unavailable','message':'The pilot could not complete this request. No payment success is implied; check your account before retrying.'}})


def checkout(uid,request_id):
    c=required('PILOT_ORIGIN','STRIPE_WEBHOOK_SECRET','SUPABASE_SERVICE_ROLE_KEY')
    origin=c['PILOT_ORIGIN'].rstrip('/')
    data=stripe('/checkout/sessions',{'mode':'payment','payment_method_types[0]':'card','client_reference_id':uid,
        'line_items[0][price_data][currency]':OFFER['currency'],'line_items[0][price_data][unit_amount]':OFFER['amount'],
        'line_items[0][price_data][product_data][name]':OFFER['name'],'line_items[0][quantity]':1,
        'success_url':origin+'/pilot.html?checkout=success','cancel_url':origin+'/pilot.html?checkout=cancel'},
        idempotency='pilot:'+uid+':'+request_id)
    if data.get('livemode') is not False or not str(data.get('url','')).startswith('https://checkout.stripe.com/'):
        raise PilotError(503,'invalid_checkout','Stripe did not return a valid sandbox checkout.')
    order={'session_id':data['id'],'user_id':uid,'request_id':request_id,'amount':OFFER['amount'],'currency':OFFER['currency'],'credits':OFFER['credits']}
    sb('/rest/v1/pilot_orders?on_conflict=session_id','POST',order,privileged=True,prefer='resolution=ignore-duplicates,return=representation')
    return {'url':data['url'],'testOnly':True}


def webhook(headers,raw):
    c=required('STRIPE_WEBHOOK_SECRET','STRIPE_SECRET_KEY','SUPABASE_SERVICE_ROLE_KEY')
    if not c['STRIPE_SECRET_KEY'].startswith('sk_test_'):raise PilotError(503,'sandbox_only','Live payments are disabled.')
    try:
        pieces=headers.get('stripe-signature','').split(',');stamp=int(next(v[2:] for v in pieces if v.startswith('t=')))
        signatures=[v[3:] for v in pieces if v.startswith('v1=')]
        if abs(time.time()-stamp)>300:raise ValueError()
        expected=hmac.new(c['STRIPE_WEBHOOK_SECRET'].encode(),str(stamp).encode()+b'.'+raw,hashlib.sha256).hexdigest()
        if not any(hmac.compare_digest(expected,s) for s in signatures):raise ValueError()
        event=json.loads(raw)
    except (ValueError,StopIteration):raise PilotError(400,'invalid_signature','Webhook signature verification failed.')
    if event.get('livemode') is not False:raise PilotError(400,'sandbox_only','Only sandbox events are accepted.')
    if event.get('type') in ('charge.refunded','charge.dispute.created','charge.dispute.closed','refund.updated','refund.failed','charge.refund.updated'):
        return reverse_payment(event)
    if event.get('type') not in ('checkout.session.completed','checkout.session.async_payment_succeeded'):return {'received':True,'ignored':True}
    sid=event.get('data',{}).get('object',{}).get('id','')
    if not isinstance(sid,str) or not sid.startswith('cs_test_'):raise PilotError(400,'invalid_session','Invalid sandbox session.')
    canonical=stripe('/checkout/sessions/'+urllib.parse.quote(sid,safe=''))
    if canonical.get('payment_status')!='paid':return {'received':True,'fulfilled':False}
    if canonical.get('livemode') is not False or canonical.get('mode')!='payment':raise PilotError(400,'sandbox_only','Only paid sandbox check packs are supported.')
    if type(canonical.get('amount_total')) is not int or not isinstance(canonical.get('currency'),str):raise PilotError(400,'invalid_payment','The payment total or currency is missing.')
    uid=valid_id(canonical.get('client_reference_id'))
    result=rpc('pilot_fulfill_order',{'p_session':sid,'p_user':uid,'p_amount':canonical.get('amount_total'),'p_currency':canonical.get('currency')})
    return {'received':True,**result}


def reverse_payment(event):
    """A refund or dispute for a pilot check pack takes its credits back under the unused-credit policy
    (migration 004): never below zero, with anything already spent recorded as written off. Like fulfillment,
    it trusts only what Stripe returns for the object, not the event body."""
    kind='dispute' if event['type'].startswith('charge.dispute.') else 'refund'
    oid=event.get('data',{}).get('object',{}).get('id','')
    refund_object=event['type'] in ('refund.updated','refund.failed','charge.refund.updated')
    prefixes=('dp_','du_') if kind=='dispute' else ('re_',) if refund_object else ('ch_','py_')
    if not isinstance(oid,str) or not oid.startswith(prefixes) or len(oid)>255:raise PilotError(400,'invalid_object','Invalid refund or dispute.')
    canonical=stripe(('/disputes/' if kind=='dispute' else '/refunds/' if refund_object else '/charges/')+urllib.parse.quote(oid,safe=''))
    if not refund_object and canonical.get('livemode') is not False:raise PilotError(400,'sandbox_only','Only sandbox events are accepted.')
    charge_id=canonical.get('charge') if kind=='dispute' or refund_object else oid
    if not isinstance(charge_id,str) or not charge_id.startswith(('ch_','py_')):raise PilotError(400,'invalid_payment','Invalid charge reference.')
    charge=canonical if kind=='refund' and not refund_object else stripe('/charges/'+urllib.parse.quote(charge_id,safe=''))
    if charge.get('livemode') is not False:raise PilotError(400,'sandbox_only','Only sandbox events are accepted.')
    intent=charge.get('payment_intent')
    if not isinstance(intent,str) or not intent.startswith('pi_'):return {'received':True,'ignored':True,'reason':'not_a_checkout_payment'}
    sessions=stripe('/checkout/sessions?limit=2&payment_intent='+urllib.parse.quote(intent,safe='')).get('data') or []
    if len(sessions)!=1 or not str(sessions[0].get('id','')).startswith('cs_test_'):return {'received':True,'ignored':True,'reason':'not_a_pilot_payment'}
    if type(charge.get('amount')) is not int or charge['amount']!=sessions[0].get('amount_total') or charge.get('currency')!=sessions[0].get('currency'):
        raise PilotError(400,'invalid_payment','The reversal does not match the payment.')
    sources=[]
    for source_kind,route in (('refund','refunds'),('dispute','disputes')):
        listed=reversal_list(route,charge_id)
        if source_kind==kind and (kind=='dispute' or refund_object) and not any(x.get('id')==oid for x in listed):listed.append(canonical)
        for item in listed:
            if not isinstance(item.get('id'),str) or not item['id'].startswith(('re_',) if source_kind=='refund' else ('dp_','du_')) or item.get('livemode',False) is not False or item.get('charge')!=charge_id or item.get('currency')!=charge['currency'] or type(item.get('amount')) is not int or not 0<item['amount']<=charge['amount']:
                raise PilotError(400,'invalid_payment','Invalid reversal source.')
            sources.append({'id':item.get('id'),'kind':source_kind,'amount':item['amount'],'status':item.get('status')})
    refunded=charge.get('amount_refunded')
    if type(refunded) is not int or refunded<0 or refunded>charge['amount'] or refunded>sum(x['amount'] for x in {x['id']:x for x in sources if x['kind']=='refund'}.values()):
        raise PilotError(503,'provider_unavailable','The payment sources could not be read completely.')
    result=rpc('pilot_reconcile_reversals',{'p_session':sessions[0]['id'],'p_sources':sources})
    return {'received':True,'kind':kind,**result}


def reversal_list(route,charge):
    """Read all sources, not just the charge's ten embedded refunds. Fail closed on incomplete lists."""
    path='/'+route+'?limit=100&charge='+urllib.parse.quote(charge,safe='')
    items=[];cursor=None
    for _ in range(10):
        page=stripe(path+('&starting_after='+urllib.parse.quote(cursor,safe='') if cursor else ''))
        if not isinstance(page,dict) or not isinstance(page.get('data'),list) or type(page.get('has_more')) is not bool:
            raise PilotError(503,'provider_unavailable','The payment sources could not be read completely.')
        rows=page['data']
        if not all(isinstance(r,dict) for r in rows):raise PilotError(503,'provider_unavailable','Invalid payment sources.')
        items.extend(rows)
        if not page['has_more']:return items
        next_cursor=rows[-1].get('id') if rows else None
        if not isinstance(next_cursor,str) or not next_cursor or next_cursor==cursor:break
        cursor=next_cursor
    raise PilotError(503,'provider_unavailable','The payment sources could not be read completely.')


DECISION_ANSWERS={'plan':('wait','look_elsewhere','use_owned','buy'),'opinion':('changed_mind','changed_terms','confirmed','still_deciding'),
                  'action':('bought','not_yet','decided_not'),'inventory':('added',)}


def _text(value,limit,code,message,required=False):
    if value is None and not required:return ''
    if not isinstance(value,str) or len(value)>limit or (required and not value.strip()):raise PilotError(400,code,message)
    return value.strip()


def decision_detail(kind,answer,detail):
    """Keep only the fields each answer can carry, with bounded sizes. Anything else is dropped."""
    if detail is None:detail={}
    if not isinstance(detail,dict):raise PilotError(400,'invalid_decision','Send the answer details as an object.')
    if kind=='plan' and answer=='wait':
        evidence=detail.get('evidence') or []
        if not isinstance(evidence,list) or len(evidence)>10:raise PilotError(400,'invalid_decision','Choose up to 10 items that would help you decide.')
        picked=[_text(x,200,'invalid_decision','Each item can be up to 200 characters.',True) for x in evidence]
        out={'evidence':list(dict.fromkeys(picked))}
        note=_text(detail.get('note'),500,'invalid_decision','Keep the note to 500 characters.')
        return {**out,**({'note':note} if note else {})}
    if kind=='plan' and answer=='look_elsewhere':
        considering=_text(detail.get('considering'),200,'invalid_decision','Keep what you are considering to 200 characters.')
        return {'considering':considering} if considering else {}
    if kind=='plan' and answer=='use_owned':
        tool=_text(detail.get('tool'),60,'invalid_decision','Use a tool name of up to 60 characters.')
        return {'tool':tool} if tool else {}
    if kind=='inventory':
        return {'tool':_text(detail.get('tool'),60,'invalid_tool','Use a tool name of 1–60 characters.',True)}
    return {}


def record_decision(uid,body):
    check_id=valid_id(body.get('checkId'))
    kind=body.get('kind');answer=body.get('answer')
    if kind not in DECISION_ANSWERS or answer not in DECISION_ANSWERS[kind]:
        raise PilotError(400,'invalid_decision','That answer isn’t one of the options.')
    # The page sends one key per save; a retry with the same key returns the saved answer instead of adding another.
    request_key=valid_id(body.get('requestKey')) if body.get('requestKey') is not None else None
    saved=rpc('pilot_record_decision',{'p_user':uid,'p_check':check_id,'p_kind':kind,'p_answer':answer,'p_detail':decision_detail(kind,answer,body.get('detail')),'p_request':request_key})
    status=(saved or {}).get('status')
    if status=='recorded':return {'checkId':check_id,'events':saved.get('events') or []}
    if status=='not_found':raise PilotError(404,'check_not_found','That saved check isn’t in your history any more. Refresh your account.')
    if status=='already_answered':raise PilotError(409,'already_answered','This question already had a saved answer, so this change wasn’t saved. The saved answer is shown now.')
    if status=='request_changed':raise PilotError(409,'already_answered','Your first answer was saved before you changed it, so the change wasn’t saved. The saved answer is shown now.')
    if status=='purchase_not_recorded':raise PilotError(409,'purchase_not_recorded','Record that you bought it before adding it to your tools.')
    if status=='inventory_full':raise PilotError(409,'inventory_full','Your tool list already has 30 tools. Remove one, then try again.')
    raise PilotError(503,'pilot_unavailable','Your answer couldn’t be saved right now. Try again in a moment.')


def run_check(uid,body):
    from .web import _decode_image
    from .analyze import analyze,settings_from_env,StepError
    from .meta import client_from_env
    request_id=valid_id(body.get('requestId'))
    question=body.get('question','Should I complete this purchase?')
    if not isinstance(question,str) or not question.strip() or len(question)>500:raise PilotError(400,'invalid_question','Use a question of 1–500 characters.')
    try:image,mime=_decode_image(body.get('image'))
    except ValueError as e:raise PilotError(400,'invalid_image',str(e))
    client=client_from_env()
    if client is None:raise PilotError(503,'model_not_configured','Screenshot analysis is not configured yet.')
    fingerprint=hashlib.sha256(image+b'\x00'+question.encode()).hexdigest()
    # A new request for an already-completed screenshot/question needs explicit consent.
    # Replaying the SAME request ID remains idempotent and never consumes a second credit.
    if not body.get('confirmRepeat'):
        # Do not block an idempotent retry even if another matching check was completed later.
        same_request=sb('/rest/v1/pilot_usage?id=eq.'+request_id+'&user_id=eq.'+uid+'&select=id&limit=1',privileged=True)
        recent=[] if same_request else sb('/rest/v1/pilot_usage?user_id=eq.'+uid+'&fingerprint=eq.'+fingerprint+'&status=eq.completed&select=id,created_at&order=created_at.desc&limit=1',privileged=True)
        if recent and recent[0]['id']!=request_id:
            from datetime import datetime,timezone,timedelta
            try:
                checked=datetime.fromisoformat(recent[0]['created_at'].replace('Z','+00:00'))
                if datetime.now(timezone.utc)-checked<timedelta(hours=24):
                    raise PilotError(409,'repeat_confirmation_required','This screenshot and question were checked in the last 24 hours. Run again and use another credit?')
            except (ValueError,TypeError):pass
    reservation=rpc('pilot_reserve_check',{'p_user':uid,'p_request':request_id,'p_fingerprint':fingerprint})
    if reservation['status']=='completed' and reservation.get('result'):return reservation['result']
    if reservation['status']=='no_credits':raise PilotError(402,'no_credits','Add a sandbox check pack first.')
    if reservation['status']!='reserved_new':raise PilotError(409,'check_in_progress','This request is already running or was released. Check history before starting a new one.')
    try:
        result=analyze(image,mime,question,client,settings_from_env(),'auto')
        rpc('pilot_complete_check',{'p_user':uid,'p_request':request_id,'p_question':question,'p_result':result})
        return result
    except Exception:
        # Database transaction releases at most once and only if still reserved.
        try:rpc('pilot_release_check',{'p_user':uid,'p_request':request_id})
        except Exception:pass
        raise PilotError(503,'check_failed','The check did not complete. Refresh your account/history before retrying; failed reservations are released when reachable.')
