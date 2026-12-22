/**
 * SCNS Broker Mesh canvas — the SDK-free helpers behind extension.mjs.
 *
 * The extension's job is "find or start the dashboard server, hand its URL to
 * the host, map agent actions onto its API". Each of those is exercised here
 * with fake spawn / fetch / fs, so the contract holds without a Copilot runtime.
 */
import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import {
  EMPTY_SAMPLE,
  buildChildNode,
  buildGlobalNode,
  buildOverview,
  type BrokerSample,
} from '../../../src/meta-dashboard/aggregator.js'
import type { ProjectRow } from '../../../src/meta-broker/registry.js'
// Plain ESM helpers shipped with the extension; no types on purpose.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore — .mjs module without a declaration file
import * as lib from '../../../.github/extensions/scns-broker-canvas/lib.mjs'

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
    instanceId: 'inst',
    childPid: 1,
    lastSeenAt: null,
    lastError: null,
    healthFailures: 0,
    autonomyLevel: null,
    autoApproveThreshold: null,
    selfIssueRepo: null,
    upstreamRepo: null,
    writeTargetRepo: null,
    createdAt: 'x',
    updatedAt: 'y',
    ...overrides,
  }
}

const SAMPLE: BrokerSample = {
  health: { status: 'ok', uptime_seconds: 5 },
  authed: { status: 'ready', pid: 1, instance_id: 'inst' },
  sessions: [
    {
      id: 'sess-a',
      purpose: 'copilot-hook',
      status: 'active',
      last_heartbeat: '2026-10-24 19:59:59',
    },
    { id: 'meta-dashboard-operator', purpose: 'operator', status: 'active' },
  ],
  teams: [{ id: 't1', name: 'qa' }],
  messages: [
    {
      id: 'm1',
      sender_id: 'meta-dashboard-operator',
      receiver_id: 'sess-a',
      content: 'hi',
      created_at: '2026-10-24 19:59:00',
      read_at: '2026-10-24 19:59:30',
    },
    {
      id: 'm2',
      sender_id: 'sess-a',
      receiver_id: null,
      content: 'x'.repeat(400),
      created_at: '2026-10-24 19:58:00',
    },
  ],
  errors: [],
}

function overview() {
  const global = buildGlobalNode({ url: 'http://127.0.0.1:3456', sample: SAMPLE, nowMs: NOW })
  const child = buildChildNode({ registry: row(), sample: SAMPLE, nowMs: NOW })
  const parked = buildChildNode({
    registry: row({
      projectId: 'beta-bbbbbbbb',
      status: 'stopped',
      stoppedReason: 'idle',
      boundPort: null,
    }),
    sample: EMPTY_SAMPLE,
    nowMs: NOW,
  })
  return buildOverview({
    nowMs: NOW,
    collectMs: 3,
    supervisor: {
      pidfilePath: 'p',
      pid: 42,
      alive: true,
      startedAt: null,
      registryPath: 'r',
      registryExists: true,
    },
    global,
    children: [child, parked],
    warnings: [],
  })
}

describe('parseAnnouncement', () => {
  it('accepts only the listening line with a loopback URL', () => {
    expect(
      lib.parseAnnouncement('{"event":"listening","url":"http://127.0.0.1:51234","port":51234}'),
    ).toMatchObject({ url: 'http://127.0.0.1:51234' })
    expect(
      lib.parseAnnouncement('{"event":"listening","url":"http://localhost:3460"}'),
    ).not.toBeNull()
    expect(lib.parseAnnouncement('{"event":"listening","url":"http://evil.example:80"}')).toBeNull()
    expect(lib.parseAnnouncement('{"event":"other","url":"http://127.0.0.1:1"}')).toBeNull()
    expect(lib.parseAnnouncement('meta-dashboard: http://127.0.0.1:3460')).toBeNull()
    expect(lib.parseAnnouncement('[1,2]')).toBeNull()
  })
})

describe('node resolution', () => {
  it('prefers SCNS_NODE when it exists on disk, otherwise falls back to PATH node', () => {
    expect(lib.nodeCandidates({ env: { SCNS_NODE: 'C:\\n\\node.exe' } })).toEqual([
      'C:\\n\\node.exe',
    ])
    expect(lib.nodeCandidates({ env: {} })).toEqual([])
    expect(
      lib.resolveNodeBinary({
        env: { SCNS_NODE: 'C:\\n\\node.exe' },
        exists: () => false,
      }),
    ).toBe('node')
    expect(
      lib.resolveNodeBinary({
        env: { SCNS_NODE: '/x/node' },
        exists: () => true,
      }),
    ).toBe('/x/node')
  })
})

describe('canvasUrl', () => {
  it('deep-links a known tab and ignores anything else', () => {
    expect(lib.canvasUrl('http://127.0.0.1:1/', { tab: 'messages' })).toBe(
      'http://127.0.0.1:1/#messages',
    )
    expect(lib.canvasUrl('http://127.0.0.1:1', { tab: 'nope' })).toBe('http://127.0.0.1:1/')
    expect(lib.canvasUrl('http://127.0.0.1:1', undefined)).toBe('http://127.0.0.1:1/')
  })
})

describe('summaries for the agent', () => {
  it('summarizeOverview keeps brokers, sessions (minus the operator) and roll-ups', () => {
    const s = lib.summarizeOverview(overview())
    expect(s.supervisor).toEqual({ alive: true, pid: 42, registry: 'r' })
    expect(s.global).toMatchObject({ id: 'global', state: 'running', reachable: true })
    expect(s.children.map((c: { id: string; state: string }) => [c.id, c.state])).toEqual([
      ['alpha-aaaaaaaa', 'running'],
      ['beta-bbbbbbbb', 'stopped-idle'],
    ])
    expect(s.children[0].sessions).toEqual([
      expect.objectContaining({ id: 'sess-a', status: 'active', heartbeat: '1s ago' }),
    ])
    expect(s.children[0].teams).toEqual([{ id: 't1', name: 'qa' }])
    expect(s.children[0].messageCount).toBe(2)
    expect(s.totals.sessions).toBe(2)
  })

  it('summarizeMessages is newest-first, names the operator, trims content, and filters by broker', () => {
    const all = lib.summarizeMessages(overview())
    expect(all).toHaveLength(4)
    expect(all[0]).toMatchObject({
      id: 'm1',
      from: 'operator',
      to: 'sess-a',
      read: true,
      delivered: false,
    })
    expect(all[2]).toMatchObject({ id: 'm2', to: 'everyone' })
    expect(all[2].content.length).toBe(300)
    const only = lib.summarizeMessages(overview(), { brokerId: 'alpha-aaaaaaaa', limit: 1 })
    expect(only).toHaveLength(1)
    expect(only[0].brokerId).toBe('alpha-aaaaaaaa')
  })
})

describe('createDashboardApi', () => {
  it('maps actions onto the dashboard routes with JSON bodies', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch
    const api = lib.createDashboardApi('http://127.0.0.1:9/', { fetchImpl })
    await api.overview({ fresh: true })
    await api.action('alpha-aaaaaaaa', 'wake')
    await api.send('global', { content: 'hi', receiverId: 'a' })
    await api.register({ path: 'C:\\repo', port: 3511 })
    await api.brokerMessages('p1', { limit: 5, since: '1h' })
    expect(calls.map((c) => [c.method, c.url.replace('http://127.0.0.1:9', '')])).toEqual([
      ['GET', '/api/overview?fresh=1'],
      ['POST', '/api/brokers/alpha-aaaaaaaa/wake'],
      ['POST', '/api/brokers/global/messages'],
      ['POST', '/api/projects'],
      ['GET', '/api/brokers/p1/messages?limit=5&since=1h'],
    ])
    expect(calls[2]?.body).toEqual({ receiverId: 'a', teamId: null, content: 'hi' })
    expect(calls[3]?.body).toEqual({ path: 'C:\\repo', port: 3511, autonomyLevel: null })
  })

  it('surfaces the server detail on a refusal', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: false, detail: "'p' is running — nothing to wake" }), {
        status: 409,
      })) as unknown as typeof fetch
    const api = lib.createDashboardApi('http://127.0.0.1:9', { fetchImpl })
    await expect(api.action('p', 'wake')).rejects.toThrow(/nothing to wake/)
  })
})

describe('findAnnouncedDashboard', () => {
  const ping = (ok: boolean) =>
    (async () =>
      new Response(JSON.stringify(ok ? { ok: true, name: 'scns-meta-dashboard' } : { ok: false }), {
        status: 200,
      })) as unknown as typeof fetch

  it('reuses an announced server that still answers, ignores a stale or foreign one', async () => {
    const good = {
      announcePath: 'a',
      exists: () => true,
      read: () => JSON.stringify({ url: 'http://127.0.0.1:4000' }),
    }
    expect(await lib.findAnnouncedDashboard({ ...good, fetchImpl: ping(true) })).toBe(
      'http://127.0.0.1:4000',
    )
    expect(await lib.findAnnouncedDashboard({ ...good, fetchImpl: ping(false) })).toBeNull()
    expect(
      await lib.findAnnouncedDashboard({
        ...good,
        read: () => JSON.stringify({ url: 'http://evil.example' }),
        fetchImpl: ping(true),
      }),
    ).toBeNull()
    expect(
      await lib.findAnnouncedDashboard({ ...good, read: () => 'garbage', fetchImpl: ping(true) }),
    ).toBeNull()
    expect(
      await lib.findAnnouncedDashboard({ ...good, exists: () => false, fetchImpl: ping(true) }),
    ).toBeNull()
  })
})

describe('spawnDashboard', () => {
  class FakeProc extends EventEmitter {
    stdout = new EventEmitter()
    stderr = new EventEmitter()
    killed = false
    kill() {
      this.killed = true
    }
  }

  it('refuses when dist/cli.js is missing, with the fix in the message', async () => {
    await expect(
      lib.spawnDashboard({
        repoRoot: '/r',
        node: 'node',
        exists: () => false,
        spawnImpl: () => new FakeProc(),
      }),
    ).rejects.toThrow(/npm run build/)
  })

  it('resolves with the announced URL and passes --exit-with-pid', async () => {
    let seen: { cmd: string; args: string[] } | null = null
    const proc = new FakeProc()
    const spawnImpl = (cmd: string, args: string[]) => {
      seen = { cmd, args }
      setImmediate(() => {
        proc.stderr.emit('data', Buffer.from('warming up\n'))
        proc.stdout.emit(
          'data',
          Buffer.from('{"event":"listening","url":"http://127.0.0.1:5123","port":5123}\n'),
        )
      })
      return proc
    }
    const out = await lib.spawnDashboard({
      repoRoot: '/r',
      node: '/n',
      exists: () => true,
      spawnImpl,
      parentPid: 777,
    })
    expect(out.url).toBe('http://127.0.0.1:5123')
    expect(out.child).toBe(proc)
    expect(seen!.cmd).toBe('/n')
    expect(seen!.args.slice(1, 3)).toEqual(['meta-dashboard', 'serve'])
    expect(seen!.args).toContain('--exit-with-pid')
    expect(seen!.args[seen!.args.indexOf('--exit-with-pid') + 1]).toBe('777')
    expect(seen!.args).toContain('--json')
  })

  it('rejects with the stderr tail when the process exits before announcing', async () => {
    const proc = new FakeProc()
    const spawnImpl = () => {
      setImmediate(() => {
        proc.stderr.emit('data', Buffer.from('Error: better-sqlite3 ABI mismatch'))
        proc.emit('exit', 1, null)
      })
      return proc
    }
    await expect(
      lib.spawnDashboard({ repoRoot: '/r', node: '/n', exists: () => true, spawnImpl }),
    ).rejects.toThrow(/exited before announcing \(code 1.*ABI mismatch/)
  })

  it('times out a silent process and kills it', async () => {
    const proc = new FakeProc()
    await expect(
      lib.spawnDashboard({
        repoRoot: '/r',
        node: '/n',
        exists: () => true,
        spawnImpl: () => proc,
        timeoutMs: 20,
      }),
    ).rejects.toThrow(/did not announce within 20ms/)
    expect(proc.killed).toBe(true)
  })
})

describe('createDashboardLauncher', () => {
  it('reuses an announced dashboard and memoises concurrent starts', async () => {
    let pings = 0
    const fetchImpl = (async () => {
      pings += 1
      return new Response(JSON.stringify({ ok: true, name: 'scns-meta-dashboard' }), {
        status: 200,
      })
    }) as unknown as typeof fetch
    const launcher = lib.createDashboardLauncher({
      repoRoot: '/r',
      announcePath: 'announce.json',
      exists: () => true,
      read: () => JSON.stringify({ url: 'http://127.0.0.1:4100' }),
      fetchImpl,
      spawnImpl: () => {
        throw new Error('must not spawn when an announced server answers')
      },
      node: '/n',
    })
    const [a, b] = await Promise.all([launcher.ensureRunning(), launcher.ensureRunning()])
    expect(a.url).toBe('http://127.0.0.1:4100')
    expect(b).toBe(a)
    expect(a.spawned).toBe(false)
    expect(pings).toBeGreaterThan(0)
    await launcher.stopIfSpawned()
  })
})
