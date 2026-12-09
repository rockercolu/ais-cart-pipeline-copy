# Live pilot verification — December 9, 2026

Build tested: ac5c7ef4cbcd90566215dd83339b25abf5375a17, after merging PRs #9 and #10. Private pilot; Stripe test mode.

## Confirmed

- Both post-merge GitHub workflows passed: pilot regression and payment integration.
- Combined local verification passed: 58 server contract checks, page regression suites, and 25 PGlite migration/RLS/ledger checks.
- Supabase Site URL and allowed Redirect URLs both contain the exact configured pilot /pilot.html URL.
- User completed real emailed password recovery for account A. The page confirmed the password was saved, signed in, and displayed the account's inventory and credits.
- A deployment URL redirected to the configured pilot URL before sign-in became available.
- Account A baseline: 25 sandbox credits, 28 inventory tools, 7 saved checks.
- Account B baseline: 1 sandbox credit, empty inventory, 1 saved check. A fresh tab loaded B's own data, without A's inventory/history.
- Signing out in another tab caused a save from A's stale page to be refused with a sign-in message.
- Final live switch: B remained rendered in one tab while the user signed into A in another. Save tools from stale B was refused with the different-account warning. This would otherwise have attempted to save B's empty inventory into A.
- Sandbox checkout from stale B was also refused with the different-account warning; no checkout navigation occurred.
- Refresh account in stale B loaded A's identity, 25 credits, 28 tools, and 7 saved checks together. A's inventory was not overwritten by the refused save.

## UX findings

- A failed request after cross-tab logout leaves previously rendered identity, credits, tools and saved history visible alongside a sign-in warning. Full page reload clears the display. Cross-tab account change similarly leaves the old display until refresh. Server refusal was observed; the display remains confusing.
- The reset response is deliberately generic. An email not registered as a pilot account produces the same message, which the user interpreted as an error when no mail arrived. Keep account privacy; improve instructions about using the original signup email and checking the correct inbox.
- The outer ChatGPT page and embedded cloud browser are separate refresh/control surfaces; this complicated manual testing.

## Limits and next work

This verifies the specific live save/checkout refusal and refreshed account-display scenarios above, not every account-isolation case. No live paid screenshot request, history deletion attempt, webhook replay, refund, or credit-history implementation was performed in this session. Race cases remain covered by automated tests rather than this manual run. Refunds and credit history remain Amir's next implementation work. No real-money payment was made.
