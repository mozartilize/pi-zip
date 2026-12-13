import PiZip.ModelSK

namespace PiZip

/-- Model S (T12), saving identity when turn_end applies the cut later. Source: src/model-switch.ts `doubleWriteUsd`
"that request rewrites the compacted view; the fixed prefix O (system prompt, tools) is unchanged and reads from the cache".
Claim: if the switch holds and turn_end applies the same cut after k held requests, compacting now saves exactly
gain + (k − 1)·(rH·B − rC·A) + (wC − rC)·(A − O) + Elater over the k + 1 requests. This corrects T11_iii, which charged
the later rewrite for all of A. Added hypotheses: none (an identity). Not modelled: growth, which both paths pay alike. -/
def T12_i : Prop :=
  ∀ (s : ModelS.Switch ℝ) (l : ModelS.Later ℝ) (k : ℕ),
    ModelS.holdUntil s l k - ModelS.compactThrough s k =
      ModelS.gain s + ((k : ℝ) - 1) * (s.rH * s.B - s.rC * s.A) + (s.wC - s.rC) * (s.A - l.O) + l.Elater

/-- Model S (T12), the rule above the threshold. Source: src/run-fork.ts `allowSwitchReady` "At or above summaryThreshold
any READY summary with a positive first-request gain applies, a stale or partial one included: whenever turn_end would
apply that same summary after k >= 1 held requests, compacting now costs less".
Claim: whenever the above-threshold rule compacts (for any digest, so `current` is free) and turn_end would apply the
same cut after any k ≥ 1 held requests, compacting now is strictly cheaper. Added hypotheses: ModelS.Valid;
0 ≤ O ≤ A; Elater ≥ 0; rC ≤ wC; rC·A ≤ rH·B (a later request reads the compacted view no dearer than the held one);
the cache written at request 1 stays alive through request k + 1. Not claimed: anything when turn_end would never apply
the cut; nor quality, since the request-1 views differ (the compact path sees the summary k requests earlier). -/
def T12_ii : Prop :=
  ∀ (s : ModelS.Switch ℝ) (l : ModelS.Later ℝ) (optIn current : Prop) (Q : ℝ) (k : ℕ),
    ModelS.Valid s → 0 ≤ l.O → l.O ≤ s.A → 0 ≤ l.Elater → s.rC ≤ s.wC → s.rC * s.A ≤ s.rH * s.B → 1 ≤ k →
    ModelS.compacts True optIn current s Q →
    ModelS.compactThrough s k < ModelS.holdUntil s l k

/-- Model S (T12), closed form of turn_end's guard after held request k. Source: src/model-switch.ts `turnEndWithin`
"Below the room, request k fires iff (w - r)·A_k <= r·k·D, or 2·max(g, 1)·(w - r)·A_k <= r·D² and
(w - r)·A_k <= 10·r·k·D, with A_k = A + k·g". Claim: that equivalence, for ModelS.firesAt. Added hypotheses:
0 < r < w (the law's class prices), g ≥ 0, 0 < A < B, k ≥ 1. The TypeScript test checks `turnEndWithin` against the
same closed form on 1,600 random cases; this links the closed form to ModelS.guardOk, a transcription of guardTerms. -/
def T12_iii : Prop :=
  ∀ (r w g B A : ℝ) (k : ℕ), 0 < r → r < w → 0 ≤ g → 0 < A → A < B → 1 ≤ k →
    (ModelS.firesAt r w g B A k ↔
      ((w - r) * (A + (k : ℝ) * g) ≤ r * (k : ℝ) * (B - A) ∨
        (2 * max g 1 * ((w - r) * (A + (k : ℝ) * g)) ≤ r * (B - A) ^ 2 ∧
          (w - r) * (A + (k : ℝ) * g) ≤ 10 * r * (k : ℝ) * (B - A))))

/-- Model S (T12), a claim made in an earlier version of src/run-fork.ts and expected to be false. Source: that version's
`allowSwitchReady` comment "At or above summaryThreshold a stale or partial fallback applies before request #1: turn_end
would apply that same READY fallback after it". Claim as stated there: above the threshold (B ≥ 400K), turn_end's guard
accepts the switch's cut right after request 1. Added hypotheses: the law's price order 0 < r < w, g ≥ 0, 0 < A < B. -/
def T12_iv : Prop :=
  ∀ (r w g B A : ℝ), 0 < r → r < w → 0 ≤ g → 0 < A → A < B → 400000 ≤ B →
    ModelS.firesAt r w g B A 1

end PiZip
