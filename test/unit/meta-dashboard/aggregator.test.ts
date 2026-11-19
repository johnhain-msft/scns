/**
 * Meta-dashboard aggregator — the pure state derivation.
 *
 * The dashboard's whole value is saying what each broker IS, folding the
 * registry's belief with what actually answers on the port. These tests pin
 * that fold: every registry status × reachability, the identity-mismatch
 * note, the operator-stop pending state, and the roll-ups.
 */
import { describe, it, expect } from 'vitest'
import type { ProjectRow } from '../../../src/meta-broker/registry.js'
import {
  EMPTY_SAMPLE,
  OPERATOR_SESSION_ID,
  buildChildNode,
  buildGlobalNode,
  buildOverview,
  buildTeams,
  buildTotals,
  carryForward,
  collectOverview,
  deriveChildState,
  heartbeatHealth,
  parseBrokerTime,
  sampleBroker,
  type BrokerSample,
} from '../../../src/meta-dashboard/aggregator.js'
import type { BrokerClient } from '../../../src/meta-dashboard/broker-client.js'
import type { SupervisorNode } from '../../../src/meta-dashboard/types.js'

const NOW = Date.parse('2026-10-24T20:00:00.000Z')

function row(overrides: Partial<ProjectRow> = {}): ProjectRow {
  return {
    projectId: 'alpha-aaaaaaaa',
    projectRoot: 'C:\\repo\\alpha',
    desiredPort: 3504,
    boundPort: 3504,
    status: 'running',
    stoppedReason: null,
    lastResolvedAt: null,
    instanceId: 'inst-1',
    childPid: 4242,
    lastSeenAt: '2026-10-24T19:59:50.000Z',
    lastError: null,
    healthFailures: 0,
    autonomyLevel: null,
    autoApproveThreshold: null,
    selfIssueRepo: null,
    upstreamRepo: null,
    writeTargetRepo: null,
    createdAt: '2026-10-01 10:00:00',
    updatedAt: '2026-10-24 19:59:50',
    ...overrides,
  }
}

function reachable(overrides: Partial<BrokerSample> = {}): BrokerSample {
  return {
    health: {
      status: 'ok',
      version: '0.1.0',
      uptime_seconds: 3600,
      memory_mb: 120.5,
      sessions: { active: 1, total: 1 },
      teams: 0,
      tasks: { pending: 0, in_progress: 0 },
    },
    authed: { status: 'ready', pid: 4242, instance_id: 'inst-1', last_request_age_seconds: 12 },
    sessions: [
      {
        id: 'sess-a',
        purpose: 'copilot-hook',
        working_dir: 'C:\\repo\\alpha',
        status: 'active',
        last_heartbeat: '2026-10-24 19:59:55',
        created_at: '2026-10-24 18:00:00',
        team: null,
      },
      {
        id: OPERATOR_SESSION_ID,
        purpose: 'operator',
        status: 'active',
        last_heartbeat: '2026-10-24 19:00:00',
      },
    ],
    teams: [{ id: 't1', name: 'qa', status: 'active' }],
    messages: [
      {
        id: 'm1',
        sender_id: 'sess-a',
        receiver_id: OPERATOR_SESSION_ID,
        content: 'hello',
        created_at: '2026-10-24 19:58:00',
        delivered_at: null,
        read_at: null,
        disposition: null,
      },
      {
        id: 'm2',
        sender_id: OPERATOR_SESSION_ID,
        receiver_id: null,
        content: 'old broadcast',
        created_at: '2026-10-24 10:00:00',
      },
    ],
    errors: [],
    ...overrides,
  }
}

describe('parseBrokerTime', () => {
  it('reads a zone-less SQLite timestamp as UTC', () => {
    expect(parseBrokerTime('2026-10-24 19:59:55')).toBe(Date.parse('2026-10-24T19:59:55Z'))
  })
  it('keeps an explicit zone', () => {
    expect(parseBrokerTime('2026-10-24T19:59:55.000Z')).toBe(Date.parse('2026-10-24T19:59:55Z'))
    expect(parseBrokerTime('2026-10-24T21:59:55+02:00')).toBe(Date.parse('2026-10-24T19:59:55Z'))
  })
  it('returns null for empty or garbage input', () => {
    expect(parseBrokerTime(null)).toBeNull()
    expect(parseBrokerTime('')).toBeNull()
    expect(parseBrokerTime('not a date')).toBeNull()
  })
})

describe('heartbeatHealth', () => {
  it('maps age bands to healthy / warning / stale / unknown', () => {
    expect(heartbeatHealth(5_000)).toBe('healthy')
    expect(heartbeatHealth(59_999)).toBe('healthy')
    expect(heartbeatHealth(60_000)).toBe('warning')
    expect(heartbeatHealth(299_999)).toBe('warning')
    expect(heartbeatHealth(300_000)).toBe('stale')
    expect(heartbeatHealth(null)).toBe('unknown')
  })
})

describe('deriveChildState', () => {
  it('running + reachable with matching identity → running / good', () => {
    const d = deriveChildState(row(), reachable())
    expect(d.state).toBe('running')
    expect(d.severity).toBe('good')
    expect(d.notes).toEqual([])
  })

  it('running + unreachable → unreachable / serious with an explicit note', () => {
    const d = deriveChildState(row(), EMPTY_SAMPLE)
    expect(d.state).toBe('unreachable')
    expect(d.severity).toBe('serious')
    expect(d.notes[0]).toMatch(/port 3504 is not answering/)
  })

  it('identity mismatch is flagged even when the port answers', () => {
    const sample = reachable({
      authed: { status: 'ready', pid: 1, instance_id: 'someone-else' },
    })
    const d = deriveChildState(row(), sample)
    expect(d.state).toBe('running')
    expect(d.severity).toBe('serious')
    expect(d.notes.join(' ')).toMatch(/identity mismatch/)
  })

  it('stopped/idle → stopped-idle / neutral, and says it wakes on demand', () => {
    const d = deriveChildState(
      row({ status: 'stopped', stoppedReason: 'idle', boundPort: null, childPid: null }),
      EMPTY_SAMPLE,
    )
    expect(d.state).toBe('stopped-idle')
    expect(d.severity).toBe('neutral')
    expect(d.notes[0]).toBe('wakes on demand')
  })

  it('stopped/operator WITH a bound port is a pending stop request', () => {
    const d = deriveChildState(row({ status: 'stopped', stoppedReason: 'operator' }), reachable())
    expect(d.state).toBe('stop-requested')
    expect(d.severity).toBe('warning')
    expect(d.notes[0]).toMatch(/still answering; waiting for the supervisor/)
  })

  it('stopped/operator without a bound port is a settled operator stop', () => {
    const d = deriveChildState(
      row({ status: 'stopped', stoppedReason: 'operator', boundPort: null }),
      EMPTY_SAMPLE,
    )
    expect(d.state).toBe('stopped-operator')
    expect(d.severity).toBe('neutral')
  })

  it('a NULL stopped_reason (pre-migration row) reads as an operator stop, never idle', () => {
    const d = deriveChildState(
      row({ status: 'stopped', stoppedReason: null, boundPort: null }),
      EMPTY_SAMPLE,
    )
    expect(d.state).toBe('stopped-operator')
  })

  it('failed with a survivor still answering notes the survivor', () => {
    const d = deriveChildState(
      row({ status: 'failed', healthFailures: 3, lastError: 'probe timeout' }),
      reachable(),
    )
    expect(d.state).toBe('failed')
    expect(d.severity).toBe('critical')
    expect(d.notes).toContain('a process still answers on its port (survivor)')
    expect(d.notes.join(' ')).toMatch(/3 consecutive probe failure/)
    expect(d.notes.join(' ')).toMatch(/last error: probe timeout/)
  })

  it('registered and starting are the pre-running states', () => {
    expect(
      deriveChildState(row({ status: 'registered', boundPort: null }), EMPTY_SAMPLE),
    ).toMatchObject({ state: 'registered', severity: 'neutral' })
    expect(deriveChildState(row({ status: 'starting' }), EMPTY_SAMPLE)).toMatchObject({
      state: 'starting',
      severity: 'warning',
    })
    expect(
      deriveChildState(row({ status: 'failing', healthFailures: 1 }), reachable()),
    ).toMatchObject({
      state: 'failing',
      severity: 'serious',
    })
  })
})

describe('buildChildNode / buildGlobalNode', () => {
  it('shapes sessions, teams and messages with ages and the operator flag', () => {
    const node = buildChildNode({ registry: row(), sample: reachable(), nowMs: NOW })
    expect(node.id).toBe('alpha-aaaaaaaa')
    expect(node.label).toBe('alpha')
    expect(node.url).toBe('http://127.0.0.1:3504')
    expect(node.health).toMatchObject({ reachable: true, pid: 4242, instanceId: 'inst-1' })

    const [a, op] = node.sessions
    expect(a).toMatchObject({
      id: 'sess-a',
      brokerId: 'alpha-aaaaaaaa',
      status: 'active',
      heartbeatAgeMs: 5_000,
      heartbeatHealth: 'healthy',
      isOperator: false,
    })
    expect(op).toMatchObject({
      id: OPERATOR_SESSION_ID,
      isOperator: true,
      heartbeatHealth: 'stale',
    })

    expect(node.teams).toEqual([
      { id: 't1', brokerId: 'alpha-aaaaaaaa', name: 'qa', status: 'active', createdAt: null },
    ])
    expect(node.messages[0]).toMatchObject({
      id: 'm1',
      senderId: 'sess-a',
      receiverId: OPERATOR_SESSION_ID,
      ageMs: 120_000,
      deliveredAt: null,
    })
    expect(node.messages[1]?.createdAt).toBe('2026-10-24T10:00:00.000Z')
  })

  it('a child with no bound port has no url and falls back to the desired port for display', () => {
    const node = buildChildNode({
      registry: row({ boundPort: null, status: 'stopped', stoppedReason: 'idle' }),
      sample: EMPTY_SAMPLE,
      nowMs: NOW,
    })
    expect(node.url).toBeNull()
    expect(node.port).toBe(3504)
    expect(node.sessions).toEqual([])
  })

  it('the global node is critical when unreachable and reports its port from the URL', () => {
    const down = buildGlobalNode({ url: 'http://127.0.0.1:3456', sample: EMPTY_SAMPLE, nowMs: NOW })
    expect(down).toMatchObject({ id: 'global', kind: 'global', port: 3456, state: 'unreachable' })
    expect(down.severity).toBe('critical')
    const up = buildGlobalNode({ url: 'http://localhost:3456', sample: reachable(), nowMs: NOW })
    expect(up).toMatchObject({ state: 'running', severity: 'good' })
  })
})

describe('buildTotals / buildOverview', () => {
  const supervisor: SupervisorNode = {
    pidfilePath: 'x',
    pid: 1,
    alive: true,
    startedAt: null,
    registryPath: 'y',
    registryExists: true,
  }

  it('counts children by state, sessions without the operator, and recent messages', () => {
    const global = buildGlobalNode({
      url: 'http://127.0.0.1:3456',
      sample: reachable(),
      nowMs: NOW,
    })
    const running = buildChildNode({ registry: row(), sample: reachable(), nowMs: NOW })
    const idle = buildChildNode({
      registry: row({
        projectId: 'other-11111111',
        status: 'stopped',
        stoppedReason: 'idle',
        boundPort: null,
      }),
      sample: EMPTY_SAMPLE,
      nowMs: NOW,
    })
    const totals = buildTotals([global, running, idle])
    expect(totals.brokersByState.running).toBe(1)
    expect(totals.brokersByState['stopped-idle']).toBe(1)
    // the global broker is not a child → not in brokersByState
    expect(Object.values(totals.brokersByState).reduce((a, b) => a + b, 0)).toBe(2)
    // 2 brokers × (sess-a) — the operator row is excluded from people-counts
    expect(totals.sessions).toBe(2)
    expect(totals.sessionsByStatus).toEqual({ active: 2 })
    expect(totals.teams).toBe(2)
    expect(totals.messages).toBe(4)
    expect(totals.recentMessages).toBe(2)

    const overview = buildOverview({
      nowMs: NOW,
      collectMs: 42,
      supervisor,
      global,
      children: [running, idle],
      warnings: ['w'],
    })
    expect(overview.generatedAt).toBe('2026-10-24T20:00:00.000Z')
    expect(overview.totals).toEqual(totals)
    expect(overview.warnings).toEqual(['w'])
  })
})

describe('sampleBroker', () => {
  it('never throws — each failed call becomes a null field plus an error line', async () => {
    const client: BrokerClient = {
      baseUrl: 'http://127.0.0.1:1',
      publicHealth: async () => ({ status: 'ok', uptime_seconds: 1 }),
      authedHealth: async () => {
        throw new Error('401 nope')
      },
      listSessions: async () => [{ id: 's1' }],
      listTeams: async () => {
        throw new Error('ECONNREFUSED')
      },
      recentMessages: async () => [],
      registerSession: async () => ({ id: 'x' }),
      sendMessage: async () => ({ id: 'm', sender_id: 'x', receiver_id: null, content: '' }),
      sendTeamMessage: async () => ({ id: 'm', sender_id: 'x', receiver_id: null, content: '' }),
      resolve: async () => ({ resolved: false }),
      shutdown: async () => undefined,
    }
    const sample = await sampleBroker(client)
    expect(sample.health).toEqual({ status: 'ok', uptime_seconds: 1 })
    expect(sample.authed).toBeNull()
    expect(sample.sessions).toEqual([{ id: 's1' }])
    expect(sample.teams).toBeNull()
    expect(sample.messages).toEqual([])
    expect(sample.errors).toEqual(['api/health: 401 nope', 'teams: ECONNREFUSED'])
  })
})

describe('carryForward', () => {
  const nowMs = NOW
  const prev = buildChildNode({ registry: row(), sample: reachable(), nowMs })

  it('does nothing without a previous node or without errors', () => {
    const node = buildChildNode({ registry: row(), sample: reachable(), nowMs })
    expect(carryForward(node, reachable(), null)).toBe(node)
    expect(carryForward(node, reachable(), prev)).toBe(node)
  })

  it('keeps the previous sessions/messages when only those calls failed, and says so', () => {
    const sample = reachable({
      sessions: null,
      messages: null,
      errors: ['sessions: The operation was aborted due to timeout', 'messages: HTTP 500 boom'],
    })
    const node = carryForward(buildChildNode({ registry: row(), sample, nowMs }), sample, prev)
    expect(node.state).toBe('running')
    expect(node.sessions).toEqual(prev.sessions)
    expect(node.messages).toEqual(prev.messages)
    expect(node.teams).toEqual(buildTeams('alpha-aaaaaaaa', sample.teams))
    expect(node.notes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^sessions stale — sessions: .*timeout/),
        expect.stringMatching(/^messages stale — messages: HTTP 500/),
      ]),
    )
  })

  it('a broker whose every probe timed out keeps its last known state as a warning', () => {
    const sample: BrokerSample = {
      ...EMPTY_SAMPLE,
      errors: [
        'health: The operation was aborted due to timeout',
        'api/health: timeout',
        'sessions: timeout',
        'teams: timeout',
        'messages: timeout',
      ],
    }
    const node = carryForward(buildChildNode({ registry: row(), sample, nowMs }), sample, prev)
    expect(node.state).toBe('running')
    expect(node.severity).toBe('warning')
    expect(node.health.reachable).toBe(true)
    expect(node.sessions).toEqual(prev.sessions)
    expect(node.notes[0]).toMatch(/^slow: every probe timed out/)
    expect(node.notes.join(' ')).not.toMatch(/not answering/)
  })

  it('a refused connection is genuinely unreachable — never softened', () => {
    const sample: BrokerSample = {
      ...EMPTY_SAMPLE,
      errors: ['health: fetch failed ECONNREFUSED', 'api/health: fetch failed ECONNREFUSED'],
    }
    const node = carryForward(buildChildNode({ registry: row(), sample, nowMs }), sample, prev)
    expect(node.state).toBe('unreachable')
    expect(node.severity).toBe('serious')
    expect(node.health.reachable).toBe(false)
  })

  it('collectOverview threads `previous` through so a flapping poll does not narrate departures', async () => {
    let fail = false
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input)
      if (fail && /list_sessions|recent-messages/.test(url)) {
        throw new Error('The operation was aborted due to timeout')
      }
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ status: 'ok', uptime_seconds: 1 }))
      if (url.endsWith('/api/health'))
        return new Response(JSON.stringify({ status: 'ready', pid: 1, instance_id: 'inst-1' }))
      if (url.includes('list_sessions'))
        return new Response(JSON.stringify({ sessions: [{ id: 'sess-a', status: 'active' }] }))
      if (url.includes('/api/teams')) return new Response(JSON.stringify({ teams: [] }))
      if (url.includes('recent-messages'))
        return new Response(
          JSON.stringify({
            messages: [
              {
                id: 'm1',
                sender_id: 'sess-a',
                receiver_id: null,
                content: 'x',
                created_at: '2026-10-24 19:00:00',
              },
            ],
          }),
        )
      return new Response('nope', { status: 404 })
    }) as typeof fetch
    const base = {
      metaDbPath: 'unused',
      scnsHome: 'unused',
      globalBrokerUrl: 'http://127.0.0.1:1',
      token: null,
      fetchImpl,
      isProcessAlive: () => false,
      readRegistry: () => [row()],
      now: () => NOW,
    }
    const first = await collectOverview(base)
    expect(first.children[0]?.sessions).toHaveLength(1)
    fail = true
    const second = await collectOverview({ ...base, previous: first })
    expect(second.children[0]?.sessions).toHaveLength(1)
    expect(second.children[0]?.messages).toHaveLength(1)
    expect(second.children[0]?.notes.join(' ')).toMatch(/sessions stale/)
    const bare = await collectOverview(base)
    expect(bare.children[0]?.sessions).toHaveLength(0)
  })
})

describe('carryForward — blips and the staleness bound', () => {
  const prev = buildChildNode({ registry: row(), sample: reachable(), nowMs: NOW })
  const dead: BrokerSample = {
    ...EMPTY_SAMPLE,
    errors: ['health: fetch failed', 'api/health: fetch failed', 'sessions: fetch failed'],
  }

  it('a whole-pass failure is carried even when the errors are not timeouts', () => {
    const node = carryForward(
      buildChildNode({ registry: row(), sample: dead, nowMs: NOW }),
      dead,
      prev,
      { nowMs: NOW, previousGeneratedAtMs: NOW - 5_000, assumeTransient: true },
    )
    expect(node.state).toBe('running')
    expect(node.severity).toBe('warning')
    expect(node.sessions).toEqual(prev.sessions)
    expect(node.staleSince).toBe(new Date(NOW - 5_000).toISOString())
    expect(node.notes[0]).toMatch(/reached no broker at all/)
  })

  it('stops carrying once the last real observation is older than the bound', () => {
    const staleNode = { ...prev, staleSince: new Date(NOW - 31_000).toISOString() }
    const node = carryForward(
      buildChildNode({ registry: row(), sample: dead, nowMs: NOW }),
      dead,
      staleNode,
      { nowMs: NOW, previousGeneratedAtMs: NOW - 5_000, assumeTransient: true },
    )
    expect(node.state).toBe('unreachable')
    expect(node.staleSince).toBeNull()
  })

  it('collectOverview flags a pass where every broker failed and recovers on the next', async () => {
    let blackout = false
    const fetchImpl = (async (input: string | URL | Request) => {
      if (blackout) throw new TypeError('fetch failed')
      const url = String(input)
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', uptime_seconds: 1 }))
      }
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ status: 'ready', pid: 1, instance_id: 'inst-1' }))
      }
      if (url.includes('list_sessions')) {
        return new Response(JSON.stringify({ sessions: [{ id: 'sess-a', status: 'active' }] }))
      }
      if (url.includes('/api/teams')) return new Response(JSON.stringify({ teams: [] }))
      if (url.includes('recent-messages')) return new Response(JSON.stringify({ messages: [] }))
      return new Response('nope', { status: 404 })
    }) as typeof fetch
    let t = NOW
    const base = {
      metaDbPath: 'unused',
      scnsHome: 'unused',
      globalBrokerUrl: 'http://127.0.0.1:1',
      token: null,
      fetchImpl,
      isProcessAlive: () => false,
      readRegistry: () => [row()],
      now: () => t,
    }
    const first = await collectOverview(base)
    expect(first.global.state).toBe('running')
    blackout = true
    t += 5_000
    const blip = await collectOverview({ ...base, previous: first })
    expect(blip.warnings.join(' | ')).toMatch(/reached no broker at all/)
    expect(blip.global.state).toBe('running')
    expect(blip.children[0]?.state).toBe('running')
    expect(blip.children[0]?.sessions).toHaveLength(1)
    expect(blip.children[0]?.staleSince).toBe(first.generatedAt)
    // Still dark 40s later: the bound expires and the truth shows.
    t += 40_000
    const dark = await collectOverview({ ...base, previous: blip })
    expect(dark.global.state).toBe('unreachable')
    expect(dark.children[0]?.state).toBe('unreachable')
    blackout = false
    t += 5_000
    const back = await collectOverview({ ...base, previous: dark })
    expect(back.global.state).toBe('running')
    expect(back.children[0]?.staleSince).toBeNull()
  })
})
