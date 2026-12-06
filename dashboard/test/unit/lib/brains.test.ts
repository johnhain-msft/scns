import { describe, it, expect } from 'vitest'
import {
  brainsFromOverview,
  brainNames,
  personStatus,
  personUnavailable,
  renderStateLine,
} from '@/lib/brains'
import type { MetaGraphOverview } from '@/lib/api'

const overview: MetaGraphOverview = {
  available: true,
  nodes: [
    {
      nodeId: 'project:recipes-ab12cd34',
      kind: 'project',
      projectId: 'recipes-ab12cd34',
      label: 'recipes-ab12cd34',
      content: 'root=/Users/someone/Documents/recipes status=running',
    },
    {
      nodeId: 'broker:recipes-ab12cd34',
      kind: 'broker',
      projectId: 'recipes-ab12cd34',
      label: 'recipes-ab12cd34 broker',
      content: 'status=running port=3460',
    },
    {
      nodeId: 'project:trips-99aabbcc',
      kind: 'project',
      projectId: 'trips-99aabbcc',
      label: 'trips-99aabbcc',
      content: 'root=/Users/someone/trips status=stopped',
    },
    {
      nodeId: 'broker:global',
      kind: 'broker',
      projectId: null,
      label: 'global broker (singleton)',
      content: null,
    },
  ],
}

describe('brainsFromOverview', () => {
  it('lists only project nodes, named by folder, with root and status parsed', () => {
    const brains = brainsFromOverview(overview)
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

  it('parses a root containing spaces', () => {
    const brains = brainsFromOverview({
      available: true,
      nodes: [
        {
          nodeId: 'project:p-00000000',
          kind: 'project',
          projectId: 'p-00000000',
          label: 'p-00000000',
          content: 'root=/Users/someone/My Great Novel status=registered',
        },
      ],
    })
    expect(brains[0].root).toBe('/Users/someone/My Great Novel')
    expect(brains[0].name).toBe('My Great Novel')
    expect(brains[0].status).toBe('registered')
  })

  it('falls back to a humanized project id when content does not parse', () => {
    const brains = brainsFromOverview({
      available: true,
      nodes: [
        {
          nodeId: 'project:novel-12345678',
          kind: 'project',
          projectId: 'novel-12345678',
          label: 'novel-12345678',
          content: null,
        },
      ],
    })
    expect(brains[0]).toEqual({
      projectId: 'novel-12345678',
      root: null,
      status: null,
      name: 'novel',
    })
  })

  it('handles an empty overview', () => {
    expect(brainsFromOverview({ available: true, nodes: [] })).toEqual([])
    expect(brainsFromOverview({ available: false, reason: 'no-meta-registry' })).toEqual([])
  })
})

describe('brainNames', () => {
  it('maps project ids to person names', () => {
    const names = brainNames(brainsFromOverview(overview))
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
