# Bounded Raw-Evidence Selection Probe (`Recent work`, 6,000-token budget)

## 1. Prior False-Cold Audit (`s01..s10`)
Before building or running Probe #1, we audited every hot-annotated handle and every baseline false-cold verdict (`14/93`) from the task-summary pilot (`/home/mozart/.pi/agent/pi-zip/probes/2026-10-23-task-summary`).

All 14 baseline false-cold verdicts came from over-broad `hot` annotations on steps that had already completed, were redirected by a later user prompt, or were borderline background reads:
- `s02` (`1om9xf61t9`): read `estimateProjectedContextTokens` for the earlier token-estimation question answered in `1c7f88e9` and redirected by the user in `1c31c55d` (`cold`).
- `s03` (`06xnvs1b0z`, `0n7k4qqun5`): raw incident log dumps whose exact sequence was already distilled into `d8d18a59` and `b40e10b0` (`unresolved/borderline`).
- `s06` (`1nwxklzsdx`): read `CredentialSynchronizationError` / `setRuntimeApiKey` in `model-runtime.js` during the finished first investigation; unrelated to `streamSimple` wrapper routing (`cold`).
- `s06` (`1t7fj8hhe1`, `11y8aa0z2e`), `s07`/`s08` (`1vwp9iavrz`, `0hk11qslgy`), `s10` (`02myi0h7m2`): borderline background reads from completed earlier turns (`unresolved`).
- `s07`/`s08` (`1q1s90df3z`): unit-test mutation check from the completed first patch (`55b39a20`) with no unresolved failure (`cold`).

Re-scoring the existing `s01..s10` trials against the causally audited labels (without changing any model replies):

| Metric (`s01..s10`, audited labels) | Baseline `A` | Task-Summary `B` |
|---|---:|---:|
| Annotated evaluations | 204 | 204 |
| Overall accuracy | 58.33% | 63.24% |
| True-cold recall | 45.33% | 61.33% |
| True-hot recall | **94.44%** | 68.52% |
| False-cold on hot | **0 / 54 (0.00%)** | 5 / 54 (9.26%) |

**Takeaway from the audit:** production `facts-v1` is not reckless on `hot` items; its main bottleneck is **`cold -> warm` (`N U N`)** when the 24,000-char `Recent work` tail loses earlier user turns, assistant completion milestones, or tool call/outcome lines.

---

## 2. Probe #1 Design (`bench/judge-evidence-probe.ts`)
We kept `JUDGE_SYSTEM`, `JUDGE_PROTOCOL`, `Task`, `Catalogue`, `Current state`, `Latest request`, `known`, `meta`, and the `evidence` lookup-reference guard **byte-identical** between Arm A and Arm B, and kept the exact same `tailTokens = 6000` (`24,000` chars) budget for `Recent work`:
- **Arm A (Production):** `judgeInput(..., 6000)` backward walk with 2,000-char head clip on assistant rows (thinking + text + `call` lines concatenated) and 1,200-char head clip on `toolResult` rows.
- **Arm B (Bounded Raw-Evidence Selection):**
  1. **Causal anchors (up to 35% / 8,400 chars reserved):** newest-first user turns (`<= 900` chars head+tail) and assistant milestone replies (`<= 1,500` chars head+tail), emitted in strict chronological order.
  2. **Assistant step formatting (`<= 1,000` chars):** visible prose and `call <tool> <args>` lines placed ahead of verbose `thinking` blocks so `call` lines are not truncated when thinking exceeds 2,000 chars.
  3. **ToolResult head+key/error+tail digests (`<= 560` chars):** `[outcomeHint]` + `pickKeyLines` / head+tail instead of 1,200-char head-only slices, plus collapsing older toolResults that share the exact same tool + 180-char head + 180-char tail as a newer result.

---

## 3. Held-Out Evaluation (`h01..h08`)
We prepared 8 fresh held-out snapshots across 3 sessions (`01a15b65`, `01a15d1e`, and post-`s10` `01a15a70`), froze causal annotations (`50 cold`, `11 hot`, `15 unresolved` across 76 submitted handles) before any judge call, and ran 48 paired calls (`3 repeats × 2 arms × 8 snapshots`) on `github-copilot/gpt-6-luna` (`reasoning: low`).

 Artifacts: `/home/mozart/.pi/agent/pi-zip/probes/2026-10-23-evidence-selection`

| Metric (`h01..h08`, 24 calls/arm) | Arm A (Production `Recent work`) | Arm B (Bounded Raw Evidence) | Delta |
|---|---:|---:|---:|
| Failures / timeouts | 0 / 24 | 0 / 24 | 0 |
| Overall accuracy | 56.28% (103 / 183) | **65.03%** (119 / 183) | **+8.74 pp** |
| Macro accuracy across 8 snapshots | 53.49% | **65.22%** | **+11.73 pp** |
| Decisive coverage (`cold`/`hot`/`need`) | 76.50% | **96.72%** | **+20.22 pp** |
| Pairwise agreement across repeats | 68.86% | **80.70%** | **+11.84 pp** |
| True-cold recall (`cold -> cold`) | 59.33% (89 / 150) | **70.00%** (105 / 150) | **+10.67 pp** |
| `cold -> warm` (`N U N` abstentions) | 25.33% (38 / 150) | **2.00%** (3 / 150) | **-23.33 pp** |
| `cold -> hot` (false-hot on cold) | 15.33% (23 / 150) | 28.00% (42 / 150) | +12.67 pp |
| True-hot recall (`hot -> hot`) | 42.42% (14 / 33) | 42.42% (14 / 33) | 0.00 pp |
| False-cold on hot (`hot -> cold`) | 14 / 33 | 16 / 33 | +2 (`+7 / -5` paired) |
| Latency `p50 / p95` | 8,069 ms / 9,850 ms | **7,386 ms** / 10,141 ms | -683 ms p50 |
| Total cost (24 calls) | $0.0198 | **$0.0189** | -$0.0008 |

### Per-Snapshot Breakdown
| Snapshot | Rows `A -> B` | Users `A -> B` | Accuracy `A -> B` | Decisive `A -> B` | False-Cold `A -> B` | Agreement `A -> B` |
|---|---:|---:|---:|---:|---:|---:|
| `h01-b65-timeouts` | 44 -> 88 | 2 -> 3 | 66.7% -> 60.0% | 90.0% -> 86.7% | 4 -> 3 | 0.67 -> 0.50 |
| `h02-b65-narrower-facts` | 34 -> 52 | 2 -> 3 | 55.6% -> 22.2% | 100.0% -> 100.0% | 0 -> 0 | 0.73 -> 0.87 |
| `h03-b65-whats-wrong` | 54 -> 113 | 2 -> 3 | 63.0% -> **77.8%** | 77.8% -> **100.0%** | 3 -> 6 | 0.33 -> **1.00** |
| `h04-b65-probe-5facts` | 68 -> 94 | 2 -> 5 | 44.4% -> **63.0%** | 48.1% -> **100.0%** | 1 -> 0 | 0.77 -> 0.70 |
| `h05-b65-live-probe` | 76 -> 102 | 3 -> 8 | 66.7% -> **70.8%** | 100.0% -> 100.0% | 6 -> 5 | 0.92 -> 0.83 |
| `h06-d1e-agy-log` | 45 -> 115 | 3 -> 7 | 25.0% -> **91.7%** | 25.0% -> **91.7%** | 0 -> 0 | 0.47 -> **0.87** |
| `h07-d1e-turning-point` | 85 -> 141 | 1 -> 4 | 19.0% -> **57.1%** | 47.6% -> **95.2%** | 0 -> 2 | 0.92 -> 0.92 |
| `h08-a70-evidence-probe` | 60 -> 92 | 2 -> 6 | 87.5% -> 79.2% | 100.0% -> 100.0% | 0 -> 0 | 0.80 -> 0.80 |

---

## 4. Mechanism Analysis: What Worked vs What Backfired
1. **What worked strongly (`h03`, `h04`, `h05`, `h06`, `h07`):**
   - Compressing `toolResult` rows (`560` chars with `[exit/pass/fail]` + key/error/tail lines) and stripping verbose `thinking` from `assistant` step rows nearly doubled the number of history steps visible within the same 24,000-char budget (`44..85` rows $\rightarrow$ `88..141` rows).
   - That directly eliminated `cold -> warm` (`N U N`) abstentions (`38 -> 3`), lifting true-cold recall from `59.33%` to `70.00%`, overall accuracy by `+8.74 pp`, and repeat agreement from `68.86%` to `80.70%` at zero extra token cost.
2. **What backfired (`h02`, and partially `h04`/`h08`):**
   - **Unbounded older anchor retention** (`35%` budget reserved for older user/milestone prose) pulled earlier completed research discussions back into `Recent work` (`h02`: Jev blog/repo research; `h04`: `pi-auto-model-router` handoff files), causing the model to mark finished research reads as `Y Y N` (`cold -> hot` rose from `23` to `42`).
   - This is the **exact same failure mode** we saw with the LLM task summary in `s05`: showing rich prose from completed earlier turns makes `gpt-6-luna` treat already-finished background reads as still `active=Y`.

## 5. Limits
- Purposive held-out sample (8 snapshots across 3 sessions, 76 handles, 48 calls), single judge model (`github-copilot/gpt-6-luna`, `reasoning: low`), agent-authored causal annotations frozen before running.
- Production `src/` remains untouched.
