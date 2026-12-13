# Current-task summary pilot — 2026-10-23

## Decision

**Do not enable this summary variant in production on this evidence.** Accuracy improved slightly against provisional annotations, but false-cold decisions increased and protection of annotated hot outputs worsened. This does not establish that every task-summary design is harmful.

Production judge code was not changed.

## Frozen design

- Source session: `01a15a70-ec1f-7287-84fa-ce9eee4cd63a` (this development conversation).
- Ten purposively selected, causal snapshots; native Pi projection of each prefix. Current-code eligible sub-batches, **not exact historical judge submissions**.
- 98 snapshot/handle observations. Agent-authored, source-cited annotations fixed before model calls: 46 cold, 31 hot, 21 unresolved/excluded. Repeated handles across snapshots are correlated.
- A: unchanged judge prompt. B: exactly A plus an LLM-generated current-task brief. Original latest request, catalogue, system rubric and parser evidence unchanged.
- Summary input: available projected text and tool arguments, not recovered folded originals. Ten summaries, generated once each, with no regeneration. Actual visible output was approximately 501–633 provider tokens (provider output minus reported reasoning), 2,438–2,954 characters.
- Model for summaries and judging: `github-copilot/gpt-6-luna`, reasoning `low`.
- Three repeats per arm/snapshot: 60 judge calls. Seeded pair order and A/B order. All 70 calls succeeded; no timeouts.
- 231 labelled decisions per arm = 77 labelled snapshot/handle observations × 3 repeats. These are **not 231 independent examples**.

## Overall results

| Metric | A: baseline | B: current-task brief |
|---|---:|---:|
| Accuracy against provisional labels | 124/231 = 53.68% | 129/231 = 55.84% |
| Correctly cold among annotated cold | 64/138 = 46.38% | 84/138 = 60.87% |
| Correctly hot among annotated hot | 60/93 = 64.52% | 45/93 = 48.39% |
| False-cold among annotated hot | 14/93 = 15.05% | 23/93 = 24.73% |
| Incorrect among predicted cold (`replayJudge.falseColdRate`) | 14/78 = 17.95% | 23/107 = 21.50% |
| Non-warm coverage on labelled decisions | 62.34% | 71.00% |
| Repeat agreement on all submitted handles | 71.43% | 68.71% |
| Judge latency p50 / p95 | 8.02 / 11.66 s | 6.80 / 9.99 s |
| Failed judge calls | 0/30 | 0/30 |

Paired decisions: B corrected **48** A errors and introduced **43** errors, for a net gain of five decisions (+2.16 percentage points). It introduced **17** false-cold decisions and removed **8**, net +9 false-cold. Higher decisiveness was not a safety improvement.

Equal-weight mean accuracy across snapshots was 54.63% → 56.17%. Neither this nor pooled accuracy is a significance claim.

## Per-snapshot results

| Snapshot | Cutoff entry | Gold-labelled handles | A accuracy | B accuracy | False-cold A → B |
|---|---|---:|---:|---:|---:|
| Continue compaction investigation | `cd7dab93` | 9 | 0.0% | 100.0% | 0 → 0 |
| Question recovery feasibility | `a3db3d8a` | 4 | 83.3% | 66.7% | 2 → 1 |
| Authorize recovery implementation | `243b5417` | 6 | 77.8% | 77.8% | 3 → 2 |
| Add regression checks | `48f23430` | 7 | 66.7% | 66.7% | 0 → 0 |
| Switch to provider investigation | `59378dfe` | 10 | 86.7% | 20.0% | 0 → 0 |
| Report fix still fails | `9bd7d33e` | 7 | 66.7% | 47.6% | 4 → 4 |
| Clarify pi-web runtime | `caa82c20` | 7 | 9.5% | 38.1% | 2 → 9 |
| Investigate wrapper routing | `fa814836` | 8 | 4.2% | 4.2% | 2 → 1 |
| Explain telemetry in Vietnamese | `44d6d56f` | 10 | 70.0% | 100.0% | 0 → 0 |
| Clarify accuracy rather than cost | `1134a2c2` | 9 | 81.5% | 40.7% | 1 → 6 |

B improved three snapshots, worsened four, and tied three. Both arms perform poorly at wrapper-routing, so the summary alone does not address that failure.

## Concrete observations

1. **Useful closure information.** In `s01`, the brief explicitly says the fold-efficiency and unknown-judge questions were already answered, while the current task is compaction interruption. All nine labelled outputs changed from warm to cold in all three repeats. In `s09`, all three old pi-free commit-review outputs similarly changed from warm to cold. These are real examples supporting the user's hypothesis that a task brief can make old context interpretable.

2. **Extra historical context can prevent retirement.** In `s05`, the brief reintroduces uncommitted recovery changes and a caveat about full-suite verification. Against the frozen annotations, most completed recovery-source/test outputs changed from cold to warm, with one cold→hot change. Accuracy fell from 86.7% to 20%. The prompts establish association, not proof of the model's internal reasoning.

3. **Current evidence can be downgraded.** In `s10`, the current question is judge classification accuracy. Handle `05szdnj3jz` contains judge selection/execution code: A labelled it hot in all three runs; B labelled it cold twice and warm once. Prompt assembly (`1fqv32ql0y`), planner integration (`02myi0h7m2`) and fact parsing (`0voxlk4xyu`) each gained a false-cold decision too. These are provisional-label regressions, not merely changes in decisiveness.

4. **The brief can lag behind the supplied evidence.** `s08`'s brief says tracing runtime/provider dispatch remains the immediate blocker and a fix has not yet been chosen. Its own input already includes host `model.api === extension.api` dispatch evidence and the assistant's latest statement, entry `4feec503`: “Implementing it for opencode-free.” No future information was required to reflect that progress. This is a summary-quality issue to investigate separately, not a reason to manually repair the evaluated brief after seeing results.

## Cost and latency

Provider-reported estimated costs (not a subscription invoice):

- A's 30 judge calls: **$0.022760**.
- B's 30 judge calls: **$0.022981**.
- Ten summary calls: **$0.124219**.
- B including those summaries: **$0.147200**.
- Entire experiment: **$0.169960**.

Summaries consumed 963,803 input tokens including cache accounting, plus 7,489 output tokens including reasoning. A judge input total including cache read/write was 251,079 tokens; B was 268,293. The existing scorer's `inputTokens` excludes cache read/write; reporting its value of 90 as total input would be misleading.

Summary latency p50 / p95 was **9.50 / 14.31 seconds**. These are extra calls, not included in B's judge-only latency. The experiment reuses one summary across three judge repeats; it does not establish production amortization or cache performance.

## Limits and next step

- One session; overlapping handles and nearby snapshots; purposive selection. No statistical significance claim or cross-session generalization.
- Labels are agent-authored and source-cited, not independently adjudicated human ground truth. Ambiguous cases were excluded before calls. Do not relabel errors just to improve a score.
- There are no clear annotated warm/need cases. This pilot evaluates cold-versus-hot discrimination and false-cold risk, **not all four classes**.
- A fresh judge under forced pressure is not a historical-state replay. Current selection differs from historical code/configuration; learned planner settings were not restored.
- One generated brief per snapshot isolates judge variation but leaves summary-generation variance unmeasured. Same summarizer/judge model can correlate errors.
- Larger available context is part of B's treatment. This probe cannot isolate summarization quality from access to older evidence.

Before changing production: independently review disputed hot/cold labels, then test a frozen revised brief on held-out sessions. A useful next hypothesis is whether a brief can preserve current dependencies and accurately resolve closures without reintroducing completed work. That is **not** tested by this run.

## Artifacts and verification

Private raw artifacts are kept outside git:

`~/.pi/agent/pi-zip/probes/2026-10-23-task-summary/`

Files: `snapshots.json`, `annotations.json`, `provenance.json`, `run.json`, `summaries.jsonl`, `trials.jsonl`, `report.json`. They retain exact prompts, original outputs for label audit, causal cutoffs, settings, hashes, replies, usage and paired errors. See `judge-summary-probe.md` for commands.

Verification: **786 tests passed, 0 failed**; production build, probe build and whitespace check passed.
