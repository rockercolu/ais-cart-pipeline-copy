# PR #12 deployment — December 10, 2026

Reviewed head `cc861b3f470c1186883692e503a034cd6da9da0a`; merged as `0e1263dbe2223613de2c3dca0c048cf03bcfd038` into `work/first-user-pilot`.

Vercel deployment `dpl_GqtAYYtjJoyv4GgmqC9jjY4ZZSBt` reached READY for the merge SHA and the stable pilot alias. Live verification found the SIGNED_OUT-based session handling in pilot.js, X-Frame-Options DENY and CSP frame-ancestors 'none'. Requests without a token to /api/analyze, /api/ad and /api/goal each returned 401 missing_service_token. No model calls, payments or account changes were made by those probes.

Vercel metadata lists a sensitive SERVICE_TOKEN covering production and shared previews, with separate overrides on two experiment branches. Values were not decrypted; this verifies configuration scope, not every historical deployment or custom environment. The running pilot health endpoint reports token_required=true.

Validation: both PR workflows passed at the reviewed SHA. Independently ran 71 provider-contract checks, 12 hardening checks and the page journey, owned-tool hold, account and sign-in suites successfully. Post-merge regression workflow 48557400195 passed. Payment workflow 48557400116 was still running when this note was written; consult its final GitHub status.

## Open decisions remain

The five items in CODE-REVIEW-2026-12-10.md were not changed by this deployment. Suggested follow-up: refuse paid public API calls when SERVICE_TOKEN is absent; use a bounded model-request budget; plan shared rate limiting before wider public use. Invitation enumeration and manual restoration after failed refunds/won disputes remain documented policy decisions. Presence of the current service token does not fix the underlying fail-open default or the per-instance rate limiter.

The repository-history secret scan described in the review is Amir's reported result, not an independently repeated full-history audit in this deployment check. No additional database migration or webhook event change was required for PR #12.
