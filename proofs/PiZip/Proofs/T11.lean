import PiZip.Statements.R2

namespace PiZip

namespace T11

open ModelS

/-- The prefix credit: billing H at min(w, r) is billing it at w minus max(0, w − r). -/
theorem hold_first_eq (s : Switch ℝ) :
    holdFirst s = s.wH * s.B - max 0 (s.wH - s.rH) * s.H := by
  unfold holdFirst
  rcases le_total s.wH s.rH with h | h
  · rw [min_eq_left h, max_eq_left (sub_nonpos.mpr h)]
    ring
  · rw [min_eq_right h, max_eq_right (sub_nonneg.mpr h)]
    ring

theorem first_difference (s : Switch ℝ) :
    holdFirst s - compactFirst s = gain s := by
  rw [hold_first_eq]
  unfold compactFirst gain gross
  ring

theorem below_gain {s : Switch ℝ} {optIn current : Prop} {Q : ℝ}
    (h : compacts False optIn current s Q) : Q < gain s := by
  rcases h with ⟨hf, _⟩ | ⟨_, _, _, hq⟩
  · exact hf.elim
  · exact hq

theorem recovery_nonneg (s : Switch ℝ) (hs : Valid s) {F U : ℝ} (hF : 0 ≤ F) (hU : 0 ≤ U) :
    0 ≤ recoveryRequestCost s F U := by
  obtain ⟨hA, -, -, -, -, -, hwC, hrC, hoC, -⟩ := hs
  unfold recoveryRequestCost
  have h1 := mul_nonneg hrC hA
  have h2 := mul_nonneg hwC hF
  have h3 := mul_nonneg hoC hU
  linarith

/-- Holding pays the held view at the cheaper rate at least once, so the first request alone
costs at least min(w, r)·B. -/
theorem hold_first_ge (s : Switch ℝ) (hs : Valid s) :
    min s.wH s.rH * s.B ≤ holdFirst s := by
  obtain ⟨-, -, hH, hHB, -, -, -, -, -, -⟩ := hs
  unfold holdFirst
  have hm : min s.wH s.rH ≤ s.wH := min_le_left _ _
  have := mul_le_mul_of_nonneg_right hm (sub_nonneg.mpr hHB)
  nlinarith

end T11

theorem T11_i_proof : PiZip.T11_i := by
  intro s _
  exact T11.first_difference s

theorem T11_ii_proof : PiZip.T11_ii := by
  intro s optIn current dR F U R N _ _ _ _ _ hN hR hread
  have hN' : (0 : ℝ) ≤ (N : ℝ) - 1 := by
    have : (1 : ℝ) ≤ (N : ℝ) := by exact_mod_cast hN
    linarith
  have hlater : 0 ≤ ((N : ℝ) - 1) * (s.rH * s.B - s.rC * s.A) :=
    mul_nonneg hN' (sub_nonneg.mpr hread)
  have hdiff := T11.first_difference s
  refine ⟨fun hc => ?_, fun hc hopt hcur => ?_⟩
  · have hg := T11.below_gain hc
    unfold ModelS.compactCost ModelS.holdCost
    nlinarith
  · have hle : ¬ ModelS.q s dR F U < ModelS.gain s := fun hq =>
      hc (Or.inr ⟨not_false, hopt, hcur, hq⟩)
    unfold ModelS.compactCost ModelS.holdCost
    push_cast
    linarith [not_lt.mp hle]

theorem T11_iii_proof : PiZip.T11_iii := by
  intro s Elater hs hE
  have hid : ModelS.holdThenCompact s Elater - ModelS.compactThenRead s =
      ModelS.gain s + Elater + (s.wC - s.rC) * s.A := by
    have := T11.first_difference s
    unfold ModelS.holdThenCompact ModelS.compactThenRead
    unfold ModelS.compactFirst at this ⊢
    linarith
  refine ⟨hid, fun hrw => ?_, fun hE0 hrr hrw => ?_⟩
  · rw [hid]
    have := mul_nonneg (sub_nonneg.mpr hrw) hs.1
    linarith
  · have hge := T11.hold_first_ge s hs
    have hmin : s.rC ≤ min s.wH s.rH := le_min hrw hrr
    have hB : 0 ≤ s.B := le_trans hs.1 hs.2.1
    have hstep : s.rC * s.B ≤ min s.wH s.rH * s.B := mul_le_mul_of_nonneg_right hmin hB
    unfold ModelS.holdThenCompact ModelS.compactThenRead ModelS.compactFirst
    rw [hE0]
    nlinarith

theorem T11_iv_proof : PiZip.T11_iv := by
  intro s above optIn current Q hs hQ hw
  obtain ⟨hA, -, -, -, -, hrH, hwC, -, -, hE⟩ := hs
  have hg : ModelS.gain s ≤ 0 := by
    unfold ModelS.gain ModelS.gross
    rw [hw, zero_sub, max_eq_left (neg_nonpos.mpr hrH)]
    have := mul_nonneg hwC hA
    linarith
  rintro (⟨-, h⟩ | ⟨-, -, -, h⟩) <;> linarith

theorem T11_v_proof : PiZip.T11_v := by
  refine ⟨?_, ?_, ?_⟩
  · intro s optIn current Q Q' hQ hc
    rcases hc with ⟨hf, _⟩ | ⟨hna, hopt, hcur, hq⟩
    · exact hf.elim
    · exact Or.inr ⟨hna, hopt, hcur, lt_of_le_of_lt hQ hq⟩
  · intro s optIn current Q hQ hc
    exact Or.inl ⟨trivial, lt_of_le_of_lt hQ (T11.below_gain hc)⟩
  · intro s dR dR' F U hs hF hU hd
    unfold ModelS.q
    exact mul_le_mul_of_nonneg_right hd (T11.recovery_nonneg s hs hF hU)

end PiZip
