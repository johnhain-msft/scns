/**
 * Five-corner blend (#112) — the two dial guarantees, property-tested:
 *   1. at rest, every dial reads EXACTLY today's default;
 *   2. a dial can never leave the range its five settings span.
 * No property-testing library in the tree, so the sweep is a full grid
 * plus a deterministic LCG flood (same discipline as the report's own
 * verification of the sketch).
 */

import { describe, it, expect } from 'vitest'
import { blendShares, dialValue, type DialSettings } from '../../../src/affect/blend.js'

/** Deterministic LCG so the flood is reproducible. */
function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function shareValues(shares: ReturnType<typeof blendShares>): number[] {
  return [shares.rest, shares.flow, shares.settled, shares.alarm, shares.stuck]
}

describe('blendShares', () => {
  it('is a convex combination over the full grid (incl. shifted rest points)', () => {
    for (let vi = -10; vi <= 10; vi++) {
      for (let ai = 0; ai <= 10; ai++) {
        for (const rest of [-0.9, -0.5, 0, 0.4, 0.9]) {
          const shares = blendShares(vi / 10, ai / 10, rest)
          const values = shareValues(shares)
          for (const s of values) expect(s).toBeGreaterThanOrEqual(0)
          expect(values.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9)
        }
      }
    }
  })

  it('at the rest point the blend is exactly {rest: 1}', () => {
    for (const rest of [-0.9, -0.5, 0, 0.4, 0.9]) {
      const shares = blendShares(rest, 0, rest)
      expect(shares.rest).toBe(1)
      expect(shares.flow).toBe(0)
      expect(shares.settled).toBe(0)
      expect(shares.alarm).toBe(0)
      expect(shares.stuck).toBe(0)
    }
  })

  it('names the corners correctly at the extremes', () => {
    expect(blendShares(1, 1).flow).toBe(1)
    expect(blendShares(1, 0).settled).toBe(1)
    expect(blendShares(-1, 1).alarm).toBe(1)
    expect(blendShares(-1, 0).stuck).toBe(1)
  })

  it('pure activation at neutral valence splits between the activated corners', () => {
    const shares = blendShares(0, 1)
    expect(shares.flow).toBeCloseTo(0.5, 10)
    expect(shares.alarm).toBeCloseTo(0.5, 10)
    expect(shares.rest).toBe(0)
  })

  it('a shifted rest point re-anchors the plane (mood −0.5 still reaches both walls)', () => {
    expect(blendShares(-1, 0, -0.5).stuck).toBe(1)
    expect(blendShares(1, 0, -0.5).settled).toBe(1)
    expect(blendShares(-0.5, 0, -0.5).rest).toBe(1)
  })

  it('sanitizes junk inputs to a valid combination', () => {
    for (const [v, a, r] of [
      [NaN, 0.5, 0],
      [0.5, NaN, 0],
      [Infinity, -Infinity, NaN],
      [2, 9, -3],
    ]) {
      const values = shareValues(blendShares(v!, a!, r!))
      for (const s of values) {
        expect(Number.isFinite(s)).toBe(true)
        expect(s).toBeGreaterThanOrEqual(0)
      }
      expect(values.reduce((x, y) => x + y, 0)).toBeCloseTo(1, 9)
    }
  })
})

describe('dialValue — the two guarantees', () => {
  const GATE: DialSettings = { rest: 0.7, flow: 0.7, settled: 0.7, alarm: 0.74, stuck: 0.756 }

  it('guarantee 1: at rest every dial reads EXACTLY its default', () => {
    for (const rest of [-0.9, 0, 0.6]) {
      const shares = blendShares(rest, 0, rest)
      expect(dialValue(shares, GATE)).toBe(GATE.rest)
    }
  })

  it('guarantee 2: never outside the span, over a 100k deterministic flood', () => {
    // plain comparisons in the hot loop — per-iteration expect() calls are
    // slow enough to time the flood out under full-suite load
    const rand = lcg(42)
    for (let i = 0; i < 100_000; i++) {
      const shares = blendShares(rand() * 2 - 1, rand(), rand() * 1.8 - 0.9)
      const settings: DialSettings = {
        rest: rand() * 10 - 5,
        flow: rand() * 10 - 5,
        settled: rand() * 10 - 5,
        alarm: rand() * 10 - 5,
        stuck: rand() * 10 - 5,
      }
      const value = dialValue(shares, settings)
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
      if (value < lo || value > hi) {
        throw new Error(`dial ${value} escaped [${lo}, ${hi}] at iteration ${i}`)
      }
    }
    expect(true).toBe(true)
  })

  it('interpolates monotonically toward a corner as the state moves there', () => {
    const atRest = dialValue(blendShares(0, 0), GATE)
    const halfway = dialValue(blendShares(-0.5, 0.5), GATE)
    const atAlarm = dialValue(blendShares(-1, 1), GATE)
    expect(atRest).toBe(0.7)
    expect(halfway).toBeGreaterThan(atRest)
    expect(atAlarm).toBe(GATE.alarm)
    expect(halfway).toBeLessThan(atAlarm)
  })
})
