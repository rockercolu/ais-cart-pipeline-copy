"""Regression checks from the December 2026 whole-codebase review: malformed requests and model answers must
fail as clear, handled errors, never crash a request. No network, no keys: python3 tests/test_hardening.py
"""
import base64
import http.client
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ["SERVICE_TOKEN"] = "hardening-test-only"
os.environ["RATE_LIMIT_PER_HOUR"] = "0"

from aiscart import web                                  # noqa: E402
from aiscart.ad import extract_ad                        # noqa: E402
from aiscart.analyze import StepError, analyze, settings_from_env   # noqa: E402
from aiscart.meta import MetaClient, MetaError, MockClient          # noqa: E402

passed = 0


def check(name, condition):
    global passed
    if not condition:
        raise AssertionError(name)
    passed += 1
    print("PASS", name)


# Requests
for token in ("", "   "):
    for mock in ("0", "1"):
        with patch.dict(os.environ, {"SERVICE_TOKEN": token, "MOCK": mock}), patch("aiscart.web.client_from_env") as factory:
            for route in ("/api/analyze", "/api/ad", "/api/goal"):
                status, _, body = web.handle("POST", route, {"Authorization": "Bearer anything"}, b"{}")
                check(f"{route} refuses missing configuration (blank={bool(token)}, mock={mock})",
                      status == 503 and json.loads(body)["error"]["code"] == "service_not_configured")
            check("Missing service token never creates a model client", not factory.called)
for headers in ({}, {"Authorization": "Bearer wrong"}):
    for route in ("/api/analyze", "/api/ad", "/api/goal"):
        status, _, _ = web.handle("POST", route, headers, b"{}")
        check(f"{route} refuses absent or incorrect caller token", status == 401)
for headers in ({"Authorization": "Bearer hardening-test-only"}, {"X-Service-Token": "hardening-test-only"}):
    status, _, _ = web.handle("POST", "/api/analyze", headers, b"{}")
    check("A configured caller reaches input validation", status == 400)
status, _, body = web.handle("POST", "/api/analyze", {"Authorization": "Bearer hardening-test-only"}, json.dumps([1, 2]).encode())
check("A JSON body that isn't an object is a 400, not a crash", status == 400 and json.loads(body)["error"]["message"] == "Send a JSON object.")
wav = base64.b64encode(b"RIFF\x24\x00\x00\x00WAVEfmt ").decode()
webp = base64.b64encode(b"RIFF\x24\x00\x00\x00WEBPVP8 ").decode()
try:
    web._decode_image(wav)
    check("A WAV file is not accepted as a WebP image", False)
except ValueError:
    check("A WAV file is not accepted as a WebP image", True)
check("A real WebP image is accepted", web._decode_image(webp)[1] == "image/webp")

# The model client: a connection cut while the answer is being read is a model failure, not a crash.
class Cut:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): raise http.client.IncompleteRead(b"{\"choi")
for error in (lambda *a, **k: Cut(), lambda *a, **k: (_ for _ in ()).throw(ConnectionResetError("reset"))):
    with patch("urllib.request.urlopen", side_effect=error):
        try:
            MetaClient("test-key").chat("muse-spark-1.3", "s", "t")
            check("A cut connection raises MetaError", False)
        except MetaError:
            check("A cut connection raises MetaError", True)

with patch("urllib.request.urlopen", side_effect=TimeoutError("model timed out")) as request:
    try:
        MetaClient("test-key").chat("muse-spark-1.3", "s", "t")
        check("A model timeout raises MetaError", False)
    except MetaError:
        check("A model timeout raises MetaError with an 80-second socket limit", request.call_args.kwargs["timeout"] == 80)
for timeout in (0, -1, 81, float("inf"), float("nan")):
    try:
        MetaClient("test-key", timeout=timeout)
        check("Unbounded or invalid model timeout is refused", False)
    except ValueError:
        check("Unbounded or invalid model timeout is refused", True)
check("A shorter model timeout is allowed", MetaClient("test-key", timeout=2).timeout == 2)

# The pipeline: a model answer that is JSON but the wrong shape is a failed step. A bad verdict is never shown as BUY.
image = (ROOT / "eval/samples/checkout_01_domain.png").read_bytes()
base = MockClient()


class Bad:
    mode = "test"
    def __init__(self, step, answer): self.step, self.answer = step, answer
    def chat(self, model, system, text, image=None, schema_name=None, schema=None, temperature=None, reasoning=None, hint=None):
        parsed, usage, latency = base.chat(model, system, text, image, schema_name, schema, temperature, reasoning, hint)
        return (self.answer if schema_name == self.step else parsed), usage, latency


for step, answer, expected in (("cart_extraction", [], "extract"), ("cart_extraction", {"line_items": "x"}, "extract"),
                               ("cart_review", {"corrections": [None]}, "review"), ("cart_verdict", None, "verdict"),
                               ("cart_verdict", {"decision": "BUY", "reasons": "x"}, "verdict")):
    try:
        result = analyze(image, "image/png", "q", Bad(step, answer), settings_from_env(), "always")
        check(f"{step} answer {json.dumps(answer)} fails the step", result["verdict"]["decision"] not in ("BUY", "TRIAL"))
    except StepError as e:
        check(f"{step} answer {json.dumps(answer)} fails the {expected} step, not the request", e.step == expected)

# The ad extractor: list fields that come back as something else count as empty.
class Live:
    mode = "live"
    def chat(self, *a, **k): return {"advertiser": "A", "product": "P", "claims": {"x": 1}, "offers": {"a": 1}, "links": "x"}, {}, 0.1
ad = extract_ad(b"x", "image/png", Live())["extraction"]
check("Ad fields of the wrong type are treated as empty", ad["claims"] == [] and ad["offers"] == [] and ad["links"] == [])

# Deploy config: pages can't be framed by another site (clickjacking on checkout and delete buttons).
headers = json.loads((ROOT / "vercel.json").read_text()).get("headers", [])
frame = {h["key"]: h["value"] for rule in headers for h in rule["headers"]}
check("Pages refuse to be framed by other sites", frame.get("X-Frame-Options") == "DENY" and "frame-ancestors 'none'" in frame.get("Content-Security-Policy", ""))

print(f"{passed} hardening checks passed")
