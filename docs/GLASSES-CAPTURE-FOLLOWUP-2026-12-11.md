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

Real-model reruns and deployed visual review were pending at preparation; their completed results are recorded below. After reviewing these capture results, run the grocery circular/shelf-tag experiment before the proposed Fordham Road storefront study. No external live-camera integration or public subscription allowances are introduced here.

## Deployed verification

PR #21 was merged into the private pilot at commit 91c592ed6c14d570bf4bc57434f1e450b1583d59. Vercel deployment dpl_HtRPvmoBHCxZfKDJf5ZGKfzTFWTy reported READY. The signed-in page displayed the new credit policy and the saved full-photo result displayed both prices and annual terms outside the evidence panel; the layout was visually inspected.

Three new real-model runs used the same images and original question. Direct reference and full glasses photo again extracted $40 and $240, billed annually, and returned WAIT; the cropped photo returned WAIT without a price. Results were saved; sandbox balance moved from 40 to 37. Repeat-submission confirmation appeared before each new charged run. No real payment was made. These reruns test the revised prompt on these three inputs, not the broader question-consistency hypothesis or partially washed-out terms.

The full-photo rerun exposed a model checklist containing bare field names. A UI follow-up translates those exact identifiers into shopper instructions and also requests a renewal amount when the code check rejects a cadence-only renewal field. The underlying evidence is preserved. No extra model call is needed to reopen a saved result with the revised wording.
