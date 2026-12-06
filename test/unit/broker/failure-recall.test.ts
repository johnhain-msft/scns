/**
 * Situational recall (#113 generalized) — the service: both surprise gates
 * (failure and success), the shared per-session cap, multi-surface lookup,
 * distance-in-situation ranking (distance, never prefer-positive), the
 * neutral-text contract, and fail-open everywhere.
 */

import { describe, it, expect, expectTypeOf } from 'vitest'
import {
  BANNED_WRAPPER_PATTERN,
  RECALL_SESSION_CAP,
  createFailureRecallService,
  formatRecallText,
  formatSituationRecallText,
  rankCandidates,
  situationDistanceNorm,
  type RecallLessonCandidate,
} from '../../../src/broker/services/failure-recall.js'

const LESSON: RecallLessonCandidate = {
  rule: "Don't rerun a failed quality gate without reading its log first.",
}

describe('formatRecallText — the neutral-text contract', () => {
  it('states a fact about the repository memory and the tool, nothing about the agent', () => {
    const text = formatRecallText('test-runner', LESSON.rule)
    expect(text).toContain('test-runner')
    expect(text).toContain(LESSON.rule)
    // The WRAPPER (everything the layer adds around the stored rule) must
    // carry no agent-state language. Checked on the wrapper alone so a
    // rule that legitimately contains such words can still be served.
    const wrapper = text.replace(LESSON.rule, '')
    expect(wrapper).not.toMatch(BANNED_WRAPPER_PATTERN)
  })

  it('bounds and flattens the rule text', () => {
    const text = formatRecallText('t', `line one\nline two\n${'x'.repeat(1000)}`)
    expect(text).not.toContain('\n')
    expect(text.length).toBeLessThan(400)
  })

  it('the situation variant holds the same contract', () => {
    const text = formatSituationRecallText(LESSON.rule)
    expect(text).toContain(LESSON.rule)
    const wrapper = text.replace(LESSON.rule, '')
    expect(wrapper).not.toMatch(BANNED_WRAPPER_PATTERN)
  })
})

describe('recallForFailure', () => {
  it('serves the best usable lesson: pinned first, then surface order; suppressed never', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [
        { rule: 'suppressed rule', suppressed: true },
        { rule: 'most situationally relevant rule' },
        { rule: 'pinned rule', pinned: true },
      ],
    })
    const text = await service.recallForFailure('s1', 'shell')
    expect(text).toContain('pinned rule')
    expect(text).not.toContain('suppressed')
  })

  it("without a pin, the surface's situational-fit order stands", async () => {
    const service = createFailureRecallService({
      searchLessons: () => [{ rule: 'best situational match' }, { rule: 'weaker match' }],
    })
    expect(await service.recallForFailure('s1', 'shell')).toContain('best situational match')
  })

  it('enforces the per-session cap, charged only on delivery', async () => {
    let calls = 0
    const service = createFailureRecallService({
      searchLessons: () => {
        calls++
        // the first lookup finds nothing — that must NOT charge the cap
        return calls === 1 ? [] : [LESSON]
      },
    })
    expect(await service.recallForFailure('s1', 't')).toBeNull()
    for (let i = 0; i < RECALL_SESSION_CAP; i++) {
      expect(await service.recallForFailure('s1', 't')).not.toBeNull()
    }
    expect(await service.recallForFailure('s1', 't')).toBeNull()
    // other sessions are unaffected
    expect(await service.recallForFailure('s2', 't')).not.toBeNull()
  })

  it('the surprise gate skips habituated tools (expected success already low)', async () => {
    let searched = 0
    const service = createFailureRecallService({
      searchLessons: () => {
        searched++
        return [LESSON]
      },
      getToolExpectation: (_s, tool) => (tool === 'flaky' ? 0.2 : 0.9),
    })
    expect(await service.recallForFailure('s1', 'flaky')).toBeNull()
    expect(searched).toBe(0) // habituation short-circuits BEFORE any lookup
    expect(await service.recallForFailure('s1', 'healthy')).not.toBeNull()
  })

  it('fails open on a slow lookup — bounded by the race, measured', async () => {
    const service = createFailureRecallService({
      searchLessons: () =>
        new Promise<readonly RecallLessonCandidate[]>((resolve) =>
          setTimeout(() => resolve([LESSON]), 2_000),
        ),
      timeoutMs: 100,
    })
    const t0 = Date.now()
    const text = await service.recallForFailure('s1', 't')
    const elapsed = Date.now() - t0
    expect(text).toBeNull()
    expect(elapsed).toBeLessThan(1_000) // the 2s store lost the 100ms race
  })

  it('fails open on a throwing store and on junk inputs', async () => {
    const throwing = createFailureRecallService({
      searchLessons: () => {
        throw new Error('store down')
      },
    })
    expect(await throwing.recallForFailure('s1', 't')).toBeNull()

    const service = createFailureRecallService({ searchLessons: () => [LESSON] })
    expect(await service.recallForFailure('', 't')).toBeNull()
    expect(await service.recallForFailure('s1', '  ')).toBeNull()
  })
})

describe('recallForSuccess — recall is not negative-only', () => {
  it('a SURPRISING success recalls (the tool was expected to fail)', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [LESSON],
      getToolExpectation: () => 0.1,
    })
    expect(await service.recallForSuccess('s1', 'flaky')).toContain(LESSON.rule)
  })

  it('an ordinary success never recalls; neither does one with no history', async () => {
    let searched = 0
    const noisy = () => {
      searched++
      return [LESSON]
    }
    const ordinary = createFailureRecallService({
      searchLessons: noisy,
      getToolExpectation: () => 0.9,
    })
    expect(await ordinary.recallForSuccess('s1', 't')).toBeNull()

    // No expectation history ⇒ success is the norm (the deliberate opposite
    // of the failure gate's no-history default).
    const noHistory = createFailureRecallService({
      searchLessons: noisy,
      getToolExpectation: () => null,
    })
    expect(await noHistory.recallForSuccess('s1', 't')).toBeNull()
    const noDep = createFailureRecallService({ searchLessons: noisy })
    expect(await noDep.recallForSuccess('s1', 't')).toBeNull()
    expect(searched).toBe(0) // all three short-circuit before any lookup
  })

  it('shares ONE session cap with the failure trigger', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [LESSON],
      getToolExpectation: (_s, tool) => (tool === 'flaky' ? 0.1 : 0.9),
      capPerSession: 2,
    })
    expect(await service.recallForFailure('s1', 'healthy')).not.toBeNull()
    expect(await service.recallForSuccess('s1', 'flaky')).not.toBeNull()
    // cap of 2 is spent across BOTH triggers
    expect(await service.recallForFailure('s1', 'healthy')).toBeNull()
    expect(await service.recallForSuccess('s1', 'flaky')).toBeNull()
  })
})

describe('multi-surface lookup — all lesson surfaces, as equals', () => {
  it('general lessons participate and can be the recall', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [],
      searchGeneralLessons: () => [{ rule: 'general lesson about the gate' }],
    })
    expect(await service.recallForFailure('s1', 'gate')).toContain('general lesson')
  })

  it('surfaces interleave — neither structurally outranks the other', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [{ rule: 'correction-1' }, { rule: 'correction-2' }],
      searchGeneralLessons: () => [{ rule: 'general-1' }],
    })
    // best-of-each-first: correction-1 leads only by interleave position,
    // and general-1 sits ahead of correction-2.
    expect(await service.recallForFailure('s1', 't')).toContain('correction-1')
  })

  it('a throwing general surface never takes the correction surface down', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [LESSON],
      searchGeneralLessons: () => {
        throw new Error('lessons dir unreadable')
      },
    })
    expect(await service.recallForFailure('s1', 't')).toContain(LESSON.rule)
  })
})

describe('distance-in-situation — distance, never prefer-positive (invariant 1)', () => {
  const SESSION = { valence: -0.5, arousal: 0.8 }

  it('a perfectly-matching stamp lifts a lower-relevance candidate past unstamped ones', async () => {
    const candidates: readonly RecallLessonCandidate[] = [
      { rule: 'first by relevance' },
      { rule: 'second by relevance' },
      { rule: 'third, captured in this exact situation', capturedAffect: SESSION },
      { rule: 'fourth by relevance' },
    ]
    const service = createFailureRecallService({
      searchLessons: () => candidates,
      getSessionAffect: () => SESSION,
    })
    // The stamped candidate overtakes the unstamped middle candidate but
    // not the top-relevance one (blended rank; both signals matter).
    expect(await service.recallForFailure('s1', 't')).toContain('first by relevance')
    const ranked = rankCandidates(candidates, SESSION)
    expect(ranked.map((c) => c.rule.split(',')[0])).toEqual([
      'first by relevance',
      'third',
      'second by relevance',
      'fourth by relevance',
    ])
  })

  it('the SIGN of a stamp is never preferred: equidistant opposite stamps tie', () => {
    const session = { valence: 0, arousal: 0.5 }
    const sad: RecallLessonCandidate = {
      rule: 'captured in sadness',
      capturedAffect: { valence: -0.4, arousal: 0.5 },
    }
    const pleasant: RecallLessonCandidate = {
      rule: 'captured pleasantly',
      capturedAffect: { valence: 0.4, arousal: 0.5 },
    }
    // Equidistant ⇒ surface order decides, both ways round.
    expect(rankCandidates([sad, pleasant], session)[0]!.rule).toBe('captured in sadness')
    expect(rankCandidates([pleasant, sad], session)[0]!.rule).toBe('captured pleasantly')
    expect(situationDistanceNorm(session, sad.capturedAffect!)).toBeCloseTo(
      situationDistanceNorm(session, pleasant.capturedAffect!),
      12,
    )
  })

  it('a NEGATIVE-stamped lesson outranks a pleasant one when the situation matches it', () => {
    const session = { valence: -0.6, arousal: 0.7 }
    const ranked = rankCandidates(
      [
        { rule: 'pleasant but far', capturedAffect: { valence: 0.8, arousal: 0.2 } },
        { rule: 'sad and near', capturedAffect: { valence: -0.55, arousal: 0.7 } },
        { rule: 'unstamped filler' },
      ],
      session,
    )
    expect(ranked[0]!.rule).toBe('sad and near')
  })

  it('without session state, stamps change nothing (neutral midpoint)', () => {
    const withStamps: readonly RecallLessonCandidate[] = [
      { rule: 'A' },
      { rule: 'B', capturedAffect: { valence: -1, arousal: 1 } },
    ]
    expect(rankCandidates(withStamps, null).map((c) => c.rule)).toEqual(['A', 'B'])
  })
})

describe('recallForSituation — the region-entry seam', () => {
  const SESSION = { valence: -0.6, arousal: 0.8 }
  const STAMPED: readonly RecallLessonCandidate[] = [
    { rule: 'far lesson', capturedAffect: { valence: 0.9, arousal: 0.1 } },
    { rule: 'near lesson', capturedAffect: { valence: -0.5, arousal: 0.75 } },
  ]

  it('serves the nearest stamped lesson with the neutral situation wrapper', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [],
      listStampedLessons: () => STAMPED,
      getSessionAffect: () => SESSION,
    })
    const text = await service.recallForSituation('s1')
    expect(text).toContain('near lesson')
    const wrapper = text!.replace('near lesson', '')
    expect(wrapper).not.toMatch(BANNED_WRAPPER_PATTERN)
  })

  it('needs both sides of the distance: no session state or no surface ⇒ null', async () => {
    const noState = createFailureRecallService({
      searchLessons: () => [],
      listStampedLessons: () => STAMPED,
      getSessionAffect: () => null,
    })
    expect(await noState.recallForSituation('s1')).toBeNull()

    const noSurface = createFailureRecallService({
      searchLessons: () => [],
      getSessionAffect: () => SESSION,
    })
    expect(await noSurface.recallForSituation('s1')).toBeNull()
  })

  it('unstamped candidates never serve this trigger, and the shared cap holds', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [],
      listStampedLessons: () => [{ rule: 'unstamped lesson' }],
      getSessionAffect: () => SESSION,
      capPerSession: 1,
    })
    expect(await service.recallForSituation('s1')).toBeNull()

    const capped = createFailureRecallService({
      searchLessons: () => [LESSON],
      listStampedLessons: () => STAMPED,
      getSessionAffect: () => SESSION,
      capPerSession: 1,
    })
    expect(await capped.recallForFailure('s1', 't')).not.toBeNull()
    expect(await capped.recallForSituation('s1')).toBeNull() // cap shared
  })
})

/**
 * The routes-never-grades invariant (P4 audit) + resolved tension 3: the
 * candidate type carries no severity at all, and the ONLY affect it carries
 * is the capture stamp read as a coordinate for distance — never a grade.
 * Pin the shape so a future field addition has to come through this test
 * (and a conscious decision), not by accident.
 */
describe('routes-never-grades — the candidate type is severity-blind, distance-only on affect', () => {
  it('RecallLessonCandidate carries exactly rule/pinned/suppressed/capturedAffect', () => {
    expectTypeOf<keyof RecallLessonCandidate>().toEqualTypeOf<
      'rule' | 'pinned' | 'suppressed' | 'capturedAffect'
    >()
  })

  it('two lessons identical but for capture severity select identically', async () => {
    // The candidate type cannot even express severity: a harshly-captured
    // lesson and a calmly-captured one map to the same candidate, so
    // selection is structurally identical (store order decides).
    const calm: RecallLessonCandidate = { rule: 'A', pinned: false, suppressed: false }
    const harsh: RecallLessonCandidate = { rule: 'B', pinned: false, suppressed: false }
    const service = createFailureRecallService({ searchLessons: () => [calm, harsh] })
    const first = await service.recallForFailure('s1', 'tool-x')
    expect(first).toContain('A')

    const reversed = createFailureRecallService({ searchLessons: () => [harsh, calm] })
    expect(await reversed.recallForFailure('s1', 'tool-x')).toContain('B')
  })
})
