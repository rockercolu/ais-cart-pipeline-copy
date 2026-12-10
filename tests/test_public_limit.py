"""Public live request budgets fail closed; no model, network or real credentials."""
import base64
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from aiscart import web
from aiscart.pilot import PilotError

headers = {'Authorization': 'Bearer test-only'}
image = base64.b64encode(b'\x89PNGtest').decode()
bodies = {'/api/analyze': {'image': image}, '/api/ad': {'image': image}, '/api/goal': {'goal': 'Find a tool'}}
with patch.dict(os.environ, {'SERVICE_TOKEN': 'test-only', 'RATE_LIMIT_PER_HOUR': '2'}), \
     patch('aiscart.web.client_from_env', return_value=SimpleNamespace(mode='live')), \
     patch('aiscart.web.analyze', return_value={'ok': True}) as analyze, \
     patch('aiscart.web.extract_ad', return_value={'ok': True}) as ad, \
     patch('aiscart.web.interpret_goal', return_value={'ok': True}) as goal:
    for route, body in bodies.items():
        with patch('aiscart.pilot.rpc', return_value={'allowed': False}) as counter:
            status, hs, raw = web.handle('POST', route, headers, json.dumps(body).encode())
            assert status == 429 and hs['Retry-After'] == '3600'
            assert not any(f.called for f in (analyze, ad, goal))
            assert counter.call_args.args == ('api_count_model_request', {'p_limit': 2})
        for result in ({}, None, {'allowed': 'true'}):
            with patch('aiscart.pilot.rpc', return_value=result):
                assert web.handle('POST', route, headers, json.dumps(body).encode())[0] == 503
        with patch('aiscart.pilot.rpc', side_effect=PilotError(503,'setup_required','private detail')):
            status, _, raw = web.handle('POST', route, headers, json.dumps(body).encode())
            assert status == 503 and b'private detail' not in raw
        with patch('aiscart.pilot.rpc', return_value={'allowed': True}):
            assert web.handle('POST', route, headers, json.dumps(body).encode())[0] == 200
        for f in (analyze, ad, goal): f.reset_mock()
    with patch('aiscart.pilot.rpc') as counter:
        for route in bodies:
            assert web.handle('POST',route,headers,b'{}')[0] == 400
            assert web.handle('POST',route,{},b'{}')[0] == 401
        assert not counter.called
    for setting in ('0','-1','bad'):
        with patch.dict(os.environ,{'RATE_LIMIT_PER_HOUR':setting}), patch('aiscart.pilot.rpc',return_value={'allowed':True}) as counter:
            web.handle('POST','/api/ad',headers,json.dumps(bodies['/api/ad']).encode())
            assert counter.call_args.args[1]['p_limit'] == 60
    with patch('aiscart.web.client_from_env', return_value=SimpleNamespace(mode='mock')), patch('aiscart.pilot.rpc') as counter:
        assert web.handle('POST','/api/ad',headers,json.dumps(bodies['/api/ad']).encode())[0] == 200
        assert not counter.called
print('PASS shared public request limits: all routes, invalid inputs, invalid configuration, unavailable counter, and sample mode')
