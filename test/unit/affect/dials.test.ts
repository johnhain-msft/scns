/**
 * Affect dials (#106) — the golden guarantee (gain 0 ⇒ every dial reads
 * its base EXACTLY), bounded movement under a deterministic flood, gain
 * parsing, and direction sanity for each declared table.
 */

import { describe, it, expect } from 'vitest'
import { blendShares } from '../../../src/affect/blend.js'
import {
  AFFECT_GAIN_DEFAULT,
  AUTO_APPROVE_DIAL,
  BRIEFING_BUDGET_DIAL,
  GATE_OOS_THRESHOLD_DIAL,
  GUARDRAIL_FLOOR_DIAL,
  applyDial,
  resolveGain,
  type AffectDial,
} from '../../../src/affect/dials.js'

const ALL_DIALS: AffectDial[] = [
  GATE_OOS_THRESHOLD_DIAL,
  BRIEFING_BUDGET_DIAL,
  GUARDRAIL_FLOOR_DIAL,
  AUTO_APPROVE_DIAL,
]

function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

describe('resolveGain', () => {
  it('defaults DARK and degrades junk to dark', () => {
    expect(AFFECT_GAIN_DEFAULT).toBe(0)
    for (const raw of [undefined, '', '  ', 'high', 'NaN', 'Infinity']) {
      expect(resolveGain(raw)).toBe(0)
    }
  })
  it('parses and clamps to [0, 1]', () => {
    expect(resolveGain('0.25')).toBe(0.25)
    expect(resolveGain('1')).toBe(1)
    expect(resolveGain('7')).toBe(1)
    expect(resolveGain('-3')).toBe(0)
  })
})

describe('applyDial — the dial guarantees at the apply seam', () => {
  it('GOLDEN: gain 0 returns the base EXACTLY, for every dial and any state', () => {
    const rand = lcg(7)
    for (const dial of ALL_DIALS) {
      for (let i = 0; i < 1_000; i++) {
        const shares = blendShares(rand() * 2 - 1, rand(), rand() * 1.8 - 0.9)
        const base = rand() * 5_000
        expect(applyDial(base, dial, shares, 0)).toBe(base)
        // junk gain is dark too, never a NaN
        expect(applyDial(base, dial, shares, NaN)).toBe(base)
      }
    }
  })

  it("every dial declares its rest point as today's default", () => {
    expect(GATE_OOS_THRESHOLD_DIAL.settings.rest).toBe(0.7)
    expect(BRIEFING_BUDGET_DIAL.settings.rest).toBe(3400)
    expect(GUARDRAIL_FLOOR_DIAL.settings.rest).toBe(3)
    expect(AUTO_APPROVE_DIAL.settings.rest).toBe(0.85)
  })

  it('BOUNDED: the base never moves by more than the declared span (50k flood)', () => {
    const rand = lcg(42)
    for (let i = 0; i < 50_000; i++) {
      const dial = ALL_DIALS[i % ALL_DIALS.length]!
      const shares = blendShares(rand() * 2 - 1, rand(), rand() * 1.8 - 0.9)
      const base = rand() * 5_000 - 1_000
      const gain = rand() * 2 - 0.5 // deliberately out of range too
      const value = applyDial(base, dial, shares, gain)
      const { settings } = dial
      const lo =
        Math.min(settings.rest, settings.flow, settings.settled, settings.alarm, settings.stuck) -
        settings.rest
      const hi =
        Math.max(settings.rest, settings.flow, settings.settled, settings.alarm, settings.stuck) -
        settings.rest
      if (value < base + lo || value > base + hi || !Number.isFinite(value)) {
        throw new Error(`dial ${dial.name} moved ${base} to ${value} at iteration ${i}`)
      }
    }
    expect(true).toBe(true)
  })

  it('direction sanity at full gain: degraded states ask sooner, brief deeper, guard harder', () => {
    const stuck = blendShares(-0.9, 0.1) // unpleasant, calm
    const alarm = blendShares(-0.9, 0.95) // unpleasant, activated
    const flow = blendShares(0.9, 0.95) // pleasant, activated
    const rest = blendShares(0, 0)

    // GATE: threshold RISES (bar for asking lowers) under stuck/alarm
    expect(applyDial(0.7, GATE_OOS_THRESHOLD_DIAL, stuck, 1)).toBeGreaterThan(0.7)
    expect(applyDial(0.7, GATE_OOS_THRESHOLD_DIAL, alarm, 1)).toBeGreaterThan(0.7)
    expect(applyDial(0.7, GATE_OOS_THRESHOLD_DIAL, rest, 1)).toBe(0.7)

    // budget: leaner in flow, deeper when stuck
    expect(applyDial(3400, BRIEFING_BUDGET_DIAL, flow, 1)).toBeLessThan(3400)
    expect(applyDial(3400, BRIEFING_BUDGET_DIAL, stuck, 1)).toBeGreaterThan(3400)

    // guardrail floor: more avoid-rules under alarm
    expect(applyDial(3, GUARDRAIL_FLOOR_DIAL, alarm, 1)).toBeGreaterThan(3)

    // auto-approve: stricter when the mood is negative
    expect(applyDial(0.85, AUTO_APPROVE_DIAL, alarm, 1)).toBeGreaterThan(0.85)
  })

  it('the dial moves the LIVE base, not the table rest (env overrides respected)', () => {
    const stuck = blendShares(-0.9, 0.1)
    const overriddenBase = 5_000 // operator set SCNS_MAGMA_MAX_TOKENS=5000
    const dialed = applyDial(overriddenBase, BRIEFING_BUDGET_DIAL, stuck, 1)
    expect(dialed).toBeGreaterThan(overriddenBase)
    expect(dialed).toBeLessThanOrEqual(overriddenBase + 150) // span above rest = 3550-3400
  })

  it('gain scales the movement continuously', () => {
    const stuck = blendShares(-0.9, 0.1)
    const atHalf = applyDial(3400, BRIEFING_BUDGET_DIAL, stuck, 0.5)
    const atFull = applyDial(3400, BRIEFING_BUDGET_DIAL, stuck, 1)
    expect(atHalf).toBeGreaterThan(3400)
    expect(atHalf - 3400).toBeCloseTo((atFull - 3400) / 2, 10)
  })
})
