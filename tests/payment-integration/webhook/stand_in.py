"""Local stand-in for the part of Supabase's REST layer that aiscart/pilot.py calls on the webhook and
checkout paths. It listens on 127.0.0.1 only and runs each call against the real migration in a local
PostgreSQL, as the service_role database role (what a service key maps to in Supabase).

Routes (everything else answers 404):
  POST /rest/v1/rpc/pilot_fulfill_order   -> select <schema>.pilot_fulfill_order(...)
  POST /rest/v1/rpc/pilot_reclaim_stale   -> select <schema>.pilot_reclaim_stale(...)
  POST /rest/v1/rpc/pilot_reverse_order   -> select <schema>.pilot_reverse_order(...)
  POST /rest/v1/pilot_orders?on_conflict=session_id  -> insert ... on conflict (session_id) do nothing

Database errors are mapped to HTTP statuses by an EMULATION of PostgREST's documented rules, not by a
real PostgREST: SQLSTATE P0001 (a plpgsql "raise exception") -> 400; 40001, 40P01 and class 23 -> 409;
42501 -> 403; anything else -> 400. Real Supabase behaviour has not been checked by these tests.
"""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import psycopg

RPC = {  # function -> ordered (parameter, SQL cast)
    'pilot_fulfill_order': [('p_session', 'text'), ('p_user', 'uuid'), ('p_amount', 'integer'), ('p_currency', 'text')],
    'pilot_reclaim_stale': [('p_user', 'uuid')],
    'pilot_reverse_order': [('p_session', 'text'), ('p_kind', 'text'), ('p_refunded', 'integer')],
    'pilot_reconcile_reversals': [('p_session', 'text'), ('p_sources', 'jsonb')],
}
ORDER_COLS = ('session_id', 'user_id', 'request_id', 'amount', 'currency', 'credits')


def http_status_for(sqlstate):
    if sqlstate in ('40001', '40P01') or (sqlstate or '').startswith('23'):
        return 409
    if sqlstate == '42501':
        return 403
    return 400


class StandIn:
    def __init__(self, dsn, service_key, schema='public'):
        """schema: where the RPC functions are looked up. 'public' is the app's own; a control points it elsewhere."""
        self.dsn, self.service_key, self.schema = dsn, service_key, schema
        self.log = []                 # one dict per call, in arrival order
        self._lock = threading.Lock()
        self.inflight = 0
        self.max_inflight = 0         # most database calls seen at once: evidence that a burst really overlapped
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.0'

            def log_message(self, *args):
                pass

            def _send(self, code, obj):
                raw = b'' if obj is None else json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                n = int(self.headers.get('Content-Length') or 0)
                body = json.loads(self.rfile.read(n) or b'null')
                code, obj = outer.dispatch(self.path, self.headers, body)
                self._send(code, obj)

            do_GET = do_POST

        class Server(ThreadingHTTPServer):
            request_queue_size = 128
            daemon_threads = True

        self.httpd = Server(('127.0.0.1', 0), Handler)
        self.url = 'http://127.0.0.1:%d' % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def record(self, **kw):
        with self._lock:
            self.log.append(kw)

    def _is_service_key(self, headers):
        scheme, _, token = (headers.get('Authorization') or '').partition(' ')
        return scheme.lower() == 'bearer' and token == self.service_key

    def dispatch(self, path, headers, body):
        if not self._is_service_key(headers):
            self.record(route=path, http=401, note='not the service key')
            return 401, {'message': 'bad key'}
        route, _, query = path.partition('?')
        with self._lock:
            self.inflight += 1
            self.max_inflight = max(self.max_inflight, self.inflight)
        try:
            with psycopg.connect(self.dsn, autocommit=False) as conn:
                conn.execute('set role service_role')
                if route.startswith('/rest/v1/rpc/') and route.rsplit('/', 1)[-1] in RPC:
                    name = route.rsplit('/', 1)[-1]
                    spec = RPC[name]
                    args = [json.dumps(body[p]) if t=='jsonb' else body[p] for p, t in spec]
                    sql = 'select %s.%s(%s) as r' % (self.schema, name, ','.join('%s=>%%s::%s' % (p, t) for p, t in spec))
                    row = conn.execute(sql, args).fetchone()
                    conn.commit()
                    self.record(route=name, schema=self.schema, args=body, http=200, result=row[0])
                    return 200, row[0]
                if route == '/rest/v1/pilot_orders' and query == 'on_conflict=session_id':
                    cols = ','.join(ORDER_COLS)
                    row = conn.execute(
                        'insert into public.pilot_orders(%s) values(%s) on conflict(session_id) do nothing returning to_jsonb(pilot_orders)'
                        % (cols, ','.join(['%s'] * len(ORDER_COLS))), [body[c] for c in ORDER_COLS]).fetchone()
                    conn.commit()
                    self.record(route='insert pilot_orders', http=201, sid=body['session_id'])
                    return 201, [row[0]] if row else []
            self.record(route=path, http=404)
            return 404, {'message': 'not implemented in the stand-in'}
        except psycopg.Error as e:
            st = getattr(e.diag, 'sqlstate', None) or getattr(e, 'sqlstate', None)
            code = http_status_for(st)
            msg = e.diag.message_primary or str(e)
            self.record(route=route.rsplit('/', 1)[-1], schema=self.schema, args=body, http=code, sqlstate=st, message=msg)
            return code, {'code': st, 'message': msg}
        finally:
            with self._lock:
                self.inflight -= 1

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
