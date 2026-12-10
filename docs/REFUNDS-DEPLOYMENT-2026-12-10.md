# Refund and credit-history deployment — December 10, 2026

PR #11 reviewed at f948ad9484e4710a314eca12d55807ec222d4d02 and merged as a97d805ddaedf113b07a2a6c98dc4abff4f67e0b. Vercel deployment dpl_3Gfe2ekvrnBxTP33rFZSiTuiNJ9V reported READY. Private pilot; Stripe test mode only.

## Verification

- Original independent reproduction: buy 10, reserve one check, fully refund, release failed check. Prior implementation left 1 spendable credit. Updated implementation removes 9, holds the reserved credit, and release leaves 0.
- Local suites passed: 67 server contract checks, 56 database/RLS/ledger checks, pilot account-page, owned-tools, and password-reset suites.
- Both PR-head GitHub workflows passed at the reviewed SHA. Post-merge pilot regression workflow also passed; payment integration workflow was still running when this note was written. Check Actions for its final result rather than inferring a pass.
- Updated migration 004 applied in Supabase. The interim reviewed version was applied first; a subsequent guarded merge detected a newer PR head. The newer migration was then reviewed, tested and applied as the follow-up migration before merging. Rerun preserved the four opening entries; all balances reconcile to event deltas, with zero mismatches.
- Signed-in clients cannot execute reversal or held-credit settlement functions.
- Existing enabled Stripe test webhook now subscribes to checkout.session.completed, checkout.session.async_payment_succeeded, charge.refunded, and charge.dispute.created. Readback confirmed all four subscriptions. URL and API version preserved; disabled duplicate endpoint left unchanged.
- Deployed pilot.js contains renderCredits and accountLost. Deployed credits endpoint returns 401 sign_in_required without an account session.

## Limits and follow-up

No real money moved. No live Stripe test-provider refund/dispute was initiated during this deployment review; automated payment integration tests use a real PostgreSQL database and provider doubles, not proof of live Stripe event delivery. Signed-in credit-history UI and the stale-account fix were checked by automated page tests; a new manual browser retest was not performed in this deployment session.

Won disputes and refunds later failing at the bank require manual credit restoration with a reason; automatic restoration is not implemented. Refund quotes are estimates for the current balance; they do not themselves issue a Stripe refund.

Supabase security advisor reported one existing warning: leaked-password protection disabled (https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection). Its RLS-with-no-policy information for server-only pilot tables is consistent with intentional client denial; do not add permissive policies merely to silence it.
