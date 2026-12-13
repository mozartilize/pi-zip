import PiZip.Statements.R2

namespace PiZip

/- Exact rational rows for Model S, prices in dollars per million tokens and sizes in thousands
(both scales cancel from every comparison). Opus-like target: write 6.25, read 0.5, output 25. -/
def sOpus (B A H E : ℚ) : ModelS.Switch ℚ := ⟨B, A, H, 25 / 4, 1 / 2, 25 / 4, 1 / 2, 25, E⟩

-- 295K held, 43K compacted, no reusable prefix, READY summary: gain = 6.25·(295 − 43).
#guard ModelS.gain (sOpus 295 43 0 0) = 1575
#guard ModelS.holdFirst (sOpus 295 43 0 0) - ModelS.compactFirst (sOpus 295 43 0 0) = 1575
-- Q with ΔR = 3/4, F = 9K fresh, U = 0.8K output: 3/4 · (0.5·43 + 6.25·9 + 25·0.8).
#guard ModelS.q (sOpus 295 43 0 0) (3 / 4) 9 (4 / 5) = 3 / 4 * (43 / 2 + 225 / 4 + 20)
#guard ModelS.q (sOpus 295 43 0 0) (3 / 4) 9 (4 / 5) < ModelS.gain (sOpus 295 43 0 0)
-- A fully reusable prefix (H = B) bills the held view at the read price only.
#guard ModelS.holdFirst (sOpus 295 43 295 0) = 1 / 2 * 295
-- A zero-price target: gain is never positive.
#guard ModelS.gain (⟨295, 43, 0, 0, 0, 0, 0, 0, 0⟩ : ModelS.Switch ℚ) = 0
-- Double write with a READY summary: saving = gain + (wC − rC)·A.
#guard ModelS.holdThenCompact (sOpus 295 43 0 0) 0 - ModelS.compactThenRead (sOpus 295 43 0 0)
  = 1575 + (25 / 4 - 1 / 2) * 43

noncomputable def sWitness : ModelS.Switch ℝ := ⟨10, 2, 0, 5, 1 / 2, 5, 1 / 2, 25, 0⟩

theorem sWitness_valid : ModelS.Valid sWitness := by
  norm_num [ModelS.Valid, sWitness]

theorem T11_i_nonvacuous : ∃ s : ModelS.Switch ℝ, ModelS.Valid s :=
  ⟨sWitness, sWitness_valid⟩

theorem T11_ii_nonvacuous : ∃ (s : ModelS.Switch ℝ) (dR F U R : ℝ) (N : ℕ),
    ModelS.Valid s ∧ 0 ≤ dR ∧ 0 ≤ F ∧ 0 ≤ U ∧ 0 ≤ R ∧ 1 ≤ N ∧
    R ≤ ModelS.q s dR F U ∧ s.rC * s.A ≤ s.rH * s.B ∧
    ModelS.compacts False True True s (ModelS.q s dR F U) := by
  refine ⟨sWitness, 3 / 4, 1, 0, 1, 3, sWitness_valid, ?_⟩
  norm_num [ModelS.q, ModelS.recoveryRequestCost, ModelS.compacts, ModelS.gain, ModelS.gross, sWitness]

theorem T11_iii_nonvacuous : ∃ (s : ModelS.Switch ℝ) (Elater : ℝ),
    ModelS.Valid s ∧ 0 ≤ Elater ∧ s.rC ≤ s.wC ∧ s.E = 0 ∧ s.rC ≤ s.rH ∧ s.rC ≤ s.wH ∧
    0 < s.rC * (s.B - s.A) := by
  refine ⟨sWitness, 0, sWitness_valid, ?_⟩
  norm_num [sWitness]

theorem T11_iv_nonvacuous : ∃ (s : ModelS.Switch ℝ) (Q : ℝ),
    ModelS.Valid s ∧ 0 ≤ Q ∧ s.wH = 0 := by
  refine ⟨⟨10, 2, 0, 0, 0, 0, 0, 0, 0⟩, 0, ?_⟩
  norm_num [ModelS.Valid]

theorem T11_v_nonvacuous : ∃ (s : ModelS.Switch ℝ) (Q : ℝ),
    ModelS.Valid s ∧ 0 ≤ Q ∧ ModelS.compacts False True True s Q := by
  refine ⟨sWitness, 1, sWitness_valid, ?_⟩
  norm_num [ModelS.compacts, ModelS.gain, ModelS.gross, sWitness]

end PiZip
