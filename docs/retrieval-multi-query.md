# Multi-query probe: recent context and LLM rewrites

Baseline: `c39f1b9`. Production code is unchanged; a Bun preloader replaces only the main lexical search in memory.

The original prompt query is always one FTS channel. Each extra query is another FTS channel over the same hidden active-branch scope, with at most three chunks per entry. Channels are fused with RRF (k=60) before the existing lexical/graph fusion. The per-entry cap is applied again after fusion. Graph, eight final sources and packing (16k evidence plus bounded header) are unchanged.

| Arm | Extra queries |
|---|---|
| current | none |
| context | the recent visible context text that the helper already receives |
| rewrite | up to 3 English keyword queries written by `github-copilot/gpt-6-luna` (reasoning low) from the request + 1,800 chars of recent context; cached once, no labels shown |
| both | context + rewrites |

## Results, same frozen 30 cases / 12 hidden spans

Planned arms (extra-query words also steer excerpt windows):

| Arm | Retrieved | In helper input | Search p95 |
|---|---:|---:|---:|
| current | 10/12 | 10/12 | 8.0 ms |
| context | 10/12 | 8/12 | 16.1 ms |
| rewrite | 8/12 | 7/12 | 11.4 ms + LLM |
| both | 8/12 | 7/12 | 20.8 ms + LLM |

Post-hoc diagnostic (extra queries only find sources; excerpt windows use the prompt words only):

| Arm | Retrieved | In helper input | Search p95 |
|---|---:|---:|---:|
| context | **11/12** | 9/12 | 15.8 ms |
| rewrite | 8/12 | 7/12 | 12.0 ms + LLM |
| both | 9/12 | 8/12 | 20.9 ms + LLM |

The rewrite call took p50 2.9 s, p95 5.2 s (30 calls) before search can start; it would consume most of the 5 s foreground wait.

## What changed

- Every extra-query arm recovers `policy-json` ("why the policy json is so complex?"): the recent context or rewrite names the IAM policy, which the prompt does not.
- `context-usage-api` stays missed in every arm. The rewrite asks for "/compact command API" but the needed text is `getContextUsage`; neither query nor context contains that word.
- Rewrites lose `litellm-config`, `cache-affinity` and `system1-mechanism`. Likely cause (not isolated): up to three rewrite channels get equal RRF weight with the original prompt channel, whose own words matched these sources.
- Steering excerpt windows by extra words moves `cache-affinity` out (context arm). Keeping prompt-word windows restores it.
- With prompt-word windows, context retrieves 11/12 but only 9/12 reach the helper. `litellm-config` and `remind-per-handle` are in a source's second or third passage, and packing stops before admitting that passage (all 8 sources sent, ~15.6–15.9k evidence chars). In the current arm `litellm-config` sits in the first passage instead. This is a packing loss, not a search loss.

## Decision

Do not add these to production yet.

- LLM rewrite: slower by seconds and worse coverage here. Rejected.
- Recent-context query: the only promising arm (+`policy-json` in retrieval, no source lost), but not yet a net gain in what the helper sees (9/12 vs 10/12), and it doubles search time (still ~16 ms). The prompt-word-window variant was chosen after seeing results, so its 11/12 is a hypothesis to confirm on new cases, not a measured win.

Next step, if pursued: keep the context channel with prompt-word windows and change packing so the passage that matched is admitted first, then re-measure on cases not used here.

## Follow-up: admit the best-ranked passage first (rejected)

Tried: keep the 16k budget, but let packing admit each source's best FTS-ranked passage first (the pass-1 hit), then extra passages in rank order; sent passages still shown in source order. Search output unchanged.

| Arm | Retrieved | In helper input, before | In helper input, after |
|---|---:|---:|---:|
| current | 10/12 | 10/12 | **8/12** |
| context, prompt-word windows | 11/12 | 9/12 | 10/12 |

It regresses the current production arm, so it was not kept. FTS rank inside one source does not predict which passage holds the needed fact: for `litellm-config` the top-ranked chunk is passage 1 but the fact is in passage 0; for `remind-per-handle` the order is 1, 0, 2 and the fact is in passage 2, now cut by the budget. The context arm gains `litellm-config` only because its ranking differs; it still does not beat the current arm.

The tried change (with its test) is saved as a patch, not committed: `.local-probe/multi-query/run-002/passage-order.patch`.

## Limits

Same twelve assistant-authored diagnostic spans reused across probes; not fresh human-reviewed gold. Rewrites were sampled once (no variance estimate). No need precision, injection or downstream-answer evaluation. Timings: one local warm-cache run, fresh in-memory ledger per prefix, 3 warmups + 15 measured calls per case/arm.

Artifacts: `.local-probe/multi-query/` (preload, runner, rewrite script, cached rewrites, per-arm results with actual helper inputs).
