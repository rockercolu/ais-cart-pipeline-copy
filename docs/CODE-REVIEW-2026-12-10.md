# Whole-codebase review, 10 December 2026

A review of the app code beyond the recent pull requests: the public API (`api/`, `aiscart/web.py`), the pilot backend (`aiscart/pilot.py`), the model client and analysis pipeline (`meta.py`, `analyze.py`, `ad.py`, `goal.py`), both pages (`index.html`, `pilot.js`), the migrations, the deploy config, and the public repository's contents and history. The evaluation data, experiments and the recommendation adapter were not reviewed line by line.

## Fixed

| Area | Problem | Fix |
| --- | --- | --- |
| Pages, PR #11 | The stale-view fix treated every 401 as "signed out in another tab", but the server also sends 401 when Supabase refuses one request, so a failed check could wrongly clear the account | The server reports a lost session as `session_expired`; pages clear the view only for sign-in codes (on PR #11) |
| Ad check | The hourly ad limit was used up before the image was checked, so an unreadable upload (for example a HEIC photo) cost an ad check | The image and model setup are checked first; only a real model call counts |
| Ad check | A model failure showed the generic "No payment success is implied" message on a free check | Returns `ad_read_failed`: "The ad couldn't be read right now" |
| Analysis | A model answer that was valid JSON but the wrong shape (a list, a string, a field of the wrong type) crashed the request: 12 of 39 malformed answers in a fuzz test | Reported as a failed step (`StepError`), like any failed model call. None of the 39 ever produced BUY or TRIAL before or after |
| Model client | A connection cut while the answer was being read crashed the request instead of raising a model error | Caught as a model failure |
| Ad extractor | A list field returned as an object crashed extraction | Treated as empty |
| Public API | A JSON body that wasn't an object crashed `/api/analyze` and `/api/ad` | 400 "Send a JSON object." |
| Public API | Any RIFF file (WAV, AVI) was accepted as a WebP image and sent to the model | Only real WebP files are accepted |
| All functions | A negative or malformed `Content-Length` could hang or crash a function | Treated as an empty body |
| Deploy | No security headers: another site could frame the pages and trick clicks on checkout or delete | `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff`, a referrer policy (`vercel.json`) |

Tests: `tests/test_hardening.py` (new, in CI) and four new checks in `tests/test_pilot.py`. Each fails on the previous code.

## Checked and found sound

- **Secrets and personal data.** No keys, tokens or private keys in the current files or anywhere in the history of any branch; no personal emails, phone numbers or private document links in tracked files.
- **Sign-in.** HttpOnly, Secure, SameSite=Lax cookie; every change requires the pilot origin; identity always comes from Supabase, never from the request; invite-only accounts.
- **Paid checks.** Credits are reserved before the model runs, released on failure, replays are idempotent, and a repeat of the same screenshot and question within 24 hours needs consent.
- **Verdict safety.** The verdict model sees only extracted facts, never the screenshot; its answer is validated against the math and held back as WAIT when a check fails.
- **Pages.** Every value from the model, the server or a person is escaped before it is placed in the page; browser storage reads are guarded.

## Open, for a decision

1. **Public API fails open without a token.** If `SERVICE_TOKEN` is not set in a deployment, `/api/analyze`, `/api/goal` and `/api/ad` accept anyone, and each call costs model money. Worth confirming it is set on every Vercel environment, or making these endpoints refuse when it is missing.
2. **The public API's hourly rate limit doesn't hold on Vercel.** It is kept in memory, so each function instance counts separately. It only matters if the token leaks; the pilot's ad limit is in the database and does hold.
3. **A slow model can outrun the function.** Each model call may wait 150 seconds and a check can make three, past Vercel's 300-second limit. The check would be cut off; on the pilot its credit comes back after 15 minutes. A shorter per-call timeout (for example 80 seconds) would keep a check inside the limit.
4. **Signing in reveals who is invited.** An uninvited email gets "limited to invited accounts". Low risk for a private pilot; the reset form already gives the same answer for any email.
5. **Refunds that fail at the bank, and won disputes,** don't restore credits automatically (documented in `FIRST-USER-PILOT.md`).

## Follow-up implementation

The founder authorized items 1 and 3 after PR #12 deployed. Public `/api/analyze`, `/api/goal` and `/api/ad` now refuse a missing or blank server `SERVICE_TOKEN` with 503 before initializing a model client, including in mock mode. With a configured server token, missing or incorrect caller credentials still return 401. The account pilot retains its session authentication; these changes do not require a service token in the pilot page.

Live model calls now default to an 80-second socket timeout and reject constructor overrides above 80 seconds. Three sequential calls leave nominal headroom inside the 300-second function limit. This is not a strict total wall-clock deadline: a slow stream can keep a socket active. Timeout failures follow the existing handled-error path; a provider-contract test verifies that a model network timeout releases the pilot reservation. No live model call or payment was used to validate this change.

Regression coverage checks all three routes with absent and whitespace-only server tokens, missing/wrong caller credentials, valid authorization headers, model timeout handling and credit release. The HTTP service suite now runs in pilot CI. Items 2, 4 and 5 remain open.

Shared public API limit follow-up: item 2 now uses a single database-backed UTC-hour request ceiling across `/api/analyze`, `/api/ad` and `/api/goal`. It counts valid live requests immediately before model work; malformed/unauthorized requests and sample mode do not use it. The default is 60 requests for the service, rather than the former per-IP counter. All deployments connected to the same database share it. Limits are per request (a checkout request may make three model calls), not dollar budgets. A new hour resets the budget; boundary bursts remain possible. No client IPs or service tokens are stored. An unavailable/unconfigured counter refuses model work with 503. Apply `20261210134524_shared_api_limit.sql` first. Pilot credit checks and per-account ad counters remain separate.

Restoration follow-up: the founder chose automatic restoration for item 5. The new migration and webhook reconciliation restore unused credits after failed refunds or won disputes while preserving other active reversals, spent credits and running-check reservations. Required events, rollout checks and terminal-state/manual-review boundaries are documented in FIRST-USER-PILOT.md. Item 4 (invitation privacy) is the remaining decision.
