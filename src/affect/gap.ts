/**
 * During–after gap (#114) — how a memory FELT at capture versus how it
 * TURNED OUT, computed on read, never stored as a conclusion.
 *
 * `during` is the affect valence at the capture moment (#105 rows, tagged
 * negative memories, tagged event nodes). `after` is the settled six-point
 * human outcome mapped onto the same signed axis (`2·outcome − 1`,
 * matching the edge-reinforcement convention).
 *
 * Both directions carry information, and they are not symmetric in value:
 *   gap < 0 — felt better than it turned out. "Felt fine, was waste":
 *             the system was confident and wrong — the more valuable
 *             lesson, and the one prioritized replay should surface first.
 *   gap > 0 — felt worse than it turned out. The reading was too
 *             pessimistic; calibration information, lower stakes.
 *
 * |gap| is the SURPRISE of the episode — the replay key the dream path
 * orders by within each sign class (#114's re-appraisal half): all gap < 0
 * episodes replay first, each class in descending surprise.
 */

export interface DuringAfterGap {
  /** Signed: after − during, in [-2, 2]. */
  readonly gap: number
  /** |gap| — the replay-priority key. */
  readonly surprise: number
  /** The settled outcome on the signed axis, in [-1, 1]. */
  readonly after: number
  /** The capture-moment valence, clamped to [-1, 1]. */
  readonly during: number
}

function clampSigned(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(-1, value)) : 0
}

/**
 * Compute the gap from a capture-moment valence and a settled six-point
 * outcome in [0, 1]. Returns null when either side is missing or junk —
 * a gap only exists once BOTH readings exist.
 */
export function computeDuringAfterGap(
  duringValence: number | null | undefined,
  settledOutcome: number | null | undefined,
): DuringAfterGap | null {
  if (duringValence === null || duringValence === undefined || !Number.isFinite(duringValence)) {
    return null
  }
  if (
    settledOutcome === null ||
    settledOutcome === undefined ||
    !Number.isFinite(settledOutcome) ||
    settledOutcome < 0 ||
    settledOutcome > 1
  ) {
    return null
  }
  const during = clampSigned(duringValence)
  const after = 2 * settledOutcome - 1
  const gap = after - during
  return { gap, surprise: Math.abs(gap), after, during }
}
