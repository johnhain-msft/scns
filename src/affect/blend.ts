/**
 * Five-corner blend (#112) — the state projected onto five shares that
 * always sum to 1, and the dial interpolation those shares drive (#106
 * wires actual dials; the math and its two guarantees live here).
 *
 * The five handles name the corners of the valence/arousal plane relative
 * to the REST POINT (the repository mood's valence, arousal 0):
 *
 *   rest     nothing notable is happening (at the rest point)
 *   flow     pleasant and activated
 *   settled  pleasant and calm
 *   alarm    unpleasant and activated
 *   stuck    unpleasant and calm
 *
 * Two guarantees, both property-tested and both by construction:
 *
 *  1. AT REST EVERY DIAL READS EXACTLY ITS DEFAULT. At the rest point the
 *     blend is {rest: 1, everything else: 0}, so the weighted average IS
 *     the rest setting — today's default.
 *  2. A DIAL CAN NEVER LEAVE THE RANGE ITS FIVE SETTINGS SPAN. The shares
 *     are a convex combination (each ≥ 0, summing to 1), so the weighted
 *     average interpolates between chosen settings and cannot invent a new
 *     one.
 *
 * Geometry: x is how far valence has moved from rest toward its wall on
 * the side it moved (0..1), y is arousal (rest arousal is always 0).
 * rest = (1−x)(1−y); the corner on the current valence side gets x·y; the
 * calm handle on that side gets x(1−y); pure activation with no valence
 * displacement, (1−x)·y, splits evenly between the two activated corners —
 * activation at neutral valence is genuinely ambiguous between them.
 */

export interface AffectShares {
  readonly rest: number
  readonly flow: number
  readonly settled: number
  readonly alarm: number
  readonly stuck: number
}

/** Five human-set values for one dial; `rest` is today's default. */
export interface DialSettings {
  readonly rest: number
  readonly flow: number
  readonly settled: number
  readonly alarm: number
  readonly stuck: number
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

function clampSigned(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(-1, value)) : 0
}

/**
 * Project (valence, arousal) onto the five shares, relative to a rest
 * valence (the repository mood; 0 when none). Total is exactly 1 up to
 * floating-point addition; every share is ≥ 0.
 */
export function blendShares(valence: number, arousal: number, restValence = 0): AffectShares {
  const v = clampSigned(valence)
  const rest = clampSigned(restValence)
  const y = clamp01(arousal)

  // Displacement from rest, normalized by the room available on that side,
  // so a mood sitting at −0.5 still reaches x=1 at the −1 wall.
  const pleasant = v >= rest
  const room = pleasant ? 1 - rest : rest - -1
  const x = room <= 0 ? 0 : clamp01(Math.abs(v - rest) / room)

  const restShare = (1 - x) * (1 - y)
  const cornerShare = x * y
  const calmShare = x * (1 - y)
  const activationShare = (1 - x) * y

  return {
    rest: restShare,
    flow: (pleasant ? cornerShare : 0) + activationShare / 2,
    settled: pleasant ? calmShare : 0,
    alarm: (pleasant ? 0 : cornerShare) + activationShare / 2,
    stuck: pleasant ? 0 : calmShare,
  }
}

/**
 * Fold-v3 blend (#132 finding 4) — same geometry, sharpened displacement.
 *
 * Under the v2 blend, `rest = (1−x)(1−y)` dominates every state whose
 * displacement is under half of each axis — exactly the mid-intensity
 * states the dials were designed for, so they barely left their rest
 * setting. v3 sharpens the valence displacement with a square root before
 * combining (x→√x; arousal stays linear), which moves share mass out of
 * rest at mid intensities while preserving BOTH guarantees by
 * construction: at the rest point x=0 so rest is still exactly 1−y at
 * zero arousal (guarantee 1: exactly 1), and the
 * four-term product partition still sums to 1 with every share ≥ 0
 * (guarantee 2's convexity). Selected alongside fold v3; v2 callers keep
 * `blendShares` untouched.
 */
export function blendSharesV3(valence: number, arousal: number, restValence = 0): AffectShares {
  const v = clampSigned(valence)
  const rest = clampSigned(restValence)
  const y0 = clamp01(arousal)

  const pleasant = v >= rest
  const room = pleasant ? 1 - rest : rest - -1
  const x0 = room <= 0 ? 0 : clamp01(Math.abs(v - rest) / room)

  // Sharpen the VALENCE displacement only: sharpening arousal too turned
  // habituated low-arousal grinds (the alarm→stuck shift) back into alarm.
  const x = Math.sqrt(x0)
  const y = y0

  const restShare = (1 - x) * (1 - y)
  const cornerShare = x * y
  const calmShare = x * (1 - y)
  const activationShare = (1 - x) * y

  return {
    rest: restShare,
    flow: (pleasant ? cornerShare : 0) + activationShare / 2,
    settled: pleasant ? calmShare : 0,
    alarm: (pleasant ? 0 : cornerShare) + activationShare / 2,
    stuck: pleasant ? 0 : calmShare,
  }
}

/** The live dial value: the share-weighted average of the five settings.
 *  The final clamp makes guarantee 2 EXACT rather than exact-up-to-ulp:
 *  the shares sum to 1 algebraically, but floating-point addition can
 *  drift by an ulp, and the contract is "never outside the span", not
 *  "never outside the span except for rounding". */
export function dialValue(shares: AffectShares, settings: DialSettings): number {
  const raw =
    shares.rest * settings.rest +
    shares.flow * settings.flow +
    shares.settled * settings.settled +
    shares.alarm * settings.alarm +
    shares.stuck * settings.stuck
  const lo = Math.min(
    settings.rest,
    settings.flow,
    settings.settled,
    settings.alarm,
    settings.stuck,
  )
  const hi = Math.max(
    settings.rest,
    settings.flow,
    settings.settled,
    settings.alarm,
    settings.stuck,
  )
  return Math.min(hi, Math.max(lo, raw))
}
