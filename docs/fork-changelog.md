# Fork changelog

Upstream releases remain in [CHANGELOG.md](../CHANGELOG.md).

## Unreleased

- Format v3 always keeps the session's first user request (R1) verbatim and whole. It is never folded as go-ahead only, digested
  by the recent window or the hard room, or shortened to an excerpt, and it does not take one of the recent-request slots. A
  summary written before this change that digested R1 gets it back from the raw branch at the next compaction.
- On a cold model switch with room left, Model S compacts before the first request on the new model when that is
  cheaper, priced on Pi's registry rates for the exact target and summary writer (`zero-price` gives no incentive). Before,
  the new model wrote its cache for the whole old view and a summary applied one request later wrote it again. A compatible
  running summary is reused; a typed prompt waits up to `PI_ZIP_SWITCH_WAIT_MS` (180 s) for it; `switch_eval` logs each
  decision. At or above `summaryThreshold`, any ready summary with a positive first-request gain applies, stale included.
  Below it, early compaction is opt-in (`PI_ZIP_SWITCH_BELOW_THRESHOLD=1`): the gain must exceed `Q`, the measured extra
  recovery cost of compacting (0.75 extra recovery requests per 20, priced on the target; `PI_ZIP_SWITCH_RECOVERY_REQUESTS`),
  and the digest must be current.
- `switch_quality` follows every final switch decision for 20 requests (recalls, rereads, recovery requests and their cost,
  user corrections, `turnEndWithin`) with a replay anchor, to re-estimate `Q` and measure what it leaves out.
- Lean statements T11 and T12 cover Model S. T12_iv refutes an earlier justification, "`turn_end` applies the switch's
  summary right after request 1"; T12_ii proves the above-threshold rule is cheaper whenever `turn_end` applies it later.

- A prompt that is only an expanded skill (no text of its own) is a continuation of the request before it, decided without the
  planner call. Before, the planner got an empty request, returned no queries, and the record was logged as a plan error.
- A prepared retrieval note is injected even when another extension decorated the prompt in `context_with_system`.
  pi-auto-model-router appends its router-tools note to the prompt as an extra text block; the prompt then no longer matched
  the note's text, and in one run a prepared note waited through 9 tool calls and was never sent. The prompt is now found by
  the key of its undecorated copy on the persisted branch, else as a message whose text is the prompt followed by more lines.
- Notes no longer cite internal evidence IDs (`E1`, `E2`, ...) in their text: the instructions forbid it, and `parseReply`
  replaces a leaked ID with that item's handle unless the token is literal text in the cited evidence or that item.
- The planner no longer requests `reasoning: "off"` on `reasonsByDefault` models (such as GitHub Copilot on the Responses API,
  where `pi-ai` omits `params.reasoning` and Copilot falls back to its default reasoning effort). Over 289 logged planner calls
  on `gpt-6-luna` the output was ~4× the visible reply (p50 6.9 s); one identical probe call took 6.1 s at "off" and 2.2 s at
  `low`. It now uses the lowest level the provider honors (`low` on `gpt-6-luna`).
- When the retrieval context snapshot exceeds 25,000 words (e.g. near a 400k-token 1M-context compaction), oldest tool-call lines
  are shed first, then oldest assistant replies, then oldest user prompts, and the latest turn last, preserving chronological order.
- Retrieval log fixes: `memory_retrieval` keeps scope `folded` separate from `foldedCandidates` (number of folded items cited in
  the note), and `calls` records `cacheWriteTokens` and `reasoningTokens`.
- New `PI_ZIP_RETRIEVAL_MODEL=provider/id[:level]` picks the memory planner and answer model without changing the judge's.
  Unset, retrieval keeps using `PI_ZIP_JUDGE_MODEL`, as before. Each call logs `modelSource`; an unavailable named model logs
  which setting named it.
- Retrieval logs can be reviewed without replaying sessions: `memory_retrieval` records `leaf`, `promptHead` (trace only),
  `phrases`, a `folded` count and, per candidate, `via` (which search found it) and `ageH`; `memory_usage` records
  `promptEntryId` and `noteChars`.
- Automatic retrieval no longer searches the part a compaction keeps in view (from `firstKeptEntryId` to the compaction record).
  In a review of 61 delivered notes (2026-11-23 to 2026-12-08), all 7 notes whose evidence came only from that part repeated
  text the model could already read. `compacted` counts and the `no compaction yet` gate use the same boundary.
- Text the user copied into the prompt (quoted spans, fenced failure lines, error-class lines) is searched as exact phrases
  ahead of keyword sets. In the review, a repeated `Unable to load parameters for the selected alert` error had a diagnosed
  earlier occurrence that the note missed; it is now the first candidate.
- The answer call reads whether each item is compacted or folded, prefers compacted items for the same fact, and does not
  answer an external-knowledge question with related internal code.
- The planner and answer call read the whole context since the latest compaction (its summary, then every user and assistant
  message, tool calls as one line, outputs left out; at most 25,000 words) instead of the last three user turns. Each item listed
  as needed must state whether the agent already has its fact (`recent`, `summary`, `workspace`, `no`); only `no` items are
  kept. `relevancePolicy` is now `dependency-v4`. Offline, on 44 compacted checkpoints with `gpt-6-luna` (2 runs each): notes
  on cases reviewed as useless fell from 6–9 to 1–3 of 17, notes kept on cases reviewed as good were 13 of 17 (three recent
  turns: 10–11), and the v2_outbound redesign request no longer got a note. Cost per retrieval rose about 3.5× (~$0.008).

- `PI_ZIP_SUMMARY_MODEL` no longer falls back to the session model. Before, a failed summary call (in one session: 5 of 5
  calls on `gpt-6-luna:max`, each stopped at the 16K output cap) was repeated on the session model, which cost $0.87 to $2.29
  per summary and doubled the wait. Now a failure gives the fallback summary, which is final for every session model; an
  unavailable model makes no call. The user is told once per failure reason. Format v3 fits the conversation to the summary
  model's window.
- A v3 reply cut at the output cap or the time limit keeps its complete part (`salvaged` on the cut, `narrative_stopped` in
  the ledger) and the user is told. The prompt now asks for open work and decisions first, so a cut loses the least needed
  sections. A time limit is told apart from a cancellation (`narrative timed out`).
- A stale or partly stale v3 digest carries `## Activity since the digest`, extracted with pi-vcc's extractors (vendored in
  `src/vcc` at fd079ae, MIT). Its transcript names a user turn by request number instead of repeating the words quoted under
  Requests. The next full digest update folds it in.
- New `summary_eval` ledger record per produced summary, and `digest`/`activityTokens` on applied `summary` records, to evaluate
  the summary model, the salvage of cut replies and the activity later. `summaryUsage` includes reasoning tokens when reported.
- A failed summary call whose provider reported usage is booked at the reported cost, not estimated at the session's price.

- Targeted `edit` calls no longer deterministically supersede prior reads of the same path as fixed `cold` in the judge.
  Only full-file overwrites (`write`) and identical repeated calls supersede deterministically; reads of edited files stay
  eligible for the judge model instead of early-folding at age 10 while still being worked on. Lookup cues (`lookupRefs`)
  still treat both `edit` and `write` as invalidating pre-edit reads.
- Retrieval improvements:
  - Added on-demand pull retrieval via `zip_recall({ query })`: searches all hidden records on the active branch (folded or compacted), runs direct FTS first and falls back to the query planner only when direct FTS yields zero candidates, skips the weak-search `minHits` gate, and works even when `PI_ZIP_RETRIEVAL=0` or before compaction. Logged as `memory_retrieval` with `mode: "query"`.
  - Background retrieval now runs silently: no pending note while in flight and no `NOTHING_NOTE` injected into requests when nothing relevant is found. Only actual findings are injected.
  - Automatic background retrieval now triggers only after the active branch has compacted history; branches with only folded outputs skip with `no compaction yet`.
  - Improved `memory_usage` measurement: `noteTerms` drops plain single words and bare two-word slash alternations (`first/last`, `mới/thay`), delivery `toolResult` messages from `zip_recall` no longer mask subsequent term reuse, on-demand queries log `delivered: "zip_recall_query"`, and each record includes `assistantBefore` and `beforeFinal`.
- A judge `cold` verdict no longer folds a read of an agent instruction file (`SKILL.md`, `AGENTS.md`, `CLAUDE.md`,
  `GEMINI.md`, `copilot-instructions.md`, `*.instructions.md`) at age 10; it folds at the regular age. In recent sessions the
  model recalled early-folded `SKILL.md` outputs 11 times. The fold decision records the reason `instruction-file`.
  Protection covers structured single-path and batched reads, including MCP arguments supplied as objects or JSON strings.
  Instruction reads no longer count toward early-only judge batches; ordinary folding policies and cited folded lookups are unchanged.
- `PI_ZIP_RETRIEVAL=0` (or `false`/`no`/`off`) disables background retrieval: no planner or answer call and no note. The
  record is `memory_retrieval` with `stage: "disabled"`; `memory_config` echoes `retrieval`. Default stays on.
- Summaries are no longer written ahead of the application threshold. The separate preparation threshold
  (`min(0.8 * room, 140,339)`) is removed: a summary call starts only when context after folds reaches
  `min(0.8 * room, 400,000)`, where it is also applied. On large windows the earlier calls were rarely applied and each
  refresh read the whole prefix again. A switch to a smaller window writes its summary at the switch unless one is ready or
  running. The ledger's `summaryGate` no longer has `prepareThreshold`, `prepareEligible`, `checkpoint` or the
  `prepare-only` reason.
- A failed narrative's fallback summary is ready only for the model whose call failed. Each `pi-zip/summary` artifact records
  its model; after a switch to another model (an out-of-quota provider left for a working one), the fallback is no longer
  taken at the cold return or a model-switch compaction: the current model writes the cut again. Artifacts written before
  the model was recorded count as another model's.
- A model-switch compaction no longer asks the previous, larger model for the summary when that model's newest response
  ended in an error (quota, rate limit, auth): the new model writes it. Format v3 then reads only the newest part of the
  prefix that fits the new model's window (`fitWindow`); the omitted part's requests stay verbatim in the summary and its
  outputs stay recallable. The ledger's `summaryDiagnostics.inputOmitted` counts the omitted messages.

- Share upstream summary parsing, formatting, serialization and provider/retry logic with v2/v3. Move runtime extensions to `ZipFork extends Zip`; inherited lifecycle methods and the producer now stay in the base class.

- Rebased the fork onto upstream 0.4.15, isolated fork policy in dedicated modules, restored the upstream summary implementation and removed the fork-v1 emitter. Only v2/v3 are emitted; existing summaries remain readable.

- Format v3 is the new default summary format (`PI_ZIP_SUMMARY_V2=1` selects format v2): a state digest instead of a
  growing history. One narrative call per
  compaction updates five sections from the new slice: architecture, settled decisions,
  discarded approaches, test health and open work, as numbered items (`- [i12] …`). The call replies with operations only
  (`ADD`/`EDIT`/`MOVE`/`DROP iN: reason`); every item it does not name is carried word for word, and a drop without a
  reason changes nothing. Intent quotes come only from the slice's requests or the previous intents, never from a
  request judged go-ahead only, and each names the digest item it is about (`about i37`). Evidence lists only outputs
  the model selected (up to 20 a call) or the digest names. The room after the digest is filled up to the plan's target, at
  most 8,000 tokens (`PI_ZIP_SUM_V3_TARGET`): the newest requests verbatim (at least 8, `PI_ZIP_SUM_V3_RECENT_REQUESTS`;
  more requests take up to half of the free room first), then evidence carried from earlier summaries, newest first. Older requests become `digested`
  ranges, and only when the raw branch can return their exact text. Requests the model judges to be go-ahead only
  become `go-ahead only` ranges. The judgement is by meaning and has no keyword fallback; requests over 200 characters
  are never folded. A previous v2, v1 or Pi summary migrates: its prose is split into numbered items. A failed call
  carries the previous digest, marked possibly stale. A summary over the room is still used (diagnostics `overRoom`), never
  failed as `request-budget-overflow`. On a forked 184-request session (previous v2 summary 95,576
  characters) one call wrote a 7,997-token v3 summary: 60 digest items (the migrated v2 prose kept, 16 added, 2 edited,
  1 dropped with a reason), 43 verbatim requests and 34 evidence records.
- New placeholders say when they were folded: `[folded by pi-zip at 10-11 02:44 UTC · …]`, the newest message time of the view the
  fold was planned from (session time, not the clock, so a re-plan of the same view renders the same bytes). Every earlier request
  showed the output in full. Existing placeholders keep their bytes; the label is fixed-width, so fold pricing is unchanged.
- Format v2 activity hints no longer pick identifiers that merely contain "error" (`isError?: boolean;`), separators (`===`) or
  source lines from code listings; a source listing has no `Evidence:` line (its call head and handle identify it), while
  outcomes, located hits (`src/a.ts:12: …`), commit lines and test counts stay. On one real session summary this removed 24 of
  88 hints, all code or separators. Placeholder key lines and format v1 rows are unchanged.
- Format v2 omits the redundant `verbatim` qualifier on ordinary request rows; existing summaries with the qualifier
  remain readable. Excerpts must shrink the complete rendered row, including qualifiers and quote prefixes, not just
  its body. Original lengths are measured before resident-view compression when that source text is available.
- Format v2 gains E2: eligible old epochs become compact archived ranges when minimal excerpts cannot fit. The newest
  request-bearing epoch stays resident. Only branch-verified identities may be newly archived; legacy and unverified
  text is not discarded. Ranges preserve gaps and all ordinals, including spans above 512 requests, and restore available
  raw text on the next compaction. Missing spans stay archived, never reported as verbatim. Invalid range bounds and
  counts are rejected without expansion. Recall instructions respect file-only mode.
- An empty active state no longer suppresses validated intents or newest prose under emergency budgeting. Terminal
  failures keep `request-budget-overflow`, with section-level token diagnostics for both successful and failed cuts.
- The narrative call reads a Pi `<skill>` expansion in full again, so constraints a skill carries can reach the durable
  prose and the state; summary request rows keep the `/skill:name` short form and remain recallable.
