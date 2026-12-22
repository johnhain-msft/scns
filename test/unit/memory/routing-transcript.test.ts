/**
 * Routing transcript — one SessionTranscript over several per-CLI sources.
 *
 * Pins the composition rules the settle relies on: first-source-with-turns answers (id spaces are
 * disjoint, so this is a claim check), oracle mode survives as long as ANY source is live, and a
 * fallback is announced only when EVERY source degraded.
 */
import { describe, expect, it } from 'vitest'
import { createRoutingTranscript } from '../../../src/memory/routing-transcript.js'
import type { HumanTurn, SessionTranscript } from '../../../src/memory/session-transcript.js'

function source(
  mode: 'oracle' | 'fallback',
  turnsById: Record<string, readonly HumanTurn[]> = {},
  overrides: Partial<SessionTranscript> = {},
): SessionTranscript & { closed: boolean } {
  const s = {
    mode,
    reason: mode === 'fallback' ? 'store unavailable' : '',
    path: '/fixture/store',
    closed: false,
    humanTurns: (id: string) => turnsById[id] ?? [],
    close() {
      s.closed = true
    },
    ...overrides,
  }
  return s as SessionTranscript & { closed: boolean }
}

const turn = (turnIndex: number, text: string): HumanTurn => ({
  turnIndex,
  text,
  timestampMs: null,
})

describe('createRoutingTranscript', () => {
  it('is an oracle when any source is, and answers from the first source that has turns', () => {
    const copilot = source('oracle', { 'copilot-1': [turn(0, 'from copilot')] })
    const claude = source('oracle', {
      'copilot-1': [turn(0, 'NEVER — copilot already answered')],
      'claude-1': [turn(0, 'from claude')],
    })
    const router = createRoutingTranscript([copilot, claude])
    expect(router.mode).toBe('oracle')
    expect(router.reason).toBe('')
    expect(router.humanTurns('copilot-1').map((t) => t.text)).toEqual(['from copilot'])
    expect(router.humanTurns('claude-1').map((t) => t.text)).toEqual(['from claude'])
    expect(router.humanTurns('unknown-id')).toEqual([])
  })

  it('stays an oracle when one source degraded — the live one still carries its CLI', () => {
    const router = createRoutingTranscript([
      source('fallback'),
      source('oracle', { s1: [turn(0, 'hello')] }),
    ])
    expect(router.mode).toBe('oracle')
    expect(router.humanTurns('s1')).toHaveLength(1)
  })

  it('falls back only when every source degraded, with each reason named', () => {
    const a = source('fallback', {}, { reason: 'copilot store missing' })
    const b = source('fallback', {}, { reason: 'claude projects dir missing' })
    const router = createRoutingTranscript([a, b])
    expect(router.mode).toBe('fallback')
    expect(router.reason).toContain('copilot store missing')
    expect(router.reason).toContain('claude projects dir missing')
    expect(router.humanTurns('s1')).toEqual([])
  })

  it('skips a throwing source instead of masking the next one', () => {
    const broken = source(
      'oracle',
      {},
      {
        humanTurns: () => {
          throw new Error('schema drift mid-flight')
        },
      },
    )
    const healthy = source('oracle', { s1: [turn(0, 'still answered')] })
    const router = createRoutingTranscript([broken, healthy])
    expect(router.humanTurns('s1').map((t) => t.text)).toEqual(['still answered'])
  })

  it('closes every source, fallback ones included', () => {
    const a = source('oracle')
    const b = source('fallback')
    const router = createRoutingTranscript([a, b])
    router.close()
    expect(a.closed).toBe(true)
    expect(b.closed).toBe(true)
  })

  it('reports no sources configured when given none', () => {
    const router = createRoutingTranscript([])
    expect(router.mode).toBe('fallback')
    expect(router.reason).toBe('no transcript sources configured')
    expect(router.path).toBeNull()
  })
})
