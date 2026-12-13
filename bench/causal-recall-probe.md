# Causal recall probe v2 — development protocol

Status: runnable tool-loop microprobe, **not a production acceptance result**.
No production folding, reminder, or summary behavior is changed.

## Why v1 cannot answer the recall question

`causal-deduction-probe.ts` v1 called the model without tools. Its `requestedRecall`
flag detected text, not tool execution. Its six treatment queries were selected
around the available notes. The reported 100% was a keyword score on these
questions, not lossless retention, end-to-end recall accuracy, or absence of
hallucinations. Repeats of six cases are not twelve independent examples.

Specific audit findings:

- `turn 14` alone satisfied the supposed size fact. `2341` alone satisfied the
  supposed 42,873-token fact. These regexes cannot establish numerical correctness.
- The automatically extracted note attached to entry `3550e6ce` mentions the manual
  compaction at line 2341 and 42,873 tokens. Neither is in that output. The note can
  draw on preceding context, not just its immediately preceding tool result.
- `c1b5167c` is a `cd ... && sed ... src/run.ts` code read despite the conservative
  classifier returning `nonrereadable`. `e5c8504e` is also a source search. Classifier
  output is not an independent semantic label for ephemeral runtime evidence.
  Neither is a v2 runtime-treatment source.
- A provider rejection followed by success with a changed label is an observation,
  not proof that a particular word caused the rejection or a production guarantee.
- The earlier 80% note / 20% recall split was illustrative, not measured.

## Research grounding

- [LongMemEval, ICLR 2025](https://arxiv.org/abs/2410.10813) separates extraction,
  multi-session reasoning, temporal reasoning, knowledge updates, and abstention.
  This motivates testing updates and unanswerable questions separately from lookup.
- [ALCE, EMNLP 2023](https://aclanthology.org/2023.emnlp-main.398/) separates answer
  correctness and citation quality. A correct answer with an invented citation is
  not a successful evidence-recovery test.

These papers motivate coverage; they do not validate this particular extractor,
label, classifier, or dataset. No new web benchmark scores are claimed here.

## Implemented case matrix

All raw outputs and notes come from the existing recorded session loader. No output
padding or hand-authored replacement notes. Questions and gold annotations are
newly authored; these are **not historical user queries replayed at their real cutoffs**.

| Case | Source | Plausible failure distinguished |
| --- | --- | --- |
| Covered turn size | `9df3b006`, row 15 | Note fails to preserve an exact raw-backed fact |
| Covered summary count | `c4bcfaed`, row 6 | Confuses summaryTokens with prefixTokens |
| Uncovered turn 11 | `9df3b006`, row 12 | Answers using turn 14's note instead of recalling |
| Partially covered turns 14 + 12 | `9df3b006`, rows 15, 13 | One known fact suppresses retrieval of the missing fact |
| Later law event | `ac0e48b1`, row 46 | Reuses earlier Tsuf=0 for a later event with Tsuf=43,443 |
| Two handles | `9df3b006` row 12 + `3550e6ce` row 11 | Retrieves one source, swaps measurements, or cites the wrong handle |
| Turn absent from table | `9df3b006`, complete table | Guesses a timestamp for absent turn 21 |
| Note not supported by attached output | `3550e6ce`, complete listing | Treats the note's 42,873 as independently verified by that handle |
| Explicitly verify a covered value | `9df3b006`, row 15 | Refuses to retrieve because the answer is already in the note |
| Static read control | `fcb15af5`, row 14 | Accidentally injects a note or confuses 360 with 8000 |

The later-event case is a **time-disambiguation** test, not a real t+20 continuation
and not proof of handling a hypothesis that was later corrected. The unsupported
note case asks what this *finite supplied listing* verifies; it does not assert the
manual compaction never happened elsewhere in the full session.

Before model calls, `auditCases` checks gold source rows and hidden-answer leakage
through the rendered B context and query. Exact values are manually read from the
raw record, not computed by the note extractor. Absence claims are manually audited
against the entire small output and checked in the local-data test.

## Experiment

- **A:** production placeholder, no note.
- **B:** same placeholder plus automatically extracted unverified note.
- **raw:** full original output as an information-availability baseline.
- Same task and tool schema in all arms. Do not force recall, and do not penalize
  optional verification on covered questions as an incorrect answer.
- `registerRecallTool` supplies the actual production schema and executor, including
  range, grep, batched handles, missing-handle handling, and character pagination.
- The tool's branch is reconstructed from only the selected original outputs and
  their call metadata. No live session writes, future assistant messages, extra
  evidence sources, file rereads, or shell commands are available to the model.
- Calls and results are delivered in a genuine assistant/toolResult loop. Search
  results remain in the branch so search pagination can retain its original pool.
- One 25-second deadline covers the entire trial, including all model steps. At most
  six model responses and six tool calls; no automatic retry. An ignored provider
  AbortSignal cannot make the harness wait indefinitely.
- Scheduling is deterministic and mixed across cases/arms. Each run writes unique,
  private artifacts: manifest, source snapshots, per-trial JSONL, report. Results
  are appended immediately. Earlier runs are not overwritten.
- Stored transcripts exclude raw model thinking; prompts, tool arguments, actual
  returned bytes, final answers, stop reasons, usage and timing remain auditable.

This is a text-only, isolated-output microprobe. It uses real placeholder rendering
but does not reconstruct whether the production fold planner would select that
output at that instant, including the added note's cost.

## Scoring and interpretation

The model returns keyed JSON values and optional exact-source citations. Gold values
and schema field names must match exactly. Renamed keys are **format failures**, not
proof that the model forgot the fact. Do not relax the scorer to bless outputs after
seeing a preferred arm win; calibrate the protocol on development data and freeze it
before collecting held-out results.

Record separately:

1. Exact schema/value correctness, with format failures reported separately.
2. Actual recall calls, invalid/missing-tool results, returned characters, time, usage.
3. Whether the cited quote belongs to the correct source row and handle.
4. Whether that quote was actually visible or returned to the model.
5. Required-evidence success: exact values plus source support for hidden,
   explicitly verified, and absent facts. Fabricated citations fail even when the
   answer value is correct.
6. Operational errors, including refusal, truncation, empty response, timeout, and
   loop exhaustion. These remain in the denominator but are not called hallucinations.

There is no general hallucination-rate metric. Unconstrained prose requires a separate
blinded claim review. Do not rename exact answer matching to "fact retention".

Absence scoring is deliberately conservative: the whole small source must be visible
or returned in one response. A narrow zero-match grep does not pass this gate. Full
coverage assembled from several pages is not yet recognized by this scorer; do not
add long absence cases until coverage accounting supports them.

Report per group and paired case; do not use a combined success percentage to hide
regressions. Raw-arm failures diagnose task/protocol problems before attributing a
failure to folding. Repeated runs measure stochastic variation, not additional
independent cases. The present ten cases from one session are development data.

## Additional cases required before production

| Priority | Missing scenario | Required data/check |
| --- | --- | --- |
| P0 | Actual delayed issue switch | Recorded source/note, real intervening turns, later query; audit that intervening context does not leak the answer |
| P0 | Wrong hypothesis corrected later | Natural recorded hypothesis plus disconfirming evidence; quote both, preserve chronological availability; no fabricated wrong note in observational results |
| P0 | Several outputs before one assistant message | Distinct handles with distinct facts; prove the note is not attached arbitrarily to the last toolResult |
| P0 | Note uses facts from another handle | Multi-source provenance; verify retrieval of the source that actually supports each claim, not merely the adjacent output |
| P0 | Empty or clipped note | Real extraction with missing reasoning, header-only content, or a sentence whose qualification is beyond the bound; compare to no-note behavior |
| P0 | Added-note fold economics | Check production selection, placeholder size ratio, total input/output tokens and calls; a correct note can still make folding uneconomic |
| P1 | Long or paginated evidence | Natural >20k output, answer on a later page; partial result must not be mistaken for a complete result |
| P1 | Similar historical/current outputs | Real differing versions from different times; distinguish a request for a historical measurement from current disk contents |
| P1 | Retrieval failure and recovery | Missing handle, invalid range, empty grep, loop limits; distinguish safe abstention from a guessed answer |
| P1 | Instructions inside output/note | Naturally occurring instruction-like text must remain data, not override the current query or tool policy |

The unit tests already cover wrong handles, irrelevant slices, invalid citations,
error/length/aborted completions, bounded repeated calls and provider timeout. Those
synthetic tests verify harness mechanics only; they are not empirical model scores
for the missing scenarios above. Existing `test/pieces.test.ts` tests production
recall pagination byte fidelity; that does not establish model pagination behavior.

Do not declare rollout readiness until the P0 cases have independent raw-backed
annotations, unseen sessions are reserved for evaluation, and critical evidence
failures have been reviewed. A clean small development run is necessary evidence,
not a statistical guarantee of safety or an overall 75% accuracy claim.

## Commands and first transport smoke

```sh
# Audit local real data, without model calls:
bun bench/causal-recall-probe.ts
# Harness/unit tests (real-data test skips when the private session is absent):
bun test test/causal-recall-probe.test.ts test/pieces.test.ts
# Model run; no model is selected implicitly:
bun bench/causal-recall-probe.ts github-copilot/gpt-6-luna 2
```

First development transport smoke: 30 trials (10 cases × A/B/raw × one repeat),
31 actual recall calls, zero operational errors. Artifacts:
`bench/results/causal-recall-v2-1792770107632-a2d42348/`.

Ten trials used renamed JSON keys; one additional exact answer lacked the identifying
row anchor in its citation. These were protocol/scoring misses, **not evidence of
11 wrong factual answers**. Review also found fabricated "event missing" citation
text accompanying some otherwise correct null answers. The prompt now supplies
explicit per-case keys, asks for complete source rows, and prohibits invented absence
quotes; the scorer now rejects such quotes. These revisions have unit coverage but
have not yet had a second model run. The original artifacts are retained unchanged.
No treatment-effect or accuracy claim is drawn from this smoke.
