# Same screenshot, different question: diagnosis and remaining gaps

During the Stripe sandbox check, one synthetic checkout screenshot got REJECT for a price and renewal question and BUY
for a renewal-only question. PR #21 added a prompt rule, a guard against approval without a checkout total, and 40
controlled question/approval combinations. This note covers what that left open, what this change adds, and the
real-model rerun that still has to diagnose the original flip.

## What the code shows

1. **The question never reaches the extraction or the review.** Step 1 reads the screenshot with a fixed instruction
   and step 3 re-reads flagged fields. Neither sees the founder's question. So price, renewal, trial, cancellation and
   test-context facts cannot differ *because of* the question. If they differed between the two sandbox reads, that
   was model variance in the extraction.
2. **Only the verdict step sees the question,** with identical facts, math checks and citable fields for every
   question. Its input differs only in the first line, `Founder's question: ...`.
3. **After #21 the prompt still contradicted itself.** #21's rule says the question sets the goal, not the evidence
   standard, but BUY was still defined as "the facts are complete enough and the purchase fits the question".
4. **One approval gap remained.** BUY or TRIAL could still be shown while the extraction itself flagged
   `renewal_price_not_shown` or `totals_do_not_add_up`, whenever no math check happened to fail. For example, a
   renewal line reading "Renews automatically at the then-current rate" on an item whose term isn't monthly or yearly.

## What this change adds

- **Prompt** (version `8ec6becc` → `45487edc`): BUY now means the whole purchase is sound for the founder's goal. A
  new rule states a test, sandbox or sample checkout in a reason whatever the question.
- **Flag guard in code:** no BUY or TRIAL while the extraction flags a missing renewal price (and no renewal amount is
  in the facts) or totals that don't add up. Like the other guards, it holds the answer back as WAIT and keeps the
  model's answer in the `model_*` fields. REJECT and WAIT are never changed.
- **Pilot retake guidance** for that hold: a flagged renewal price asks for the renewal amount even when renewal text
  exists, and flagged totals ask for the full breakdown, instead of the generic fallback.
- **`eval/question_rerun.py`** runs one screenshot with two or more questions, several times each, or compares saved
  results, and says which of three causes is behind a flip.

## What the mock tests establish

`tests/test_question_review.py` (in CI, model doubles only), alongside #21's `tests/test_question_consistency.py`:

- Extraction and review calls are byte-for-byte identical for both questions, and neither question appears in them.
- Facts, math checks and the verdict step's facts and schema are identical; the verdict input differs only in the
  question line. The same question twice sends identical calls. Sample mode gives the same facts and decision.
- The flag guard holds a BUY for either question, releases once a renewal amount is in the facts, and never changes
  REJECT or WAIT.
- The prompt defines BUY by the whole purchase and asks for test context.
- The rerun report calls differing facts model variance, a same-question flip verdict variance, and an approval that
  left out a risk field or the test context another read relied on a likely overlooked risk. A difference where the
  approval covered everything is left to judge by hand.

Against the code merged in #22, 6 of these checks fail: the three flag-guard cases and the three prompt checks.
`tests/test_checkout_summary.js` adds the retake-guidance cases and checks that the page and server name the flag
check identically.

## What still needs the real model

The glasses reruns after #21 tested three photos with one question. They did not test the original question flip.
The mocks can't show whether the real verdict model follows the prompt, or whether a question-driven difference on
identical, complete facts is meaningful. On complete facts that pass every check, the code deliberately lets a REJECT
for one question and a BUY for another both stand.

### Rerun

1. **Baseline from the sandbox check (prompt `0a3a360f`).** Save the two pilot checks as JSON, each as
   `{"question": ..., "result": ...}` from `pilot_checks`, then:
   ```
   python3 eval/question_rerun.py --compare first.json second.json
   ```
   This alone says whether the facts matched in that run, and if so whether the BUY left out something the REJECT
   relied on.
2. **Current prompt.** With this branch deployed, run the same synthetic screenshot and the same two questions, three
   times each (6 service calls, alternating questions, no pilot credits used):
   ```
   export AISCART_TOKEN=...
   python3 eval/question_rerun.py --url https://<deployment> --image synthetic.png \
     --question "<price and renewal question>" --question "<renewal-only question>" --runs 3
   ```

### Reading the result

| Report says | Meaning | Next step |
| --- | --- | --- |
| The facts differ between reads | Extraction variance; the question is not the cause | Look at the fields listed; extraction stability, not the verdict prompt |
| The same question gave different decisions | The verdict model itself varies on identical facts | Compare runs of one question before judging the question effect |
| Likely overlooked risk | Identical facts; the approval dropped a risk field or the test context another read used | The prompt did not hold; consider a code guard for that field |
| Difference to judge by hand | Identical facts; the approval covered every risk the other read used | Read the reasons; it may be a meaningful difference |
| Same decision for every question | Consistent | Done |

Every report also counts failed checks shown as approvals, which must be 0.
