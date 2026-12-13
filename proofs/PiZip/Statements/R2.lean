import PiZip.ModelS

namespace PiZip

/-- Model S (T11), first-request identity. Source: src/model-switch.ts `switchValue`.
"grossUsd = (w·before − write(compact)·after − max(0, w − r)·overlap) / 1e6"; gainUsd = grossUsd − extraWriterUsd.
Claim: gain is exactly the first-request cost of holding minus that of compacting now, where the
reusable prefix is billed at the cheaper of read and write. Added hypotheses: ModelS.Valid
(nonnegative sizes and prices, A ≤ B, H ≤ B). The dollar scale 1e6 is omitted. -/
def T11_i : Prop :=
  ∀ s : ModelS.Switch ℝ, ModelS.Valid s →
    ModelS.holdFirst s - ModelS.compactFirst s = ModelS.gain s

/-- Model S (T11), soundness below the threshold. Source: src/run-fork.ts `switchGate`; docs/fork-design.md
"Below summaryThreshold ... the switch compacts when net first-request savings exceed the recovery cost Q".
Claim: if the realized extra recovery cost R is at most Q and the rule compacts, compacting is strictly
cheaper over every horizon of N ≥ 1 requests without a later compaction; and if the rule holds although
the opt-in is on and the digest is current, the regret of holding on the first request is at most Q − R.
Added hypotheses: ModelS.Valid; ΔR, F, U, R ≥ 0; R ≤ Q (Q is an upper bound on the true recovery cost,
which the archived sessions support only for recovery the model performs, not silent forgetting);
rC·A ≤ rH·B (a later request reads the compacted view no dearer than the held one). -/
def T11_ii : Prop :=
  ∀ (s : ModelS.Switch ℝ) (optIn current : Prop) (dR F U R : ℝ) (N : ℕ),
    ModelS.Valid s → 0 ≤ dR → 0 ≤ F → 0 ≤ U → 0 ≤ R → 1 ≤ N →
    R ≤ ModelS.q s dR F U →
    s.rC * s.A ≤ s.rH * s.B →
    (ModelS.compacts False optIn current s (ModelS.q s dR F U) →
      ModelS.compactCost s N R < ModelS.holdCost s N) ∧
    (¬ ModelS.compacts False optIn current s (ModelS.q s dR F U) → optIn → current →
      ModelS.holdCost s 1 - ModelS.compactCost s 1 R ≤ ModelS.q s dR F U - R)

/-- Model S (T11), double write above the threshold. Source: src/run-fork.ts `allowSwitchReady`
"At or above summaryThreshold a stale or partial fallback applies before request #1: turn_end would apply
that same READY fallback after it, paying the new model's cache write twice."
Claim: with turn_end applying the same summary after request 1, the true two-request saving of compacting
now is gain + Elater + (wC − rC)·A; it is at least the runtime's gain when rC ≤ wC; and with a READY or
running summary (E = 0) it is at least rC·(B − A) ≥ 0 whatever the digest, when rC ≤ rH and rC ≤ wH.
Added hypotheses: ModelS.Valid; Elater ≥ 0; the cache written at request 1 is alive at request 2; both
paths apply the same cut, so their quality differs only in what request 1 sees (not priced here). -/
def T11_iii : Prop :=
  ∀ (s : ModelS.Switch ℝ) (Elater : ℝ), ModelS.Valid s → 0 ≤ Elater →
    ModelS.holdThenCompact s Elater - ModelS.compactThenRead s =
      ModelS.gain s + Elater + (s.wC - s.rC) * s.A ∧
    (s.rC ≤ s.wC → ModelS.gain s ≤ ModelS.holdThenCompact s Elater - ModelS.compactThenRead s) ∧
    (s.E = 0 → s.rC ≤ s.rH → s.rC ≤ s.wH →
      s.rC * (s.B - s.A) ≤ ModelS.holdThenCompact s Elater - ModelS.compactThenRead s)

/-- Model S (T11), zero target write price. Source: docs/fork.md "Target and writer use Pi's registry rates
(`zero-price` gives no incentive to compact early)".
Claim: a zero write price at the held view's tier never compacts, above or below the threshold, so the
runtime's explicit zero-price hold agrees with the rule. Added hypotheses: ModelS.Valid; Q ≥ 0. -/
def T11_iv : Prop :=
  ∀ (s : ModelS.Switch ℝ) (above optIn current : Prop) (Q : ℝ),
    ModelS.Valid s → 0 ≤ Q → s.wH = 0 → ¬ ModelS.compacts above optIn current s Q

/-- Model S (T11), conservatism order. Source: src/model-switch.ts `RECOVERY_REQUESTS` "upper 90% bound 0.75 (used)".
Claims: lowering Q only adds below-threshold compactions (a larger, more conservative Q only removes them);
any switch the below-threshold rule compacts, the above-threshold rule compacts too; and Q is nondecreasing
in ΔR. Added hypotheses: Q ≥ 0 for the second; ModelS.Valid and F, U ≥ 0 for the third. -/
def T11_v : Prop :=
  (∀ (s : ModelS.Switch ℝ) (optIn current : Prop) (Q Q' : ℝ), Q' ≤ Q →
    ModelS.compacts False optIn current s Q → ModelS.compacts False optIn current s Q') ∧
  (∀ (s : ModelS.Switch ℝ) (optIn current : Prop) (Q : ℝ), 0 ≤ Q →
    ModelS.compacts False optIn current s Q → ModelS.compacts True optIn current s Q) ∧
  (∀ (s : ModelS.Switch ℝ) (dR dR' F U : ℝ), ModelS.Valid s → 0 ≤ F → 0 ≤ U → dR' ≤ dR →
    ModelS.q s dR' F U ≤ ModelS.q s dR F U)

end PiZip
