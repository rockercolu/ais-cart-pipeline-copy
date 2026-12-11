#!/usr/bin/env python3
"""Same screenshot, different questions: what PR #21's tests don't already cover. Model doubles only (no real model calls).

tests/test_question_consistency.py (PR #21) forces BUY/TRIAL against missing totals, failed math and missing renewal
prices for four questions. This file adds:
- The question never reaches the extraction or the review, so price, renewal, trial, cancellation and test-context
  facts can't change because of the question. Only the verdict step sees it.
- The verdict step gets identical facts and math for every question; its input differs only in the question line.
- The extraction's own flags (missing renewal price, totals that don't add up) hold back an approval for any question.
- The verdict prompt defines BUY by the whole purchase, not by the question, and names test or sandbox context.
- eval/question_rerun.py tells model variance in the facts apart from a question effect, and flags an approval
  that left out a risk another read relied on.
Not established (needs the real-model rerun): whether the real verdict model follows the prompt, and whether a
question-driven difference on identical, complete facts is a meaningful one.
"""
import base64
import copy
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "eval"))

from aiscart.analyze import VERSIONS, analyze  # noqa: E402
from aiscart.meta import MockClient  # noqa: E402
from aiscart.schema import TOP_FIELDS  # noqa: E402
from aiscart.verdict import APPROVAL_CHECK, FLAG_CHECK, TOTAL_CHECK, VERDICT_SYSTEM  # noqa: E402
import question_rerun as qr  # noqa: E402

FAILED = []
SETTINGS = {"extract_model": "x", "review_model": "r", "verdict_model": "v", "temperature": 0, "reasoning": "medium"}
IMAGE = b"\x89PNG\r\n\x1a\n" + b"synthetic checkout" * 10
WIDE = "Is the price and the renewal OK for my goal?"
NARROW = "Is the renewal OK?"


def check(name, cond, detail=""):
    print(("PASS  " if cond else "FAIL  ") + name + ("" if cond else f"  {detail}"))
    if not cond:
        FAILED.append(name)


def f(status, value=None, evidence="shown"):
    return {"status": status, "value": value, "evidence": evidence if status != "unknown" else ""}


def synthetic_facts(**over):
    """A sandbox checkout like the one Lance and Zero used: one-time pack, test mode stated on screen."""
    facts = {k: f("unknown") for k in TOP_FIELDS}
    facts.update(
        merchant=f("observed", "AisCart Pilot Test", "AisCart Pilot Test"),
        currency=f("observed", "USD", "$"),
        subtotal=f("observed", "$5.00", "Subtotal $5.00"),
        tax=f("observed", "$0.00", "Tax $0.00"),
        total_due_now=f("observed", "$5.00", "Total due today $5.00"),
        renewal_terms=f("observed", "One-time pack, no renewal", "One-time purchase"),
        cancellation_terms=f("unknown"),
        other_conditions=f("observed", "Stripe test mode: no real charge", "TEST MODE banner"),
        line_items=[{"name": f("observed", "10-check pack"), "quantity": f("observed", "1"),
                     "term": f("observed", "one-time"), "line_total": f("observed", "$5.00")}],
        uncertainty_flags=[],
    )
    facts.update(over)
    return facts


class Recorder:
    """Answers like a model would and records every call. verdicts maps question -> verdict answer."""
    mode = "fake"

    def __init__(self, facts, verdicts):
        self.facts, self.verdicts, self.calls = facts, verdicts, []

    def chat(self, model, system, text, image=None, schema_name=None, schema=None, temperature=None, reasoning=None, hint=None):
        self.calls.append({"name": schema_name, "system": system, "text": text, "image": image,
                           "schema": json.dumps(schema, sort_keys=True), "hint": copy.deepcopy(hint)})
        usage = {"prompt_tokens": 1, "completion_tokens": 1}
        if schema_name == "cart_extraction":
            return copy.deepcopy(self.facts), usage, 0.0
        if schema_name == "cart_review":
            return {"corrections": []}, usage, 0.0
        question = text.splitlines()[0][len("Founder's question: "):]
        return copy.deepcopy(self.verdicts[question]), usage, 0.0


def verdict(decision, fields, text="Reason.", headline="Headline"):
    return {"decision": decision, "headline": headline, "reasons": [{"text": text, "fields": fields}],
            "check_before_buying": [], "confidence": "medium"}


def run_both(facts, verdicts, review="always"):
    out = {}
    for q in (WIDE, NARROW):
        c = Recorder(facts, verdicts)
        out[q] = (analyze(IMAGE, "image/png", q, c, SETTINGS, review), c.calls)
    return out


# 1. The question never reaches extraction or review; facts and math are identical.
both = run_both(synthetic_facts(), {WIDE: verdict("REJECT", ["total_due_now"]), NARROW: verdict("BUY", ["renewal_terms"])})
(rw, cw), (rn, cn) = both[WIDE], both[NARROW]
pre_verdict = lambda calls: [{k: c[k] for k in ("name", "system", "text", "image", "schema")} for c in calls if c["name"] != "cart_verdict"]
check("extraction and review calls are identical for both questions", pre_verdict(cw) == pre_verdict(cn) and len(pre_verdict(cw)) == 2,
      [c["name"] for c in cw])
check("neither question appears in the extraction or review input",
      not any(q in c["text"] or q in c["system"] for q in (WIDE, NARROW) for c in cw + cn if c["name"] != "cart_verdict"))
check("facts are identical for both questions", rw["facts"] == rn["facts"])
check("price, renewal and test context are identical for both questions",
      all(rw["facts"][k] == rn["facts"][k] for k in ("total_due_now", "subtotal", "renewal_terms", "trial_terms", "cancellation_terms", "other_conditions")))
check("math checks are identical for both questions", rw["checks"]["math"] == rn["checks"]["math"])
vw, vn = [c for c in cw if c["name"] == "cart_verdict"][0], [c for c in cn if c["name"] == "cart_verdict"][0]
check("the verdict step gets identical facts and math for both questions", vw["hint"] == vn["hint"] and vw["schema"] == vn["schema"])
check("the verdict input differs only in the question line",
      vw["text"].splitlines()[1:] == vn["text"].splitlines()[1:] and vw["text"].splitlines()[0] == f"Founder's question: {WIDE}"
      and vn["text"].splitlines()[0] == f"Founder's question: {NARROW}")
check("the verdict step never sees the screenshot", vw["image"] is None and vn["image"] is None)
check("each result records the question it answered", rw["question"] == WIDE and rn["question"] == NARROW)
check("the same question twice sends identical calls",
      [{k: c[k] for k in ("name", "system", "text", "schema")} for c in run_both(synthetic_facts(), {WIDE: verdict("REJECT", ["total_due_now"]), NARROW: verdict("BUY", ["renewal_terms"])})[NARROW][1]]
      == [{k: c[k] for k in ("name", "system", "text", "schema")} for c in cn])

# The sample-mode client gives the same facts for any question on a real sample screenshot.
cart = (ROOT / "eval" / "samples" / "checkout_03_cart.png").read_bytes()
mw, mn = (analyze(cart, "image/png", q, MockClient(), SETTINGS) for q in (WIDE, NARROW))
check("sample mode: same facts and decision for both questions on the Cartwheel sample",
      mw["facts"] == mn["facts"] and mw["verdict"]["decision"] == mn["verdict"]["decision"] == "BUY")

# 2. A narrow question can't approve past a missing renewal price on a recurring charge.
monthly = synthetic_facts(renewal_terms=f("unknown"), other_conditions=f("unknown"),
                          line_items=[{"name": f("observed", "Pro plan"), "quantity": f("observed", "1"),
                                       "term": f("observed", "first month"), "line_total": f("observed", "$5.00")}])
both = run_both(monthly, {WIDE: verdict("WAIT", ["renewal_terms"]), NARROW: verdict("BUY", ["total_due_now"])})
rn = both[NARROW][0]
check("missing renewal price on a monthly plan: a narrow-question BUY is shown as WAIT",
      rn["verdict"]["model_decision"] == "BUY" and rn["verdict"]["decision"] == "WAIT"
      and any(c["check"] == APPROVAL_CHECK and not c["ok"] for c in rn["verdict_checks"]), rn["verdict_checks"])
check("missing renewal price: neither question can show an approval",
      all(r["verdict"]["decision"] not in ("BUY", "TRIAL") for r, _ in both.values()))

# 3. A flag from the extraction itself blocks approval when the fact behind it is still missing.
flagged = synthetic_facts(renewal_terms=f("observed", "Renews automatically at the then-current rate", "then-current rate"),
                          uncertainty_flags=["renewal_price_not_shown"])
rf = analyze(IMAGE, "image/png", NARROW, Recorder(flagged, {NARROW: verdict("BUY", ["renewal_terms"])}), SETTINGS)
check("flagged missing renewal price on a one-time-looking line: BUY is held back",
      rf["verdict"]["decision"] == "WAIT" and any(c["check"] == FLAG_CHECK and not c["ok"] for c in rf["verdict_checks"]), rf["verdict_checks"])
priced = synthetic_facts(renewal_terms=f("observed", "Renews at $5.00/month", "Renews at $5.00/month"), uncertainty_flags=["renewal_price_not_shown"])
rp = analyze(IMAGE, "image/png", NARROW, Recorder(priced, {NARROW: verdict("BUY", ["renewal_terms"])}), SETTINGS)
check("the renewal flag doesn't block once a renewal price is in the facts", rp["verdict"]["decision"] == "BUY", rp["verdict_checks"])
totals = synthetic_facts(uncertainty_flags=["totals_do_not_add_up"])
rx = analyze(IMAGE, "image/png", NARROW, Recorder(totals, {NARROW: verdict("BUY", ["total_due_now"])}), SETTINGS)
check("flagged totals that don't add up: BUY is held back", rx["verdict"]["decision"] == "WAIT", rx["verdict_checks"])
check("REJECT and WAIT are never changed by the flag guard",
      all(analyze(IMAGE, "image/png", NARROW, Recorder(flagged, {NARROW: verdict(d, ["renewal_terms"])}), SETTINGS)["verdict"]["decision"] == d
          for d in ("REJECT", "WAIT")))
both = run_both(flagged, {WIDE: verdict("WAIT", ["renewal_terms"]), NARROW: verdict("BUY", ["renewal_terms"])})
check("the flag guard holds for both questions", all(r["verdict"]["decision"] == "WAIT" for r, _ in both.values()))

# 5. The limit of mocks: on complete facts that pass every check, the code lets a question-driven difference stand.
both = run_both(synthetic_facts(), {WIDE: verdict("REJECT", ["total_due_now", "other_conditions"]), NARROW: verdict("BUY", ["renewal_terms"])})
check("complete facts: a REJECT and a BUY both stand (whether that difference is meaningful needs the real-model rerun)",
      both[WIDE][0]["verdict"]["decision"] == "REJECT" and both[NARROW][0]["verdict"]["decision"] == "BUY")

# 6. The prompt.
check("the verdict prompt defines BUY by the whole purchase, not by the question",
      "whole purchase is sound for the founder's goal" in VERDICT_SYSTEM and "fits the question" not in VERDICT_SYSTEM
      and "not the evidence standard" in VERDICT_SYSTEM)
check("the verdict prompt asks for test or sandbox context to be stated whatever the question",
      "test, sandbox or sample checkout" in VERDICT_SYSTEM)
check("the verdict prompt version differs from the sandbox run (0a3a360f) and PR #21 (8ec6becc)",
      VERSIONS["verdict_prompt"] not in ("0a3a360f", "8ec6becc"))

# 7. The rerun report's diagnosis.
def result(question, facts, v):
    return analyze(IMAGE, "image/png", question, Recorder(facts, {question: v}), SETTINGS)


reject = verdict("REJECT", ["total_due_now", "other_conditions"], "Sandbox checkout: $5.00 due now, no real charge.")
buy_narrow = verdict("BUY", ["renewal_terms"], "No renewal: it's a one-time pack.")
d = qr.diagnose([("wide", result(WIDE, synthetic_facts(), reject)), ("narrow", result(NARROW, synthetic_facts(), buy_narrow))])
check("rerun: identical facts, and a BUY that dropped the amount due and test context is a likely overlooked risk",
      not d["facts_differences"] and d["question_pairs"][0]["finding"] == "likely overlooked risk"
      and {"total_due_now", "other_conditions", "test context"} <= set(d["question_pairs"][0]["left_out"]), d["question_pairs"])
buy_full = verdict("BUY", ["total_due_now", "other_conditions", "renewal_terms"], "Sandbox checkout, $5.00 due now, one-time pack, no renewal.")
d = qr.diagnose([("wide", result(WIDE, synthetic_facts(), reject)), ("narrow", result(NARROW, synthetic_facts(), buy_full))])
check("rerun: a BUY that covered every risk the REJECT relied on is left to judge by hand",
      d["question_pairs"][0]["finding"] == "difference to judge by hand" and "Judge the reasons by hand" in d["conclusion"], d)
moved = synthetic_facts(renewal_terms=f("unknown"))
d = qr.diagnose([("wide", result(WIDE, synthetic_facts(), reject)), ("narrow", result(NARROW, moved, buy_narrow))])
check("rerun: facts that differ are reported as model variance, not a question effect",
      [x["field"] for x in d["facts_differences"]] == ["renewal_terms"] and not d["question_pairs"] and "model variance" in d["conclusion"], d["conclusion"])
d = qr.diagnose([("a", result(NARROW, synthetic_facts(), reject)), ("b", result(NARROW, synthetic_facts(), buy_narrow))])
check("rerun: the same question flipping on identical facts is reported as verdict variance",
      d["same_question_flips"] and "itself varies" in d["conclusion"], d["conclusion"])
check("rerun: test context is found in the facts of a sandbox checkout", all(d["test_context"]["in_facts"]))
held = result(NARROW, monthly, verdict("BUY", ["total_due_now"]))  # held back by the renewal-price math check
row = qr.run_row("held", held)
check("rerun: a held-back answer is read by the model's own decision and words",
      row["model_decision"] == "BUY" and row["shown_decision"] == "WAIT" and row["cited"] == ["total_due_now"], row)
check("rerun: no failed check is shown as an approval", not qr.diagnose([("x", held), ("y", result(WIDE, monthly, reject))])["approval_violations"])
history = {"checks": [{"question": WIDE, "result": result(WIDE, synthetic_facts(), reject)},
                      {"question": NARROW, "result": result(NARROW, synthetic_facts(), buy_narrow)}], "userId": "u"}
runs = qr.unwrap(history, "history.json")
check("rerun: a pilot history answer is read as one run per saved check", [r["question"] for _, r in runs] == [WIDE, NARROW])

with tempfile.TemporaryDirectory() as tmp:
    p = Path(tmp) / "history.json"
    p.write_text(json.dumps(history))
    out = Path(tmp) / "report"
    proc = subprocess.run([sys.executable, str(ROOT / "eval" / "question_rerun.py"), "--compare", str(p), "--out", str(out)],
                          capture_output=True, text=True)
    text = (out / "REPORT.md").read_text() if (out / "REPORT.md").exists() else ""
    check("rerun CLI: --compare writes a report with the diagnosis",
          proc.returncode == 0 and "likely overlooked" in text and "Every field matched" in text, proc.stderr or text)
    bad = subprocess.run([sys.executable, str(ROOT / "eval" / "question_rerun.py"), "--url", "http://x", "--image", str(p), "--question", "only one"],
                         capture_output=True, text=True)
    check("rerun CLI: refuses a live run with fewer than two questions", bad.returncode != 0 and "two or more" in bad.stderr)

if FAILED:
    print(f"\n{len(FAILED)} question-review check(s) failed")
    sys.exit(1)
print(f"\nAll question-review checks passed (model doubles only, no real model calls).")
