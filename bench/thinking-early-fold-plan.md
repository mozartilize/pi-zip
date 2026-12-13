# Reasoning-aware summaries and earlier folds: probe and integration plan

Status: research plan, not a production policy. 2026-10-23.

## Baselines and scope

Fetched `upstream/master`: `43a77e7e20cae5ff6f0182ce1a2842918ba83311`.
Fork HEAD: `e6e562e9fd5ff64f405d555ab469867a7d7dd30b`.
Merge base: `b213d1027a0309a20e9e7697bfa1c3da0bbbf028`.
The fork is 3 commits behind and 11 ahead. Existing uncommitted judge/README work and untracked judge probes are a separate baseline; do not silently include them in HEAD results.

Upstream-only commits:
- `46dd866`: survival learning across possible prefix rewrites (`cache.ts`, `run.ts`, integration/formal regressions).
- `131fa62`: bind survival snapshots to the main assistant lifecycle (`run.ts`, integration/restart/invariant/law tests).
- `43a77e7`: installed-Pi warmer overlap fixtures.

`src/learn.ts`, `src/state.ts`, `src/guard.ts`, `formal/src/model.rs`, and `formal/src/spec.rs` are currently byte-identical to upstream/master. The fork's judge and bounded narrative epochs are not upstream features.

Shared seams:
- Both versions remove thinking in `narrative()` before serialization.
- Both build placeholders with each selected line clipped to 160 characters.
- Both retain the protected-turn age default of 60. The source describes this as an empirically selected quality constant, not a formula derived from growth G0.
- Both guards support an age override, but `core.checkEdits()` does not propagate it.
- Fork judge labels currently only reorder already permitted folds, after the unjudged economic decision. A cold label cannot grant early eligibility.
- The formal PW check independently enforces age 60. Changing production eligibility while hiding the change from the bridge would invalidate conformance claims.

Do not edit signed blocks on the main request, change compaction cut protection, change the economic law, add user tuning knobs, or introduce an observer/reflector subsystem in this work.

## Preliminary deterministic probe: completed

Source: session `01a15d1e-2d42-775e-b096-d5cbfb3955c4`, corresponding ledger, native Pi session projection. Sources were read only. Upstream source was extracted to a temporary directory, not checked out over the dirty fork.

Private scratch artifacts (not a durable harness):
- `/tmp/pi-zip-boundary-probe.ts`
- `/tmp/pi-zip-boundary-probe.log`
- `/tmp/pi-zip-d1e-probe-records.json`
- `/tmp/pi-zip-upstream-probe.sDyqok/src`

The session has one valid JSON record spanning six physical lines. A line-by-line JSON reader rejects those lines; a sequential JSON decoder successfully reads all 3,565 records. The future harness must not silently skip failed lines.

Boundaries:
- First fold: prefix through `b520bd3d`, before the first context edit at 12:15:24Z.
- Second fold: prefix through `8310fa0b`, before the response that carried the runstart folds. The 13:55:40Z notice is persistence time, not the original planning time (13:55:24Z).

Both upstream and fork produce exactly the historical fold-entry ID sets at age 60, checked against ledger IDs rather than one implementation's output. Sizes use the ledger's rounded O/c calibration and current projection; they are estimates, not an exact historical request replay.

| Boundary | Recorded learned g | Default fold count | Estimated fold saving | Age-30 candidate saving | Age-20 candidate saving | Age-10 candidate saving |
|---|---:|---:|---:|---:|---:|---:|
| 12:15 | 402 | 10 | 8,368 | 9,484 | 11,900 | 22,253 |
| 13:55 | 550 | 8 | 16,337 | 96,962 | 96,962 | 98,041 |

Age sweeps are sensitivity measurements, NOT proposed defaults or proof that early folds are safe. They report the fold component before summary selection and application guards. In particular, calling production `planContext()` without historical rent does not reproduce the first boundary's rent-guard admission.

At the first boundary:

| Entry | Actual age | Original estimate | Placeholder estimate | Existing supersession rule |
|---|---:|---:|---:|---|
| `32a95ca9` | 18 | 10,739 | 302 | no |
| `152ccde5` | 21 | 2,809 | 276 | no |
| `364d96d7` | 77 | 2,803 | 273 | no |
| `50bfc3c5` | 204 | 1,588 | 268 | no |

Thus the earlier whole-line-placeholder diagnosis was incorrect for this implementation. The first two outputs are too young, not too expensive to replace. Their exact original call arguments also show that a generic read-only classification would be unsafe (one shell command copies a file before grepping).

The second boundary has six additional foldable outputs aged 35–40, including an approximately 50K-calibrated-token output. This explains why a modest change in eligibility can have a large size effect. It does not establish that those diagnostic outputs are no longer needed.

Readable thinking in the projected records totals 174,359 characters at the first boundary and 3,488 at the second. These are stored/projection text sizes, not provider-confirmed replay tokens. Provider transforms may omit thinking. Summary input enrichment does not itself shrink the live working tail.

The proposed `60 * G0/g` rule would leave age 60 at BOTH boundaries. Reject it as the proposed fix for these incidents. High context size can coexist with low recent growth; growth is not a measurement of semantic reuse risk.

## Probe infrastructure: first deliverable

Create `bench/context-retention-probe.ts`, `test/context-retention-probe.test.ts`, and sanitized fixtures under `test/fixtures/context-retention/`.

Reuse existing scheduling/usage-accounting utilities where their contracts fit. Do not reuse the existing judge snapshot selector unchanged: it only samples age-eligible outputs and would exclude the early-fold candidates being investigated. Do not use `bench/replay-seq.ts` as a counterfactual simulator: it continues along historical edits and usage rather than a newly generated policy trajectory.

Capture for each run:
- exact source revision, dirty-patch digest, Pi dependency version, session checksum, cutoff entry ID and boundary kind;
- model/provider/options, input/output prompt hashes, raw replies, failures, usage including cache fields, latency;
- projection, steering/recall marks, old and young candidate sets, saved-token estimate, source/evidence IDs;
- economic inputs including rent, pWarm, growth, calibration, reserve and ready-artifact state. Unknown inputs must be marked unknown, not filled from current global cache stats.

Keep raw sessions, thinking, auth-related diagnostic output and provider replies outside git with private permissions. Only sanitized fixtures/reports enter the repository. A snapshot's policy input contains nothing after its cutoff. Later messages are evaluation-only and must be stored separately.

Use three clearly named source baselines: upstream/master, fork HEAD, and fork working tree. Hash all three. Run the cheap deterministic comparison on all three. For live quality calls, compare treatment versus control within each summary architecture; do not attribute upstream-vs-fork epoch-format differences to thinking enrichment.

## Probe 1: thinking-aware narrative input

Question: does bounded reasoning context preserve useful rationale without turning hypotheses into settled facts?

Initial treatment (experimental bounds, not user configuration):
- On a copied assistant message with tool calls and no non-whitespace visible text, insert a labeled plain-text excerpt of readable, non-redacted thinking.
- At most 360 characters per message, head and tail with an omission marker; at most 8,000 added characters per slice including labels. Select newest qualifying messages within that budget, emit in original order.
- Never include signatures, encrypted payloads or opaque redacted blocks. Never mutate source messages or main-request payloads.
- Keep user messages, tool arguments and tool results unchanged. Keep the existing narrative output format and output budget.
- Instruct the summarizer that excerpts are tentative context, not evidence of completion or external truth. Durable claims need corroboration in user instructions, actions or results. Unverified ideas must not become decisions or completed work.

Controls: upstream summary without/with treatment; fork summary without/with treatment. This isolates the input transformation from the fork's epoch machinery. Reuse the same model and output limits for each pair. Do not add a separate distillation call.

Dataset: start with six source-cited development slices, then six frozen slices from sessions not used for policy/prompt tuning. Include tool-only steps, hypothesis later disproved, sparse visible prose, contradictory result after reasoning, long middle-only conclusions, and redacted/signed payloads. Existing s/h judge sets are development material, not fresh held-out evidence.

Before any model call, record independently reasoned required facts, open obligations, prohibited unsupported claims, and source IDs. Use three seeded paired repeats per slice. Failures/timeouts count in completion metrics; do not silently resample them. Report paired outcomes by slice and session, not repetitions as independent samples.

Quality gates: no observed new critical unsupported assertion or false completion; no regression in required facts/open work on held-out slices; useful rationale retained where control lost it. Also report prompt growth, cost, latency, and input-limit failures. If enrichment is not useful at acceptable cost, retain the original serializer.

Discriminating checks:
- Thinking-only rationale plus later contrary tool result: reject promotion of the obsolete hypothesis.
- Existing user requirement with no new mention: preserve the open obligation, not just reasoning-derived facts.
- Distinct head/middle/tail sentinel facts: expose head-only clipping and acknowledge middle information loss.
- Several unequal thinking blocks: enforce the total budget, not only each block's budget.
- A visible-text message and a tool-only message: distinguish selection from indiscriminately copying all thinking.
- Redacted content and signature sentinels: none may reach the auxiliary prompt; source objects remain byte-identical.
- Test actual Pi serializer and fallback behavior, not only a helper's intermediate array.

Unit tests prove serialization contracts. Only the blinded content evaluation tests summary quality. Inspect the cost estimator with the serialized input; do not assume more input is automatically free or that build success proves correct production pricing.

## Probe 2: early folding without arbitrary age tuning

Recommended direction: keep age 60 as the fallback; investigate evidence-scoped early exceptions rather than lowering one global age. Existing measured cache survival, price class, growth and rent continue deciding WHEN an eligible edit pays. Branch evidence decides WHICH young outputs can be considered. This requires no new user configuration and does not pretend economic growth learns semantic safety.

Compare in stages:
1. Baseline: age 60.
2. Sensitivity/oracle: age sweep and independently annotated safe early folds. These bound available savings, not deployable policies.
3. Strict duplicate evidence: same tool/arguments and byte-identical successful result still present in the view, with no current exact demand for the older observation. Retain the newer representative; never hide both through an early-duplicate chain. A repeated command with changed output is not this case.
4. Causal coverage evidence: a later source-cited result/conclusion preserves the information needed for unfinished work; no unresolved dependency or current exact demand remains. Probe locally selected causal spans, not another global task summary. Reuse the judge transport only as a research arm; current cold verdicts alone do not authorize a production fold.

The duplicate arm is the smallest independent upstream-friendly candidate, but may recover little of the two incident outputs: neither is superseded by the existing rule. Broader coverage is the quality-critical experiment, not an already verified improvement.

Do not expand `supersededOutputs()` labels directly into permission: same-path edits and rerunning a command do not prove that earlier diagnostic evidence is dispensable. Do not infer safety from a successful tool exit or the absence of recall.

Dataset/oracle:
- Include the measured boundaries and young age 1–59 candidates from other sessions, not just the old candidates previously sent to the judge.
- Annotate the current dependency and whether the retained replacement preserves exact needed facts. Explicitly include historical-comparison/debugging tasks, failed reruns, partial edits, partial summaries and differing file slices.
- Read future references only to detect missed dependencies retrospectively; never feed them to the decision. No future reference is not proof of irrelevance; session end and compaction censor observation.
- On a small blinded continuation set, compare baseline and folded context against independently specified next-step facts/actions. A saved byte count cannot establish continued task performance.

Metrics: incremental removable tokens, accepted-plan size, harmful early folds, unresolved/abstained candidates, exact fact availability, recall/re-read cost, extra judge cost/latency, stale-decision rejection. Compare cost conditionally on fixed traces; a hypothetical edit changes future caching and reasoning, so historical usage is not a measured counterfactual bill.

Acceptance: no new critical dependency loss in targeted fixtures/held-out continuations, no observed increase in harmful folds versus control on the held-out slices, and nontrivial net savings after auxiliary/recall costs. Report sample sizes and uncertain cases. Small zero-error samples are not a universal safety guarantee. If only duplicate evidence passes, ship only that narrower mechanism; if it has negligible benefit, keep this research-only.

A separate learned reuse-horizon model is deferred. Recall/citation logs are incomplete and policy-censored; treating silence as a negative label would create self-reinforcing early folds. Collect explicit reuse/invalidation events first. Any future learner needs prequential evaluation, conservative cold start, branch/restart reproducibility and independent quality validation before it can change eligibility.

## Integration plan and merge boundaries

### Patch 0 — synchronize the base separately

Preserve the existing dirty changes first (dedicated commit or isolated worktree). Integrate the three upstream commits in a separate change, resolving `run.ts` lifecycle logic explicitly. Do not conflate this merge with a new retention policy. Run the upstream cache-survival/warmer regressions and fork judge/summary regressions. Freeze the merged baseline before live policy comparisons.

### Patch 1 — summary-only enrichment, conditional on Probe 1

- New small pure helper in `src/summary-input.ts`; call it from `src/summary.ts:narrative` and add the prompt qualification.
- Focused tests in `test/summary-input.test.ts` and `test/summary.test.ts`; documentation in `docs/design.md`.
- No changes to `Block`, session entry formats, recall handles, `buildCut` lifecycle, main payload, output summary sections or existing persisted epochs.
- Do not import the fork-only judge into summary code. The helper should apply to upstream's old narrative implementation independently of the fork's epochs.
- Confirm that generated prompt size is covered by pricing and provider limits; adjust pricing only if the audit shows an undercount, in a separately reviewable change.

### Patch 2 — early eligibility, only for the policy that passes Probe 2

- Put evidence derivation in a small `src/early-fold.ts`, independent of network/Pi state. Prefer rebuilding from the current branch over a new global stats file.
- Add an optional narrow evidence map to `PlanOpts`; each item names the old entry, supporting live entry/entries, content identities and reason. Missing evidence keeps existing age-60 behavior; explicit age-zero disabling still wins.
- `plan.ts`: apply evidence at candidate selection BEFORE pricing. Keep recall/foreign-edit/image/size/automatic-cache-prefix exclusions. Price the actual expanded fold set, not the old plan with extra folds appended after its gate.
- `core.ts`, `run.ts`, `guard.ts`: carry and independently revalidate evidence at every application door. Rebuild it on scope/branch changes. Missing, stale, recalled or changed supporting entries deny the exception. Protect a duplicate's live representative from disappearing in the same exception batch.
- If the coverage arm needs the fork judge, separate “may be examined” from “may be folded”: current judge calls `foldCandidates()` and would otherwise never examine young outputs. Async replies remain nonblocking and scoped; no result means the old policy. Keep this adapter separate from an upstream-compatible deterministic duplicate patch.
- Existing context_edit/compaction schemas and recall behavior stay unchanged. Ledger evidence fields can be additive; no migration of old sessions or cache-survival stats.
- Future decisions after restart/fork must derive the same evidence from the branch, not depend on transient judge history or test-only bypasses.

### Patch 3 — honest conformance and documentation

If any age<60 exception ships, update the PW contract, `formal/bridge/bridge.ts`, `formal/src/model.rs`, `formal/src/spec.rs`, and focused formal traces/tests. Baseline traces must retain age-60 behavior; new traces must actually activate and challenge the exception. Never disable it only in formal tests or globally lower PW to make tests pass. The independent checker must validate supporting evidence, not trust a planner Boolean.

Update README/design/details to state the actual exception and limits. Separate semantic-eligibility claims from the unchanged economic lemmas; the existing cost proofs do not prove summary fidelity or early-fold safety.

## Verification matrix

| Plausible wrong implementation | Distinguishing case |
|---|---|
| Larger g means safe to retire | Low-g session with a large old burst; high-g session with a still-needed tiny result |
| Same path/command means redundant | Different ranges, changed contents, successful rerun after an important failure |
| A cold label grants permission | Adversarial cold for a young referenced output without valid coverage |
| Later support stays valid forever | Support removed by compaction, branch switch, newer edit, or user asks for old output |
| Evidence survives async scope change | Judge starts, request changes or recall happens, old reply completes |
| Guard uses default while planner uses exception | Exact same entry passes both doors only with valid evidence; otherwise denied |
| Rank-only economics can admit extra folds | New earlier fold changes rewrite accounting; actual proposed batch must pass gate |
| Restart resets the policy | Live run versus fresh process over the same branch and evidence |
| Duplicate chain removes all copies | Three identical results; at least one representative remains unless ordinary baseline eligibility permits otherwise |
| Learned age zero becomes aggressive | Explicit disabled rule, cold start and malformed/missing evidence remain conservative |

Use independently written expected entry IDs and facts. Test fresh fixtures just below/at/above the default age boundary (59/60/61), but do not invent a new production minimum age solely for testing. Mutate one targeted predicate in an isolated worktree when cheap; confirm the matching test fails, then restore it.

Commands for implementation verification (not run as part of this plan):
- `bun test test/summary-input.test.ts test/summary.test.ts` (Patch 1).
- `bun test test/early-fold.test.ts test/plan.test.ts test/judge.test.ts test/invariants.test.ts test/restart.test.ts test/pi-integration.test.ts` (Patch 2).
- `bun test`; `bun run build-check`; `git diff --check`.
- `cargo test --manifest-path formal/Cargo.toml`; `cargo build --release --manifest-path formal/Cargo.toml`.
- `formal/target/release/pz-formal check --src ./src --suite quick` plus dedicated exception traces (Patch 3).

Existing tests are not sufficient if they never activate the exception. Do not claim all formal acceptance suites were rerun from a quick check.

## Decision at this stage

Proceed with the probe harness and summary-input experiment first. Reject growth-scaled global age and test-only compatibility tricks. Prefer branch-evidence-scoped early eligibility plus the existing learned economic gate, but do not ship broader early folds until the causal-quality probe passes. No production code, provider calls, merge, or commit was made for this plan.
