# Twenty-case bilingual multi-query collector probe

Baseline: `c39f1b9`. Offline only; no production change, live injection, downstream answer test or scout delegation.

## Method fixed before results

The same twenty historical prefixes from `run-008` were reused. They are not independent held-out gold: three prompts share history with the old thirty-case set, and the fifteen old labels are still unapproved.

A tool-less planner (`github-copilot/gpt-6-luna`, low) saw only each original request, 1,800 characters of recent context and the historical project cwd. It produced 0–5 distinct aspects, each with a short Vietnamese and English query. No labels, future answers or ranks were given. Actual output: **70 queries**, 0–8 per case; case 17 produced none.

E5 used the existing pinned multilingual-e5-small vectors and each prefix's production eligibility. The collector retained the original E5 query's eight leading unique sources, then the top three unique sources per small query, round-robin by query depth. Only exact duplicate chunks were merged; source identities and all retained winning chunks were preserved. There was no RRF/top-eight cut.

Three helper-input arms:

- **A:** current FTS + graph, eight sources, original passage windows; no binding evidence budget.
- **E:** original E5 query alone, with the **same number of sources and chunks as U**. Sources and extra chunks follow raw cosine rank. This is a count-matched experimental control, not a deployable adaptive budget policy.
- **U:** original E5 top eight plus bilingual per-query top-three union, quoting full retained production chunks.

E/U quote chunks the same way and use the same production metadata/packing. Both contained 8–17 sources and 8–21 chunks; all twenty controls matched both counts without underfill. Actual character sizes differ. All evidence fit without a 16k cap.

The helper used the same production system prompt and citation validation for every arm. There was one sample per distinct complete input: **59 calls for 60 conditions**, since case 17 E/U were identical. Call order was fixed-shuffled, with three concurrent requests. All stopped normally with valid parsed packets; this validates execution/schema, not truth or need.

## Main result

**No clear advantage specific to bilingual multi-query collection was established.** Some additional context appears versus A, but much of it is also found by the count-matched single-query E control, already visible, or generic background. There are also losses and a less precise explanation.

| Metric across twenty cases | A: current | E: raw E5 count control | U: multi-query union |
|---|---:|---:|---:|
| Nonempty notes | 9 | 10 | 10 |
| Findings | 13 | 15 | 12 |
| Folded-output pointers | 3 | 5 | 6 |
| Mean sources | 8.0 | 12.1 | 12.1 |
| Mean input characters | 23,628 | 37,129 | 38,000 |
| Helper p50 | 5.25 s | 6.19 s | 5.63 s |
| Planner + helper LLM wait p50 | 5.25 s | 6.19 s | **9.65 s** |
| Planner + helper LLM wait p95 | 10.77 s | 10.20 s | **14.79 s** |

More findings or nonempty notes are not automatically better. LLM wait sums the measured planner and helper times for each case; it excludes retrieval, local model initialization and other overhead, so it is not a live end-to-end latency percentile. Offline helper timeout was 90 seconds; observed helper and planner-plus-helper times were all below 20 seconds, without asserting production deadline success. The 70 E5 query embeddings took 607 ms as a local batch, not single-query latency.

## Source-checked observations

### Apparent gains that do not establish a multi-query win

- **Case 2, token logging:** E/U find the earlier plan's `usage` ledger field; A is empty. U only supplies a folded pointer. E already found the same field without the extra queries.
- **Case 7, request handles:** all three correctly explain provenance/full-text recall. U adds a citation, not a demonstrated missing fact.
- **Case 9, Pi extension gotchas/cache hit:** E/U supply substantially equivalent project/branch-state conventions and cache-affinity information. A supplies different relevant extension details and cache-affinity context. No independent need labels establish a winner.
- **Case 12, judge need verdict:** E/U supply evidence/locator validation conditions beyond A's high-level hint flow. E already provides these details; U is not shown necessary.

### Examples that must not be counted as hidden-information recovery

- **Case 18, layer-name template:** E/U name the template while A is empty. But the as-of persisted projection already includes tool result **`6f69edc4`**, the full 7,479-character namespace implementation. `retentionPrefix` lists project/stage/runtime/architecture/profile/scope; `managedLayerName` appends release and index/count. This is not a confirmed hidden-context gain. The helper does not establish the expansion of `fv` from its quoted evidence.
- **Case 19, hash drift guard:** U quotes `UV_DEFAULT_LOCK_DRIFT` and `acknowledgeManifestDrift` from older plugin read `fdb2110f`. These already appear in visible user `95983329` and tool results `f75da308`, `aef1c2af`, `7eb60f4d`.
- **Case 10, implementation handoff:** visible assistant `f8de511e` replaces scraping with `/router-sync` and APIs, and visible write call **`8b83a087`** carries the new design spec. Old milestone/scraping summaries are not a verified gain and can be stale. Tool-call arguments must be considered when checking what is already visible.

### Losses / precision risks

- **Case 14, multi-compaction and pi-vcc:** A provides source-backed, carefully qualified context about pi-vcc, persisted summary entries and planner boundaries. E/U are empty. This is lost potentially relevant context when the lexical/graph stream is replaced; it is not isolated to the extra small queries, since E also loses it.
- **Case 15, reasoning default:** A cites SDK default `options.reasoning ?? "off"`; E cites the earlier review explaining `levels[0] = "off"` and `streamSimple`. U instead selects README diff `215bfb7c` and explains provider defaults when capability metadata is absent. That is less precise for the specific supported-model default-off issue. One sample does not establish deterministic model behavior.
- **Case 16, 49.8% cache hit:** only U adds README cold-return/cache-lifetime background and old GLM/long-run limitations. The note qualifies them as general possibilities, not the current session's cause. This is not counted as a confirmed gain.

### Filtering and query drift

All three notes are empty on cases 3, 4, 5, 6, 8, 13 and 17. Empty is not a failure by itself: some prompts are instructions/confirmation, or require live status/event inspection rather than historical text. Case 8 is notable: the planner generated cache/handoff-completion queries for “so i think we good?”, but the helper correctly selected nothing. Case 17 generated no small queries and its E/U input/result are an exact negative control.

## Evaluation limits

- The per-case observations are an assistant audit, **not human-reviewed gold**, and cannot support an accuracy/recall percentage.
- Visibility was checked against the persisted historical projection, including code in tool results and, where relevant, retained tool-call arguments. It is not a reconstructed provider payload; unpersisted notes/system resources can differ.
- Both planner and helper receive only the short recent-context header, not that whole visible projection. This explains a concrete information gap for redundancy detection, but does not prove that simply increasing the header or using a scout will fix it.
- The old span proxy changes from 0 quoted-span hits to 1 for U, but that match is the old LiteLLM Autorouter blog headline in case 11. The helper marks its source E7 as not needed and does not cite it. This is why the extra match must not be called a quality gain. Context excerpts are not included in that quoted-span proxy.
- There was no main-model injection, automatic recall, downstream answer or scout comparison. Scout latency/cost/quality must not be inferred from this run.

## Decision

Do not replace the default collector or automatically spawn scouts based on these results. Keeping query diversity can expose useful sources, but these twenty cases do not show a robust note-quality win over a single E5 query with comparable source/chunk counts. The extra planner nearly doubles median LLM wait versus A.

A subsequent scout experiment, if requested, should retain lexical/graph candidates and explicitly account for what the main model already sees. That is an untested next experiment, not a demonstrated solution.

## Artifacts and checks

`.local-probe/e5-heldout21/multi20-001/CASES.md` contains all twenty prompts with project cwd, the literal VI/EN queries, all three literal notes, input sizes and per-case provisional observations. Raw inputs, query plans, candidate rankings, helper replies/usage, audit context, scripts and hashes are in the same directory.

Checked baseline reproduction, scope isolation, preservation of all retained passages, source/chunk count matching, empty-query identity, citation membership, frozen hashes and absence of missing conditions. No production files or dependencies were changed.

## Diagnosis: why more specific queries did not help

Script: `.local-probe/e5-heldout21/multi20-001/diagnose.ts` → `diagnosis.json`. Oracle is behavioral, not an LLM label: what the real assistant did in the turn right after each prompt.

1. **Verbatim answer reuse is not a usable oracle.** Real answers paraphrase everything: only 0–13 of ~200–1,400 answer 6-word shingles appear even in the *visible* context. Hidden-only verbatim reuse: 1 source in 1 case (not retrieved by any arm). Absence of verbatim reuse does not prove absence of need.
2. **What the assistant actually needed was re-fetched tool output.** In 10/20 answer turns it re-ran tools whose fresh output overlaps hidden history (≥20 shared shingles): 36 sources, **all `tool_result`** — re-reads of `judge.ts`, `run.ts`, the plan file, `git diff`, greps. None were earlier conclusions. The planner's conceptual questions ("how is X handled?") target conclusions; the real dependency was raw code/file state.
3. **Ranking cut, not retrievability.** Best small-query rank of those 36: 7 in top 3, 17 in top 10, 28 in top 50, 31 in top 400; 5 absent (case 17 has no small queries). Union kept top 3 per query, so most were dropped.
4. **Helper rejects them when sent.** These sources reached a helper input 19 times across arms; the helper marked need=Y once. Old file dumps carry no "specific fact" the instructions accept, and the agent must re-read current workspace state anyway, so a summary note does not replace the call.

Conclusion: the probe optimized for the wrong target. Tuning queries cannot fix a mismatch between "summarize earlier conclusions" and turns whose real dependency is current file/command state. Next measurements, if pursued: use re-fetch as the need oracle; for tool outputs, test pointer/dedup value (e.g. "already read at T, handle H") instead of summaries; any staleness check of re-read files is untested.
