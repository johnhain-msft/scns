/**
 * Affect core (#104) — the pure fold: classification of hook payloads,
 * deterministic saturating impulses, exponential decay, and bounds that
 * hold under pathological event streams.
 */

import { describe, it, expect } from 'vitest'
import {
  AFFECT_HALF_LIFE_MS,
  classifyHookPayload,
  decayedAffectState,
  foldAffectSignal,
  initialAffectState,
  type AffectSignalKind,
} from '../../../src/affect/core.js'

const T0 = 1_700_000_000_000

describe('classifyHookPayload', () => {
  it('maps post-tool-use outcomes', () => {
    expect(classifyHookPayload({ hookEvent: 'post-tool-use', resultType: 'success' })).toBe(
      'tool-success',
    )
    expect(classifyHookPayload({ hookEvent: 'post-tool-use', resultType: 'failure' })).toBe(
      'tool-failure',
    )
    expect(classifyHookPayload({ hookEvent: 'post-tool-use', resultType: 'cancellation' })).toBe(
      'tool-cancellation',
    )
    // no outcome info (older extension) → still a sign of motion
    expect(classifyHookPayload({ hookEvent: 'post-tool-use' })).toBe('activity')
  })

  it('maps permission denials, errors, and prompts', () => {
    expect(classifyHookPayload({ hookEvent: 'pre-tool-use', permissionDecision: 'deny' })).toBe(
      'permission-denied',
    )
    expect(classifyHookPayload({ hookEvent: 'pre-tool-use' })).toBeNull()
    expect(classifyHookPayload({ hookEvent: 'error', recoverable: false })).toBe('error-fatal')
    expect(classifyHookPayload({ hookEvent: 'error', recoverable: true })).toBe('error-recoverable')
    expect(classifyHookPayload({ hookEvent: 'error' })).toBe('error-recoverable')
    expect(classifyHookPayload({ hookEvent: 'user-prompt' })).toBe('activity')
  })

  it('returns null for lifecycle events and junk', () => {
    expect(classifyHookPayload({ hookEvent: 'session-start' })).toBeNull()
    expect(classifyHookPayload({ hookEvent: 'session-end' })).toBeNull()
    expect(classifyHookPayload({})).toBeNull()
    expect(classifyHookPayload({ hookEvent: 42 as unknown as string })).toBeNull()
    expect(classifyHookPayload({ hookEvent: 'post-tool-use', resultType: { nested: true } })).toBe(
      'activity',
    )
  })
})

describe('foldAffectSignal', () => {
  it('is deterministic: same inputs, same state', () => {
    const a = foldAffectSignal(initialAffectState(T0), 'tool-failure', T0 + 1000)
    const b = foldAffectSignal(initialAffectState(T0), 'tool-failure', T0 + 1000)
    expect(a).toEqual(b)
  })

  it('moves valence in the signed direction and counts contributions', () => {
    let s = initialAffectState(T0)
    s = foldAffectSignal(s, 'tool-failure', T0 + 1)
    expect(s.valence).toBeLessThan(0)
    expect(s.counts.failures).toBe(1)
    s = foldAffectSignal(s, 'permission-denied', T0 + 2)
    expect(s.counts.denials).toBe(1)
    s = foldAffectSignal(s, 'error-fatal', T0 + 3)
    expect(s.counts.errors).toBe(1)
    const atFailure = s.valence
    s = foldAffectSignal(s, 'tool-success', T0 + 4)
    expect(s.valence).toBeGreaterThan(atFailure)
    expect(s.counts.events).toBe(4)
  })

  it('activity raises arousal without touching valence direction', () => {
    const s = foldAffectSignal(initialAffectState(T0), 'activity', T0 + 1)
    expect(s.valence).toBe(0)
    expect(s.arousal).toBeGreaterThan(0)
  })

  it('stays bounded under a pathological flood of the strongest signal', () => {
    let s = initialAffectState(T0)
    for (let i = 1; i <= 5_000; i++) {
      s = foldAffectSignal(s, 'error-fatal', T0 + i)
    }
    expect(s.valence).toBeGreaterThanOrEqual(-1)
    expect(s.valence).toBeLessThan(0)
    expect(s.arousal).toBeLessThanOrEqual(1)
    expect(Number.isFinite(s.valence)).toBe(true)
    expect(Number.isFinite(s.arousal)).toBe(true)
    expect(s.counts.errors).toBe(5_000)
  })

  it('alternating floods of every kind never leave the range or produce NaN', () => {
    const kinds: AffectSignalKind[] = [
      'tool-success',
      'tool-failure',
      'tool-cancellation',
      'permission-denied',
      'error-recoverable',
      'error-fatal',
      'activity',
    ]
    let s = initialAffectState(T0)
    for (let i = 1; i <= 10_000; i++) {
      s = foldAffectSignal(s, kinds[i % kinds.length]!, T0 + i * 7)
      if (!Number.isFinite(s.valence) || !Number.isFinite(s.arousal)) {
        throw new Error(`non-finite state at step ${i}`)
      }
    }
    expect(Math.abs(s.valence)).toBeLessThanOrEqual(1)
    expect(s.arousal).toBeGreaterThanOrEqual(0)
    expect(s.arousal).toBeLessThanOrEqual(1)
  })

  it('a backwards clock never amplifies state', () => {
    const forward = foldAffectSignal(initialAffectState(T0), 'tool-failure', T0 + 1000)
    const backward = foldAffectSignal(forward, 'tool-failure', T0 - 60_000)
    expect(Math.abs(backward.valence)).toBeLessThanOrEqual(1)
    // dt floors at 0 → no decay, but also no blow-up
    expect(backward.updatedAtMs).toBe(forward.updatedAtMs)
  })
})

describe('decayedAffectState', () => {
  it('halves both axes after one half-life and approaches neutral after many', () => {
    const excited = foldAffectSignal(initialAffectState(T0), 'tool-failure', T0)
    const afterHalf = decayedAffectState(excited, T0 + AFFECT_HALF_LIFE_MS)
    expect(afterHalf.valence).toBeCloseTo(excited.valence / 2, 10)
    expect(afterHalf.arousal).toBeCloseTo(excited.arousal / 2, 10)

    const afterLong = decayedAffectState(excited, T0 + 100 * AFFECT_HALF_LIFE_MS)
    expect(Math.abs(afterLong.valence)).toBeLessThan(1e-9)
    expect(afterLong.arousal).toBeLessThan(1e-9)
  })

  it('counts never decay — they are history, not state', () => {
    const excited = foldAffectSignal(initialAffectState(T0), 'tool-failure', T0)
    const later = decayedAffectState(excited, T0 + 10 * AFFECT_HALF_LIFE_MS)
    expect(later.counts).toEqual(excited.counts)
  })
})
