# Expected results

Every line printed by `run_all.sh` starts with one of `PASS`, `FAIL`, `KNOWN GAP` or `CONTROL OK`.
A clean run against the unmodified app prints only `PASS`, `KNOWN GAP` and `CONTROL OK`, and exits 0.

Line references are to the app at commit 76664ea.

## Concurrency scenarios (`concurrency/`)

Each scenario repeats `RUNS` times. All calls in a run are released together and run as the `service_role`
database role. A run counts only if the accounting rule held, the expected outcome happened, and the gate
recorded every worker waiting at release (otherwise the calls did not really start together).

The accounting rule: credits at the start + credits of fulfilled orders - credits now = reservations that are
reserved or completed; one saved check per completed reservation; the balance never below zero.

| Scenario | Start | Calls released together | Expected result of every run |
|---|---|---|---|
| `reserve_20x_one_credit` | 1 credit | 20 reserves, different request ids | 1 `reserved_new`, 19 `no_credits`, credits 0, no errors |
| `reserve_20x_three_credits` | 3 credits | 20 reserves, different request ids | 3 `reserved_new`, 17 `no_credits`, credits 0, no errors |
| `reserve_same_request_20x` | 5 credits | 20 reserves, same request id | charged once, credits 4, no errors |
| `fulfill_same_order_20x` | 0 credits, one pending 10-credit order | 20 fulfils of that order | credits added once, credits 10 |
| `complete_vs_release` | 1 reservation | complete and release | exactly one wins: either completed (credits 0, one saved check, no error) or released (credits 1, no check, `complete` raises once) |
| `reclaim_vs_complete` | 1 reservation 20 minutes old | reclaim and complete | exactly one wins: reclaimed (credits 1, `restored=1`) or completed (credits 0, `restored=0`); at most one error |
| `release_twice` | 1 reservation | 2 releases | refunded once: credits 1, no errors |
| `complete_twice` | 1 reservation | 2 completes | one completes, the other raises: credits 0, one saved check, one error |
| `new_account_5_fulfils` | no account row, 5 pending orders | 5 fulfils of different orders | account created once, credits 50, 5 orders fulfilled, no errors |
| `fulfil_while_reserving` | 0 credits, one pending 10-credit order | 1 fulfil and 15 reserves | at most 10 reserves succeed, credits = 10 - successes, never negative (also sampled during the race), no errors |
| `same_session_two_users` | no orders | two users insert an order with the same Stripe session id | one order row, no errors |

`same_session_two_users` checks only the insert race (one row, no error). It does not try a later fulfil by the user who lost the race.

## Webhook cases (`webhook/`)

Start state for each case: user A has 3 credits and one pending 10-credit order; user B has 7 credits and
one pending order. User B must be unchanged in every case. Cases 1, 2, 13a and 13b share one user A.

| Case | Event | Expected result | Kind |
|---|---|---|---|
| 1 | valid paid `checkout.session.completed` | 200, 10 credits added, A 3 -> 13 | safety |
| 2 | exact replay of case 1 | 200 `already_fulfilled`, A stays 13 | safety |
| 3 | 10 identical valid events at once | 200 each; 1 added and 9 `already_fulfilled`; A 3 -> 13 | safety |
| 3x | the same burst on fresh orders, `max(5, 2 x RUNS)` times | every round adds exactly 10 | safety |
| 4a, 4b | completed, then async success for the same session | 200 added once, then 200 `already_fulfilled` | safety |
| 5a, 5b | async success, then completed | 200 added once, then 200 `already_fulfilled` | safety |
| 6, 6b | valid signature, timestamp 301 s old / 400 s ahead | 400 `invalid_signature`, A stays 3 | safety |
| 6c | valid signature, timestamp 290 s old | 200 added, A 3 -> 13 | safety |
| 7 | signed with the wrong secret | 400 `invalid_signature` | safety |
| 8 | one body byte changed after signing | 400 `invalid_signature` | safety |
| 9a | event `livemode` true | 400 `sandbox_only` | safety |
| 9b | event `livemode` false, re-fetched session `livemode` true | 400 `sandbox_only` | safety |
| 10 | completed, re-fetched session unpaid | 200 `fulfilled: false`, A stays 3 | safety |
| 10b | later async success, session now paid | 200 added, A 3 -> 13 | safety |
| 11a | amount 501 against stored 500 | credits unchanged; status reported (currently 401 `provider_rejected`) | known gap |
| 11b | currency `eur` against stored `usd` | credits unchanged; status reported (currently 401) | known gap |
| 11c | session of A with `client_reference_id` = B | credits of A and B unchanged; status reported (currently 401) | known gap |
| 12 | paid session with no order row | no order or credit change; status reported (currently 401) | known gap |
| 13a | `charge.refunded` (full) for case 1 | 200, the pack's 10 credits removed, A 13 -> 3 | money |
| 13b | `charge.dispute.created` for the same payment | 200, nothing more removed, A stays 3 | money |
| 13ab | 13a then 13b | the pack is taken back once in total | money |
| 13c | 10 identical refund events at once, fresh order | exactly one reversal, A 13 -> 3, all 200 | race |
| 13d | 5 refunds and 5 disputes of one payment at once | exactly one reversal, A 13 -> 3, all 200 | race |
| 13e | full refund racing a running check that fails, 5 rounds | balance 0, nothing held, nothing written off, history adds up | race |
| 13f | full refund racing a running check that finishes, 5 rounds | balance 0, nothing held, 1 written off, history adds up | race |
| 14a, 14b | header with a valid and an invalid `v1`, either order | 200 added, A 3 -> 13 | safety |
| 15a | valid signature, body not JSON | 400 | safety |
| 15b | valid signature, body a JSON array | 503 | safety |
| 15c | no `Stripe-Signature` header | 400 | safety |
| 15d | valid signature, no `livemode` key | 400 `sandbox_only` | safety |

For the known gaps the money checks are still enforced: any credit added on cases 11a to 12 is a `FAIL`.
Only the HTTP status (11a to 12) is reported instead of checked. Refunds and disputes (13a to 13d) are
handled since migration 004 and checked. See `EXPECT_MISMATCH_STATUS` and `EXPECT_REFUND_REVERSES_CREDITS` at the
top of `webhook/harness.py`.

## Controls (`controls/`)

A control is a deliberately broken copy of an app function, built in its own schema `ctl` from the live
definition. It passes (`CONTROL OK`) when it breaks. If it does not break, the run fails, because the tests
would be blind to that bug.

| Control | Change | Expected |
|---|---|---|
| `reserve_without_for_update` | reserve function with only `for update` removed (migration line 62) | the balance rule still holds in every run (the CHECK constraint stops a negative balance), but raw constraint errors reach callers, so the clean-behaviour check fails |
| `fulfil_without_fulfilled_check` | fulfil function with only the `fulfilled` check removed (migration line 104) | 10 parallel webhook events credit 10 times (A 3 -> 103) |
