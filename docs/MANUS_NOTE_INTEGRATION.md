# Manus V2 practical note — integration by Lance and Zero

Source: [Manus creative return, Version 2](https://manus.im/app/Ths1BwnEoD1yba6nWODIAV?previewEventId=qWrfY88r9GboTcksIwGXrR&previewSandboxPath=%2Fmnt%2Fdata%2Faiscart%2Faiscart-creative-interpretation-v2.md), “Can I export today?” Read directly on December 12, 2026. Manus's code build remains credit-paused and supplied no patch; this implements her creative behavior in Vincen's existing integration.

## What was adopted

The new verdict appears first and stays fully usable. A user can keep one short practical note from a saved check without declaring an intention, reporting an outcome, forecasting, or closing an earlier decision. For example: “Test the exact export today.”

The note has an optional task name, such as “Client video export.” On a later check, the user can enter that name under “Use a kept task note.” One note from a different saved check can appear below the new verdict. It is initially collapsed, clearly dated, labeled as user-kept, and dismissible. Reading or dismissing it records no outcome. An ordinary reflection note is never automatically carried forward.

The user can revise the kept note or select “Stop carrying this note” in its original journal. These append a new note/retirement event; they do not erase earlier evidence. The latest active note per journal determines eligibility. A note can remain useful after a task is done because it describes a check to repeat, not an unresolved obligation.

## Our adaptation

The pilot defaults to “Should I complete this purchase?” That text cannot safely identify the same job across different purchases. We added a voluntary task name, matched exactly after trimming, collapsing whitespace and lowercasing. No category guessing, semantic matching or model call is involved. An empty task name retrieves nothing. A slightly different task name may miss a useful note; that conservative limitation is intentional for this pilot.

Owning a tool, having credits now, succeeding at a task and verifying purchase terms remain separate facts. A note is not current quota telemetry. No note is fed to the paid model or used to rewrite either verdict. The cue makes a useful past check available to the user; it does not automate the decision.

## Files and contracts

- `migrations/006_practical_return_note.sql` adds two service-role RPCs, using existing append-only note events. Apply after migration 005. No table or inventory shape changes.
- `journal_practical_note`: validates an owned journal and bounded note/task name; an empty note explicitly retires it. Replay is idempotent.
- `journal_context`: validates the current owned check, then returns at most one dated active note from another owned check with the exact task name.
- The Python route resolves cookie identity and uses the existing account-change refusal. Browser responses are guarded against account, result, and task-name changes while requests are pending.

## Validation

The SQL test executes all current migrations in PGlite, exercises kept/retired notes, cross-account refusal, unrelated/no task exclusion, duplicate retries, ordinary-note exclusion and restricted function permissions. It verifies unchanged advice, action/task event counts and inventory. It then runs the payment-race harness reset with the additional functions present.

The Python suite tests note input bounds, account mismatch and use of cookie-derived identity for both routes. UI-handler tests check opt-in, HTML escaping, dismissal without writes/model calls, and late-response account isolation. Existing regressions run separately. See PR checks for hosted CI results.

A disposable local UI fixture was attempted, but the cloud browser could not reach it. That is not counted as visual acceptance. Hosted staging, human visual acceptance and real concurrent Supabase sessions remain pending; no live migration or production merge was performed.

## Small staging acceptance test for Amir

1. Apply 005 and 006 in staging. Save a WAIT check; keep “Test the exact export today” for “Client video export,” leaving intention/action/task blank.
2. Open a different saved check. Give it the same task name and open its result. Verify its verdict is fully readable before opening or dismissing the single dated note.
3. Try a different name and another account: neither should show that note. Retire the note in the original journal and reopen the later result: no cue should appear.
4. Confirm these steps changed neither credits nor inventory, and did not fill any outcome or trigger a paid rerun.

Attribution: Replit supplied the contextual return moment; OpenArt supplied the founder-selected thread grammar; Manus supplied the user-kept, task-specific returning object and non-obligatory continuation. Lance and Zero made the integration decisions and implementation. Vincen's route/schema foundation remains credited.
