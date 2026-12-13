import PiZip.Statements.R3
import PiZip.Sanity2

namespace PiZip

/-- The refuting shape is not a never-fires case: turn_end accepts the cut after held request 2. -/
theorem fixture_fires_at_2 : ModelS.firesAt (1 / 10 : ℝ) (5 / 4) 2500 660513 412728 2 := by
  unfold ModelS.firesAt ModelS.guardOk
  rw [max_eq_left (by norm_num : (1 : ℝ) ≤ 2500)]
  norm_num

theorem fixture_not_at_1 : ¬ ModelS.firesAt (1 / 10 : ℝ) (5 / 4) 2500 660513 412728 1 := by
  unfold ModelS.firesAt ModelS.guardOk
  rw [max_eq_left (by norm_num : (1 : ℝ) ≤ 2500)]
  norm_num

/-- A later rewrite that reads O = 1 from cache, with a READY summary. -/
def lWitness : ModelS.Later ℝ := ⟨1, 0⟩

theorem T12_i_nonvacuous : ∃ (s : ModelS.Switch ℝ) (l : ModelS.Later ℝ) (k : ℕ),
    ModelS.Valid s ∧ 0 ≤ l.O ∧ l.O ≤ s.A ∧ 1 ≤ k :=
  ⟨sWitness, lWitness, 2, sWitness_valid, by norm_num [lWitness], by norm_num [lWitness, sWitness], le_refl _ |>.trans (by norm_num)⟩

/-- Satisfiable with a stale digest (`current` false) and without the below-threshold opt-in. -/
theorem T12_ii_nonvacuous : ∃ (s : ModelS.Switch ℝ) (l : ModelS.Later ℝ) (k : ℕ),
    ModelS.Valid s ∧ 0 ≤ l.O ∧ l.O ≤ s.A ∧ 0 ≤ l.Elater ∧ s.rC ≤ s.wC ∧ s.rC * s.A ≤ s.rH * s.B ∧ 1 ≤ k ∧
    ModelS.compacts True False False s 0 := by
  refine ⟨sWitness, lWitness, 3, sWitness_valid, ?_⟩
  norm_num [lWitness, sWitness, ModelS.compacts, ModelS.gain, ModelS.gross]

/-- Satisfiable on both sides of the equivalence: the fixture fails it at k = 1 and meets it at k = 2. -/
theorem T12_iii_nonvacuous : ∃ (r w g B A : ℝ),
    0 < r ∧ r < w ∧ 0 ≤ g ∧ 0 < A ∧ A < B ∧
    ¬ ModelS.firesAt r w g B A 1 ∧ ModelS.firesAt r w g B A 2 :=
  ⟨1 / 10, 5 / 4, 2500, 660513, 412728, by norm_num, by norm_num, by norm_num, by norm_num, by norm_num,
    fixture_not_at_1, fixture_fires_at_2⟩

theorem T12_iv_nonvacuous : ∃ (r w g B A : ℝ),
    0 < r ∧ r < w ∧ 0 ≤ g ∧ 0 < A ∧ A < B ∧ 400000 ≤ B :=
  ⟨1 / 10, 5 / 4, 2500, 660513, 412728, by norm_num, by norm_num, by norm_num, by norm_num, by norm_num, by norm_num⟩

end PiZip
