/**
 * Meta-dashboard activity feed — narrated from snapshot diffs.
 */
import { describe, it, expect } from 'vitest'
import { createActivityLog, diffOverviews } from '../../../src/meta-dashboard/activity.js'
import type {
  BrokerNode,
  MessageNode,
  MetaOverview,
  SessionNode,
} from '../../../src/meta-dashboard/types.js'

function session(id: string, brokerId: string, status = 'active'): SessionNode {
  return {
    id,
    brokerId,
    purpose: 'copilot-hook',
    workingDir: null,
    status,
    projectId: null,
    createdAt: null,
    lastHeartbeat: null,
    heartbeatAgeMs: 1000,
    heartbeatHealth: 'healthy',
    team: null,
    isOperator: id === 'meta-dashboard-operator',
  }
}

function message(
  id: string,
  brokerId: string,
  from: string,
  to: string | null,
  ageMs = 1000,
): MessageNode {
  return {
    id,
    brokerId,
    senderId: from,
    receiverId: to,
    teamId: null,
    toRole: null,
    replyTo: null,
    seq: null,
    content: `content of ${id} which is reasonably long so we can see the preview trim behave sensibly`,
    createdAt: new Date(Date.now() - ageMs).toISOString(),
    deliveredAt: null,
    readAt: null,
    disposition: null,
    ageMs,
  }
}

function broker(id: string, overrides: Partial<BrokerNode> = {}): BrokerNode {
  return {
    id,
    kind: id === 'global' ? 'global' : 'child',
    label: id === 'global' ? 'global broker' : id.replace(/-[0-9a-f]{8}$/, ''),
    projectRoot: null,
    port: 3504,
    url: 'http://127.0.0.1:3504',
    state: 'running',
    severity: 'good',
    registry: null,
    health: {
      reachable: true,
      status: 'ok',
      version: null,
      uptimeSeconds: null,
      memoryMb: null,
      sessionCounts: null,
      teams: null,
      pendingTasks: null,
      inProgressTasks: null,
      pid: null,
      instanceId: null,
      lastRequestAgeSeconds: null,
      error: null,
    },
    sessions: [],
    teams: [],
    messages: [],
    notes: [],
    ...overrides,
  }
}

function overview(children: BrokerNode[], supervisorAlive = true): MetaOverview {
  return {
    generatedAt: new Date().toISOString(),
    collectMs: 1,
    supervisor: {
      pidfilePath: 'p',
      pid: supervisorAlive ? 7 : null,
      alive: supervisorAlive,
      startedAt: null,
      registryPath: 'r',
      registryExists: true,
    },
    global: broker('global'),
    children,
    totals: {
      brokersByState: {
        running: 0,
        starting: 0,
        failing: 0,
        failed: 0,
        'stopped-idle': 0,
        'stopped-operator': 0,
        'stop-requested': 0,
        registered: 0,
        unreachable: 0,
      },
      sessions: 0,
      sessionsByStatus: {},
      teams: 0,
      messages: 0,
      recentMessages: 0,
    },
    warnings: [],
  }
}

describe('diffOverviews', () => {
  it('the first snapshot narrates nothing — there is no "before" to compare against', () => {
    const next = overview([
      broker('alpha-aaaaaaaa', {
        sessions: [session('a', 'alpha-aaaaaaaa')],
        messages: [message('m1', 'alpha-aaaaaaaa', 'a', null)],
      }),
    ])
    expect(diffOverviews(null, next)).toEqual([])
  })

  it('reports broker state flips, new/gone sessions, status changes and new messages', () => {
    const id = 'alpha-aaaaaaaa'
    const prev = overview([
      broker(id, {
        state: 'starting',
        sessions: [session('a', id), session('gone', id)],
        teams: [{ id: 't1', brokerId: id, name: 'qa', status: null, createdAt: null }],
        messages: [message('m1', id, 'a', null, 60_000)],
      }),
    ])
    const next = overview([
      broker(id, {
        state: 'running',
        sessions: [
          session('a', id, 'idle'),
          session('b', id),
          session('meta-dashboard-operator', id),
        ],
        teams: [],
        messages: [message('m1', id, 'a', null, 65_000), message('m2', id, 'b', 'a', 2_000)],
      }),
    ])
    const out = diffOverviews(prev, next)
    const kinds = out.map((e) => e.kind)
    expect(kinds).toEqual([
      'broker-state',
      'session-status',
      'session-joined',
      'session-joined',
      'session-left',
      'team-gone',
      'message',
    ])
    expect(out[0]?.text).toBe('alpha: starting → running (port 3504)')
    expect(out[1]?.text).toBe('a on alpha: active → idle')
    expect(out[3]?.text).toMatch(/^operator console joined alpha/)
    expect(out[4]?.text).toBe('gone left alpha')
    expect(out[5]?.text).toBe('team "qa" archived on alpha')
    expect(out[6]?.text).toMatch(/^b → a on alpha: content of m2/)
  })

  it('notices the supervisor going down and coming back', () => {
    const up = overview([], true)
    const down = overview([], false)
    expect(diffOverviews(up, down)[0]).toMatchObject({ kind: 'supervisor', severity: 'critical' })
    expect(diffOverviews(down, up)[0]).toMatchObject({ kind: 'supervisor', severity: 'good' })
  })

  it('a newly registered broker shows up as a broker-state line', () => {
    const prev = overview([])
    const next = overview([broker('new-11111111', { state: 'registered', port: null })])
    expect(diffOverviews(prev, next)).toEqual([
      expect.objectContaining({ kind: 'broker-state', text: 'new registered (registered)' }),
    ])
  })
})

describe('createActivityLog', () => {
  it('assigns increasing ids, keeps a bounded ring, and lists newest-first', () => {
    let t = 1_000
    const log = createActivityLog({ max: 3, now: () => (t += 1000) })
    const id = 'p-00000000'
    log.observe(overview([broker(id, { sessions: [] })]))
    log.observe(overview([broker(id, { sessions: [session('a', id)] })]))
    log.observe(overview([broker(id, { sessions: [session('a', id), session('b', id)] })]))
    log.record({
      kind: 'operator-action',
      brokerId: id,
      sessionId: null,
      severity: 'good',
      text: 'woke p',
    })
    log.record({
      kind: 'operator-action',
      brokerId: id,
      sessionId: null,
      severity: 'good',
      text: 'reset p',
    })

    const all = log.list()
    expect(all).toHaveLength(3)
    expect(all.map((e) => e.text)).toEqual(['reset p', 'woke p', 'b joined p — copilot-hook'])
    expect(all[0]!.id).toBeGreaterThan(all[1]!.id)
    expect(log.since(all[1]!.id).map((e) => e.text)).toEqual(['reset p'])
    expect(log.list(1)).toHaveLength(1)
  })
})
