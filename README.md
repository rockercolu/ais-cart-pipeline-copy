# AI's Cart pipeline

**One picture. One question. A better purchase.**

AI's Cart checks a checkout screenshot before you pay. You send the screenshot and a question, and it returns a
BUY, TRIAL, WAIT or REJECT verdict. Every fact behind the verdict is marked as observed on screen, inferred, or
unknown, with the evidence for it.

Built for the Meta Global AI Developer Hackathon (Oct 26 to Nov 4, 2026). The version we submitted is kept on the
[`hackathon-submission`](https://github.com/asgerami/ais-cart-pipeline/tree/hackathon-submission) branch; `main` has
changes made since.

**Demo video:** [watch on YouTube](https://www.youtube.com/watch?v=HszM2Ax5gmg)

**Try it:** [ais-cart-pipeline.vercel.app](https://ais-cart-pipeline.vercel.app) runs in sample mode: it answers the three
sample checkouts with prepared results and never calls Meta's models. The live pipeline runs on a private deployment.

## How it works

| Step | Who | What happens |
| --- | --- | --- |
| 1. Extract | Muse Spark 1.3 | Reads every field from the screenshot: items, prices, totals, discounts, tax, renewal, trial and cancellation terms. Each field is observed, inferred or unknown, with evidence. |
| 2. Check | Plain code | Checks the math (items add up to the subtotal; subtotal minus discount plus tax equals the total; a renewal price is stated for recurring or multi-year charges) and picks fields worth a second look. |
| 3. Review | Muse Wonder 1.0 | Re-reads **only the flagged fields** against the screenshot. Skipped when nothing is flagged, so clean checkouts cost one fewer call. |
| 4. Verdict | Muse Spark 1.3, then code | Decides BUY / TRIAL / WAIT / REJECT from the checked facts only. The verdict model never sees the screenshot. The verdict can only cite this checkout's real field paths (they're listed in its prompt and enforced in its schema), and obvious variants such as `trial_terms.value` are read as the real field and recorded in `citations_normalized`. Code then checks the verdict: every cited field must exist, every dollar amount must come from the facts or simple arithmetic on them, and there's no BUY or TRIAL while a code check fails, without a checkout total, or while the extraction itself flags a missing renewal price or totals that don't add up. The extraction and review never see the founder's question; it reaches only the verdict, which always judges the whole purchase. **If any check fails, the verdict is held back and shown as WAIT**, so a failed check can never reach a user as an approval. The model's original answer is kept in `model_*` fields for the record. |

Why this design: in our tests both models read clean checkouts correctly, and the code checks alone caught a
checkout whose total didn't add up and a model that listed the same item twice. So the cheap check runs every time,
and the second model is only paid for when the check finds something.

## First live test

The three sample checkouts in `eval/samples/` have answer keys, so a live run can be scored automatically.
Whoever holds the service token runs:

```
export AISCART_TOKEN=...      # read from the environment only, never written to disk
python3 eval/live_run.py --url https://<your-app>.vercel.app --runs 2
```

It saves every raw response and writes `eval/runs/live_<time>/REPORT.md` with, per checkout and run: facts and
statuses correct, invented details, fields flagged, what the review changed, the model's decision and the decision
shown, verdict checks, time per call, tokens and estimated cost, plus consistency between the two runs and a count of
failed checks shown as approvals (which must be 0). Note the usage on Meta's dashboard before and after: the report's
costs are estimates at list prices, and the dashboard has the real charges.

The version the team reviewed before the first live test is kept on the `baseline-2026-11-02` branch.

## Live results (Nov 3, 2026)

The final version, run against Meta's live models, two runs per sample checkout. Raw responses and the full report
are in [`eval/results/live_20261103T134644Z/`](eval/results/live_20261103T134644Z/REPORT.md).

| Checkout | Shown both runs | Facts correct (run 1, run 2) | Time per check | Est. cost per check |
| --- | --- | --- | --- | --- |
| Domainly (no renewal price) | WAIT | 13 of 14, 12 of 14 | 51 to 55 s | $0.040 to $0.042 |
| Sparkforge (free trial) | TRIAL, shown as TEST | 10 of 11, 10 of 11 | 66 to 68 s | $0.056 to $0.057 |
| Cartwheel Office (desk and arm) | BUY | 16 of 16, 15 of 16 | 44 to 52 s | $0.020 to $0.022 |

All six returned HTTP 200, every check on the answers passed, and no failed check was ever shown as an approval.
Nothing was invented. Estimated cost for all six: $0.2378 at list prices. The misses are listed under Known
limitations.

## Try it locally

Python 3.9 or later, no packages to install.

```
SERVICE_TOKEN=local-demo-only MOCK=1 python3 server.py  # sample answers, no API key needed
SERVICE_TOKEN='replace-with-your-token' MODEL_API_KEY=LLM_... python3 server.py   # live Meta models
```

Then open http://localhost:8000, pick a sample checkout (or upload your own) and press **Check before I buy**.
Enter your service token in Settings first. Public AI endpoints refuse requests with 503 when the server token is absent, including in mock mode.
Mock mode recognizes the three sample screenshots in `eval/samples/` and answers the way the pipeline would.

## Deploy (Vercel)

1. Import this repo at [vercel.com/new](https://vercel.com/new). No build settings are needed.
2. Add environment variables:

| Variable | Required | Meaning |
| --- | --- | --- |
| `MODEL_API_KEY` | Yes, for live mode | Meta Model API key (starts with `LLM_`) |
| `SERVICE_TOKEN` | Yes, for public AI endpoints | Callers must send `Authorization: Bearer <token>` or `X-Service-Token`. A missing/blank server token disables these endpoints with 503; a missing/wrong caller token returns 401. Pilot account routes use their existing session authentication. |
| `MOCK` | No | `1` to serve sample answers instead of calling Meta |
| `EXTRACT_MODEL`, `REVIEW_MODEL`, `VERDICT_MODEL` | No | Defaults: `muse-spark-1.3`, `muse-wonder-1.0`, `muse-spark-1.3` |
| `TEMPERATURE`, `REASONING` | No | Defaults: `0` and `medium` |
| `RATE_LIMIT_PER_HOUR` | No | Shared live request ceiling across the three public AI routes per UTC clock hour, default 60. Invalid/nonpositive values use 60. Sample mode makes no model calls and is exempt. |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Yes, for live public AI routes | Server-only shared counter connection. Apply `migrations/20261210134524_shared_api_limit.sql` before deploying. Missing/unavailable counter returns 503 without calling the model. Never put the service-role key in frontend code. |
| `ALLOW_ORIGIN` | No | CORS origin, default `*` |

3. Deploy, then open `https://<your-app>.vercel.app/api/health`. It should say `"mode": "live"`.

For a demo that costs no model money, deploy a second project with `MOCK=1` and a `SERVICE_TOKEN` (no model key). Its page
shows a "Sample mode" banner, answers the three sample checkouts, and returns WAIT for any other screenshot.

Limits to know: Vercel allows up to 300 seconds per request on the free plan (a full run took 40 to 80
seconds in our live tests) and 4.5 MB per request. The demo page shrinks large screenshots before sending them.
Live model calls use an 80-second socket timeout; three sequential calls leave nominal headroom inside 300 seconds. Socket timeouts are not a strict whole-request wall-clock deadline. A model timeout follows the normal failure path, including release of a pilot check's reserved credit.

## API

### `POST /api/analyze`

```http
POST /api/analyze
Authorization: Bearer <SERVICE_TOKEN>
Content-Type: application/json

{
  "image": "<base64 PNG/JPEG/WebP/GIF, or a data: URL>",
  "question": "Should I complete this purchase?",
  "review": "auto"
}
```

`review` is `auto` (default: only when checks flag something), `always` or `never`.

`verdict.decision` is what to show users. `verdict.held_back` is true when the model's answer failed a check; then
`decision` is WAIT, `reasons` explain why in plain words, and `model_decision`, `model_headline` and `model_reasons`
keep the model's original answer.

The demo page shows these codes to shoppers as BUY, TEST (for TRIAL), WAIT and DON'T BUY (for REJECT), with the
amount due today, the recurring billing risk and the one-line `headline` at the top. Other apps can use the same
mapping.

Response, shortened (the numbers are examples, not measurements):

```json
{
  "mode": "live",
  "verdict": {
    "decision": "WAIT",
    "headline": "You'd pay $100.00 now, but the renewal price isn't shown",
    "reasons": [{"text": "The renewal price is not stated.", "fields": ["renewal_terms"]}],
    "check_before_buying": ["Find the renewal price before paying"],
    "confidence": "medium",
    "model_decision": "WAIT",
    "held_back": false
  },
  "verdict_checks_passed": true,
  "verdict_checks": [{"check": "every dollar amount comes from the facts", "ok": true, "detail": "..."}],
  "facts": {
    "total_due_now": {"status": "observed", "value": "$100.00", "evidence": "Total due today $100.00"},
    "renewal_terms": {"status": "observed", "value": "Renews automatically at the then-current rate", "evidence": "..."},
    "line_items": [{"name": {"status": "observed", "value": "acme-robotics.com", "evidence": "..."}}]
  },
  "checks": {"math": [{"check": "subtotal - discount + tax = total", "ok": true, "detail": "..."}], "fields_flagged": {}},
  "review": {"ran": true, "model": "muse-wonder-1.0", "changes": []},
  "calls": [{"step": "extract", "model": "muse-spark-1.3", "latency_s": 14.0, "input_tokens": 3500, "output_tokens": 600, "est_cost_usd": 0.0069}],
  "total_latency_s": 31.2,
  "total_est_cost_usd": 0.021,
  "versions": {"extract_prompt": "d33cd6c8", "review_prompt": "4c693e1f", "verdict_prompt": "45487edc"}
}
```

Errors come back as `{"error": {"code", "message", ...}}`: 400 bad input, 401 wrong token, 413 too large,
429 rate limited, 502 a model call failed (with `step` and Meta's `http_status`), 503 no key configured.

Cost figures assume Meta's published list prices; the dashboard's Usage page has the real charges.

### `POST /api/recommend`

Suggests another option from our editorial library of 12 records. It never changes the verdict.

- **After a screenshot check:** send `{"pipeline": <the /api/analyze answer>, "shopperGoal": "...", "ownedTools": ["Canva"]}`.
- **With no cart yet:** send `{"mode": "goal", "goal": "...", "ownedTools": [...]}`. Keyword matching is used unless you add
  `"picks"` from `/api/goal`.
- A tool in `ownedTools` that fits comes back as `ownedRecommendation`. `recommendation` is always a tool the shopper
  doesn't have yet, and `duplicates` flags a cart that repeats an owned tool.
- Check `inputMode` (`goal_only` or a checkout mode) and `matcher` (`keyword` or `spark`) before reading `status`:
  with no cart, `status` and `matchQuality` describe the goal, not a checkout. `clarifyingQuestion` is set when Spark
  asks one question instead of suggesting a tool.
- `GET /api/recommend` lists the library's tool names.

### `POST /api/goal`

Muse Spark reads a goal written in the shopper's own words and picks up to 3 records from the library, asks one
focused question, or says nothing in the library fits. Send `{"goal": "..."}` with the service token. Code drops any
pick outside the library, and turns an answer that breaks the rules into "none" (`held_back: true`). Spark never sees
the shopper's owned tools; `/api/recommend` applies those to Spark's `picks`. In sample mode it returns prepared
answers for the goals in `eval/goals/comparison.json`, and "none" for anything else.

**Version 2** (`"version": 2`, with `"ownedTools": [...]`): Spark also sees which library tools the shopper owns, and each
record in full, including its first step and caution. It checks owned tools first: if one does the job, it returns that
record with a first step for this goal (`owned_first_step`). It only adds a new tool (`new_tool_adds` says what it would
add), and if nothing new is needed, `no_new_purchase` is true. Code checks that the owned pick really is owned, the new
pick isn't, and Spark's own text states no prices. Version 1 is unchanged.

On the demo page, open `/?matcher=spark` (version 1) or `/?matcher=spark2` (version 2) and choose "I don't have a cart
yet". Without either, the page uses keyword matching.

To compare keyword matching with Spark, whoever holds the service token runs:

```
export AISCART_TOKEN=...
python3 eval/goal_compare.py --url https://<your-app>.vercel.app --runs 2
```

It runs keywords, Spark version 1 and version 2 side by side (`--versions 1` or `--versions 2` runs one), scores each goal
against the expected result set in `eval/goals/comparison.json`, and writes
`eval/runs/goals_<time>/REPORT.md`.

### `GET /api/health`

Shows the mode (live, mock or not configured), model settings and prompt versions.

### Calling it from another app (for example Floot)

Send the screenshot as base64 in `image` and show `verdict`, `facts` and `calls`. Call it from your app's server
side if you can, so the service token isn't visible in the browser.

## Repo layout

| Path | What it is |
| --- | --- |
| `aiscart/` | The pipeline: schema and prompt, code checks, review logic, verdict and guardrails, Meta client, HTTP layer |
| `api/` | Vercel functions (`/api/analyze`, `/api/goal`, `/api/health`, `/api/recommend`) |
| `server.py`, `index.html` | Local server and the demo page |
| `tests/test_service.py` | End-to-end tests against a fake Meta API: live path, mock mode, guardrails and hold-back, auth, errors, Vercel function |
| `eval/` | The evaluation kit: sample checkouts with answer keys, scoring, the live test runner (`live_run.py`), the same-screenshot, different-question rerun (`question_rerun.py`), the pipeline experiment and our Oct 30 playground results |

## Tests

```
python3 tests/test_service.py
cd eval && python3 tests/selftest.py && python3 tests/pipeline_selftest.py
```

All tests run offline against fakes of Meta's API. The live path was first run against Meta's real API on
Nov 3, 2026, with `eval/live_run.py`.

## Known limitations

- On a trial checkout, a plan row like "$25.00/mo" with $0.00 due today can be read either way, so the extracted
  line total varies between runs ($0.00 or $25.00/mo). Our answer key marks it ambiguous and doesn't score it. The
  line total doesn't feed the math checks when no subtotal is shown, and in both Nov 3 reruns the amount due today
  was read correctly as $0.00.
- Currency: when a checkout shows only "$", the answer key expects `inferred USD`. Four of the six live runs gave
  `observed $` instead. Totals and verdicts are unaffected, since the math uses the amounts.
- Domainly's line "You can turn off auto-renew in Settings" was read in both runs, but filed under `renewal_terms`,
  leaving `cancellation_terms` unknown. A shopper still sees the sentence; the field it sits in is wrong.

## Team

| Name | Role |
| --- | --- |
| Steven Lance Rocker | Founder/Product & Editorial Research |
| Amir Aman | AI Pipeline/Engineering |
| Sanvi Tata | Recommendation Integration / AI & Full-Stack Development |

## Connected shopping branch

`work/connected-shopping-tests` includes Amir's Spark v2 through `ada49f0` and adds a third entry, **Describe a purchase**.
All three entries use the same browser-local **Tools you already have** inventory and editorial recommendation API:

| Entry | Request chain | Evidence boundary |
| --- | --- | --- |
| Screenshot | `/api/analyze` → `/api/recommend` | Existing checked verdict stays unchanged by recommendations. |
| Describe a purchase | `/api/recommend`, `mode: description` | User-supplied text only; no purchase verdict, verified pricing or verified ad claims. |
| Goal | `/api/goal` → `/api/recommend` with `?matcher=spark2`; keywords by default | Owned tool first; Spark v2 can say nothing new is needed. |

Local development now serves `/api/recommend` through the same Node handler as Vercel. Install Python 3.9+ and Node 18+;
run `SERVICE_TOKEN=local-demo-only MOCK=1 python3 server.py` and open `http://localhost:8000/?matcher=spark2`. Enter that token in Settings. No model credentials or spending required.
Sample mode uses prepared answers, so arbitrary new screenshots and goals are not real-model validation.

Run the connected HTTP cases and page-state checks:

```sh
python3 tests/test_journeys.py
node tests/test_page_journeys.js
```

The editable cases are in `eval/journeys/cases.json`: screenshot verdict preservation, owned-tool priority,
duplicate purchases, tools outside the library, typed purchases, physical goods with no AI substitute, and Spark v2's
no-new-purchase path. The runner starts and stops a local sample server with a test-only token. It never calls Meta.
The page-state test uses a DOM double, not a real browser; visual and mobile QA remain to be done on a preview.

Inventory here means AI tool names saved in this browser, not a cross-device account or grocery-stock database.
Typed descriptions use keyword matching; they do not browse linked pages or verify HeyCatch's customer claims.
Production remains on its current branch/version until this work is reviewed and promoted.

### Preview latency experiment

`EXTRACT_REASONING`, `REVIEW_REASONING` and `VERDICT_REASONING` optionally override `REASONING` per screenshot step.
Without overrides the existing medium setting is preserved. The connected-shopping preview tests low extraction,
medium flagged-field review and low verdict reasoning; models, schemas, math checks, citations and approval hold-back remain unchanged.
Each call records `reasoning_effort` for latency comparisons. This is a preview experiment, not an accuracy guarantee.
