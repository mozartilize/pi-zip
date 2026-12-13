# Fork features

This fork extends upstream pi-zip.
Upstream documentation describes base behavior.
This document describes the fork's additions, overrides, and configurations.
See [UPSTREAM.md](../UPSTREAM.md) for module boundaries and sync procedures.

## Summary formats

The fork generates only format v2 and format v3 summaries.
Format v3 is the default format.
Set `PI_ZIP_SUMMARY_V2=1` to select format v2 instead.
Existing upstream summaries, fork-v1, v2, v3, and native Pi summaries remain readable.

`src/summary-engine.ts` dispatches summaries and extends the parser.
Shared parsing, serialization, and provider calls come from `src/summary.ts`.
The runtime class is `ZipFork` in `src/run-fork.ts`, extending upstream `Zip`.

### Format v3: State digest (Default)

Format v3 maintains a bounded state digest instead of appending growing histories.
It organises information into five numbered sections:
1. Architecture
2. Settled decisions
3. Discarded approaches
4. Test health
5. Open work

Items use stable numbers (`- [i12]`).
One narrative model call reads the previous digest, intent quotes, and the new conversation slice.
The call returns delta operations only:
- `ADD iN: text`
- `EDIT iN: text`
- `MOVE iN: section`
- `DROP iN: reason`

Code retains any item that the model does not name.
This rule ensures that items are not lost if the model forgets them.
A drop operation without a reason has no effect.

Section size limits:
- Decisions: 6,000 characters
- Tests: 800 characters
- Other sections: 2,000 characters

When a section exceeds its limit, the prompt adds an `OVER BUDGET` warning.
The model then attempts to merge items.
Code drops nothing for size until context reaches the hard room limit.
A failed call keeps the previous digest and marks it `possibly stale`.

#### Requests in format v3

- The first user request of the session (R1) always remains verbatim and whole: it is never folded as go-ahead only, digested,
  or shortened to an excerpt, and it does not count toward the recent requests. An older summary that digested it gets it back
  from the raw branch. A very long first request can push the summary over the room; it still stays whole.
- At least 8 recent substantive requests remain verbatim (`PI_ZIP_SUM_V3_RECENT_REQUESTS`).
- Older requests return newest-first if room remains.
- Requests exceeding available room become `digested` ranges when verified against the raw branch.
- Short requests containing only approvals or acknowledgements become `go-ahead only` ranges based on model judgment.
  Requests over 200 characters never fold into go-ahead ranges.
- All ranges remain recallable using `zip_recall({ requests: "M-N" })`.

#### Intent, evidence, and room limits

- **Intent:** Quotes must match exact NFC spans from raw branch requests.
  Each quote can link to a digest item (`- R183 · source … · about i37`).
- **Evidence:** The summary lists up to 20 outputs that the model selected (`PI_ZIP_SUM_V3_SELECT_EVIDENCE`), or outputs named in the digest.
  Other outputs remain recallable by grep.
- **Room target:** The summary targets at most 8,000 tokens (`PI_ZIP_SUM_V3_TARGET`).
- **Hard room:** When context reaches the limit, code drops items in order:
  evidence, oldest resident requests except R1, intent quotes, digest sections, then request excerpts (never R1).
  Format v3 never fails with `request-budget-overflow`.
  It logs `overRoom` if the minimal summary exceeds the target limit.

### Format v2: Verbatim requests and epochs

Format v2 appends one epoch per compaction and keeps user requests verbatim by default.
Requests use 1-based raw branch numbers (`R<n>`).
Pi skill expansions compress to `/skill:name` plus user text in summary rows.
The narrative call still reads the full expanded skill text.

When context exceeds the room limit, request text compresses in two deterministic steps:
1. **E1 (Excerpts):** Long requests keep head (2/3) and tail (1/3) excerpts of at least 200 characters.
   Short requests remain whole.
2. **E2 (Archived ranges):** If excerpts do not fit, older verified epochs convert to compact ranges (`R1–R15 archived, not resident`).
   The newest request-bearing epoch always stays resident.
   The next compaction restores raw requests if available.

If minimal representations still exceed room, the cut fails with `request-budget-overflow`.

## Folding and recovery policy

- The working target remains 40K tokens.
- A summary is written and applied from `min(0.8 * room, 400,000)` tokens on. Below that no summary call is made.
- `PI_ZIP_SUMMARY_AT` overrides this threshold.
- `PI_ZIP_SUMMARY_MODEL=provider/id[:level]` (e.g. `github-copilot/gpt-6-luna:high`) runs every summary call on that model instead of
  the session's, so a quota-billed session model does not pay for them. The session model never writes a summary in its place:
  a call that fails, or a model that is unavailable, gives the fallback summary, and the user is told once per reason. Format v3 fits
  the conversation to that model's window. The fallback is final for every session model, so a switch does not repeat the call.
- A v3 reply that stops early (the 16K output cap or the 240 s time limit) keeps its complete part: the digest sections it finished
  are updated and only the others are marked possibly stale. The user is told the model, the cap, and how much of the output was
  reasoning. A merge or supersede `DROP` is kept only when the reply also wrote the item it names, or finished every digest section.
- Whenever any part of the digest is stale, the summary carries `## Activity since the digest`: files changed and read, commits
  and a ranked transcript, extracted without a model by pi-vcc's extractors (vendored in `src/vcc`, MIT). The transcript does not
  repeat user words, which the summary already quotes under Requests: a user turn shows its request number (`R12`), and a message
  without one (an extension's) is left out. It is capped at `PI_ZIP_SUM_V3_ACTIVITY_TOKENS` (2,500) and goes first when the summary
  is over its room. The next call that updates the whole digest reads it as `<previous-activity>` and drops it.
- Every summary produced writes a `summary_eval` ledger record: session model, `writer`, format, `llmOk`/`llmError`, time, cost and
  usage (with reasoning tokens), `stopped`, `digest` (`current`, `partial`, `stale`), `salvage` (section it stopped in, operations
  parsed and kept, the operation and DROPs set aside, an ignored INTENT, the last 300 characters of the reply), `activity` (tokens,
  list sizes, transcript lines kept and omitted, request turns, extraction time, tokens carried from the previous summary, omitted
  for room), `activityFolded` (tokens of the activity a full update folded in) and `rejected`. The `summary` record of an applied
  summary carries `digest` and `activityTokens`. The same fields stay in the summary's `summaryDiagnostics`.
- On a model switch with room left, Model S compares first-request cost in USD before writing the new model's cache, keeping all
  cut and turn guards. Target scale uses direct usage, a same-tokenizer transfer, or an approximate family ratio from the prior
  model's calibrated density. Target and writer use Pi's registry rates (`zero-price` gives no incentive to compact early). A
  compatible running summary on the same head is reused at no extra cost. At or above `summaryThreshold` (the same gate as
  `turn_end`), any positive gain applies, including a READY stale or partial fallback: if `turn_end` would apply it later, holding
  costs more. A stale summary that `turn_end` would not apply soon still applies early (logged as `turnEndWithin: null`). Below it, only a READY current digest applies, unless `PI_ZIP_SWITCH_BELOW_THRESHOLD=1`
  (experimental, off by default) lets the switch cut and pre-warm when savings exceed the recovery cost `Q`: the measured
  extra recovery requests after a compaction (0.75 per 20 requests; `PI_ZIP_SWITCH_RECOVERY_REQUESTS` overrides it), priced
  on the target at the compacted size. Each final decision logs a `switch_quality` record after 20 requests (recovery counts
  and cost, user corrections, and a replay anchor) to re-estimate it.
  `PI_ZIP_SWITCH_WAIT_MS` limits additional prompt delay (default 180,000; `0` disables waiting, not READY reuse);
  `PI_ZIP_SWITCH_MS_PER_USD` optionally caps delay per estimated dollar saved. Timeout releases the prompt without cancelling the
  producer. `switch_eval` logs the decision; `summary` confirms application.
- When switching to a smaller window, pi-zip tries folds, then a summary that is ready or running, then an immediate cut.
  If the current request cannot fit, pi-zip stops the run without deleting history.
- Placeholders include a UTC timestamp of the newest message in their planned view.
- Directory paths in commands use stable aliases.

See [fork-design.md](fork-design.md) for complete planning formulas.

## Extended recall

The fork adds extended parameters to the `zip_recall` tool:

```ts
zip_recall({ requests: "20-41" })                 // Read raw request range
zip_recall({ grep: "pattern", scope: "all" })       // Search all history
zip_recall({ grep: "decision", scope: "assistant" }) // Search visible assistant prose
zip_recall({ query: "why did retry timeout?" })     // On-demand search & synthesis over hidden records
zip_recall({})                                     // Wait for an in-flight background retrieval
```

- Request numbers use 1-based raw branch indexing.
- Assistant recall returns visible text only, not private thinking.
- `query` runs on-demand retrieval across all hidden earlier records (folded or compacted), using direct FTS first and falling back to the query planner only when direct FTS finds no candidates. It works even when `PI_ZIP_RETRIEVAL=0` or before compaction, and is mutually exclusive with `handle`, `handles`, `requests`, `grep`, `scope`, and `range`.
- Calling `zip_recall` without arguments waits for an in-flight background retrieval if one is running.
- All arguments are optional. Exact handle/request recalls omit `scope`; it selects record kinds only for unanchored `grep` searches.
- Responses API payloads explicitly send `strict: false` for `zip_recall`, including incremental tool declarations.
  This prevents the endpoint from turning optional fields into required arguments. Explicit strict settings, other tools and other provider protocols are unchanged.
- In file-only mode, `requests.txt` supplies the request ledger.
- A failed or unanswered recall does not mark an output as recalled.

## Structured session ledger

The fork writes detailed event records to `~/.pi/agent/pi-zip/logs/<session>.log`.
Set `PI_ZIP_LEDGER=/path/to/file` to change the file path, or `PI_ZIP_LEDGER=off` to disable it.
Files larger than 8 MB rotate to `<name>.1` on session startup.

Ledger record types:
- `judge_skip`: Explains why a judge call did not run (pressure, cadence, or small batch).
- `judge`: Records submitted handles, age gates, stream chunks, and fact verdicts.
- `law.foldDecision`: Records candidate groups, eligibility reasons, and cost-benefit decisions.
- `law.steps`: One row per cost check (`B`, `A`, `K`, `phi`, `eta`). The `guard` row also carries `rent`: tokens saved since the last rewrite that can pay for this one.
- `fold`: Confirms committed folds with savings and verdict metadata.

## Lookup cues

When a prompt references an earlier output handle, file path, or URL, pi-zip injects a short note.
The note names up to three matching outputs.
It reminds the model to call `zip_recall` instead of re-running the tool.
The match requires no model calls.
Set `PI_ZIP_LOOKUP=0` to disable lookup cues.

## Session memory and retrieval

For a saved session, the fork maintains a SQLite database (`<session>.memory.sqlite`) next to the session file.
`PI_ZIP_MEMORY_DIR` changes the storage directory for saved sessions.
The database provides historical retrieval when context leaves the active window.

With `--no-session`, the same index and retrieval pipeline uses SQLite `:memory:` over Pi's in-memory entries.
No database, WAL/SHM sidecars, recall copies or decision logs are written for that session, even when `PI_ZIP_MEMORY_DIR` or
`PI_ZIP_LEDGER` names a disk location. `zip_recall` can still return originals from the in-memory branch.
Without the recall tool, the existing reread-only folding fallback remains in effect; file-based recall stays disabled.
The RAM database closes on session switch or shutdown and cannot be resumed after process exit.
A new saved session before its first disk flush also starts in RAM; once its JSONL exists, indexing rebuilds on disk automatically.
`/zip-memory` reports `storage=memory` or `storage=disk`.
This does not disable provider requests or non-content global cache statistics; `--no-session` is not a network-isolation mode.

Key memory properties:
- **Zero injection during full view:** Retrieval runs only after outputs fold or compact out of view.
- **Deterministic storage:** FTS5 indexes text from user, assistant, thinking, and tool blocks.
  Graph edges connect calls to results and requests to steps.
- **Session-local:** The indexer processes only the active session, up to 500 entries per batch.
- **Background planning:** A background call splits new prompts into sub-questions, using only relevant facets (what, why, how, when).
  Performance questions search measurements and comparison periods, not generic design-policy or test-failure records.
  A numbered approval such as "ok #1 first" resolves against the visible list and can skip expanded retrieval.
- **Fast local search:** While the planner runs, local keyword search runs immediately as a fallback.
- **Search scope:** Only what the latest compaction replaced (the active branch before its `firstKeptEntryId`) and folded outputs
  are searched. The part a compaction keeps in view is not: a note quoting it repeats what the model already reads.
- **Verbatim phrases:** Text the user copied into the prompt is searched as exact phrases, ahead of keyword sets: quoted or
  backticked spans, failure lines in fenced code, and lines with an error class or an `error:` label elsewhere. Digits (ids,
  counts, timestamps) split a phrase; the longest run of up to 12 words is kept, at most 4 phrases per prompt.
- **Graph traversal:** Prompts with paths or symbols query up to 6 paths and 6 symbols across the referential graph.
- **Candidate pool:** The candidate count scales as `min(32, ceil(8 * sqrt(T)))` for `T` topics. Within one rank level, compacted
  sources come before folded outputs (a folded output keeps its placeholder with handle and key lines in the view).
- **Input packing:** The answer call receives at most 48,000 characters of evidence.
  Planner and answer share one request-time snapshot of the context since the latest compaction: its summary (up to 8,000 words),
  then every user and assistant message after it with each tool call as one line and tool outputs left out, capped at 25,000 words.
  Over budget, oldest tool calls are shed first, then oldest assistant replies, then oldest user prompts, and the latest turn (last
  user prompt and its reply) last of all, preserving chronological order. The selector needs this to tell what the main agent already knows.
  Later tools, steers or a successor run do not replace that snapshot.
- **Known check:** every item listed as needed states where the agent can already get its fact (`recent`, `summary`, `workspace`
  for an old copy of a file the task reads anyway, or `no`). Only `no` items are kept.
- **Relevance selection:** A finding must contribute a missing fact or necessary premise for the actual request, not just mention its subject.
  An old unit-test failure does not answer a runtime performance question; a code occurrence does not define that code.
  Historical baselines and explicitly requested reference rules remain eligible. Existing citation/provenance checks remain unchanged.
  Each evidence header says whether the item is compacted or folded; a folded item is selected only for a specific missing fact.
  A question about general or external knowledge needs a record of that exact question in the session, not related internal code.
  `memory_retrieval.relevancePolicy` records `dependency-v4`; `contextChars` records the snapshot size. Decisions still record each item's need and reason.
- **Background delivery:** Automatic background retrieval runs only after the active branch has compacted history (sessions with folded outputs only skip with `no compaction yet`; use `zip_recall({ query })` for on-demand search over folded outputs).
  Background retrieval stays silent while running and when nothing relevant is found (no pending or nothing-relevant notes are injected into requests).
  Findings append to the next message once ready, or return via `zip_recall({})`.
  A note, once sent, follows the same message in every later request of the process, so the cached prefix stays byte-identical
  across runs on every provider. It leaves with its anchor message when a summary cuts that message; a restarted process sends
  earlier notes no more (one uncached request).
- **Usage measurement:** `memory_usage` filters out plain lowercase/TitleCase words and bare two-word slash alternations from finding terms, excludes `zip_recall`'s own delivery `toolResult` so term reuse is not masked, tracks `zip_recall({ query })` deliveries (`delivered: "zip_recall_query"`), and logs `assistantBefore` and `beforeFinal`.
- **Review fields:** each `memory_retrieval` record has `leaf` (the branch leaf before the prompt; the prompt entry is its child),
  `promptHead` (first 600 characters of the request, only while `PI_ZIP_MEMORY_TRACE` is on), `phrases`, `hidden` / `compacted` /
  `folded` counts, and per candidate `via` (which search found it: `handle`, `quoted`, `graph`, `words`, `paired`, or the planner's
  `aspect/facet`), `hidden` and `ageH`. Each call records `model` and `modelSource`; `memory_config` records `modelRef` and
  `modelSource`. `memory_usage` adds `promptEntryId` and `noteChars`.

Configuration:
- `PI_ZIP_RETRIEVAL=0`: Disables automatic background retrieval (no planner or answer call, no note). Indexing, exact `zip_recall`, and on-demand `zip_recall({ query })` still work.
- `PI_ZIP_RETRIEVAL_MODEL=provider/id[:level]`: Model for the memory planner and answer calls (e.g. `github-copilot/gpt-6-luna:low`).
  It does not affect the judge. Unset: `PI_ZIP_JUDGE_MODEL` is used; neither set: the cheapest 32K-window model of the current provider.
  A named model that is not available runs no retrieval call (no fallback); the call records the error.
- `PI_ZIP_RETRIEVAL_TIMEOUT_MS`: Call timeout in milliseconds (default: 20000).
- `PI_ZIP_RETRIEVAL_MIN_HITS`: Minimum FTS hits needed to run answer calls (default: 11).
- `PI_ZIP_MEMORY_TRACE=0`: Disables raw reply logging in the ledger.

Run `npm run index <session.jsonl>...` to build or inspect the memory database offline.

For a small live answer-selection diagnostic, run:
```sh
bun bench/retrieval-relevance.ts provider/model /tmp/relevance-results.json
```
This sends eight synthetic contrastive cases through the configured model runtime and can incur provider charges.
Expected source IDs are specified in `test/fixtures/retrieval-relevance.json`. This tests focused cases, not production precision.

## Optional background judge

Set `PI_ZIP_JUDGE=1` to enable the background output classifier (disabled by default).
The judge classifies tool outputs to optimize folding order.

- **Model selection:** Set `PI_ZIP_JUDGE_MODEL=provider/id:level` (e.g. `github-copilot/gpt-6-luna:low`). Retrieval uses it only
  when `PI_ZIP_RETRIEVAL_MODEL` is unset.
  If unset, pi-zip selects the cheapest model on the current provider with a 32K window.
- **Output tokens:** `PI_ZIP_JUDGE_MAX_TOKENS=16384` caps output tokens, including thinking.
- **Age gate:** `PI_ZIP_JUDGE_AGE=10` sets the minimum age for scoring live outputs.
- **Facts protocol:** The model answers `<handle> <active> <finished> <lookup>` with `Y`, `N`, or `U`.
- **Priority calculation:**
  - `lookup=Y` sets `need` (if folded) or `hot` (if live).
  - `active=Y` sets `hot`.
  - `N Y N` sets `cold`.
  - Other combinations set `warm`.
- **Early folding:** Valid `cold` verdicts allow non-error outputs to fold at age 10 instead of 60.
  Structured reads of agent instruction files (`SKILL.md`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `copilot-instructions.md`,
  `*.instructions.md`) cannot use this early gate: the model keeps applying those rules after the step that read them.
  This covers `path`, `file_path`, batched `paths`, and MCP `args` supplied as an object or JSON string.
  The judge excludes these reads from early-only scoring batches. Regular-age, old-turn, pause and rescue eligibility,
  and lookup of cited folded outputs, remain unchanged.
- **Deterministic supersession:** Outputs superseded by identical calls or full-file overwrites (`write`) become `cold` without model calls. Targeted `edit` calls do not supersede prior reads of the edited file so active edits do not trigger early folding at age 10.
- **Failure handling:** Two consecutive failures disable the judge for the rest of the run.
  Verdicts expire after 20 requests.

Run offline evaluation using `bun bench/judge-replay.ts /path/to/captures.jsonl`.
See [judge-replay.md](judge-replay.md) for details.
