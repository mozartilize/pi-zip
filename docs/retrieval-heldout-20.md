# Held-out 20-case probe (new sessions)

Baseline: `c39f1b9`. Retrospective diagnostic; no production source changed.

## How the cases were chosen

Sessions disjoint from the earlier 20 (sha256 check), 0.3–6 MB, at most 4 per project directory, fixed seed. 303 candidate sessions → 34 collected → 32 usable (2 rejected, 86 parse failures) → 250 prompts. Filters: 50–600 character prompts, no skill block, ≥10 hidden entries, ≥3 eligible evidence entries. 20 prompts were then picked from prompt text alone for likely dependence on earlier work, before any retrieval was run: 7 sessions, 0 overlap with the earlier 30 cases, roughly half Vietnamese.

Frozen selection: `.local-probe/run-008/selection.json`.

## How the labels were made

One labeling call per case (`github-copilot/gpt-6-luna`, reasoning low) that saw only the request, what the assistant actually did next, and an inventory of hidden earlier conclusions and tool outputs. It never saw retrieval output. It proposed up to 3 needed items with a verbatim span. Each span was then validated in code: it must appear verbatim in the named entry and must be absent from the as-of visible projection. 6 proposals were rejected (span not verbatim, source not hidden, or span already visible).

Result: **15 spans across 10 of 20 cases**. The other 10 cases yielded no label (5 proposed nothing, 5 had no validated candidate).

**These labels are assistant-generated, not human gold.**

## Result on current production retrieval

| Group | Facts | In the 400-row FTS pool | In the top-8 sources | Span in the excerpt sent to the helper |
|---|---:|---:|---:|---:|
| All labeled facts | 15 | — | — | **0** |
| Span lives only in `thinking` / `tool_call` / `segment` documents | 8 | unreachable by design | — | 0 |
| Span reachable from a seedable `assistant` / `tool_result` document | 7 | 6 | 1 | **0** |

Three separate causes, in order of size:

1. **8/15 needed spans exist only in thinking, tool_call or segment text.** Retrieval deliberately never seeds a candidate from those kinds, so no query can reach them. This is the known "thinking is indexed but cannot create a candidate" gap, and on these sessions it covers the majority of labeled needs.
2. **Ranking: 6/7 reachable spans are inside the 400-row pool but 5 of them fall outside the eight selected sources.** The pool contained the right entry; selection did not pick it.
3. **Windowing: the single source that was selected (`pi-provider-api`, case 8) does not show the span in its excerpt.** The selected window covers a different part of the entry.

## Why this is not directly comparable to the earlier 10/12

- The earlier 12 spans were chosen from candidate-eligible documents and were reused across many probes; this set was labeled without that restriction, so it includes targets the seed policy excludes by design.
- Different session mix: these sessions are subagent-heavy, with 78–522 hidden entries per case.
- Small sample: 15 facts, 7 of them reachable; one fact is worth 14 percentage points.

It does not overturn the earlier 10/12 measurement. It shows that on sessions not used before, the reachable-target score is far lower, and that the excluded-kind gap is the largest single cause.

## Artifacts

`.local-probe/run-008/`: `selection.json` (frozen before retrieval), `queries.jsonl`, `retrieve.ts`, `label.ts`, `validate.ts`, `classify.ts`, `classify2.ts`, and `out/` (retrieval dumps, raw labels, `facts.json` with rejections, `classify*.json`, dump text).

## Next step worth trying

The largest group is not a ranking tuning problem. Either allow thinking/tool_call matches to pull in their parent execution entry as a candidate (the same step would have caught 8 of 15 here), or decide explicitly that such needs are out of scope and filter them from labels. That decision should come before more rank or packing work.
