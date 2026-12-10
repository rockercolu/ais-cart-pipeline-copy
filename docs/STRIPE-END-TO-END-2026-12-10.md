# Stripe sandbox end-to-end check — December 10, 2026

Status: **passed**, using hosted Stripe Checkout, the signed-in pilot, actual test-mode Stripe events, the account history and independent database reads. No real money moved. No direct SQL balance edits or simulated webhook payloads were used.

## Account context and configuration fix

The Stripe connector exposes `acct_1Ufi14BVJpzwDpse` (“AisCart Pilot Test”), but the pilot uses Citeshare’s original Test mode: `acct_1D8yTpBe04Ij4E2G`. The checkout was absent from the connector context. Lance completed Google authentication, allowing the owning account’s test Dashboard to be used instead.

The owning active endpoint `we_1Ufj3rBe04Ij4E2GGDPzCrvB` was subscribed only to the two checkout events. Added the six required reversal/restoration events, preserving its existing URL, signing secret and API version (2018-09-06). Read back eight subscriptions:

- checkout.session.completed
- checkout.session.async_payment_succeeded
- charge.refunded
- charge.dispute.created
- charge.dispute.closed
- charge.refund.updated
- refund.updated
- refund.failed

The endpoint URL contains a deployment-protection bypass token; it is intentionally omitted here. The separate connector sandbox’s endpoint configuration was not sufficient for the actual pilot.

## 1. Failed refund — passed

Test card ending 5126. Bought the $5 / 10-check pack, then refunded $5 in the owning Stripe test Dashboard. Stripe first reported success and then failed the refund. The initial charge.refunded event predated the subscription fix; subsequent subscribed refund updates applied the removal and restoration automatically. No manual replay or balance repair was needed.

| Step | Credit change | Balance |
| --- | ---: | ---: |
| Starting account | — | 25 |
| Purchase | +10 | 35 |
| Refund applied, 2:37:47 PM EST | -10 | 25 |
| Refund failed, 2:37:54 PM EST | +10 | 35 |

Database: source status `failed`, credits_reversed 0, written_off 0, held 0. UI history displayed “Your payment issue was resolved, so 10 unused credits were returned.”

Session: `cs_test_a0bN28ugvPHKOCsu7bFlldt4XXaQEgQYiBrGoajxAMBLAyXkXHN93X9m6t`.
Payment: `pi_3UlCoeBe04Ij4E2G1tnezM1L`.
Refund: `re_3UlCoeBe04Ij4E2G1gA6Q3Wj`.

## 2. Won dispute — passed

Test card ending 3810. Bought another $5 / 10-check pack. Stripe opened the fraud dispute. Responded through the test Dashboard with `winning_evidence` in Additional information and submitted it. Stripe subsequently displayed “Dispute won” and “You won this dispute”.

| Step | Credit change | Balance |
| --- | ---: | ---: |
| Starting this case | — | 35 |
| Purchase | +10 | 45 |
| Dispute opened, 2:40:39 PM EST | -10 | 35 |
| Dispute won, 2:41:56 PM EST | +10 | 45 |

Database: source status `won`, credits_reversed 0, written_off 0, held 0. Account history explained both removal and restoration.

Session: `cs_test_a0ehiSXTJKhwTppkUz9eJFGkMBfcevFGddPlQgGL0fRukRmP375M29uFeg`.
Payment: `pi_3UlDCKBe04Ij4E2G0nDqFNzL`.
Dispute: `du_1UlDCiBe04Ij4E2Gh4jvZRKj`.

## 3. Normal partial refunds and quote — passed, with existing-balance variant

Test card ending 4242. Bought another pack, then completed two real screenshot checks through the pilot with a synthetic checkout image (no private screenshot). Both usages are `completed` and each consumed one credit.

Because this account already held older credits, two checks do not imply only eight credits remain refundable from the new pack: the current policy uses the account’s pooled balance. Tested two partial refunds instead of claiming a fresh-account eight-unused scenario:

1. Refunded $1: exactly two credits removed.
2. Called `pilot_refund_quote` for this session. It returned balance 51, already_reversed 2, unused_credits 8, refund_cents 400.
3. Refunded exactly the quoted $4: exactly eight more credits removed.
4. Called the quote again: already_reversed 10, unused_credits 0, refund_cents 0, balance 43.

| Step | Credit change | Balance |
| --- | ---: | ---: |
| Starting this case | — | 45 |
| Purchase | +10 | 55 |
| First completed check | -1 | 54 |
| Second completed check | -1 | 53 |
| $1 partial refund | -2 | 51 |
| Quoted $4 refund | -8 | 43 |

Both refund sources are `succeeded` (100 and 400 cents). Order: credits_reversed 10, written_off 0, held 0. The two completed checks remain recorded and used. The history shows both refund deltas and both check questions. This verifies partial amounts, cumulative refunds, the remaining-credit quote, and no over-removal; it is not a fresh-zero-balance pack attribution test.

Session: `cs_test_a0hdpfYPaY9IOONUd54ufiatKwxMDWSGNkfQf91Jw9i86MLOTdILNaVASp`.
Payment: `pi_3UlDFcBe04Ij4E2G1sQM15tp`.
Refunds: `re_3UlDFcBe04Ij4E2G1p7zcce2` ($1), `re_3UlDFcBe04Ij4E2G1n7V6cXg` ($4).

## Final reconciliation

25 starting + 30 purchased - 10 failed-refund removal + 10 failed-refund restoration - 10 dispute removal + 10 won-dispute restoration - 2 completed checks - 10 normal refunds = **43 sandbox credits**.

The extra 20 credits from the first two packs remain because the refund failed and the dispute was won: those test purchases are still paid. The normal third pack was refunded in two parts. No real financial transactions occurred. Synthetic saved checks and the audit trail are retained as test evidence.

## Customer wording and separate follow-up

PR #19 deployed the plain-language account-history rendering. It omits zero counts and preserves the detailed database audit notes. Completed and running check explanations remain available when relevant.

Separate model observation, outside the payment pass: the same synthetic image produced REJECT for the first price/renewal question and BUY for a second renewal-only question, although both outputs acknowledged the sandbox context. This is evidence to review for verdict consistency, not a failure of the credit/refund accounting. No model behavior was changed during this payment check.
