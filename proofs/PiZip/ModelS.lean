import Mathlib

namespace PiZip
namespace ModelS

/-- One cold switch to a target model with room left, priced on the target's registry rates.
Sizes are target tokens after folds; prices are dollars per token (src/model-switch.ts `switchValue`):
`B` = `before` (the view sent if the switch holds), `A` = `after` (the view sent if it compacts now),
`H` = `overlap` (target prefix still reusable inside its TTL), `wH`/`rH` = write/read price at B's tier,
`wC`/`rC`/`oC` = write/read/output price at A's tier, `E` = `extraWriterUsd` (0 when the summary is READY
or its producer is already running). -/
structure Switch (K : Type*) where
  B : K
  A : K
  H : K
  wH : K
  rH : K
  wC : K
  rC : K
  oC : K
  E : K

def Valid [Field K] [LinearOrder K] [IsStrictOrderedRing K] (s : Switch K) : Prop :=
  0 ≤ s.A ∧ s.A ≤ s.B ∧ 0 ≤ s.H ∧ s.H ≤ s.B ∧
  0 ≤ s.wH ∧ 0 ≤ s.rH ∧ 0 ≤ s.wC ∧ 0 ≤ s.rC ∧ 0 ≤ s.oC ∧ 0 ≤ s.E

/-- First request on the target if the switch holds: the reusable prefix is billed at the cheaper
of read and write, the rest of the held view is written. -/
def holdFirst [Field K] [LinearOrder K] (s : Switch K) : K :=
  s.wH * (s.B - s.H) + min s.wH s.rH * s.H

/-- First request if it compacts now: the compacted view is written, plus any new summary call. -/
def compactFirst [Field K] (s : Switch K) : K := s.wC * s.A + s.E

/-- `grossUsd` in `switchValue`, before the dollar scale. -/
def gross [Field K] [LinearOrder K] (s : Switch K) : K :=
  s.wH * s.B - s.wC * s.A - max 0 (s.wH - s.rH) * s.H

/-- `gainUsd`: gross first-request saving minus the extra writer cost. -/
def gain [Field K] [LinearOrder K] (s : Switch K) : K := gross s - s.E

/-- `recoveryRequestUsd`: one recovery request on the compacted view, with `F` fresh input
tokens and `U` output tokens. -/
def recoveryRequestCost [Field K] (s : Switch K) (F U : K) : K :=
  s.rC * s.A + s.wC * F + s.oC * U

/-- `qUsd` = ΔR × `recoveryRequestUsd`. -/
def q [Field K] (s : Switch K) (dR F U : K) : K := dR * recoveryRequestCost s F U

/-- The runtime decision (src/run-fork.ts `switchGate`, `allowSwitchReady`, `waitForSwitch`) on a
calibrated, finite price. `above` = the summaryGate that turn_end uses; `optIn` =
PI_ZIP_SWITCH_BELOW_THRESHOLD=1; `current` = the summary's digest is current. Above the threshold
any positive gain compacts, a stale or partial digest included; below it only with the opt-in, a
current digest, and a gain above `Q`. -/
def compacts [Field K] [LinearOrder K] (above optIn current : Prop) (s : Switch K) (Q : K) : Prop :=
  (above ∧ 0 < gain s) ∨ (¬ above ∧ optIn ∧ current ∧ Q < gain s)

/-- N requests on the target with no later compaction. Later requests read the held view `B` at
`rH` or the compacted view `A` at `rC`; their new tokens are common to both paths and cancel. -/
def holdCost [Field K] [LinearOrder K] (s : Switch K) (N : ℕ) : K :=
  holdFirst s + ((N : K) - 1) * (s.rH * s.B)

/-- The same horizon after compacting now; `R` is the realized extra recovery cost. -/
def compactCost [Field K] (s : Switch K) (N : ℕ) (R : K) : K :=
  compactFirst s + ((N : K) - 1) * (s.rC * s.A) + R

/-- Above the threshold, holding is not holding forever: turn_end applies the same summary after
request 1 (paying `Elater` for it, 0 when it is already written) and request 2 writes the compacted
view. Both paths then share one compacted state, so every later request cancels. -/
def holdThenCompact [Field K] [LinearOrder K] (s : Switch K) (Elater : K) : K :=
  holdFirst s + Elater + s.wC * s.A

/-- Compacting now: request 2 reads the compacted view its first request wrote. -/
def compactThenRead [Field K] (s : Switch K) : K := compactFirst s + s.rC * s.A

end ModelS
end PiZip
