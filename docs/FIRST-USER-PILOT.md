# First-user account and payment pilot

Branch: `work/first-user-pilot`. Entry: `/pilot.html`. Existing screenshot/goal tester is preserved.
This is a private, **sandbox-only** implementation. No live charges are supported.

## What is built

- Supabase email/password signup and sign-in with confirmation handled by the provider; server-only HttpOnly, Secure, SameSite cookies, refresh and logout.
- Explicit invite-email allowlist, origin checks, user-scoped inventory with revision conflicts, saved check history and per-check deletion.
- A sample one-time **$5 for 10 checks** offer. This is a sandbox fixture, not an approved public price. No renewal, no credit expiry in this pilot.
- Stripe-hosted Checkout, server-side offer amounts and idempotent session creation. No card input exists in this app.
- Raw-body HMAC signature validation with a 5-minute timestamp tolerance; canonical Stripe session retrieval, sandbox/paid/amount/currency/owner checks; atomic, session-idempotent credit fulfillment.
- Atomic credit reservations, input-bound retry identifiers, completed-response replay, one-time release on failure, and reclaim of abandoned reservations older than 15 minutes (on account refresh). Vercel check duration is capped at 300 seconds.
- Automatic account history save after a completed check. WAIT/held-back outcomes consume a check because analysis ran. Failed model calls release the reservation when the database can be reached; stale-reservation recovery handles worker termination.
- Repeated checks of the same screenshot and question within 24 hours require explicit confirmation before spending another credit. Refresh reports the synced balance; upload validation accepts PNG/JPG/WebP/GIF up to 3 MB and clears stale results.
- The screenshot pipeline and recommendation library are reused. Raw screenshots are not written to account storage. The browser never receives service-role, model, Stripe-secret or shared service-token credentials.

## Provider setup verified (2026-11-25)

The `work/first-user-pilot` preview now reports `accountsConfigured: true` and `checkoutConfigured: true`, with no missing environment variables. The preview uses the dedicated `AisCart` Supabase project; the five pilot account, inventory, check, usage, and order tables are present with RLS enabled. Its public webhook route responds directly instead of being redirected to a sign-in page. Branch-scoped Vercel configuration includes the Supabase URL and keys, invited-email allowlist, exact pilot origin, reasoning settings, and Stripe sandbox credentials. Secret values are not recorded here.

The configuration check confirms setup and route reachability. The first signed-in pilot session and a sandbox order are now verified below. Do not present the sample $5 offer as approved pricing.

1. Keep all provider settings **on the pilot branch only**:

| Variable | Meaning |
| --- | --- |
| `SUPABASE_URL` | Pilot project's HTTPS API URL |
| `SUPABASE_ANON_KEY` | Pilot project anon JWT API key |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only pilot service-role JWT key |
| `PILOT_ORIGIN` | Exact stable pilot branch URL, without a trailing path |
| `PILOT_ALLOWED_EMAILS` | Comma-separated invited email addresses; start with the founder only |
| `STRIPE_SECRET_KEY` | Sandbox `sk_test_…` key; live keys are refused |
| `STRIPE_WEBHOOK_SECRET` | Signing secret for this sandbox webhook endpoint |
| `EXTRACT_REASONING` / `VERDICT_REASONING` | `low` to retain the tested speed setting; review inherits `medium` |

2. Confirm Supabase's email-confirmation redirect points to the pilot origin.
3. Confirm the Stripe sandbox endpoint at `PILOT_ORIGIN/api/pilot?action=webhook` subscribes to `checkout.session.completed` and `checkout.session.async_payment_succeeded`.
4. Sign in to the same account in a separate browser session and on the physical phone. Confirm the inventory, 6-credit balance, and saved history follow the account.
5. Verify two distinct real user accounts cannot read each other's data. Verify duplicate webhook delivery adds credits once and cancellation/unpaid sessions add none.

Do not paste secrets into chat, code, screenshots, or commits. Configure them in provider/Vercel settings or use the connected services.

## First signed-in pilot run (2026-11-25)

- The user-provided screenshot shows an authenticated account, saved tool inventory, and a balance of 6 sandbox checks.
- A fresh cloud-browser session signed in to the same invited account and displayed the same saved tool inventory, 6-check balance, and all six saved checks. This confirms account data follows the user across separate browser sessions; it is not a physical-phone check.
- User-provided Android phone screenshots show the signed-in account, 6 sandbox checks, saved tool inventory, and all six saved checks in the mobile layout. This confirms cross-device persistence for the account data and history.
- A read-only Supabase RLS simulation with the authenticated database role confirmed that the real account sees its own inventory and six checks, while a different synthetic user ID sees zero of either. The `pilot_orders` and `pilot_usage` tables remain unreadable to the authenticated role. This tests row-level policies and grants, not a second real Auth account.
- Read-only Supabase aggregates show one fulfilled sandbox order for $5 / 10 credits, six completed check usages, and six saved check records. The database timestamps place two completed checks before the order and four after it.
- The remaining balance of 6 reconciles with two opening pilot credits before the order plus four credits used from the 10-credit pack. The schema has no credit ledger, so the source of those two opening credits cannot be reconstructed; do not attribute them to the Stripe payment.
- This verifies a separate-session sign-in and data sync, phone sign-in with the expected balance, inventory, and six saved checks, the row-policy boundary under two user identities, a paid sandbox order with fulfillment, and saved check history in the fresh browser session. Isolation between two real Auth accounts and real duplicate/unpaid webhook behavior remain unverified. No live charge occurred.

## Tests completed in the workspace

```sh
python3 tests/test_pilot.py
npm ci --ignore-scripts
npm run test:pilot:sql
python3 tests/test_service.py
python3 tests/test_journeys.py
node tests/test_page_journeys.js
```

- `test_pilot.py`: provider doubles exercise signup/signin/cookies, origins, allowlist, inventory versions, sandbox checkout, forged/expired/live/duplicate payment events, amounts, credits, failed checks, input-bound retries and cross-user history.
- `test_pilot_sql.js`: executes the actual migration and functions in PGlite Postgres, including RLS grants/denials, credit invariants, lost-update prevention, payment replay and abandoned-reservation recovery.
- Existing pipeline and recommendation regressions must remain green.

Latest local run (2026-11-25): `python3 tests/test_pilot.py` passed all 30 provider-double checks; `npm run test:pilot:sql` passed all 19 Postgres migration/RLS/ledger checks. Duplicate and unpaid webhook cases pass locally; a real Stripe webhook replay was not performed.

### Wider-testing fixes from the LuMATH review (2026-12-08)

LuMATH's go/no-go assessment of commit `76664ea` listed five fixes before wider testing. Four are code and are on branch `amir/pilot-hardening`; finding 4 (keys on old branches, old deployments) is Vercel and provider configuration.

| Finding | Change |
| --- | --- |
| 6 | Both test workflows run on pushes to `work/first-user-pilot`, and on pull requests. |
| 8 | LuMATH's payment integration tests live in `tests/payment-integration/` and run in CI (`.github/workflows/payment-tests.yml`) on a real Postgres 16: race tests, signed webhook cases, two negative controls, and a race test for the ad limit. |
| 7 | A signed-out check on the main page asks the visitor to sign in to the pilot instead of asking for an access token. |
| 11 | The pilot ad check stays free but is limited in the database: `PILOT_AD_LIMIT_PER_HOUR` per user (default 60) and `PILOT_AD_LIMIT_PER_DAY` for all users together (default 500). Needs `migrations/003_ad_usage_limit.sql`. |
| 13 | A browser tool list loaded from or saved to an account remembers that account. Another account never sees it, and signing out clears it. A list typed while signed out is kept. The main page holds an account's list until the session confirms that account, compares against the owner captured at page load, and goes read-only if another tab changes the stored list. |
| 13 (follow-up) | Requests that change account data (saving tools, paid checks, checkout, deleting a saved check) send `expectedUserId`. If the session cookie now belongs to a different account, the server refuses with 409 `account_changed` instead of acting for the wrong account. Inventory responses include `userId`. |

### Account consistency rules (both pages)

The session cookie is shared by every tab, so another tab can switch accounts at any time. These rules cover every pilot request on `index.html` and `pilot.html`:

1. **Requests that change account data say which account they are for.** Saving tools, paid checks (including "check again"), checkout, deleting a saved check and the ad check send `expectedUserId`. The server refuses with 409 `account_changed` when the cookie belongs to someone else. It only ever refuses; the cookie stays the identity.
2. **Answers name their account.** `inventory` and `history` include `userId`.
3. **An answer is applied only for the account that asked.** Each handler captures the account when it starts and applies the answer only if the answer's `userId` and the page's current account still match: refresh (inventory and history), save tools, load tools, the ad check's tools, and paid check results.
4. **Only the newest refresh may change the page.** An older, slower refresh cannot switch the page back to an earlier account.
5. **Kept request IDs belong to their account.** A failed paid check or checkout keeps its request ID so a retry can never charge twice; a different account gets a new ID.
6. **The browser tool list has an owner.** It is held until the session confirms that owner (captured at page load), cleared on sign-out or for a different account, never overwritten for another owner, and read-only when another tab changes it.
7. **An account's name, credits and saved checks are shown together, and only once verified.** When a refresh finds a different account, the page clears what it was showing first, then shows the new account's details and history together after they are verified for it. If they can't be verified, it shows no account's details and asks for a page refresh, and the main page won't start a paid check until an account is verified on screen.

Tests: `tests/test_owned_tools_hold.js` (main page), `tests/test_pilot_page_account.js` (pilot.html) and the `account_changed` checks in `tests/test_pilot.py`.

**Deploy order.** Run `migrations/003_ad_usage_limit.sql` in the Supabase SQL editor before deploying this branch. Until it exists, the ad check fails closed (503) rather than running without a limit. The migration is safe to run more than once.

Run the payment tests locally with a Postgres 16 superuser:

```sh
pip install -r tests/payment-integration/requirements.txt
APP_DIR=$PWD PGHOST=127.0.0.1 PGUSER=postgres bash tests/payment-integration/run_all.sh
```

`KNOWN GAP` lines are current behaviour still to change (payment-mismatch status, refunds and disputes). They are reported, not failed; money is still checked in every case.

Provider-double and local-Postgres tests are **not** proof of real provider behavior; the first account and sandbox order are separately verified above.
The real second-account isolation check and duplicate/unpaid webhook checks remain pending. The phone screenshot predates the local sign-in-message copy fix; the preview is private-pilot infrastructure only.

### Sign-in address and password reset (2026-12-09)

Only `PILOT_ORIGIN` accepts account actions. `status` now returns that address as `pilotOrigin`, and `pilot.html` checks it before enabling the sign-in form: on any other address (a preview build) it moves the person to the same page on the pilot address, so nobody types into a form that can't work. Add `?preview` to a preview link to stay on the preview and look at it; the form stays disabled there and the notice links to the pilot.

**Password reset:** "Email me a reset link" calls `reset`, which asks Supabase to email a link back to `PILOT_ORIGIN/pilot.html`. The answer is the same whether or not the email has an account, and uninvited emails get no email. The link returns with a short-lived recovery token, which the page removes from the address bar at once; the person sets a new password (`new_password`), the server checks the token with Supabase, saves the password and signs them in. Expired or used links send them back to request a new one. If Supabase sends the link to the home page instead, the home page passes it on to `pilot.html`.

**Before relying on it:**

1. In Supabase, Authentication → URL Configuration, make sure `PILOT_ORIGIN/pilot.html` is in the allowed Redirect URLs (the Site URL alone is not enough for the reset link to come back to the pilot page).
2. Send one real reset email to an invited account and complete it on the pilot address. The workspace tests use doubles and can't send email.

Tests: `tests/test_pilot_signin.js` (page) and the reset checks in `tests/test_pilot.py` (server).

### Credit history and refunds (2026-12-10)

LuMATH findings 2 and 3. Migration `004_credit_history_refunds.sql` records every change to a balance in `pilot_credit_events`, with the balance after it, and handles refunds and disputes under the agreed policy.

**Policy.** A balance never goes below zero. A refund or dispute takes back the pack's credits up to what is left; anything already spent is recorded as written off. Refunds CiteShare issues cover unused credits by default. Example: a 20-credit pack, 12 used, refunded for the unused part (8/20 of the payment): 8 credits removed, balance 0, nothing written off. A later dispute of the same payment takes back the other 12 only as a write-off, since the balance is already 0.

**Checks running at the time of a refund.** A running check has already reserved its credit, so a refund can't take it from the balance. The refund holds that check instead (`pilot_usage.held_by`, `pilot_orders.held`). If the check fails or is abandoned and reclaimed, its credit goes to the refund, not back to the balance. If it finishes, the credit was used and is written off on the order. Each check is held for one refund at most. A refund for only the unused credits holds nothing, so a failed check still returns the credit that was paid for.

**What the account page shows.** "How your balance got here" lists every purchase, check used (with its question while the check is saved), credit returned, refund, dispute and hand adjustment, newest first, with the balance after each. Balances that existed before the migration start with one "Balance when credit history started" line.

**Setup, in this order:**

1. Run `migrations/004_credit_history_refunds.sql` in the Supabase SQL editor (after 001 and 003). It is safe to run again. Until it runs, the account page says credit history isn't available and refund events fail, so Stripe retries them; everything else keeps working.
2. In the Stripe sandbox, add `charge.refunded` and `charge.dispute.created` to the pilot webhook endpoint's events. Without this, refunds never reach the pilot.
3. Deploy.

**Issuing a refund.** In the SQL editor: `select pilot_refund_quote('<checkout session id>');` gives the unused credits and `refund_cents`. Refund that amount for the payment in Stripe; the webhook then removes exactly those credits. A full refund as goodwill also works: it removes what's left and records the rest as written off.

**Adding or removing credits by hand.** `select pilot_adjust_credits('<user id>', 5, 'Reason people will read in their history');` It needs a reason and refuses to go below zero. A balance changed any other way is still recorded, as "Changed directly in the database, with no reason recorded".

**How the webhook decides.** It trusts only Stripe's own charge or dispute, finds the pilot checkout session for that payment, and passes the total refunded so far. Replays, duplicates, a refund racing a dispute, and a refund that arrives before the payment is fulfilled all take the pack back once. Refunds of payments that weren't pilot checkouts (the CiteShare sandbox is shared) are acknowledged and ignored.

**Automatic restoration.** Apply `20261210134932_payment_restoration.sql` and enable `charge.dispute.closed`, `refund.updated`, `refund.failed` and `charge.refund.updated` on the existing sandbox webhook, preserving its existing events. The handler retrieves the current charge and complete lists of its refunds and disputes; event bodies are only identifiers. Failed/canceled refunds and won/closed-warning disputes stop withholding credits. Separate active refunds or disputes still withhold their share.

Restoration returns only credits previously removed from the balance. Spent credits remain spent; running checks are detached from the reversal and return a credit only if they later fail. Replays do not restore twice. Source states progress toward a terminal result and stale snapshots cannot regress them. All changes use the existing account/order locks and credit history. The snapshot lists are bounded to ten 100-item pages per source type; incomplete/provider-failed reads change no credits and are retried through Stripe delivery.

Do not also restore these credits manually after an automatic restoration. Manual adjustments remain for exceptional contradictory terminal states, changed source identities/amounts, or operator investigation. Existing manual adjustments are not inferred or undone. Before rollout, reconcile any previously hand-restored reversals; at rollout inspection this pilot had no reversed orders. A later bank decision overturning a terminal result needs manual review rather than an automatic second transition.

Stripe API references: https://docs.stripe.com/api/events/types , https://docs.stripe.com/api/refunds/list , https://docs.stripe.com/api/disputes/list . All pilot payments remain sandbox-only.

**Running the migration.** It briefly locks account balances while it records opening balances and turns on history, so no change lands unrecorded in between. Run it at a quiet moment; it takes well under a second on the pilot's data.

**Stale pages.** When a save, check or checkout is refused because the session ended or changed in another tab, both pages now clear the old account's details straight away and say nothing was changed. After a sign-out elsewhere they show the signed-out state; after a different account signs in, they load that account, with its details and history together.

Tests: 30 new checks in `tests/test_pilot_sql.js` (55 total), including checks running during a refund, refund and credit-history checks in `tests/test_pilot.py` (67 total), cases 9 to 11 in `tests/test_pilot_page_account.js`, case 20 in `tests/test_owned_tools_hold.js`, and the payment kit now requires refunds to reverse credits (`EXPECT_REFUND_REVERSES_CREDITS = True`) with new race cases 13c to 13f (13e and 13f race a full refund against a running check that fails or finishes).

### Decision Journal, manual version (2026-12-12)

For the PeachScore pilot: a short, optional record of what someone decided after a check. Wording agreed with Lance on 2026-12-12. Gmail receipt access is outside this build.

**Right after a result** (saved check only):
- "What do you plan to do next?": Wait for more information / Look at other options / Use something I already own / Buy it. Wait offers "What would help you decide?" as checkboxes taken from the evidence the result already asked for, plus an optional note. Look at other options asks "What are you considering?" (optional). Use something I already own asks "Which one?" from the account's tools (optional).
- "Did this second opinion change your mind?": Yes, it changed my mind / It changed how I'll buy it (plan, billing period or amount) / No, it confirmed my decision / I'm still deciding. Lance added this question to measure the core value directly; the fourth answer (same purchase, different commitment) came from his Genspark purchase, where the second opinion moved an annual plan to monthly. A smaller upfront commitment is not necessarily a saving over time, which later follow-ups can measure.

**Later, when the check is opened from history:**
- "Did you buy [name]?": Yes, I bought it / Not yet / No, I decided not to. "Not yet" can be answered again later; the other two are final.
- Only after "Yes, I bought it": "Add [name] to your owned tools?" with the name editable. "Add to my tools" adds it; "Not now" saves nothing.

**What is saved.** Each answer is its own dated row in `pilot_decisions`, next to the saved check, so a later answer never overwrites an earlier one: the recommendation (the saved check), the plan, the opinion, each follow-up and the inventory confirmation all keep their own time. A skipped question saves nothing. Nothing reaches the owned tools without the last confirmation; a tool already on the list (any letter case) is not added twice, and a full list (30) is refused without saving the confirmation. Deleting a saved check deletes its journal answers. Browsers can read their own answers but cannot write them; all writes go through the server, checked against the signed-in account and the account the page is showing. Each save carries a request key, so a retry after a lost response returns the saved answer instead of adding another (taken from PR #24's idempotency keys). An edited answer gets a new key; if the first version was already saved, the page says the change wasn't saved and shows what was. A reused key with different contents is refused the same way rather than quietly returning the earlier version (found by Zero). Saved answers are never edited in place; keeping revisions would mean adding dated corrections next to the original. There are no reminders or emails in this version.

**Deploy order.** Run `migrations/20261212090000_decision_journal.sql` in the Supabase SQL editor (after 004 and the payment restoration migration), then deploy. It is safe to run again. Until it runs, history still loads and the journal is simply hidden; saving an answer reports that it couldn't be saved.

**Questions and answers for the pilot to read back:** how often each question is answered, how often the plan differs from what the result recommended, how the opinion answers split, and how often the plan matches the later follow-up. Each is a count over `pilot_decisions` joined to `pilot_checks`.

Tests: `tests/test_decision_journal_sql.js` (38 checks against the real migration: answer rules, order, inventory confirmation, ownership, deletion, row-level security), 28 new checks in `tests/test_pilot.py`, and `tests/test_decision_journal.js` (the approved wording, when each question appears, evidence from WAIT, escaping and the exact answers sent).

## Before any paid public release

Decide and approve actual pricing, credit policy, refunds, privacy/terms and support contact. Complete account recovery/deletion flows,
production rate limiting, payment failure/refund/dispute handling, monitoring, and real-provider end-to-end tests. This code deliberately rejects live Stripe keys.
Authentication provider throttling exists, but requests currently originate from the app server; review per-user/IP throttling before broader access.
No public paid launch, financial account opening, live charge, or legal agreement was performed in this task.
