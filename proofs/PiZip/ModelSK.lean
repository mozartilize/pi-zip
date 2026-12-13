import PiZip.ModelS

namespace PiZip
namespace ModelS

/-- turn_end applying the switch's cut after held requests (src/run.ts turn_end, src/core.ts decideTurnEnd).
`O` = the fixed prefix (system prompt, tools), which the rewrite still reads from cache; `Elater` = the summary
call turn_end pays then (0 when the summary is READY or its producer already runs). -/
structure Later (K : Type*) where
  O : K
  Elater : K

/-- Hold, then turn_end applies the cut after request k: request 1 sends the held view, requests 2..k read it,
request k+1 writes the compacted view past O and reads O. New tokens of each request are the same on both paths
and cancel, so they are left out. -/
def holdUntil [Field K] [LinearOrder K] (s : Switch K) (l : Later K) (k : ℕ) : K :=
  holdFirst s + ((k : K) - 1) * (s.rH * s.B) + l.Elater + s.wC * (s.A - l.O) + s.rC * l.O

/-- Compact now: request 1 writes the compacted view, requests 2..k+1 read it. -/
def compactThrough [Field K] (s : Switch K) (k : ℕ) : K :=
  compactFirst s + (k : K) * (s.rC * s.A)

/-- turn_end's application guard, src/plan.ts `guardTerms` over `lawTerms` with T = A, at a warm cache (P = 1)
and below the room (η = 0). `r`, `w` = the law's read and write prices, `g` = its growth estimate, `B` = the held
view, `A` = the compacted view, `rent` = the accumulated rent:
`lawTerms` refuses unless A < B and r > 0, and sets K = (w − r)·A, gain = r·(B − A)²/(2·max(g, 1));
`guardTerms` then accepts iff K ≤ 0, or r·(rent + D) ≥ K, or (the law accepts and r·(rent + D) ≥ K/10). -/
def guardOk [Field K] [LinearOrder K] (r w g B A rent : K) : Prop :=
  0 < r ∧ A < B ∧
    ((w - r) * A ≤ 0 ∨ (w - r) * A ≤ r * (rent + (B - A)) ∨
      (((w - r) * A ≤ 0 ∨ (w - r) * A ≤ r * (B - A) ^ 2 / (2 * max g 1)) ∧
        (w - r) * A / 10 ≤ r * (rent + (B - A))))

/-- What turn_end tests after held request k on the target (src/model-switch.ts `turnEndWithin`): k requests of
growth on both views, and the rent each skipped warm turn_end added (B − A each, src/core.ts decideEdits `rentNext`)
since the cold first request reset it (src/run.ts `context`), (k − 1)·(B − A). -/
def firesAt [Field K] [LinearOrder K] (r w g B A : K) (k : ℕ) : Prop :=
  guardOk r w g (B + (k : K) * g) (A + (k : K) * g) (((k : K) - 1) * (B - A))

end ModelS
end PiZip
