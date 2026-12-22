/**
 * Affect state v2 (#112) — the pure two-level fold: surprise-based tool
 * readings with habituation, three timescales (reading → session →
 * repository mood), expanded structural inputs, and the v1-style bounds
 * that hold under pathological event streams.
 */

import { describe, it, expect } from 'vitest'
import {
  AFFECT_FOLD_VERSION_V2,
  AFFECT_V2_HALF_LIFE_MS,
  FAST_RATE_ALPHA,
  RATE_SEED,
  appraiseToolOutcome,
  decayedSessionAffect,
  foldAffectInputV2,
  foldHookEventV2,
  initialRepoAffect,
  initialSessionAffect,
  type AffectV2,
} from '../../../src/affect/state-v2.js'
import { blendShares } from '../../../src/affect/blend.js'

const T0 = 1_700_000_000_000

function fresh(nowMs = T0): AffectV2 {
  const repo = initialRepoAffect(nowMs)
  return { repo, session: initialSessionAffect(repo, nowMs) }
}

/** One completed tool call in the listener shape (start + complete). */
function completeCall(
  state: AffectV2,
  tool: string,
  ok: boolean,
  callId: string,
  tMs: number,
): AffectV2 {
  const started = foldHookEventV2(
    state,
    { hookEvent: 'tool-use', eventType: 'tool.execution_start', toolCallId: callId, tool },
    tMs,
  )
  return foldHookEventV2(
    started,
    {
      hookEvent: 'tool-use',
      eventType: 'tool.execution_complete',
      toolCallId: callId,
      success: ok,
    },
    tMs + 1000,
  )
}

describe('appraiseToolOutcome (#112 readings)', () => {
  it('sizes the reading by surprise, not by a fixed impulse', () => {
    const expectedFailure = appraiseToolOutcome(false, 0.9)
    const unsurprisingFailure = appraiseToolOutcome(false, 0.2)
    expect(Math.abs(expectedFailure.valence)).toBeGreaterThan(Math.abs(unsurprisingFailure.valence))
    expect(expectedFailure.arousal).toBeGreaterThan(unsurprisingFailure.arousal)
    expect(expectedFailure.weight).toBeGreaterThan(unsurprisingFailure.weight)
  })

  it('a surprising success is as activating as a surprising failure', () => {
    const relief = appraiseToolOutcome(true, 0.1)
    expect(relief.valence).toBeGreaterThan(0)
    expect(relief.arousal).toBeCloseTo(appraiseToolOutcome(false, 0.9).arousal, 10)
  })

  it('sanitizes junk expectations', () => {
    for (const e of [NaN, Infinity, -5, 7]) {
      const r = appraiseToolOutcome(false, e)
      expect(Number.isFinite(r.valence)).toBe(true)
      expect(Number.isFinite(r.arousal)).toBe(true)
    }
  })
})

describe('tool outcome classification — both payload shapes', () => {
  it('appraises the listener shape (execution_start + execution_complete)', () => {
    const s = completeCall(fresh(), 'test-runner', false, 'c1', T0)
    expect(s.session.valence).toBeLessThan(0)
    expect(s.session.arousal).toBeGreaterThan(0)
    expect(s.session.counts.failures).toBe(1)
    expect(s.session.sawExecutionComplete).toBe(true)
    // both rate estimators moved down for that tool
    expect(s.session.toolRates.get('test-runner')!).toBeLessThan(RATE_SEED)
    expect(s.repo.toolRates.get('test-runner')!).toBeLessThan(RATE_SEED)
  })

  it('appraises resultType-bearing post-tool-use when no listener stream exists', () => {
    const s = foldHookEventV2(
      fresh(),
      { hookEvent: 'post-tool-use', tool: 'shell', resultType: 'failure' },
      T0,
    )
    expect(s.session.valence).toBeLessThan(0)
    expect(s.session.counts.failures).toBe(1)
    expect(s.session.toolRates.get('shell')!).toBeLessThan(RATE_SEED)
  })

  it('dedup: post-tool-use degrades to activity once execution_complete was seen', () => {
    const viaListener = completeCall(fresh(), 'shell', false, 'c1', T0)
    const after = foldHookEventV2(
      viaListener,
      { hookEvent: 'post-tool-use', tool: 'shell', resultType: 'failure' },
      T0 + 2000,
    )
    // no second failure counted, no second rate update
    expect(after.session.counts.failures).toBe(1)
    expect(after.session.toolRates.get('shell')).toBe(viaListener.session.toolRates.get('shell'))
  })

  it('post-tool-use without resultType is plain activity (degraded stream)', () => {
    const s = foldHookEventV2(fresh(), { hookEvent: 'post-tool-use', tool: 'shell' }, T0)
    expect(s.session.valence).toBe(0)
    expect(s.session.arousal).toBeGreaterThan(0)
    expect(s.session.counts.failures).toBe(0)
  })
})

describe('habituation (#112 acceptance: Nth identical failure grows stuck, not alarm)', () => {
  it('fast rate falls with each failure, so later failures surprise less', () => {
    let s = fresh()
    const rates: number[] = []
    for (let i = 0; i < 10; i++) {
      s = completeCall(s, 'flaky', false, `c${i}`, T0 + i * 30_000)
      rates.push(s.session.toolRates.get('flaky')!)
    }
    for (let i = 1; i < rates.length; i++) expect(rates[i]!).toBeLessThan(rates[i - 1]!)
    expect(rates[0]!).toBeCloseTo(RATE_SEED * (1 - FAST_RATE_ALPHA), 10)
  })

  it('the tenth identical failure reads stuck, the first reads alarm', () => {
    let s = fresh()
    let early: ReturnType<typeof blendShares> | null = null
    let late: ReturnType<typeof blendShares> | null = null
    for (let i = 0; i < 10; i++) {
      s = completeCall(s, 'flaky', false, `c${i}`, T0 + i * 30_000)
      const read = decayedSessionAffect(s.session, s.repo, T0 + i * 30_000 + 1000)
      const shares = blendShares(read.valence, read.arousal, s.repo.moodValence)
      if (i === 1) early = shares
      if (i === 9) late = shares
    }
    // valence stays firmly negative throughout
    expect(s.session.valence).toBeLessThan(-0.3)
    // arousal has habituated: stuck overtakes ground relative to alarm
    expect(late!.stuck).toBeGreaterThan(early!.stuck)
    expect(late!.alarm).toBeLessThan(early!.alarm)
    expect(late!.stuck).toBeGreaterThan(late!.alarm)
  })

  it('a surprising success after the streak recovers valence in one step', () => {
    let s = fresh()
    for (let i = 0; i < 8; i++) s = completeCall(s, 'flaky', false, `c${i}`, T0 + i * 30_000)
    const low = s.session.valence
    s = completeCall(s, 'flaky', true, 'c9', T0 + 9 * 30_000)
    expect(s.session.valence).toBeGreaterThan(low + 0.2)
  })
})

describe('three timescales', () => {
  it('session-end folds the closing state into the repository mood', () => {
    let s = fresh()
    for (let i = 0; i < 5; i++) s = completeCall(s, 'flaky', false, `c${i}`, T0 + i * 10_000)
    expect(s.repo.moodValence).toBe(0)
    s = foldHookEventV2(s, { hookEvent: 'session-end', reason: 'complete' }, T0 + 60_000)
    expect(s.repo.moodValence).toBeLessThan(0)
    expect(s.repo.sessionsFolded).toBe(1)
  })

  it('a new session rests at the mood and decays toward it, not toward zero', () => {
    let s = fresh()
    for (let i = 0; i < 5; i++) s = completeCall(s, 'flaky', false, `c${i}`, T0 + i * 10_000)
    s = foldHookEventV2(s, { hookEvent: 'session-end', reason: 'complete' }, T0 + 60_000)
    const mood = s.repo.moodValence

    s = foldHookEventV2(s, { hookEvent: 'session-start', source: 'fresh' }, T0 + 120_000)
    expect(s.session.valence).toBeCloseTo(mood, 10)
    expect(s.session.arousal).toBe(0)
    expect(s.session.counts.events).toBe(0)

    // push the session positive, then let it cool: it returns to the mood
    s = completeCall(s, 'good', true, 'g1', T0 + 130_000)
    const cooled = decayedSessionAffect(
      s.session,
      s.repo,
      T0 + 130_000 + 50 * AFFECT_V2_HALF_LIFE_MS,
    )
    expect(cooled.valence).toBeCloseTo(mood, 6)
    expect(cooled.arousal).toBeLessThan(1e-9)
  })

  it('repo tool rates persist across sessions and seed the next fast rate', () => {
    let s = fresh()
    for (let i = 0; i < 10; i++) s = completeCall(s, 'flaky', false, `c${i}`, T0 + i * 10_000)
    const repoRate = s.repo.toolRates.get('flaky')!
    expect(repoRate).toBeLessThan(RATE_SEED)

    s = foldHookEventV2(s, { hookEvent: 'session-start', source: 'fresh' }, T0 + 500_000)
    expect(s.session.toolRates.size).toBe(0)
    // the first failure in the NEW session is appraised against the repo
    // rate (already low), so it moves the state less than a cold failure
    const coldFailure = completeCall(fresh(), 'flaky', false, 'x', T0)
    const warmFailure = completeCall(s, 'flaky', false, 'y', T0 + 500_000)
    const coldDelta = Math.abs(coldFailure.session.valence)
    const warmDelta = Math.abs(warmFailure.session.valence - s.session.valence)
    expect(warmDelta).toBeLessThan(coldDelta)
  })
})

describe('human corrections (authorship-guarded sentiment)', () => {
  const NEGATIVE = 'no, this is wrong. stop doing that and never touch that file again'

  it('a human correction moves valence down and counts it', () => {
    const s = foldHookEventV2(fresh(), { hookEvent: 'user-prompt', prompt: NEGATIVE }, T0)
    expect(s.session.valence).toBeLessThan(0)
    expect(s.session.counts.corrections).toBe(1)
  })

  it('the same text from a machine-authored prompt is plain activity', () => {
    const machine = 'Agent "builder" (worker) has finished processing and is now idle'
    const s = foldHookEventV2(fresh(), { hookEvent: 'user-prompt', prompt: machine }, T0)
    expect(s.session.valence).toBe(0)
    expect(s.session.counts.corrections).toBe(0)
    expect(s.session.counts.events).toBe(1)
  })

  it('a neutral human prompt is plain activity', () => {
    const s = foldHookEventV2(
      fresh(),
      { hookEvent: 'user-prompt', prompt: 'please add a retry to the fetch call' },
      T0,
    )
    expect(s.session.valence).toBe(0)
    expect(s.session.counts.corrections).toBe(0)
  })
})

describe('affect_input events (#112 expanded inputs)', () => {
  it('novelty raises arousal and leaves valence alone', () => {
    const s = foldAffectInputV2(fresh(), { kind: 'novelty', maxSim: 0.2 }, T0)
    expect(s.session.valence).toBe(0)
    expect(s.session.arousal).toBeGreaterThan(0)
    // a familiar prompt (high similarity) is a no-op
    const t = foldAffectInputV2(fresh(), { kind: 'novelty', maxSim: 1 }, T0)
    expect(t.session.arousal).toBe(0)
  })

  it('context pressure is mildly unpleasant above half the window only', () => {
    const below = foldAffectInputV2(fresh(), { kind: 'context-pressure', used: 0.4 }, T0)
    expect(below.session.valence).toBe(0)
    const above = foldAffectInputV2(fresh(), { kind: 'context-pressure', used: 0.9 }, T0)
    expect(above.session.valence).toBeLessThan(0)
    expect(Math.abs(above.session.valence)).toBeLessThan(0.2)
  })

  it('a settled outcome folds into the session AND nudges the mood', () => {
    const wasted = foldAffectInputV2(fresh(), { kind: 'settled-outcome', value: 0.2 }, T0)
    expect(wasted.session.valence).toBeLessThan(0)
    expect(wasted.repo.moodValence).toBeLessThan(0)
    const accepted = foldAffectInputV2(fresh(), { kind: 'settled-outcome', value: 1 }, T0)
    expect(accepted.session.valence).toBeGreaterThan(0)
    expect(accepted.repo.moodValence).toBeGreaterThan(0)
  })

  it('junk inputs change nothing', () => {
    const base = fresh()
    for (const payload of [
      {},
      { kind: 'novelty' },
      { kind: 'novelty', maxSim: 'high' },
      { kind: 'settled-outcome', value: NaN },
      { kind: 'unknown', value: 1 },
    ]) {
      expect(foldAffectInputV2(base, payload as Record<string, unknown>, T0)).toBe(base)
    }
  })
})

describe('bounds under pathological streams (v1 discipline)', () => {
  it('a flood of maximum-surprise failures never leaves the range or NaNs', () => {
    let s = fresh()
    for (let i = 1; i <= 5_000; i++) {
      s = foldHookEventV2(
        s,
        { hookEvent: 'post-tool-use', tool: `t${i}`, resultType: 'failure' },
        T0 + i,
      )
      if (!Number.isFinite(s.session.valence) || !Number.isFinite(s.session.arousal)) {
        throw new Error(`non-finite state at step ${i}`)
      }
    }
    expect(s.session.valence).toBeGreaterThanOrEqual(-1)
    expect(s.session.arousal).toBeLessThanOrEqual(1)
    expect(s.session.counts.failures).toBe(5_000)
    // the per-session tool-rate map is capped, not unbounded
    expect(s.session.toolRates.size).toBeLessThanOrEqual(512)
  })

  it('alternating junk, lifecycle, and every informative shape stays finite', () => {
    const payloads: Record<string, unknown>[] = [
      { hookEvent: 'tool-use', eventType: 'tool.execution_start', toolCallId: 'c', tool: 'x' },
      {
        hookEvent: 'tool-use',
        eventType: 'tool.execution_complete',
        toolCallId: 'c',
        success: false,
      },
      { hookEvent: 'post-tool-use', resultType: 'cancellation' },
      { hookEvent: 'pre-tool-use', permissionDecision: 'deny' },
      { hookEvent: 'error', recoverable: false },
      { hookEvent: 'user-prompt', prompt: 'keep going' },
      { hookEvent: 'session-end', reason: 'complete' },
      { hookEvent: 'session-start', source: 'resume' },
      { hookEvent: 42 },
      {},
      { hookEvent: 'tool-use', eventType: 'tool.execution_complete', success: 'yes' },
    ]
    let s = fresh()
    for (let i = 1; i <= 10_000; i++) {
      s = foldHookEventV2(s, payloads[i % payloads.length]!, T0 + i * 7)
      if (
        !Number.isFinite(s.session.valence) ||
        !Number.isFinite(s.session.arousal) ||
        !Number.isFinite(s.repo.moodValence)
      ) {
        throw new Error(`non-finite state at step ${i}`)
      }
    }
    expect(Math.abs(s.session.valence)).toBeLessThanOrEqual(1)
    expect(Math.abs(s.repo.moodValence)).toBeLessThanOrEqual(1)
    expect(s.session.arousal).toBeGreaterThanOrEqual(0)
    expect(s.session.arousal).toBeLessThanOrEqual(1)
  })

  it('a backwards clock never amplifies state', () => {
    const forward = completeCall(fresh(), 'x', false, 'c1', T0)
    const backward = completeCall(forward, 'x', false, 'c2', T0 - 600_000)
    expect(Math.abs(backward.session.valence)).toBeLessThanOrEqual(1)
    expect(backward.session.updatedAtMs).toBeGreaterThanOrEqual(forward.session.updatedAtMs)
  })

  it('junk timestamps (NaN) are sanitized, not propagated', () => {
    const s = foldHookEventV2(
      fresh(NaN),
      { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' },
      NaN,
    )
    expect(Number.isFinite(s.session.valence)).toBe(true)
    expect(Number.isFinite(s.session.updatedAtMs)).toBe(true)
  })

  it('replay determinism: the same stream folds to the same state', () => {
    const stream: Array<Record<string, unknown>> = []
    for (let i = 0; i < 200; i++) {
      stream.push(
        i % 5 === 0
          ? { hookEvent: 'user-prompt', prompt: `step ${i}` }
          : i % 7 === 0
            ? { hookEvent: 'error', recoverable: i % 2 === 0 }
            : {
                hookEvent: 'post-tool-use',
                tool: `t${i % 3}`,
                resultType: i % 4 ? 'success' : 'failure',
              },
      )
    }
    const run = () => {
      let s = fresh()
      stream.forEach((p, i) => {
        s = foldHookEventV2(s, p, T0 + i * 1000)
      })
      return s
    }
    expect(run()).toEqual(run())
  })
})

describe('fold version stamp', () => {
  it('is 2 and distinct from v1', () => {
    expect(AFFECT_FOLD_VERSION_V2).toBe(2)
  })
})

/**
 * P2 — the command-level exit-code channel. A bash tool reports SUCCESS
 * even when its command exits non-zero (verified live: exit 2 →
 * resultType "success"), so non-zero exits arrive as structural
 * `exitCode` metadata on the post-tool-use hook and fold as a weaker,
 * expectation-gated, arousal-leaning reading on their own rate series.
 */
describe('P2 — exit-code readings (expectation-gated, never distress by default)', () => {
  const postToolExit = (state: AffectV2, exitCode: number, tMs: number, tool = 'bash'): AffectV2 =>
    foldHookEventV2(
      state,
      { hookEvent: 'post-tool-use', tool, resultType: 'success', exitCode },
      tMs,
    )

  it('a surprising non-zero exit moves arousal more than valence', () => {
    const before = fresh()
    const after = postToolExit(before, 2, T0 + 1000)
    const dv = Math.abs(after.session.valence - before.session.valence)
    const da = after.session.arousal - before.session.arousal
    expect(da).toBeGreaterThan(0)
    expect(da).toBeGreaterThan(dv)
  })

  it('repeated non-zero exits habituate — the tenth is quieter than the first', () => {
    let state = fresh()
    const first = postToolExit(state, 1, T0 + 1000)
    const firstArousalDelta = first.session.arousal - state.session.arousal

    state = first
    for (let i = 2; i <= 9; i++) state = postToolExit(state, 1, T0 + i * 1000)
    const before10 = state
    const after10 = postToolExit(state, 1, T0 + 10_000)
    const tenthArousalDelta = after10.session.arousal - before10.session.arousal

    expect(tenthArousalDelta).toBeLessThan(firstArousalDelta)
    // The expectation series itself has dropped well below its seed.
    const rate = [...after10.session.toolRates.entries()].find(([k]) => k.includes('bash'))
    expect(rate).toBeDefined()
    expect(rate![1]).toBeLessThan(0.5)
  })

  it('a zero exit settles the expectation without a reading', () => {
    // Difference the exit channel against the identical event WITHOUT an
    // exit code: the tool-success appraisal is shared, so the exit-0
    // contribution must be exactly one rate-map entry and nothing else.
    const withExit = postToolExit(fresh(), 0, T0)
    const without = foldHookEventV2(
      fresh(),
      { hookEvent: 'post-tool-use', tool: 'bash', resultType: 'success' },
      T0,
    )
    expect(withExit.session.valence).toBe(without.session.valence)
    expect(withExit.session.arousal).toBe(without.session.arousal)
    expect(withExit.session.counts).toEqual(without.session.counts)
    expect(withExit.session.toolRates.size).toBe(without.session.toolRates.size + 1)
  })

  it('never counts a non-zero exit as a tool failure', () => {
    const after = postToolExit(fresh(), 2, T0 + 1000)
    expect(after.session.counts.failures).toBe(0)
  })

  it('folds independently of the execution_complete dedup', () => {
    // A live session: the listener stream is authoritative, so the
    // post-tool-use branch normally degrades to plain activity — but the
    // exit code only exists on the hook, so it must still read.
    const state = completeCall(fresh(), 'bash', true, 'c1', T0)
    expect(state.session.sawExecutionComplete).toBe(true)
    const before = state
    const after = postToolExit(state, 2, T0 + 5000)
    expect(after.session.arousal).toBeGreaterThan(
      decayedSessionAffect(before.session, before.repo, T0 + 5000).arousal,
    )
  })

  it("keeps the tool's OWN expectation series untouched (recall gate protection)", () => {
    let state = completeCall(fresh(), 'bash', true, 'c1', T0)
    const bashRateBefore = state.session.toolRates.get('bash')
    for (let i = 1; i <= 5; i++) state = postToolExit(state, 1, T0 + 10_000 + i * 1000)
    expect(state.session.toolRates.get('bash')).toBe(bashRateBefore)
    expect(state.repo.toolRates.get('bash')).toBeDefined()
  })

  it('junk exit codes change nothing', () => {
    const before = fresh()
    for (const junk of ['2', 1.5, NaN, Infinity, null]) {
      const after = foldHookEventV2(
        before,
        { hookEvent: 'post-tool-use', tool: 'bash', exitCode: junk },
        T0,
      )
      // No exit reading; the event still degrades to plain activity.
      expect(after.session.toolRates.size).toBe(0)
    }
  })
})
