# Fork planning and summary policy

These rules override the upstream rules in [design.md](design.md).

## Summary pressure and thresholds

The fork plans folding with the upstream 40K working target.
It folds the largest outputs in each protection class until context reaches that target.
Summary compaction uses one pressure threshold: `min(0.8 * room, 400,000)` tokens after folds.
`PI_ZIP_SUMMARY_AT` overrides it when set.

- The background worker writes a summary only when context after folds reaches the threshold.
  The active run applies it at the next boundary once it is ready.
- A 1M window reaches the threshold at 400K, a 500K window at ~380.3K.
  Models with 200K or 272K windows reach it at ~140.3K and ~197.9K.
- Below the threshold no summary call is made.
  A summary written there would not be applied, and a later one for a deeper cut reads the whole prefix again.
  On a quota-billed or expensive session model those calls only spend quota.

## Model switches and rescue compaction

Pi checks its compaction threshold before each request, ahead of extension hooks.
When pi-zip's calibrated estimate exceeds the new window but Pi's estimate does not, the typed prompt's input hook asks Pi to compact before the run starts.
When you switch to a smaller window, pi-zip resolves the pressure with minimal information loss:

1. **Folds only:** If folds alone fit within 90% of the new window, pi-zip cancels compaction.
   The next request carries the folded view.
2. **Ready summary:** If a summary written at the threshold is ready and, with the kept turns, fits the window, pi-zip compacts only that prefix.
   A fallback from a failed narrative is ready only for the model whose call failed, so after a switch it is skipped.
   A fallback whose call was for `PI_ZIP_SUMMARY_MODEL` is ready for every model: another session model would make the same call.
3. **Running summary:** If a summary call is currently running, pi-zip waits for it to finish.
4. **Immediate summary:** Otherwise, pi-zip summarizes the required cut immediately.
   The previous model reads the narrative when it has a larger window.
   If that call fails and the prefix fits, the new model reads the narrative, unless the call was for `PI_ZIP_SUMMARY_MODEL`.
5. **Rescue fold:** If the two protected turns exceed the window, the cut can extend to the current user message.
   Kept outputs fold largest-first.
   All folded originals remain recallable.
6. **Hard limit abort:** If the minimal summary and current request cannot fit the window, pi-zip aborts the run without deleting history.

A switch after Pi's check triggers the same abort sequence in the context hook.
A cold cache alone does not trigger compaction when room remains.

### Model S — cold-switch compaction with room left

Before the first request on a different model, compare sending the folded view (`B`) with sending the same view compacted (`A`). Room rescue above still takes precedence; every quality guard (protected recent turns, `coldTarget`, `prefix >= 2 × summary`) stays intact.

- **First-request pricing (`N = 1`):** With Pi registry rates per million tokens (including prompt tiers and the 1h write tier), and a potentially reusable target prefix `H` inside TTL, `gainUsd = (w_hold × B − w_compact × A − max(0, w_hold − r_hold) × H) / 1e6 − extraWriterUsd`. No credit for future reads or an assumed second write. A running compatible producer (same head, cut no deeper than the plan's, `prefix >= 2 × summary`) is reused at zero extra writer cost, including one started while the wait resolved its writer. A new call is priced on its writer's uncached input and output allowance; a writer other than the target is sized at `C0 = 1.5` (overstating its cost can only hold).
- **Economic target scale (`economicScale`):** Keeps direct target usage calibration (`usage`) and same-tokenizer transfers (`same-tokenizer`). On a first switch across model families, it transfers the prior model's calibrated density by approximate family ratios (`anthropic 1.45, google 1.10, openai 0.90, deepseek 0.95`, else `1.0`) instead of the room-safety `C0 = 1.5`. These ratios are rough (about 15% mean error across logged cross-family switches). Holds when the branch has no usage evidence (`family-default`). Room safety still uses `calibrate()`.
- **Threshold:** "Above" is exactly the `summaryGate` that `turn_end` uses, so the two never disagree.
  - At or above `summaryThreshold`: `minGain = $0`. Any READY summary with a positive first-request gain applies before request 1, a stale or partial fallback included. If the switch held and `turn_end` applied the same summary after `k ≥ 1` held requests, holding would cost more for every `k` (T12_ii below). The weak case is a stale summary that `turn_end` would not apply soon: the switch then gives up verbatim history early. It is kept on purpose and logged, not acted on. `switch_eval` and `switch_quality` record `turnEndWithin`, the first held request (up to 20) after which `turn_end`'s guard would accept the cut (null if none). It is computed with growth and rent `(k − 1)·D`, and it is optimistic, because an applied fold resets the rent. `doubleWriteUsd` records the second write that holding would pay, `(wC − rC)·(A − O)`.
  - Below `summaryThreshold` (default): no early compaction beyond a READY `current` digest with positive gain, as before.
  - Below `summaryThreshold` with `PI_ZIP_SWITCH_BELOW_THRESHOLD=1` (opt-in, experimental): the planner may propose a cut, the switch compacts when net first-request savings exceed the recovery cost `Q` with a `current` digest, and idle `model_select` may pre-warm the summary. A pre-warmed summary's writer cost is lost if no prompt follows (logged as `switch_prewarm`, not priced).
- **Recovery cost `Q`:** `Q = ΔR × (r·A + w·F + o·U) / 1e6`, priced on the target's registry rates at the compacted size `A`. `ΔR` is the extra number of recovery requests (a `zip_recall` or a reread of a file read before the window, counted as the request that consumes it) in the 20 requests after a compaction, versus a window of similar context size (0.6–1.4×) in the same session with no compaction. On 80 matched 150–400K pairs from 250 archived sessions: mean 0.34, upper 90% bound 0.75; `Q` uses 0.75 (`PI_ZIP_SWITCH_RECOVERY_REQUESTS` overrides it). `F = 9,000` and `U = 800` are the mean fresh input and output tokens of 5,481 requests that followed a read or a recall. `Q` covers recovery the model performs; it does not cover silent forgetting (a lost decision the model never looks up), which the archived sessions cannot observe.
- **Quality telemetry (`switch_quality`):** every final switch decision, compact or hold, is followed for the next 20 requests on the same model: recalls, rereads, recovery requests and their reported cost, total cost, user-correction messages, and whether a compaction happened at or after the decision. Holds are the control arm for re-estimating `ΔR`. Each record carries a replay anchor (`sessionFile`, `headEntryId`, `cutKey`, `model`, `from`) for offline full-versus-compacted comparisons that measure silent forgetting.
- **Machine-checked properties (T11, T12, Lean 4 + Mathlib):** [Statements/R2](../proofs/PiZip/Statements/R2.lean) and [Statements/R3](../proofs/PiZip/Statements/R3.lean) state them over [ModelS](../proofs/PiZip/ModelS.lean) and [ModelSK](../proofs/PiZip/ModelSK.lean). ModelS is a one-switch model priced on registry rates (`B`, `A`, `H`, write and read prices at each tier, `E` = extra writer cost). ModelSK adds `turn_end` applying the cut after `k` held requests, with the fixed prefix `O` cached, and `guardOk`, a transcription of `guardTerms` at `P = 1` below the room. [Proofs/T11](../proofs/PiZip/Proofs/T11.lean) and [Proofs/T12](../proofs/PiZip/Proofs/T12.lean) settle them; [Sanity2](../proofs/PiZip/Sanity2.lean) and [Sanity3](../proofs/PiZip/Sanity3.lean) give a witness for each. The recorded gate is [verification/fork-gate.txt](../proofs/verification/fork-gate.txt).
  - (i) `gainUsd` is exactly the first-request cost of holding minus that of compacting now, with the reusable prefix `H` billed at the cheaper of read and write.
  - (ii) Below the threshold, if the true extra recovery cost `R` is at most `Q` and a later request reads the compacted view no dearer than the held one, every compaction the rule allows is strictly cheaper over any horizon of `N ≥ 1` requests with no later compaction. When the rule holds with the opt-in on and a current digest, the first-request regret is at most `Q − R`.
  - (iii) At or above the threshold, with `turn_end` applying the same summary after request 1, compacting now saves exactly `gain + Elater + (wC − rC)·A` over two requests. This statement is frozen and true for its model, but the model is wrong in two ways that T12 corrects. It assumes `turn_end` fires after request 1, which T12_iv refutes. It also charges the later rewrite for all of `A`, although `O` stays cached; T12_i uses `A − O`.
  - (iv) A zero write price on the held view never compacts.
  - (v) A larger `Q` only removes below-threshold compactions, anything the below-threshold rule compacts the above-threshold rule compacts too, and `Q` is nondecreasing in `ΔR`.
  - T12 (i): if `turn_end` applies the same cut after `k` held requests, compacting now saves exactly `gain + (k − 1)·(rH·B − rC·A) + (wC − rC)·(A − O) + Elater` over `k + 1` requests.
  - T12 (ii): so the above-threshold rule (positive gain, any digest) is strictly cheaper than holding whenever `turn_end` applies the cut after any `k ≥ 1`. This holds given `0 ≤ O ≤ A`, `rC ≤ wC`, and a later request reading the compacted view no more expensively than the held one. Nothing is claimed when `turn_end` never applies it.
  - T12 (iii): `turn_end` accepts the cut after held request `k` iff `(w − r)·A_k ≤ r·k·D`, or `2·max(g, 1)·(w − r)·A_k ≤ r·D²` and `(w − r)·A_k ≤ 10·r·k·D`, where `A_k = A + k·g`. The TypeScript `turnEndWithin` is tested against this closed form on 1,600 random cases.
  - T12 (iv), refuted: "above the threshold, `turn_end` accepts the switch's cut right after request 1". This was the earlier justification for applying stale summaries early. Counterexample: 660,513 → 412,728 at explicit 5-minute class prices and `g = 2,500`, which `turn_end` accepts only after request 2. With faster growth it can take longer or not happen at all; in the integration fixture, at about 6.7K per request, it does not happen within 20.
  - Not proved: that `Q` bounds the real recovery cost. `R ≤ Q` is a hypothesis; the archived sessions support it only for recovery the model performs, not for silent forgetting. The model also does not cover the economic scale's tokenizer error, the cache staying alive through the held requests in T11 (iii) and T12 (ii), rent resets from fold edits (which make the real `k` longer than `turnEndWithin`), or the runtime code matching the model (that is what the TypeScript tests check). Statement fidelity was reviewed only by the author, not independently.
- **Bounded wait:** Typed `input` waits up to `min(PI_ZIP_SWITCH_WAIT_MS [180s], gainUsd × PI_ZIP_SWITCH_MS_PER_USD)`. Expiry releases the prompt without cancelling the producer. The native plan is rechecked with the actual summary and pending prompt before applying. Logs `switch_eval`, `switch_prewarm` and `summary`.

## Lookup cue

Users can name an earlier output by its exact handle, full file path, or URL.
When this occurs, the first outgoing request carries a short note.
The note names up to three matching outputs.
It tells the model to call `zip_recall` instead of repeating the tool call.

- Matching is exact and requires no model calls.
- The check searches the session branch, including outputs removed by compaction.
- It runs without context pressure requirements and without the judge.
- Paths match only through their newest tool call.
- That call must not be an `edit` or `write`.
- The call must have returned at least 1,000 characters without errors.
- Edits or writes after a read disable cues for that path.
- Basenames, parent directories, and full outputs in view receive no note.
- The note does not persist in session history.
- Set `PI_ZIP_LOOKUP=0` to disable lookup cues.

## Background judge (`PI_ZIP_JUDGE=1`)

Enable the background judge by setting `PI_ZIP_JUDGE=1`.
The judge runs a background chat call to score candidate tool outputs.
It reports three factual values per candidate: `<handle> <active> <finished> <lookup>`.
Each value must be `Y`, `N`, or `U`.
The call includes no citations.

Code determines output priority from these facts:
- `lookup=Y` with an exact handle or path in recent work assigns `need` (if folded) or `hot` (if live).
- `active=Y` assigns `hot`, even if `finished=Y` or lookup validation fails.
- `N Y N` assigns `cold`.
- All other combinations, missing lines, and duplicates assign `warm`.
- Switching files, silence, or same-path calls do not prove `finished=Y`.

### Early cold eligibility

A valid `cold` label lowers protected-turn eligibility for non-error outputs to 10 assistant requests (from 60).
This policy is always active in the fork when you set `PI_ZIP_JUDGE=1`.
The ordinary in-turn age gate must also remain active.
All other safety rules stay intact:
- Recalls and recall outputs stay protected.
- The automatic-cache prefix remains unchanged.
- Re-read-only mode stays enforced.
- Minimum useful token savings still apply.

The planner ranks candidate folds: cold, warm, hot, then need.
The new plan must save at least as many tokens as the default plan.
Placeholders remain byte-identical.
Model thinking after a tool output never triggers early folding on its own.

### Judge runtime limits

- The judge uses models from Pi's registry with at most one concurrent call.
- The call has a 30-second timeout.
- Planning never waits for judge results.
- The call sends an explicit thinking level only when the model supports it.
- Copilot models on Responses API, or models with `off: null`, run at their lowest level above `off`.
- Changing the session discards verdicts.
- Ending a run, switching models, shutting down, or running `/zip off` cancels active calls.
- Failed calls keep existing valid verdicts until their 20-request expiration.
- A new user prompt invalidates the entire scope.
- Two consecutive provider or parse failures disable the judge for the rest of the run.

### Exact supersession

Code marks outputs `cold` through deterministic rules without model calls:
- A tool ran again with identical arguments.
- A later successful `edit` or `write` modified the target file.

Failed tool calls and reads of different file offsets do not supersede earlier outputs.
Deterministic supersession runs at every boundary and overrides model replies.

### Judge scheduling and gates

The judge scores candidates at `min(ordinary age, max(early age, judge age))`.
Calls require:
- Context pressure of at least 80%.
- At least five stale live candidates, or one stale cited folded output.
- A cooldown of eight requests, unless selected candidate growth reaches 10,000 characters.

The transport uses the `facts-v1` line protocol.
The system does not send provider-enforced schemas to chat endpoints.

## Narrative continuity and summary formats

The summary pipeline updates narrative state across compactions.
A narrative call receives at most 500 characters of previous active state.
It must keep open work unless the slice shows completion.
The call outputs open tasks as `- [ ]` lines.
If the call omits the active section, the system keeps the previous state.

### Format v2 (`PI_ZIP_SUMMARY_V2=1`)

Format v2 appends conversation slices into durable epochs.
Each epoch stores user requests (`R<n>`), findings, assistant commitments, and tool evidence.
- The model merges prose sections.
- Code joins requests, evidence records, and omission counts.
- Late tool results bind to their originating call via execution identifiers.
- Pi skill expansions show as `/skill:name` plus trailing user text.
  The narrative call reads the expanded skill body.
- Code saves assistant commitments in `COMMITMENTS` lines with exact quotes.
- Code keeps up to eight tool outputs as `EVIDENCE` quotes.
- Soft budgeting drops evidence in order: file write confirmations, ordinary observations, then old errors.
- Hard room limits drop unselected evidence, selected evidence, commitments, intent quotes, old prose, then active state.
- If requests exceed room, emergency water-filling (E1) shortens long requests to head and tail excerpts.
- If minimal excerpts still exceed room, the summary fails with `request-budget-overflow`.

### Format v3 (default)

Format v3 replaces growing epoch history with a bounded five-section digest:
1. Architecture
2. Settled decisions
3. Discarded approaches
4. Test health
5. Open work

Items use stable numbers (`- [i12]`).
The narrative call emits delta operations only: `ADD`, `EDIT`, `MOVE`, and `DROP iN: reason`.
Code retains any item not named in the model response.
Intent quotes link directly to digest items (`about i37`).
Evidence includes only items selected by the model or named in the digest.
The first user request (R1) and the newest substantive requests remain verbatim.
R1 is never folded, digested or excerpted; an older summary that digested it gets it back from the raw branch.
Other older requests become digested ranges once verified in the raw branch.
Short go-ahead requests fold into compact ranges based on model judgment.
Summaries exceeding target room emit a minimal summary and log `overRoom`.
Format v3 never fails with `request-budget-overflow`.

## Shell commands and production costs

Code marks direct `diff` and `git diff` commands that exit with code 1 as `differences (exit 1)` instead of errors.
Compound commands with nonzero exits remain classified as errors.

The production cost gate reserves funds for:
- Tier merges.
- The narrative call.
- Active-state input.

Reasoning models receive `PI_ZIP_SUM_MERGE_REASONING_TOKENS` (default 4,096) extra tokens per merge call.
The system logs predicted and actual costs in `summary_merge_cost` records.
