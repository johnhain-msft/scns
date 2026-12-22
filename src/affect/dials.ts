/**
 * Affect dials (#106) — the five-point tables that let the session state
 * move a handful of EXISTING control points, inside bounds a human chose.
 * Built DARK: the gain parameter defaults to 0, where every dial reads
 * exactly today's value (golden-tested); raising it is a human decision
 * gated on offline evidence, not something this code ever does itself.
 *
 * Dials are applied as a DELTA FROM REST on top of whatever the call site
 * already resolved (constants, env overrides): the rest point tracks the
 * operator's configuration instead of fighting it, guarantee 1 (gain 0 ⇒
 * byte-identical) holds relative to the LIVE default, and guarantee 2
 * becomes "the base never moves by more than the span the five settings
 * declare" — enforced with a final clamp at the apply seam.
 *
 * Bounds live HERE, in code review — not in config (#106 acceptance).
 * No dial output ever feeds back into the state itself: dials read
 * shares, the fold reads events; the two never meet in a loop.
 */

import { dialValue, type AffectShares, type DialSettings } from './blend.js'

export interface AffectDial {
  readonly name: string
  readonly settings: DialSettings
}

/** Gain ∈ [0, 1]; 0 (the default) means every dial reads its base exactly. */
export const AFFECT_GAIN_DEFAULT = 0

/** Parse the operator's gain (SCNS_AFFECT_GAIN). Junk, absent, or
 *  out-of-range input degrades to the dark default, never to a throw. */
export function resolveGain(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return AFFECT_GAIN_DEFAULT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return AFFECT_GAIN_DEFAULT
  return Math.min(1, Math.max(0, parsed))
}

/**
 * GATE OOS threshold (report §4): rises toward the measured 10th
 * percentile (0.756) as alarm/stuck grow — a degraded session lowers the
 * bar for asking. The two-asks session cap is untouched by this dial.
 */
export const GATE_OOS_THRESHOLD_DIAL: AffectDial = {
  name: 'gate-oos-threshold',
  settings: { rest: 0.7, flow: 0.7, settled: 0.7, alarm: 0.74, stuck: 0.756 },
}

/** Briefing token budget: leaner in flow, deeper when stuck (report §4). */
export const BRIEFING_BUDGET_DIAL: AffectDial = {
  name: 'briefing-token-budget',
  settings: { rest: 3400, flow: 3200, settled: 3400, alarm: 3400, stuck: 3550 },
}

/** Negative-rule injection floor: more learned "avoid" rules circulate
 *  when the state is degraded — the moments the guardrails exist for. */
export const GUARDRAIL_FLOOR_DIAL: AffectDial = {
  name: 'guardrail-floor',
  settings: { rest: 3, flow: 3, settled: 3, alarm: 5, stuck: 4 },
}

/**
 * Suggestion auto-approve threshold, driven by the REPOSITORY MOOD
 * (stricter when the mood is negative). Declared here so the five points
 * sit in code review with the others; its call site is the weekly review
 * and is wired when that path becomes state-aware.
 */
export const AUTO_APPROVE_DIAL: AffectDial = {
  name: 'suggest-auto-approve-threshold',
  settings: { rest: 0.85, flow: 0.85, settled: 0.85, alarm: 0.92, stuck: 0.92 },
}

/**
 * Apply one dial to the call site's live base value:
 *
 *   base + gain · (dialValue(shares) − rest)
 *
 * clamped so the result never leaves [base + (min − rest), base + (max −
 * rest)] — the five settings bound the MOVEMENT, whatever the base is.
 * gain 0 returns base EXACTLY (no floating-point residue: the delta is
 * multiplied by a literal 0 and the clamp window contains base).
 */
export function applyDial(
  base: number,
  dial: AffectDial,
  shares: AffectShares,
  gain: number,
): number {
  const g = Number.isFinite(gain) ? Math.min(1, Math.max(0, gain)) : 0
  if (g === 0) return base
  const { settings } = dial
  const delta = dialValue(shares, settings) - settings.rest
  const lo =
    base +
    Math.min(settings.rest, settings.flow, settings.settled, settings.alarm, settings.stuck) -
    settings.rest
  const hi =
    base +
    Math.max(settings.rest, settings.flow, settings.settled, settings.alarm, settings.stuck) -
    settings.rest
  return Math.min(hi, Math.max(lo, base + g * delta))
}
