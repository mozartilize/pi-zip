# Offline retrieval probe

No Pi hooks, production edits or cloud inference. Inputs are explicit session files; scratch artifacts contain private content and
must remain local. Collection copies frozen source bytes into a **new, empty** run directory. Later phases verify hashes.

## Arms and limits

- **A:** the real production `Ledger` + `retrieve()` on each historical file prefix. The first eight results match HEAD; its original
  excerpts/context are retained. The larger diagnostic pool does not change that prefix ordering.
- **B:** FTS over conclusions + tool-output chunks, in a fresh single-session/branch/prefix index. No other session or future document
  changes its BM25 statistics. Its chunk/field recipe differs from A, so A→B is **not** a corpus-only ablation.
- **C:** exact normalized cosine over precisely the same eligible B documents, keeping the best chunk per entry before top-30.
- **D:** reciprocal-rank fusion of B and C, k=60, then eight distinct sources. Both inputs are required; no silent fallback.

B/C/D share source IDs, eligibility and chunk excerpts (1,000 characters). A keeps actual production excerpts (1,200 content characters
plus up to two ellipses). Exact handles have independent priority and survive even when their count exceeds eight. This is retrieval
ranking only: no generated memory note, main-agent answer, context-expansion benefit or current-state correctness is evaluated.

## Run

```bash
bun bench/semantic-probe/collect.ts --session /abs/session-A.jsonl --session /abs/session-B.jsonl \
  --out .local-probe/run-NEW --seed 42
bun bench/semantic-probe/retrieve-fts.ts --run .local-probe/run-NEW --arms A,B

# Separate CPU environment; model weights may download only with explicit --allow-download.
uv venv .local-probe/venv
uv pip install --python .local-probe/venv/bin/python -r bench/semantic-probe/requirements.txt \
  --extra-index-url https://download.pytorch.org/whl/cpu
HF_HOME=.local-probe/hf .local-probe/venv/bin/python bench/semantic-probe/embed.py --run .local-probe/run-NEW
# Add --allow-download on the first use if the pinned snapshot is absent.
.local-probe/venv/bin/python bench/semantic-probe/retrieve-semantic.py --run .local-probe/run-NEW
bun bench/semantic-probe/proxy-labels.ts --run .local-probe/run-NEW
bun bench/semantic-probe/evaluate.ts --run .local-probe/run-NEW --arms A,B,C,D
```

E5 is loaded from the exact snapshot `614241f622f53c4eeff9890bdc4f31cfecc418b3`, not a floating reference. Text gets exactly one
`passage:` or `query:` prefix. The real tokenizer reserves special tokens, checks the decoded head/tail window, and records actual
input coverage in `embedding_inputs.jsonl`. Cache keys include model revision, recipe, preprocessing version, token limit, prefix and
text. A new recipe cannot accidentally reuse old vectors.

## Labels and scoring

`gold.proxy.jsonl` is **identifier-overlap diagnostics, not historical-need labels**. It never sets yes/no, crosses a new user turn,
counts plain hyphenated prose, or counts tokens already present in projected summaries/replacements or freshly generated tool results.
Remaining overlap is still NOT proof of source attribution. It cannot authorize a production GO/NO-GO, regardless of sample size.

For primary evaluation, copy `gold.template.jsonl` to `gold.jsonl` and human-review it:

- `history_needed`: `yes`, `no`, or `uncertain` (do not turn absence of overlap into `no`).
- `gold_entry_ids`: acceptable earlier sources for the fact; all must be eligible at that historical prompt.
- `support_spans`: optional `[{"entry_id":"...","text":"verbatim support text"}]` to test the **returned excerpt**, not merely a source ID.
- `answer_support`: human rationale, `annotator`: nonempty reviewer ID, `reviewed: true`.
- `split`: `dev` or `test`, with no session shared across them. `origin: "natural"` for real prompts; controlled queries stay separate.

Only human-reviewed **natural held-out** positives participate in the adoption decision (>=50 positives across >=2 sessions, with a
positive clustered CI and a material D−B gain). Source hit@k means any acceptable source for one labelled fact; it is not multi-fact
recall. Excerpt support is separately reported when spans exist. Uncertain labels are not negatives. Negative candidate exposure is
not unsupported-fact precision: no downstream generation was evaluated.

All arms must have a valid row for **every** collected query, including empty results. Missing, duplicated, stale, foreign, future or
mis-mapped rows fail evaluation instead of changing the denominator. Per-query `results.jsonl` preserves winning documents, excerpts,
offsets and RRF rank contributions.

## Resources and artifacts

`comparison.md` and `metrics.json` separate held-out evaluation from diagnostics. `sources/` holds read-only-in-use snapshots;
`documents.jsonl`, `queries.jsonl`, vectors, labels and reports stay under the gitignored `.local-probe/` directory. The source hashes
and corpus recipe are frozen in `manifest.json`; reusing a nonempty output directory is refused.

Embedding reports process-cold model initialization (one measurement, not p50/p95; OS file cache is not flushed), document-batch throughput and **single-query** warm inference
p50/p95. Semantic ranking time includes filtering, cosine and pool construction, but excludes inference/model load. FTS timing includes
historical prefix indexing. These are different stages, not interchangeable end-to-end query-latency numbers.

## Verification

```bash
bun test bench/semantic-probe/probe.test.ts bench/semantic-probe/regression.test.ts
.local-probe/venv/bin/python bench/semantic-probe/test_python.py
```
