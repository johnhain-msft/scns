/**
 * Recall on failure (#113) — the service: surprise gate, per-session cap,
 * bounded lookup, the neutral-text contract, and fail-open everywhere.
 */

import { describe, it, expect } from 'vitest'
import {
  BANNED_WRAPPER_PATTERN,
  RECALL_SESSION_CAP,
  createFailureRecallService,
  formatRecallText,
  type RecallLessonCandidate,
} from '../../../src/broker/services/failure-recall.js'

const LESSON: RecallLessonCandidate = {
  rule: "Don't rerun a failed quality gate without reading its log first.",
  confidence: 0.9,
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
})

describe('recallForFailure', () => {
  it('serves the best usable lesson: pinned first, then confidence; suppressed never', async () => {
    const service = createFailureRecallService({
      searchLessons: () => [
        { rule: 'suppressed rule', confidence: 0.99, suppressed: true },
        { rule: 'ordinary rule', confidence: 0.8 },
        { rule: 'pinned rule', confidence: 0.5, pinned: true },
      ],
    })
    const text = await service.recallForFailure('s1', 'shell')
    expect(text).toContain('pinned rule')
    expect(text).not.toContain('suppressed')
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
