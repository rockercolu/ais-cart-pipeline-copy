#!/usr/bin/env python3
"""Does the question change the verdict for the same screenshot, and if so, why?

Run one screenshot against a deployed service with two or more questions, several times each:

  export AISCART_TOKEN=...      # the service token, read from the environment only
  python3 eval/question_rerun.py --url https://your-app.vercel.app --image synthetic.png \\
      --question "Is the price and renewal OK?" --question "Is the renewal OK?" --runs 3

Or compare results you already have (an /api/analyze answer, one saved pilot check, or a whole pilot history answer):

  python3 eval/question_rerun.py --compare first.json second.json

Writes eval/runs/questions_<time>/ with every raw answer, REPORT.md and summary.json. The report says, in order:
1. whether the facts (price, renewal, trial, cancellation, test context) were the same in every read. The extraction
   never sees the question, so a difference here is model variance, not the question;
2. whether the same question gave the same decision every time;
3. when the facts match but the decision changes with the question, whether the approving read left out a purchase
   risk that another read relied on (likely overlooked) or covered every one of them (a difference to judge by hand).
Python 3.9+, standard library only.
"""
import argparse
import base64
import hashlib
import itertools
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from aiscart.checks import norm  # noqa: E402
from aiscart.schema import ITEM_FIELDS, TOP_FIELDS  # noqa: E402

APPROVALS = ("BUY", "TRIAL")
# Fields that carry purchase risk whatever the question asks about.
RISK_FIELDS = ["total_due_now", "subtotal", "discounts", "tax", "renewal_terms", "trial_terms",
               "cancellation_terms", "other_conditions"]
TEST_CONTEXT = re.compile(r"\b(test mode|test card|testing|sandbox|synthetic|sample checkout|not a real|demo)\b", re.I)


def unwrap(data, source):
    """Accepts an /api/analyze answer, one pilot check ({question, result}) or a pilot history answer ({checks: [...]})."""
    if isinstance(data, dict) and isinstance(data.get("checks"), list) and "verdict" not in data:
        return [r for i, c in enumerate(data["checks"]) for r in unwrap(c, f"{source}#{i}")]
    if isinstance(data, dict) and isinstance(data.get("result"), dict):
        r = dict(data["result"])
        r.setdefault("question", data.get("question"))
        return [(source, r)]
    if isinstance(data, dict) and isinstance(data.get("verdict"), dict) and isinstance(data.get("facts"), dict):
        return [(source, data)]
    raise ValueError(f"{source}: not an analyze result, a saved pilot check or a pilot history answer")


def fact_paths(facts):
    out = {k: facts.get(k) for k in TOP_FIELDS}
    for i, it in enumerate(facts.get("line_items") or []):
        for k in ITEM_FIELDS:
            out[f"line_items[{i}].{k}"] = (it or {}).get(k)
    out["uncertainty_flags"] = {"status": "list", "value": ", ".join(sorted(facts.get("uncertainty_flags") or []))}
    return out


def _key(f):
    f = f if isinstance(f, dict) else {}
    return (f.get("status"), norm(f.get("value") or ""))


def facts_fingerprint(facts):
    return hashlib.sha256(json.dumps({k: _key(v) for k, v in sorted(fact_paths(facts).items())}).encode()).hexdigest()[:8]


def facts_differences(runs):
    """Every field whose status or value is not the same in all runs."""
    paths = sorted(set().union(*(fact_paths(r["facts"]) for _, r in runs)))
    diffs = []
    for p in paths:
        seen = [_key(fact_paths(r["facts"]).get(p)) for _, r in runs]
        if len(set(seen)) > 1:
            diffs.append({"field": p, "values": [{"run": lbl, "status": s, "value": (fact_paths(r["facts"]).get(p) or {}).get("value")}
                                                  for (lbl, r), (s, _) in zip(runs, seen)]})
    return diffs


def verdict_words(v):
    """The model's own words, before any hold-back rewrote what users see."""
    reasons = v.get("model_reasons") if v.get("held_back") else v.get("reasons")
    head = v.get("model_headline") if v.get("held_back") else v.get("headline")
    checks = v.get("model_check_before_buying") if v.get("held_back") else v.get("check_before_buying")
    return head or "", reasons or [], checks or []


def cited(v):
    _, reasons, _ = verdict_words(v)
    return sorted({f.split(".")[0] if not f.startswith("line_items") else f for r in reasons for f in (r.get("fields") or [])})


def mentions_test_context(text):
    return bool(TEST_CONTEXT.search(text or ""))


def run_row(label, r):
    v = r["verdict"]
    head, reasons, checks = verdict_words(v)
    words = " ".join([head] + [x.get("text") or "" for x in reasons] + list(checks))
    facts_text = json.dumps(r["facts"])
    math_failed = [c["check"] for c in (r.get("checks") or {}).get("math") or [] if not c.get("ok")]
    return {
        "run": label, "question": r.get("question"), "verdict_prompt": (r.get("versions") or {}).get("verdict_prompt"),
        "model_decision": v.get("model_decision") or v.get("decision"), "shown_decision": v.get("decision"),
        "held_back": bool(v.get("held_back")), "confidence": v.get("confidence"), "headline": head,
        "facts": facts_fingerprint(r["facts"]), "cited": cited(v),
        "test_context_in_facts": mentions_test_context(facts_text), "test_context_in_verdict": mentions_test_context(words),
        "failed_verdict_checks": [c["check"] for c in r.get("verdict_checks") or [] if not c.get("ok")],
        "approval_violation": v.get("decision") in APPROVALS and (not r.get("verdict_checks_passed", True) or bool(math_failed)),
    }


def diagnose(runs):
    """runs: list of (label, analyze result). Returns the findings the report is built from."""
    rows = [run_row(lbl, r) for lbl, r in runs]
    diffs = facts_differences(runs)
    by_q = {}
    for row in rows:
        by_q.setdefault(norm(row["question"] or ""), []).append(row)
    same_question_flips = [{"question": rs[0]["question"], "decisions": [x["model_decision"] for x in rs]}
                           for rs in by_q.values() if len({x["model_decision"] for x in rs}) > 1]
    pairs = []
    if not diffs:
        for a, b in itertools.combinations(rows, 2):
            if norm(a["question"] or "") == norm(b["question"] or "") or a["model_decision"] == b["model_decision"]:
                continue
            approve, other = (a, b) if a["model_decision"] in APPROVALS else (b, a)
            if approve["model_decision"] not in APPROVALS:
                pairs.append({"runs": [a["run"], b["run"]], "decisions": [a["model_decision"], b["model_decision"]],
                              "finding": "different non-approvals", "left_out": []})
                continue
            left_out = sorted(f for f in set(other["cited"]) - set(approve["cited"]) if f.split("[")[0] in RISK_FIELDS)
            test_dropped = other["test_context_in_verdict"] and not approve["test_context_in_verdict"]
            pairs.append({"runs": [approve["run"], other["run"]], "decisions": [approve["model_decision"], other["model_decision"]],
                          "finding": "likely overlooked risk" if left_out or test_dropped else "difference to judge by hand",
                          "left_out": left_out + (["test context"] if test_dropped else [])})
    test_ctx = {"in_facts": [x["test_context_in_facts"] for x in rows], "in_verdict": [x["test_context_in_verdict"] for x in rows]}
    if diffs:
        conclusion = ("The facts differ between reads. The extraction never sees the question, so these differences are "
                      "model variance; the verdicts can't be compared as a question effect until the facts match.")
    elif same_question_flips:
        conclusion = "The same question gave different decisions on identical facts, so the verdict model itself varies."
    elif any(p["finding"] == "likely overlooked risk" for p in pairs):
        conclusion = ("Identical facts, and an approving read left out a purchase risk another read relied on: "
                      "the narrower question likely made the model overlook it.")
    elif pairs:
        conclusion = ("Identical facts, and the decision changed with the question while the approving read still covered "
                      "every risk the other read relied on. Judge the reasons by hand.")
    else:
        conclusion = "Identical facts and the same decision for every question."
    return {"rows": rows, "facts_differences": diffs, "same_question_flips": same_question_flips, "question_pairs": pairs,
            "test_context": test_ctx, "approval_violations": [x["run"] for x in rows if x["approval_violation"]],
            "conclusion": conclusion}


def report(d, title):
    L = [f"# {title}", "", f"**{d['conclusion']}**", "",
         f"Failed checks shown as approvals: {len(d['approval_violations'])} (must be 0)", "",
         "| Run | Question | Verdict prompt | Model said | Shown | Facts | Test context in facts / verdict | Cited |",
         "| --- | --- | --- | --- | --- | --- | --- | --- |"]
    for x in d["rows"]:
        L.append(f"| {x['run']} | {x['question']} | {x['verdict_prompt']} | {x['model_decision']} | {x['shown_decision']}"
                 f"{' (held back)' if x['held_back'] else ''} | {x['facts']} | "
                 f"{'yes' if x['test_context_in_facts'] else 'no'} / {'yes' if x['test_context_in_verdict'] else 'no'} | "
                 f"{', '.join(x['cited'])} |")
    L += ["", "## Facts across reads", ""]
    if d["facts_differences"]:
        for f in d["facts_differences"]:
            L.append(f"- {f['field']}: " + "; ".join(f"{v['run']} {v['status']} {v['value']!r}" for v in f["values"]))
    else:
        L.append("Every field matched in every read, price, renewal, trial, cancellation, other conditions and flags included.")
    L += ["", "## Same question, repeated", ""]
    L += [f"- \"{f['question']}\": {', '.join(f['decisions'])}" for f in d["same_question_flips"]] or ["Each question gave the same decision every time."]
    L += ["", "## Different questions", ""]
    for p in d["question_pairs"]:
        L.append(f"- {p['runs'][0]} {p['decisions'][0]} vs {p['runs'][1]} {p['decisions'][1]}: {p['finding']}"
                 + (f" (the approval did not address: {', '.join(p['left_out'])})" if p["left_out"] else ""))
    if not d["question_pairs"]:
        L.append("No question pair to compare (the facts differ, or the decisions match).")
    L += ["", "## Headlines", ""] + [f"- {x['run']}: {x['headline']}" for x in d["rows"]]
    return "\n".join(L) + "\n"


def post(url, payload, token):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"{url.rstrip('/')}/api/analyze", data=json.dumps(payload).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=320) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        body = e.read()
        try:
            return e.code, json.loads(body)
        except ValueError:
            return e.code, {"error": {"message": body[:300].decode("utf-8", "replace")}}
    except urllib.error.URLError as e:
        return None, {"error": {"message": f"could not reach {url}: {e.reason}"}}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url")
    ap.add_argument("--image")
    ap.add_argument("--question", action="append", default=[])
    ap.add_argument("--runs", type=int, default=2)
    ap.add_argument("--compare", nargs="+")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out = Path(a.out) if a.out else HERE / "runs" / f"questions_{stamp}"
    runs = []
    if a.compare:
        for p in a.compare:
            runs += unwrap(json.loads(Path(p).read_text()), Path(p).name)
        title = "Question comparison of saved results"
    else:
        if not (a.url and a.image and len(a.question) >= 2 and 1 <= a.runs <= 5):
            ap.error("give --url, --image, two or more --question and --runs 1 to 5, or use --compare")
        image = base64.b64encode(Path(a.image).read_bytes()).decode()
        token = os.environ.get("AISCART_TOKEN", "").strip()
        out.mkdir(parents=True, exist_ok=True)
        for n in range(1, a.runs + 1):
            for qi, q in enumerate(a.question, 1):  # alternate questions so drift over time hits both equally
                status, data = post(a.url, {"image": image, "question": q, "review": "auto"}, token)
                (out / f"q{qi}_run{n}.json").write_text(json.dumps({"http_status": status, "response": data}, indent=2))
                if status != 200:
                    print(f"q{qi} run {n}: HTTP {status}: {(data.get('error') or {}).get('message')}", file=sys.stderr)
                    continue
                runs.append((f"q{qi}-run{n}", data))
                time.sleep(1)
        title = f"Question rerun, {stamp}"
    if len(runs) < 2:
        print("Need at least two successful results to compare.", file=sys.stderr)
        return 1
    d = diagnose(runs)
    out.mkdir(parents=True, exist_ok=True)
    (out / "summary.json").write_text(json.dumps(d, indent=2))
    (out / "REPORT.md").write_text(report(d, title))
    print(d["conclusion"])
    print(f"Report: {out / 'REPORT.md'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
