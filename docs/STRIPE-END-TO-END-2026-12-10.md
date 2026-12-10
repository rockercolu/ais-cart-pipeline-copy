# Stripe sandbox end-to-end check — December 10, 2026

## Verified

Using the signed-in pilot account and Stripe hosted Checkout, purchased the $5 / 10-check test pack with Stripe’s failed-refund test card (ending 5126). The account balance changed from 25 to 35. Its credit history showed “Bought a pack of 10 checks +10” with 35 left. The database independently confirms the order is fulfilled, amount 500 USD cents, credits 10, credits_reversed 0.

Checkout session: `cs_test_a0bN28ugvPHKOCsu7bFlldt4XXaQEgQYiBrGoajxAMBLAyXkXHN93X9m6t`.

## Blocked before refund

The Stripe connector exposes only sandbox `acct_1Ufi14BVJpzwDpse` (“AisCart Pilot Test”). Listing completed sessions there returned no sessions. Retrieving the exact checkout ID returned “No such checkout.session”. Therefore the pilot’s effective Stripe credentials and this connector are targeting different Stripe account/sandbox contexts. Do not change application keys or create refunds in the exposed sandbox to work around this.

The extra 10 sandbox credits remain on the account because the test payment succeeded and no refund was submitted. No real money was charged. The failed-refund event, won-dispute cycle, and normal partial-refund cycle have NOT yet been verified end to end. Automated integration and race tests are separate evidence.

## Resume

Connect the sandbox that owns the checkout above (or sign in to its Stripe Dashboard). Confirm its webhook subscription includes refund.failed, refund.updated, charge.refund.updated, charge.refunded, charge.dispute.created and charge.dispute.closed. The earlier endpoint configuration was verified only in the connector’s exposed sandbox; it does not establish the owning sandbox’s configuration.

Refund the existing test purchase; observe the initial credit removal and delayed restoration following refund.failed, including the account history. Then perform the won-dispute and normal partial-refund cases from Amir’s instructions.

For the partial-refund case, account for existing credits: this account started with 25, so two checks after a new purchase do not imply that exactly eight total credits remain. Use a test account starting with zero credits to demonstrate the requested eight-unused-credit quote without manually changing balances. Preserve real account data and do not use direct SQL balance edits as end-to-end proof.

## Customer wording

The account page now translates the precise system-generated restoration note into plain language (“Your payment issue was resolved, so 4 unused credits were returned.”). Completed checks stay used; running checks explain when their credits will return. The wording stays neutral because the same ledger format covers failed refunds, won disputes, and combined cases. Zero counts are omitted. The stored audit note and financial calculations remain intact; manual adjustment notes still display with their label and are escaped.
