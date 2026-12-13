# E5 hybrid probe: the selected 20 cases and the 18:27 prompt

Baseline: `c39f1b9`. Offline experiment only; production source, settings and live injection are unchanged.

## Protocol

- Twenty prompts from `run-008/selection.json`, plus user entry `904993a6` at **2026-10-27 18:27:31 +07**. The latter was frozen before its answer: 6,267 prefix entries and 2,991 hidden entries, matching the live retrieval log.
- Actual production Ledger chunks and eligibility, not the older probe's different 1k corpus. Exactly 4,707 unique eligible chunks across the prefixes. No future, sibling-branch, visible, thinking-only or user-only seed is added.
- **A:** current FTS + reference graph. **H:** equal RRF, k=60, between A's fused chunk stream and E5's top 400 chunks (at most three per entry). **S:** semantic-only final chunk stream, for diagnosis. Named handles retain production priority.
- `intfloat/multilingual-e5-small`, pinned revision `614241f622f53c4eeff9890bdc4f31cfecc418b3`; actual indexed title/request_text/identifiers/body, one `passage:`/`query:` prefix, the existing tokenizer-verified 512-token head/tail fitter. No query rewrite or weight tuning.
- Primary configuration: eight sources, existing 1,500-character passage windows. Packing compared at 16k evidence and with enough room for **all gathered passages/context**, with actual sizes recorded.
- After inspecting the top-eight miss, a **post-hoc expanded diagnostic** used sixteen sources and 3,000-character windows, identically for A/H/S, with all gathered evidence admitted. This is not an independently validated or optimal configuration.

## Case 21: can it recover the earlier thinking-policy context?

The raw R19/R37 user requests are outside production's seed kinds. The earlier assistant reply `6fe4c5b4` following R37 is eligible, and explicitly says that excluding thinking as an independent seed was intentional, quoting the user's requirement to expand from a folded source into related thinking.

| Observation | A | H | S |
|---|---:|---:|---:|
| Relevant review reply's unique-source rank in the candidate stream | 23 | **10** | **8** |
| Reply selected with eight sources | No | No | Yes |
| Required policy clause reaches input with eight sources / 1.5k windows | No | No | No |
| Reply selected with sixteen sources | No | **Yes, #10** | Yes, #8 |
| Policy clause reaches input with sixteen sources / 3k windows | No | **Yes** | Yes |

The policy clause appears near character 2,746 of that indexed chunk. Merely selecting the source is not sufficient: the existing lexical window selects the first part and omits the clause. Full-chunk input makes it available without changing its wording.

### Offline helper selection

Four calls used the production retrieval system/instructions and citation validation, the original request/recent context, and no target hints: A/H with the primary all-passages input, then A/H with the expanded input. One sample per condition, not a variance estimate.

- Primary A/H: neither helper note mentions the thinking-policy decision. Notes discuss older benchmark/ranking observations instead.
- Expanded A: produces a note about the benchmark audit, still not the policy decision.
- **Expanded H: returns `needed: []`, `findings: []`, despite the clause being present in its input.** No validation drops occurred.

Therefore E5 contributes useful source-ranking signal here, but this experiment does **not** demonstrate an improved final memory note. Empty findings are not automatically worse than nonempty findings; the helper may judge that history insufficient to answer the current analysis. No main-model injection, automatic recall or downstream answer was tested.

Helper latency was 13.8/9.7 seconds for primary A/H and 28.3/7.6 seconds for expanded A/H. Offline calls allowed 60 seconds, unlike production's default 20-second hard timeout; the expanded A call would exceed that default. These are individual observations, not p50/p95.

## The twenty cases

The fifteen old labels remain **unapproved diagnostics**, not gold. They include questionable dependencies, visible semantic duplicates and spans in non-seedable blocks; no label was revised to improve E5's score. There are seven spans present in seedable chunks at their specified sources.

| Diagnostic on original labels | A | H | S |
|---|---:|---:|---:|
| Specified sources selected, top eight | 1 | 1 | 2 |
| Old verbatim spans in excerpts / packed input, top eight | 0 / 0 | 0 / 0 | 0 / 0 |
| Specified sources selected, expanded sixteen | 1 | 2 | 2 |
| Old verbatim spans in excerpts / packed input, expanded sixteen | 0 / 0 | 0 / 0 | 0 / 0 |

For example, H moves `pi-provider-api` from #7 to #2 but still selects passages that do not contain that old span. Expanded H also admits the old LiteLLM-headline source; that label itself is questionable. These counts are **not** a recall or answer-quality improvement claim.

Three selected prompts (new cases 9, 10, 11) share the same entry IDs and text as earlier cases 5, 23, 24 through forked/snapshotted history. Different whole-file hashes did not establish independent histories. This set must not be called a fresh, session-disjoint held-out test.

## Input size and E5 cost

No fixed 16k ceiling was imposed on the all-passages comparisons.

| Actual helper user-message characters, mean across twenty cases | A | H |
|---|---:|---:|
| Top eight, 16k evidence control | 19,640 | 19,019 |
| Top eight, all gathered passages | 23,628 | 21,804 |
| Expanded sixteen / 3k windows, all gathered passages | 48,844 | 46,939 |

Case 21 expanded input: **48,689 characters A; 50,170 H**. Header and recent context are included in these sizes.

CPU embedding measurements, ten Torch threads:

- One local model initialization: 1.83 seconds.
- 4,561 unique document payloads encoded for 4,707 source-qualified rows: document batches total 388 seconds, offline indexing work, not per prompt.
- Twenty-one warm single-query inferences: p50 **10.7 ms**, p95 **41.3 ms**.
- Scope-filtered cosine/ranking: p50 0.39 ms, p95 8.43 ms. These stage percentiles are not summed into an end-to-end percentile.
- 3,007/4,707 document inputs and the 580-token case-21 query were fitted to 512 tokens. This substantial clipping limits what can be concluded about E5's maximum potential.
- Offline encoder peak RSS: 1.51 GiB, including encoder/cache tooling; not a steady-state production footprint.

S still executes the baseline code before overriding its final stream, so its measured retrieval time is not a clean semantic-only latency benchmark.

## Decision

**E5 helps find the earlier review source, but equal-weight hybrid plus the existing selectors is not yet shown to improve final memory.** More input makes the policy available to the helper, but does not guarantee it will select it. The twenty cases still need approved information-need labels before claiming a general gain or regression.

No production adoption or further fusion-weight tuning on these cases.

## Verification and artifacts

- A exactly reproduces the prepared production result on all twenty-one prefixes. Expanded A preserves its first eight source IDs.
- Checked scope/row caps, explicit semantic-channel effect, empty-channel identity, normalized vectors and independently recomputed cosine scores.
- Checked hashes of frozen inputs, production sources, encoder, preloads and runners. All gathered passages fit in the nonbinding-budget mode; no source provenance was deduplicated away.
- `run-002/` is the completed run. An earlier preparation attempt in `run-001/` ended with a script error and is not used.

Artifacts: `.local-probe/e5-heldout21/run-002/` contains `CASES.md` (all 21 prompts with project cwd), `summary.json`, exact helper inputs/notes, vectors, tokenizer payloads, raw rankings, target definitions and hashes. Scripts are in the parent directory.
