# Glasses capture follow-up

## Initial real-model observations

Three independent pilot submissions used the same question: “What would I pay, and how often?” The direct pricing screenshot and full glasses photo both yielded Starter $40/month and Pro $240/month, billed annually. Both returned WAIT because the selected plan, final checkout total and renewal terms were not established. The cropped glasses image retained credit allowances but no prices; its result kept prices unknown and returned WAIT. All three were saved in account history; sandbox balance moved from 43 to 40.

These were Ploy plan-selection screens, not a completed checkout. This is one small capture comparison, not proof of general OCR reliability. Changing angle, distance and framing together did not isolate the earlier washout's cause. No private images, account identifiers or credentials are included here.

## Changes prepared

- Pilot results show extracted offer prices and billing terms under “What we could read,” separate from the actual amount due. Unknown values are excluded and model text is escaped.
- WAIT results give evidence-based capture instructions, including the final total, subscription renewal terms when relevant and full framing when text was cut off. A retake is another charged check; no automatic rerun occurs.
- The existing credit policy is now beside and programmatically associated with the submit button. Completed checks including WAIT cost one credit; failed checks return their reservation when the account service is reachable.
- The verdict prompt separates answering a narrow question from approving a purchase. An additional code guard holds BUY/TRIAL as WAIT if no parseable checkout total exists. Existing guards still hold approvals when math or renewal-price checks fail. Legitimate goal-dependent decisions remain possible.

## Verification

Controlled-model pipeline tests vary the question and force BUY/TRIAL against missing totals, unparseable totals, failed math and missing renewal prices. All are held as WAIT; zero-dollar and complete-total controls still permit approval. This tests deterministic guards and question routing, not live-model consistency. UI tests cover readable pricing, cropped images, unknown-value exclusion, escaping and credit-policy placement. Both tests are part of pilot CI.

The existing pilot, hardening, public-limit, payment-restoration, service, journey and account/sign-in JavaScript suites also passed locally. No database migration is needed.

## Next physical experiment

Freeze one checkout screen and take a direct reference screenshot. Vary angle alone at fixed brightness and distance; then brightness alone at a fixed angle. Record the condition with each image. Include a difficult case where the headline price remains readable but annual-billing text is washed out. Do not obscure a privacy/recording indicator. Run each image independently with the same question; compare extracted fields and evidence against the reference, not verdict alone. Missing decisive terms must remain unknown and must not be turned into approval.

Real-model reruns of the revised prompt and visual review of the deployed UI remain pending. After reviewing these capture results, run the grocery circular/shelf-tag experiment before the proposed Fordham Road storefront study. No external live-camera integration or public subscription allowances are introduced here.
