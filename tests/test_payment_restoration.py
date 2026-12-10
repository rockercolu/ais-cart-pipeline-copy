"""Signed webhook routing and canonical Stripe reconciliation; no real accounts or money."""
import hashlib,hmac,json,os,sys,time
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parent.parent))
from aiscart import pilot

charge={'id':'ch_test','livemode':False,'amount':500,'amount_refunded':500,'currency':'usd','payment_intent':'pi_test'}
refund={'id':'re_test','charge':'ch_test','amount':500,'currency':'usd','status':'failed'}
dispute={'id':'dp_test','charge':'ch_test','amount':500,'currency':'usd','status':'won','livemode':False}
session={'id':'cs_test_restore','amount_total':500,'currency':'usd'}
def stripe(path,*a,**k):
    if path=='/charges/ch_test':return charge
    if path=='/refunds/re_test':return refund
    if path=='/disputes/dp_test':return dispute
    if path.startswith('/checkout/sessions?'):return {'data':[session]}
    if path.startswith('/refunds?'):return {'data':[refund],'has_more':False}
    if path.startswith('/disputes?'):return {'data':[dispute],'has_more':False}
    raise AssertionError(path)
def event(kind,oid,valid=True):
    raw=json.dumps({'livemode':False,'type':kind,'data':{'object':{'id':oid,'status':'succeeded','amount':1}}}).encode()
    stamp=str(int(time.time()));sig=hmac.new(b'whsec_fixture',stamp.encode()+b'.'+raw,hashlib.sha256).hexdigest()
    return pilot.webhook({'stripe-signature':f't={stamp},v1={sig if valid else "wrong"}'},raw)
with patch.dict(os.environ,{'STRIPE_WEBHOOK_SECRET':'whsec_fixture','STRIPE_SECRET_KEY':'sk_test_fixture','SUPABASE_SERVICE_ROLE_KEY':'test-only'}), \
     patch('aiscart.pilot.stripe',side_effect=stripe),patch('aiscart.pilot.rpc',return_value={'status':'restored','credits_restored':10}) as rpc:
    for kind,oid in [('refund.failed','re_test'),('refund.updated','re_test'),('charge.refund.updated','re_test'),('charge.dispute.closed','dp_test'),('charge.refunded','ch_test'),('charge.dispute.created','dp_test')]:
        assert event(kind,oid)['credits_restored']==10
        sources=rpc.call_args.args[1]['p_sources']
        assert {s['status'] for s in sources}=={'failed','won'}
    rpc.reset_mock()
    try:event('refund.failed','re_test',False);raise AssertionError('forged accepted')
    except pilot.PilotError as e:assert e.code=='invalid_signature'
    assert not rpc.called
    with patch('aiscart.pilot.stripe',return_value={'data':[],'has_more':True}):
        try:pilot.reversal_list('refunds','ch_test');raise AssertionError('incomplete accepted')
        except pilot.PilotError as e:assert e.status==503
    with patch('aiscart.pilot.stripe',side_effect=[{'data':[{'id':'re_first'}],'has_more':True},{'data':[{'id':'re_last'}],'has_more':False}]) as pages:
        assert len(pilot.reversal_list('refunds','ch_test'))==2
        assert 'starting_after=re_first' in pages.call_args.args[0]
print('PASS signed restoration events: canonical state beats payload, all routes, forged rejection and complete pagination')
