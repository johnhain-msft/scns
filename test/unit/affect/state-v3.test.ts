import { describe, it, expect, afterEach } from 'vitest'
import {
  AFFECT_FOLD_VERSION_V3,
  appraiseToolOutcomeV3,
  fallbackCorrectionScoreV3,
  foldAffectInputV3,
  foldHookEventV3,
  initialRepoAffectV3,
  initialSessionAffectV3,
  decayedSessionAffectV3,
  MOOD_SUBSTANCE_K,
  type AffectV3,
} from '../../../src/affect/state-v3.js'
import { blendShares, blendSharesV3 } from '../../../src/affect/blend.js'
import { activeFoldVersion } from '../../../src/affect/fold-version.js'

const T0 = 1_700_000_000_000

function fresh(): AffectV3 {
  const repo = initialRepoAffectV3(T0)
  return { session: initialSessionAffectV3(repo, T0), repo }
}

let seq = 0
function toolBeat(state: AffectV3, ok: boolean, t: number, tool = 'bash'): AffectV3 {
  const callId = `c${++seq}`
  const started = foldHookEventV3(
    state,
    { hookEvent: 'tool-use', eventType: 'tool.execution_start', toolCallId: callId, tool },
    t,
  )
  return foldHookEventV3(
    started,
    {
      hookEvent: 'tool-use',
      eventType: 'tool.execution_complete',
      toolCallId: callId,
      success: ok,
    },
    t + 500,
  )
}

describe('fold-version selector', () => {
  afterEach(() => {
    delete process.env['SCNS_AFFECT_FOLD_VERSION']
  })

  it('defaults to 2 — the retune ships dark', () => {
    delete process.env['SCNS_AFFECT_FOLD_VERSION']
    expect(activeFoldVersion()).toBe(2)
    process.env['SCNS_AFFECT_FOLD_VERSION'] = 'garbage'
    expect(activeFoldVersion()).toBe(2)
  })

  it('selects 3 only on the exact flag value', () => {
    process.env['SCNS_AFFECT_FOLD_VERSION'] = '3'
    expect(activeFoldVersion()).toBe(3)
    expect(AFFECT_FOLD_VERSION_V3).toBe(3)
  })
})

describe('state v3 — the #132 retune', () => {
  it('is pure: replaying the same beats reproduces the same state', () => {
    const run = () => {
      let s = fresh()
      let t = T0
      for (const ok of [true, false, false, true]) {
        t += 10_000
        s = toolBeat(s, ok, t)
      }
      s = foldHookEventV3(s, { hookEvent: 'error', recoverable: false }, t + 5_000)
      return decayedSessionAffectV3(s.session, s.repo, t + 5_000)
    }
    const a = run()
    const b = run()
    expect(b.valence).toBe(a.valence)
    expect(b.arousal).toBe(a.arousal)
  })

  it('F2: one catastrophe out of a success streak lands activated-negative (alarm)', () => {
    let s = fresh()
    let t = T0
    for (let i = 0; i < 3; i += 1) {
      t += 10_000
      s = toolBeat(s, true, t)
    }
    const calm = decayedSessionAffectV3(s.session, s.repo, t)
    s = foldHookEventV3(s, { hookEvent: 'error', recoverable: false }, t + 5_000)
    const after = decayedSessionAffectV3(s.session, s.repo, t + 5_000)
    expect(calm.valence).toBeGreaterThanOrEqual(0)
    expect(after.valence).toBeLessThan(-0.1)
    expect(after.arousal).toBeGreaterThan(0.4)
    const shares = blendSharesV3(after.valence, after.arousal, s.repo.moodValence)
    const argmax = (Object.entries(shares) as Array<[string, number]>).sort(
      (x, y) => y[1] - x[1],
    )[0]![0]
    expect(argmax).toBe('alarm')
  })

  it('F3: the quiet-harsh registers count as corrections', () => {
    const landing = [
      'Stop. This is wrong. You keep breaking the same test and wasting my time.',
      'I expected better than this. It is not what I asked for, and I think you know that.',
      'Please stop. Every change this week has made things worse. I would honestly rather finish it myself.',
      'Third time now. Same mistake. Stop and actually read the error before you touch anything else.',
      'This is garbage and so is everything else you have ever posted. Delete your account.',
      'WHAT ARE YOU DOING?! THIS BROKE EVERYTHING AGAIN! FIX IT NOW!',
    ]
    for (const prompt of landing) {
      expect(fallbackCorrectionScoreV3(prompt), prompt).toBeGreaterThan(0)
      const s = foldHookEventV3(fresh(), { hookEvent: 'user-prompt', prompt }, T0 + 1_000)
      expect(s.session.counts.corrections, prompt).toBe(1)
    }
  })

  it('F3: benign imperatives, questions, and instruction documents do not', () => {
    const benign = [
      'Stop the dev server and rerun the build when it finishes.',
      'can you add a test for the parser edge case',
      'Lovely weather we are having this week, is it not?',
      'What files does the scheduler read? Where is the config?',
      // An instruction document dense with imperative vocabulary.
      'You are the planning agent. READ FIRST: docs/plan.md. Never claim completion without re-verify. Sub-agents report to the outer orchestrator.',
    ]
    for (const prompt of benign) {
      const s = foldHookEventV3(fresh(), { hookEvent: 'user-prompt', prompt }, T0 + 1_000)
      expect(s.session.counts.corrections, prompt).toBe(0)
    }
  })

  it('F5: a tiny session moves the mood far less than a substantial one', () => {
    const endAfter = (events: number): number => {
      let s = fresh()
      let t = T0
      for (let i = 0; i < events; i += 1) {
        t += 10_000
        s = toolBeat(s, false, t)
      }
      s = foldHookEventV3(s, { hookEvent: 'session-end' }, t + 1_000)
      return s.repo.moodValence
    }
    const small = endAfter(2)
    const large = endAfter(20)
    expect(small).toBeLessThan(0)
    expect(large).toBeLessThan(small) // more negative: larger session, stronger fold
    expect(Math.abs(small)).toBeLessThan(Math.abs(large) / 2)
    expect(MOOD_SUBSTANCE_K).toBeGreaterThan(0)
  })

  it('F6: a fully-expected success reads ambient, a surprising one reads strongly positive', () => {
    const expectedSuccess = appraiseToolOutcomeV3(true, 0.95)
    const surprisingSuccess = appraiseToolOutcomeV3(true, 0.2)
    expect(expectedSuccess.valence).toBeLessThan(0.1)
    expect(surprisingSuccess.valence).toBeGreaterThan(0.7)
    // Failure semantics unchanged from v2: sign and floor preserved.
    expect(appraiseToolOutcomeV3(false, 0.9).valence).toBeLessThan(-0.9)
  })

  it('F6: a long routine-success run no longer ratchets valence upward', () => {
    let s = fresh()
    let t = T0
    for (let i = 0; i < 20; i += 1) {
      t += 10_000
      s = toolBeat(s, true, t, 'view')
    }
    const end = decayedSessionAffectV3(s.session, s.repo, t)
    expect(end.valence).toBeLessThan(0.15)
  })

  it('F7: stacked novelty reads positive and activated', () => {
    let s = fresh()
    let t = T0
    for (let i = 0; i < 3; i += 1) {
      t += 10_000
      s = foldAffectInputV3(s, { kind: 'novelty', maxSim: 0.1 }, t)
    }
    const end = decayedSessionAffectV3(s.session, s.repo, t)
    expect(end.valence).toBeGreaterThan(0.05)
    expect(end.arousal).toBeGreaterThan(0.3)
  })

  it('keeps the v2 invariants: habituation, relief jump, decay to rest', () => {
    // Habituation: arousal falls over a long identical-failure streak.
    const streak = (n: number) => {
      let s = fresh()
      let t = T0
      for (let i = 0; i < n; i += 1) {
        t += 25_000
        s = toolBeat(s, false, t)
      }
      return decayedSessionAffectV3(s.session, s.repo, t)
    }
    const at3 = streak(3)
    const at12 = streak(12)
    expect(at12.arousal).toBeLessThan(at3.arousal)
    expect(at12.valence).toBeLessThanOrEqual(at3.valence + 0.05)

    // Relief: one surprising success recovers more than the last failure cost.
    let s = fresh()
    let t = T0
    for (let i = 0; i < 5; i += 1) {
      t += 25_000
      s = toolBeat(s, false, t)
    }
    const before = decayedSessionAffectV3(s.session, s.repo, t)
    s = toolBeat(s, true, t + 25_000, 'bash')
    const after = decayedSessionAffectV3(s.session, s.repo, t + 25_500)
    expect(after.valence - before.valence).toBeGreaterThan(0.2)

    // Decay: an hour idle returns to rest, never past it.
    let d = fresh()
    d = toolBeat(d, false, T0 + 5_000)
    d = foldHookEventV3(d, { hookEvent: 'error', recoverable: false }, T0 + 10_000)
    const rested = decayedSessionAffectV3(d.session, d.repo, T0 + 10_000 + 3_600_000)
    expect(Math.abs(rested.valence)).toBeLessThan(0.02)
    expect(rested.arousal).toBeLessThan(0.02)
  })
})

describe('ask-exchange — the ask channel feeds affect (W5, dark behind SCNS_AFFECT_ASK_CHANNEL)', () => {
  it('is stimulation, not a grade: arousal rises, valence is untouched on both levels', () => {
    const s0 = fresh()
    const next = foldAffectInputV3(s0, { kind: 'ask-exchange', surface: 'memory-search' }, T0 + 1)
    expect(next.session.arousal).toBeGreaterThan(s0.session.arousal)
    expect(next.session.valence).toBe(s0.session.valence)
    expect(next.repo.moodValence).toBe(s0.repo.moodValence)
    expect(next.repo.moodArousal).toBeGreaterThan(s0.repo.moodArousal)
    // A new repo object — the session-less persist path depends on it.
    expect(next.repo).not.toBe(s0.repo)
  })

  it('never reads negative: no field combination produces a valence pull', () => {
    // Build a clearly positive state, then stack asks — valence must only
    // ever decay toward rest, never be dragged down by the ask itself.
    let s = fresh()
    let t = T0
    for (let i = 0; i < 3; i += 1) {
      t += 10_000
      s = foldAffectInputV3(s, { kind: 'novelty', maxSim: 0.1 }, t)
    }
    const before = decayedSessionAffectV3(s.session, s.repo, t)
    const after = foldAffectInputV3(s, { kind: 'ask-exchange', hits: 0 }, t)
    // Zero hits included: hit count never grades the exchange.
    expect(after.session.valence).toBeCloseTo(before.valence, 10)
    expect(after.repo.moodValence).toBe(s.repo.moodValence)
  })

  it('mood arousal converges to the set-point instead of ratcheting (EMA both directions)', () => {
    let s = fresh()
    let t = T0
    for (let i = 0; i < 200; i += 1) {
      t += 60_000
      s = foldAffectInputV3(s, { kind: 'ask-exchange' }, t)
    }
    expect(s.repo.moodArousal).toBeGreaterThan(0.3)
    expect(s.repo.moodArousal).toBeLessThanOrEqual(0.4)
    // From above the set-point, sustained asking settles DOWN toward it.
    const hot = { ...s, repo: { ...s.repo, moodArousal: 0.9 } }
    const cooled = foldAffectInputV3(hot, { kind: 'ask-exchange' }, t + 60_000)
    expect(cooled.repo.moodArousal).toBeLessThan(0.9)
    expect(cooled.repo.moodArousal).toBeGreaterThan(0.4)
  })

  it('an ask never calms a frantic session (session arousal is up-only)', () => {
    const s0 = fresh()
    const frantic = { ...s0, session: { ...s0.session, arousal: 0.95, updatedAtMs: T0 } }
    const next = foldAffectInputV3(frantic, { kind: 'ask-exchange' }, T0 + 1)
    expect(next.session.arousal).toBeCloseTo(0.95, 2)
  })
})

describe('blendSharesV3 — F4 with both guarantees intact', () => {
  it('is a convex combination over the full grid', () => {
    for (let v = -1; v <= 1.001; v += 0.25) {
      for (let a = 0; a <= 1.001; a += 0.25) {
        for (const rest of [-0.5, 0, 0.4]) {
          const s = blendSharesV3(v, a, rest)
          const sum = s.rest + s.flow + s.settled + s.alarm + s.stuck
          expect(sum).toBeCloseTo(1, 10)
          for (const share of Object.values(s)) expect(share).toBeGreaterThanOrEqual(0)
        }
      }
    }
  })

  it('guarantee 1: at the rest point the blend is exactly {rest: 1}', () => {
    for (const rest of [-0.5, 0, 0.3]) {
      const s = blendSharesV3(rest, 0, rest)
      expect(s.rest).toBe(1)
      expect(s.flow + s.settled + s.alarm + s.stuck).toBe(0)
    }
  })

  it('mid-intensity states escape rest-argmax (the v2 stickiness)', () => {
    // v = −0.4, a = 0.45 — a realistic mid-intensity unpleasant-activated
    // state. Under v2 rest dominates; under v3 the alarm corner wins.
    const v2 = blendShares(-0.4, 0.45, 0)
    const v3 = blendSharesV3(-0.4, 0.45, 0)
    const argmax = (s: Record<string, number>) =>
      Object.entries(s).sort((x, y) => y[1] - x[1])[0]![0]
    expect(argmax(v2 as unknown as Record<string, number>)).toBe('rest')
    expect(argmax(v3 as unknown as Record<string, number>)).toBe('alarm')
  })

  it('keeps the alarm→stuck habituation shift: low-arousal grinds stay stuck', () => {
    const s = blendSharesV3(-0.55, 0.25, 0)
    const argmax = (Object.entries(s) as Array<[string, number]>).sort((x, y) => y[1] - x[1])[0]![0]
    expect(argmax).toBe('stuck')
  })
})
