# Current-task summary probe

This is an offline paired experiment, not a production feature. It asks whether an LLM-generated description of **current work** helps the existing judge classify the same outputs. It does not test replacing the original user prompt, historical-summary clipping, or production cache/cadence behavior.

## Prepare and annotate (no provider calls)

Create a selection JSON array with `{ "id": "snapshot-name", "cutoff": "session-entry-id" }` objects. Select cutoffs without inspecting judge answers. Use ten snapshots for the pilot.

```sh
bun bench/judge-summary-probe.ts prepare session.jsonl selection.json /private/new-probe-dir
```

Preparation uses the installed Pi `SessionManager` to project only the prefix through the cutoff. Compaction, branch selection, null edits and content replacements are applied by Pi, not by an approximate transcript parser.

A fresh production `Judge` selects candidates under forced context pressure. Its network boundary is intercepted without making a request. Supersession, age, protection and placeholder-savings rules remain in force. This is **not an exact replay of historical submissions**: previous verdicts, catalogue history, pressure, cadence and learned planner settings are not restored. Preparation refuses snapshots with fewer than eight candidates. It samples up to ten evenly spaced candidates in catalogue order and freezes the production prompt/evidence for that sub-batch.

Artifacts:

- `snapshots.json`: exact A prompt, known handles, lookup evidence, live/folded metadata, projected summary input, and original candidate outputs for annotation.
- `provenance.json`: session, cutoffs, prefix/code hashes and reconstruction limits.
- `annotations.json`: one record per submitted handle, initially unlabelled.

Fill annotations **before** running models:

```json
{
  "snapshot-name": {
    "aaaaaaaaaa": {
      "accepted": ["hot"],
      "reason": "Current report needs the test result although the test step finished.",
      "evidence": ["output-entry-id", "current-request-entry-id"]
    }
  }
}
```

Derive labels from original outputs and history **through the cutoff**, not future outcomes, generated briefs or judge replies. Cite supporting entry IDs. `accepted: []` means unresolved: retain it for audit but exclude it from accuracy. Multiple accepted labels are allowed only with a reason; broad sets inflate accuracy. Independent human review is preferable. Agent-authored labels are provisional, not independently established ground truth.

## Run (uses configured provider credentials)

```sh
bun bench/judge-summary-probe.ts run /private/new-probe-dir github-copilot/gpt-6-luna
```

For ten snapshots this makes ten summary requests and sixty judge requests, sequentially:

- Summary and judge use the specified model with `reasoning: low`.
- Summary input is projected text and tool arguments, excluding system messages, thinking and failed assistant messages. Folded originals are available to the annotator, **never** the summarizer.
- Each summary is generated once and frozen. It targets 400–600 tokens; the hard validation limit is 3,200 characters. There is no silent clipping or regeneration.
- A is unchanged. B appends a JSON-quoted `Current task brief`. The system rubric, catalogue, raw latest request, Recent work, known set and lookup evidence stay unchanged.
- Summary references cannot authorize `need`: parsing uses only the unchanged original evidence.
- Three repeats per arm. Snapshot/repeat pair order and A/B order are seeded and randomized. Repeats use separate session IDs. Provider-side caching can still affect latency and reported cost.
- Judge timeout: 30 seconds. Summary timeout: 120 seconds. Failed judge calls remain in the data, using the no-advice (`warm`) baseline; successful partial text from a timed-out call is not scored as a successful reply.
- The run freezes annotation, snapshot and code hashes. Restarting the same command resumes unfinished calls; completed failures are not silently retried. A failed summary stops the experiment and requires an explicit new experiment rather than dropping that snapshot.

`run.json`, `summaries.jsonl` and `trials.jsonl` retain settings, raw replies, usage, timing, errors and labels. Artifacts may contain private conversation/code; keep them outside the repository. Files are created owner-readable/writable only.

## Score without network

```sh
bun bench/judge-summary-probe.ts score /private/new-probe-dir
```

`report.json` includes the existing `replayJudge` scores per arm, confusion counts, within-arm repeat agreement, per-snapshot scores, paired corrections/regressions, and added/removed false-cold decisions. Summary usage is separate; include it when reporting B's total cost. Reported model prices are not necessarily subscription billing.

A pair is matched by snapshot/repeat, **not** prompt hash: different A/B text intentionally produces separate groups in `replayJudge`. Keep failures, distinguish real task snapshots from repeated decisions, and do not infer accuracy from agreement, decisiveness or the number of cold labels alone.

One purposively sampled session cannot establish population accuracy or statistical significance. A pilot with only cold/hot gold labels says nothing conclusive about warm/need accuracy. Review individual regressions, then validate an unchanged design on other sessions before deployment.

```sh
bun test test/judge-summary-probe.test.ts test/judge-replay.test.ts test/judge.test.ts
```
