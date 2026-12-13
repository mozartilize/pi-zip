# Source-type split-query probe

Baseline: `c39f1b9`. The experiment replaces only the main lexical search in memory; it does not change production behavior.

| Arm | Main FTS queries | Ranking before existing graph fusion |
|---|---|---|
| A, current | Combined conclusions + tool outputs, LIMIT 400 | BM25 |
| B, split | Conclusions LIMIT 200 + tool outputs LIMIT 200 | Global BM25 merge |
| C, balanced split | Same queries as B | Per-type RRF, k=60 |

Fixed across arms: historical prefixes and prompts, active hidden scope, at most three chunks per entry, graph algorithm/limits, eight final sources, passage windows and the current packing budget (16k evidence plus bounded header). Query wording is unchanged. There are no extra LLM calls, query rewrites, embeddings or post-result tuning. Realized pool sizes can differ despite the same upper bound.

## Results on the same frozen 30 cases

| Metric | A | B | C |
|---|---:|---:|---:|
| Hidden spans retrieved | 10/12 | 10/12 | 9/12 |
| Hidden spans admitted to helper input | 10/12 | 10/12 | 9/12 |
| Admitted source items | 240/240 | 240/240 | 240/240 |
| Total user-message characters across cases | 578,647 | 578,647 | 572,905 |
| Main FTS p95, ms | 3.35 | 5.13 | 5.19 |
| Full queryOf + retrieve p95, ms | 8.48 | 9.55 | 9.20 |

A and B have identical final source packets and helper inputs on **30/30 cases**. Their full lexical pools are identical on 28 cases. Only two cases exceed a per-type quota: 201 and 208 tool-output chunks in A become 200 in B, without affecting the returned sources. Partitioning and merging an otherwise in-quota BM25 result is asserted to preserve its exact order.

C changes ranking rather than semantics. It loses `cache-affinity`: its source moves from lexical rank #9 to #14 and drops out of the eight selected sources. There are no new hidden-span gains. `system-1` moves #1→#2, `litellm-config` #5→#7, `planned-dp` #1→#2 and `system1-mechanism` #4→#6. `policy-json` and `context-usage-api` remain misses in all three arms.

**Decision: retain the current combined query in production.** Splitting by source type alone adds work without improving this diagnostic, while unconditional rank balancing regresses coverage. This does not rule out multi-query strategies with genuinely different intent, entities or task context; those were not tested here.

## Verification and measurement limits

- A exactly reproduces the previous committed-baseline evidence and packed inputs.
- Every arm checks source hashes, positive hidden branch scope, deterministic repeated results, per-entry caps, source count and packing budget.
- Native SQL statement interception confirms one main query vs two queries with actual 200/200 limits and per-entry cap three; query count is not inferred solely from an arm label.
- The graph code is unchanged, but its seed-dependent passages can differ when lexical ordering changes. C first fuses the type channels, then uses the existing lexical/graph fusion; graph weights are not independently changed.
- Timings exclude indexing and provider calls: a fresh in-memory Ledger for each historical prefix, three warmups and fifteen measured calls per case/arm, 450 measurements per arm. Arms ran serially. These are one local warm-cache run, not confidence intervals, independent task samples or production latency guarantees.
- The reused twelve hidden-span labels are assistant-authored diagnostics, not fresh human-reviewed held-out gold. Need precision, injection correctness and downstream answers were not evaluated.

Local artifacts, complete 30-case tables, actual input text, SQL-call observations and code/input hashes: `.local-probe/split-query/run-001/`. The frozen plan, preload and runners are in `.local-probe/split-query/`.
