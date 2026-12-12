# Integration test results — December 12, 2026

Executed by Zero locally on `zero/journal-synthesis`, based on pilot commit `d61609f118a7baeaf2d47b5db8b7e8d030212fef`.

| Check | Result |
| --- | --- |
| `python -m pytest tests/test_journal.py tests/test_journal_sql.py -q` | 30 passed; 1 skipped (psql absent). One dependency deprecation warning. |
| `node tests/test_journal_pglite.js` | Passed: real SQL verifier; successive specific actions; independent task states; mutation refusal; check deletion cascade. |
| `python tests/test_pilot.py` | Passed, 73 contract checks. |
| `python tests/test_hardening.py` | Passed, 43 hardening checks. |
| `python tests/test_question_review.py` | Passed. |
| `python tests/test_question_consistency.py` | Passed. |
| `python tests/test_public_limit.py` | Passed. |
| `python tests/test_payment_restoration.py` | Passed. |
| `python tests/test_service.py` | Passed, mocked model responses (no live API). |
| `node tests/test_pilot_page_account.js` | Passed, including two new held journal-response/account-switch regressions. |
| `node tests/test_checkout_summary.js` | Passed. |
| `node tests/test_page_journeys.js` | Passed. |
| `node tests/test_owned_tools_hold.js` | Passed. |
| `node tests/test_pilot_signin.js` | Passed. |
| `node tests/test_pilot_sql.js` | Passed. |
| `node tests/test_public_limit_sql.js` | Passed. |
| `node tests/test_payment_restoration_sql.js` | Passed. |
| `node --check pilot.js` and `git diff --check` | Passed. |

The pre-existing test fixtures needed a response for the new optional journal-list request; two account-page fixtures now provide that response. The established `render(result)` signature remains intact for existing helper tests.

Earlier attempted pytest collection of standalone script-style suites hit their intentional `sys.exit`; those suites were then run individually with their documented commands, successfully. This is not counted as a product defect or a passing pytest collection.

Not verified: hosted Supabase RLS sessions, concurrent clients, Vercel preview, browser visual acceptance, real payments/model calls or production rollout. Vincen's separate native Postgres claim is source-reported, not substituted for the skipped native test here.

GitHub CI follow-up: the first pilot regression job passed, but the real Postgres payment job exposed a test-reset dependency: truncating saved checks omitted the new journal FK tables. The race harness now names the journal tables in its reset when present, preserving compatibility with pre-journal APP_DIRs. A local SQL regression executes that reset. The native payment CI rerun is tracked on PR #24; no payment invariants or negative controls were removed.

Manus integration follow-up: migration 006 and the two journal note routes add six Python contract cases plus SQL/UI checks for explicit task scope, note retirement, ownership, escaped rendering, ignored cues and unchanged paid/outcome/inventory state. The full existing regression set was rerun after this change. See MANUS_NOTE_INTEGRATION.md and PR #24 for scope and current CI. Browser visual acceptance remains pending.

Claude thread adaptation: `node tests/test_journal_thread.js` passes against the actual pilot rendering helper, checking silence versus explicit no action, intention versus purchase, ordered actions, unanswered task result, visible corrections, recorded-time labels and HTML escaping. It is included in pilot CI. No new schema or paid-analysis path is introduced.
