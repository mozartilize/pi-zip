import PiZip.Statements.R3
import PiZip.Proofs.T11

namespace PiZip

theorem T12_i_proof : PiZip.T12_i := by
  intro s l k
  have h := T11.first_difference s
  unfold ModelS.holdUntil ModelS.compactThrough
  linear_combination h

theorem T12_ii_proof : PiZip.T12_ii := by
  intro s l optIn current Q k _ _ hOA hE hrw hread hk hc
  have hg : 0 < ModelS.gain s := by
    rcases hc with ⟨_, h⟩ | ⟨hn, _⟩
    · exact h
    · exact (hn trivial).elim
  have hid := T12_i_proof s l k
  have hk' : (0 : ℝ) ≤ (k : ℝ) - 1 := by
    have : (1 : ℝ) ≤ (k : ℝ) := by exact_mod_cast hk
    linarith
  have h1 : 0 ≤ ((k : ℝ) - 1) * (s.rH * s.B - s.rC * s.A) := mul_nonneg hk' (sub_nonneg.mpr hread)
  have h2 : 0 ≤ (s.wC - s.rC) * (s.A - l.O) := mul_nonneg (sub_nonneg.mpr hrw) (sub_nonneg.mpr hOA)
  linarith

theorem T12_iii_proof : PiZip.T12_iii := by
  intro r w g B A k hr hrw hg hA hAB hk
  unfold ModelS.firesAt ModelS.guardOk
  have hkpos : (1 : ℝ) ≤ (k : ℝ) := by exact_mod_cast hk
  have hD : (B + (k : ℝ) * g) - (A + (k : ℝ) * g) = B - A := by ring
  have hrent : ((k : ℝ) - 1) * (B - A) + (B - A) = (k : ℝ) * (B - A) := by ring
  rw [hD, hrent]
  have hAk : 0 < A + (k : ℝ) * g := by
    have := mul_nonneg (by linarith : (0 : ℝ) ≤ (k : ℝ)) hg
    linarith
  have hK : 0 < (w - r) * (A + (k : ℝ) * g) := mul_pos (by linarith) hAk
  have hnk : ¬ (w - r) * (A + (k : ℝ) * g) ≤ 0 := not_le.mpr hK
  have hden : 0 < 2 * max g 1 := by
    have := le_max_right g 1
    linarith
  have hlt : A + (k : ℝ) * g < B + (k : ℝ) * g := by linarith
  have hlaw : (w - r) * (A + (k : ℝ) * g) ≤ r * (B - A) ^ 2 / (2 * max g 1) ↔
      2 * max g 1 * ((w - r) * (A + (k : ℝ) * g)) ≤ r * (B - A) ^ 2 := by
    rw [le_div_iff₀ hden]
    constructor <;> intro h <;> linarith
  have h10 : (w - r) * (A + (k : ℝ) * g) / 10 ≤ r * ((k : ℝ) * (B - A)) ↔
      (w - r) * (A + (k : ℝ) * g) ≤ 10 * r * (k : ℝ) * (B - A) := by
    rw [div_le_iff₀ (by norm_num : (0 : ℝ) < 10)]
    constructor <;> intro h <;> linarith
  constructor
  · rintro ⟨-, -, h | h | ⟨hl, h10'⟩⟩
    · exact absurd h hnk
    · left
      linarith
    · right
      refine ⟨?_, h10.mp h10'⟩
      rcases hl with hl | hl
      · exact absurd hl hnk
      · exact hlaw.mp hl
  · rintro (h | ⟨hl, h10'⟩)
    · exact ⟨hr, hlt, Or.inr (Or.inl (by linarith))⟩
    · exact ⟨hr, hlt, Or.inr (Or.inr ⟨Or.inr (hlaw.mpr hl), h10.mpr h10'⟩)⟩

/-- The claim fails on the shape the integration test replays: 660,513 held, 412,728 compacted, explicit 5-minute
class prices (r = 0.1, w = 1.25) and 2,500 tokens of growth. turn_end accepts that cut after request 2, not 1
(Sanity3 `fixture_fires_at_2`). -/
theorem T12_iv_false : ¬ PiZip.T12_iv := by
  intro h
  have := h (1 / 10) (5 / 4) 2500 660513 412728
    (by norm_num) (by norm_num) (by norm_num) (by norm_num) (by norm_num) (by norm_num)
  unfold ModelS.firesAt ModelS.guardOk at this
  rw [max_eq_left (by norm_num : (1 : ℝ) ≤ 2500)] at this
  norm_num at this

end PiZip
