import { describe, it, expect } from 'vitest'
import {
  brainsFromProjects,
  brainNames,
  personStatus,
  personUnavailable,
  renderStateLine,
  truncateSnippetAtWord,
} from '@/lib/brains'
import type { MetaProjectsResponse } from '@/lib/api'

const projects: MetaProjectsResponse = {
  available: true,
  projects: [
    {
      projectId: 'recipes-ab12cd34',
      projectRoot: '/Users/someone/Documents/recipes',
      status: 'running',
      boundPort: 3460,
      lastSeenAt: '2026-12-06 12:00:00',
    },
    {
      projectId: 'trips-99aabbcc',
      projectRoot: '/Users/someone/trips',
      status: 'stopped',
      boundPort: null,
      lastSeenAt: null,
    },
  ],
}

describe('brainsFromProjects', () => {
  it('lists the live registry rows, named by folder', () => {
    const brains = brainsFromProjects(projects)
    expect(brains).toHaveLength(2)
    expect(brains[0]).toEqual({
      projectId: 'recipes-ab12cd34',
      root: '/Users/someone/Documents/recipes',
      status: 'running',
      name: 'recipes',
    })
    expect(brains[1].name).toBe('trips')
    expect(brains[1].status).toBe('stopped')
  })

  it('names a root containing spaces by its folder', () => {
    const brains = brainsFromProjects({
      available: true,
      projects: [
        {
          projectId: 'p-00000000',
          projectRoot: '/Users/someone/My Great Novel',
          status: 'registered',
          boundPort: null,
          lastSeenAt: null,
        },
      ],
    })
    expect(brains[0].root).toBe('/Users/someone/My Great Novel')
    expect(brains[0].name).toBe('My Great Novel')
    expect(brains[0].status).toBe('registered')
  })

  it('falls back to a humanized project id for a degenerate root', () => {
    const brains = brainsFromProjects({
      available: true,
      projects: [
        {
          projectId: 'novel-12345678',
          projectRoot: '/',
          status: 'registered',
          boundPort: null,
          lastSeenAt: null,
        },
      ],
    })
    expect(brains[0].name).toBe('novel')
  })

  it('handles an empty or unavailable list', () => {
    expect(brainsFromProjects({ available: true, projects: [] })).toEqual([])
    expect(brainsFromProjects({ available: false, reason: 'no-meta-registry' })).toEqual([])
  })
})

describe('brainNames', () => {
  it('maps project ids to person names', () => {
    const names = brainNames(brainsFromProjects(projects))
    expect(names.get('recipes-ab12cd34')).toBe('recipes')
    expect(names.get('trips-99aabbcc')).toBe('trips')
  })
})

describe('personStatus', () => {
  it('speaks the glossary, never the state machine', () => {
    expect(personStatus('running')).toBe('awake')
    expect(personStatus('registered')).toBe('waking up')
    expect(personStatus('starting')).toBe('waking up')
    expect(personStatus('stopped')).toBe('asleep')
    expect(personStatus('failed')).toContain('asleep')
    expect(personStatus('failing')).toContain('having trouble')
    expect(personStatus(null)).toBe('in an unknown state')
  })

  it('never phrases a state as a verdict', () => {
    for (const status of ['running', 'registered', 'starting', 'failing', 'failed', 'stopped']) {
      const words = personStatus(status)
      expect(words).not.toMatch(/negative|avoid|don't|bad\b/i)
    }
  })
})

describe('renderStateLine', () => {
  const state = {
    mood: { valence: 0.12, arousal: 0.3 },
    region: 'positive-calm',
    dominantShare: 'rest',
    activeConcepts: ['steady'],
    sessionsFolded: 42,
    updatedAtMs: 1_000_000,
  }

  it('mirrors the engine ask-render voice exactly', () => {
    // 2 hours after updatedAtMs
    const line = renderStateLine(state, 1_000_000 + 2 * 3_600_000)
    expect(line).toBe(
      'state: mood positive-calm (v +0.12, a 0.30), leaning rest; inside: steady — 42 sessions folded, last 2 hours ago',
    )
  })

  it('says "recently" within the hour and omits empty concepts', () => {
    const line = renderStateLine({ ...state, activeConcepts: [] }, 1_000_000 + 60_000)
    expect(line).toBe(
      'state: mood positive-calm (v +0.12, a 0.30), leaning rest — 42 sessions folded, last recently',
    )
  })

  it('is null when there is no state to speak of', () => {
    expect(renderStateLine(null)).toBeNull()
    expect(renderStateLine(undefined)).toBeNull()
  })
})

describe('personUnavailable', () => {
  it('translates reasons into person sentences without reason codes', () => {
    expect(personUnavailable('no-meta-registry')).toContain('point me at a folder')
    expect(
      personUnavailable('graph-not-built (the meta-graph-refresh task has not run yet)'),
    ).toContain('still getting organized')
    expect(personUnavailable('registry-error: locked')).not.toContain('registry')
    expect(personUnavailable(undefined)).not.toContain('undefined')
  })
})

describe('truncateSnippetAtWord', () => {
  it('mirrors the engine truncateAtWord: word boundary plus ellipsis', () => {
    const text = 'alpha bravo charlie delta echo foxtrot'
    const out = truncateSnippetAtWord(text, 20)
    expect(out.endsWith('…')).toBe(true)
    const body = out.slice(0, -1).trimEnd()
    expect(text.startsWith(body)).toBe(true)
    expect(text[body.length]).toBe(' ')
  })

  it('returns short text unchanged', () => {
    expect(truncateSnippetAtWord('short', 240)).toBe('short')
  })
})
