# AisCart Decision Journal — Lance and Zero integration draft

Prepared December 12, 2026. Editorial authority: Lance Rocker with Zero.
Base: `work/first-user-pilot`, `d61609f118a7baeaf2d47b5db8b7e8d030212fef`.
Branch: `zero/journal-synthesis`. This is a local, tested integration draft; it is not a production launch.

## What Amir receives

An additive implementation in the existing Python/Supabase pilot, rather than a new standalone app. A completed result offers optional journal saving. The saved snapshot is immutable; intention, reported action, task result and inventory confirmation remain separate. History also opens the journal.

Action choices distinguish buying the recommended tool, using an owned tool, buying something else, postponing and taking no action. Partial completion, not tried and no longer needed are separate task states. Success is never inferred from a purchase. No answer stays unrecorded. Successive action reports remain distinct events; an explicit correction supersedes a prior report.

Purchase reporting and inventory addition are separate steps. Confirm Add writes a name through the existing inventory revision function. Not now leaves inventory unchanged. Names remain the existing pilot's inventory contract; plan, price and billing metadata are not silently added. A journal update does not invoke the model, buy credits, or rerun paid analysis.

## Our synthesis and corrections

- Kept Vincen's additive route/store/SQL structure, immutable snapshot, ownership checks, idempotent writes and inventory revision checks.
- Corrected async journal reads/writes so late responses cannot render after an account switch. Kept the pilot's existing `account_changed` refusal code.
- Corrected append-only enforcement so deleting the parent saved check can cascade; direct journal event edits/deletes remain refused.
- Expanded generic outcome labels and preserved successive actions without labeling each as a correction.
- Added optional journal entry from the result, rather than requiring a trip through history.
- Added executable PostgreSQL-engine tests and wired journal checks into CI.
- Updated the isolated payment-race test reset to include new journal FK tables; the first full CI run caught this integration prerequisite.

## Attribution and disposition

| Contribution | Treatment |
| --- | --- |
| Meta/Wonder journal proposal | Advice, intention and confirmed outcome separation retained. |
| Replit decision loop and written returns | Before/after interaction retained; mandatory forecasts and assumed purchases excluded. |
| Canva visual exploration | Advice/plan/reality distinction retained; decorative advice checkmarks do not establish correctness. |
| OpenArt storyboard | Color thread retained with text/symbols: advice blue, intention amber, action green, task violet, unknown grey. |
| Figma exploration | Layout reference only; its complete prototype journeys were not verified here. |
| Vincen integration package | Four original commits retained, then corrected by Zero. Old standalone Neon lab is not deployed. |
| Claude Decision Thread HTML | Readable dated thread, explicit missing states, self-report wording and as-seen evidence labels adapted into the pilot. Multiple action events remain distinct. Her standalone rule checks are not backend verification; our tests run against the pilot implementation. |
| Genspark | Transcript/context only. Locked generated endpoint artifacts were not inspected or represented as implemented. |
| Manus | V2 practical returning note implemented by Lance/Zero: explicit task name, dated optional cue beneath the next verdict, no close-out obligation. Her credit-paused code build supplied no patch. See `MANUS_NOTE_INTEGRATION.md`. |

## Validation and limits

`tests/test_journal_pglite.js` executes actual migrations and the supplied SQL verifier against PGlite, then checks specific action/task reports, preserved action history, direct mutation refusal and parent deletion. This is a local PostgreSQL engine, not a hosted Supabase rollout or multi-session concurrency test.

`tests/test_journal.py` checks HTTP contracts with provider doubles. `tests/test_pilot_page_account.js` executes actual page handlers with held responses, including journal reads/mutations arriving after an account switch. The existing pilot, payment, account, checkout and model-double regression commands are also run. See the accompanying test results for exact outcomes.

Native `tests/test_journal_sql.py` requires local psql; it is skipped where unavailable and is not counted as a passing native-Postgres run. Browser visual acceptance and real Supabase staging verification remain to do. No real model call, payment, hosted migration or production deployment was performed.

## Small review and rollout sequence

1. Review this diff on the named baseline; confirm the four intention labels (proposed, not a quoted agreement from Amir).
2. Apply migrations 005 and 006 to a disposable/staging Supabase database after 001/003/004. Exercise RLS using two real staging accounts, account deletion, conflicting inventory writes and retries.
3. Review a preview with the three journeys: follow WAIT/use owned; buy differently; ignore versus explicitly no action. Verify purchase then task unknown and decline inventory unchanged.
4. Merge and apply to the pilot only after the owner approves that concrete staging result. Keep real model reruns/payment operations separate.

For rollback, revert the application commits first. Preserve journal data for an explicit retention/export decision; do not drop tables or delete branches as a data rollback. No automatic reminders, receipts, Gmail access, quota detection, compulsory Decision Bet, automatic verdict personalization or replacement/cancellation workflow is included in this slice. A user-kept note can return under an explicit matching task name; it never rewrites advice or enters the paid model. A later replacement label must never imply canceled billing.
