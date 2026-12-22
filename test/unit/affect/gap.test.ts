/**
 * During–after gap (#114) — computed on read, never stored; |gap| is the
 * surprise key the dream path orders replay by.
 */

import { describe, it, expect } from 'vitest'
import { computeDuringAfterGap } from '../../../src/affect/gap.js'

describe('computeDuringAfterGap', () => {
  it('felt fine, turned out waste — the valuable direction', () => {
    const g = computeDuringAfterGap(0.5, 0.2)! // confident, settled as waste
    expect(g.during).toBe(0.5)
    expect(g.after).toBeCloseTo(-0.6, 10)
    expect(g.gap).toBeCloseTo(-1.1, 10)
    expect(g.surprise).toBeCloseTo(1.1, 10)
  })

  it('felt bad, turned out fine — the calibration direction', () => {
    const g = computeDuringAfterGap(-0.7, 1.0)!
    expect(g.gap).toBeCloseTo(1.7, 10)
    expect(g.surprise).toBeCloseTo(1.7, 10)
  })

  it('a reading that matched its outcome has zero surprise', () => {
    const g = computeDuringAfterGap(-0.6, 0.2)!
    expect(g.gap).toBeCloseTo(0, 10)
    expect(g.surprise).toBeCloseTo(0, 10)
  })

  it('a gap only exists once BOTH readings exist', () => {
    expect(computeDuringAfterGap(null, 0.5)).toBeNull()
    expect(computeDuringAfterGap(0.5, null)).toBeNull()
    expect(computeDuringAfterGap(undefined, undefined)).toBeNull()
  })

  it('junk never produces a gap or NaN', () => {
    expect(computeDuringAfterGap(NaN, 0.5)).toBeNull()
    expect(computeDuringAfterGap(0.5, NaN)).toBeNull()
    expect(computeDuringAfterGap(0.5, -0.1)).toBeNull()
    expect(computeDuringAfterGap(0.5, 1.1)).toBeNull()
    // an out-of-range during valence (corrupt row) clamps rather than poisons
    const g = computeDuringAfterGap(7, 1)!
    expect(g.during).toBe(1)
    expect(g.gap).toBeCloseTo(0, 10)
  })

  it('gap is always within [-2, 2]', () => {
    for (let v = -10; v <= 10; v++) {
      for (let o = 0; o <= 10; o++) {
        const g = computeDuringAfterGap(v / 5, o / 10)
        if (g) {
          expect(g.gap).toBeGreaterThanOrEqual(-2)
          expect(g.gap).toBeLessThanOrEqual(2)
        }
      }
    }
  })
})
