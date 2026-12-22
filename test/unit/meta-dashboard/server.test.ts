/**
 * Meta-dashboard HTTP server — routes, security headers, and the registry
 * writes behind each operator action.
 *
 * The collector is replaced with one that builds the overview from the real
 * registry file plus a canned broker sample, so an action's effect is visible
 * in the next snapshot exactly as it would be live. The broker client is a
 * fake that records what the operator path sends.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  applyMetaSchema,
  getProject,
  registerProject,
  updateChildState,
} from '../../../src/meta-broker/registry.js'
import {
  EMPTY_SAMPLE,
  buildChildNode,
  buildGlobalNode,
  buildOverview,
  readRegistryRows,
  type BrokerSample,
} from '../../../src/meta-dashboard/aggregator.js'
import type { BrokerClient } from '../../../src/meta-dashboard/broker-client.js'
import { deriveProjectId } from '../../../src/broker/project-identity.js'
import {
  startMetaDashboardServer,
  type MetaDashboardServer,
} from '../../../src/meta-dashboard/server.js'
import type { CollectorOptions } from '../../../src/meta-dashboard/aggregator.js'

const SAMPLE: BrokerSample = {
  health: { status: 'ok', version: '0.1.0', uptime_seconds: 10, memory_mb: 50 },
  authed: { status: 'ready', pid: 99, instance_id: 'inst-1', last_request_age_seconds: 3 },
  sessions: [
    {
      id: 'sess-a',
      purpose: 'copilot-hook',
      status: 'active',
      last_heartbeat: '2026-10-24 19:59:55',
    },
  ],
  teams: [{ id: 't1', name: 'qa' }],
  messages: [],
  errors: [],
}

let dir: string
let metaDbPath: string
let server: MetaDashboardServer
const sent: Array<{ kind: string; payload: unknown }> = []

function fakeClient(baseUrl: string): BrokerClient {
  return {
    baseUrl,
    publicHealth: async () => ({ status: 'ok' }),
    authedHealth: async () => ({ status: 'ready' }),
    listSessions: async () => [],
    listTeams: async () => [],
    recentMessages: async () => [
      {
        id: 'm-live',
        sender_id: 'sess-a',
        receiver_id: null,
        content: 'from fetch',
        created_at: '2026-10-24 19:00:00',
      },
    ],
    registerSession: async (input) => {
      sent.push({ kind: 'register', payload: { baseUrl, ...input } })
      return { id: input.id }
    },
    sendMessage: async (input) => {
      sent.push({ kind: 'send', payload: { baseUrl, ...input } })
      return {
        id: 'm-new',
        sender_id: input.senderId,
        receiver_id: input.receiverId,
        content: input.content,
      }
    },
    sendTeamMessage: async (teamId, input) => {
      sent.push({ kind: 'team', payload: { baseUrl, teamId, ...input } })
      return { id: 'm-team', sender_id: input.senderId, receiver_id: null, content: input.content }
    },
    resolve: async () => ({ resolved: false }),
    shutdown: async () => undefined,
  }
}

async function collector(opts: CollectorOptions): Promise<ReturnType<typeof buildOverview>> {
  const nowMs = Date.now()
  const rows = readRegistryRows(opts.metaDbPath)
  return buildOverview({
    nowMs,
    collectMs: 1,
    supervisor: {
      pidfilePath: 'pidfile',
      pid: 1,
      alive: true,
      startedAt: null,
      registryPath: opts.metaDbPath,
      registryExists: true,
    },
    global: buildGlobalNode({ url: opts.globalBrokerUrl, sample: SAMPLE, nowMs }),
    children: rows.map((r) =>
      buildChildNode({ registry: r, sample: r.boundPort === null ? EMPTY_SAMPLE : SAMPLE, nowMs }),
    ),
    warnings: [],
  })
}

beforeEach(async () => {
  sent.length = 0
  dir = mkdtempSync(join(tmpdir(), 'scns-meta-dash-'))
  metaDbPath = join(dir, 'meta.db')
  const db = new Database(metaDbPath)
  applyMetaSchema(db)
  registerProject(db, { projectId: 'p1', projectRoot: '/abs/p1', desiredPort: 3504 })
  updateChildState(db, 'p1', {
    status: 'running',
    boundPort: 3504,
    childPid: 99,
    instanceId: 'inst-1',
    lastSeenAt: '2026-10-24T19:59:50.000Z',
  })
  registerProject(db, { projectId: 'p2', projectRoot: '/abs/p2', desiredPort: 3505 })
  updateChildState(db, 'p2', {
    status: 'stopped',
    stoppedReason: 'idle',
    boundPort: null,
    childPid: null,
    instanceId: null,
    lastSeenAt: null,
  })
  db.close()

  server = await startMetaDashboardServer({
    port: 0,
    metaDbPath,
    scnsHome: dir,
    globalBrokerUrl: 'http://127.0.0.1:3456',
    token: null,
    pollMs: 60_000,
    collector,
    actionDeps: { deriveIssueRepo: async () => 'example-org/example-repo' },
    clientFactory: fakeClient,
    uiDir: join(process.cwd(), 'src', 'meta-dashboard', 'ui'),
  })
})

afterEach(async () => {
  await server.close()
  rmSync(dir, { recursive: true, force: true })
})

const url = (path: string): string => `${server.url}${path}`
const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(url(path), {
    method: 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

describe('static UI', () => {
  it('serves the page with a strict CSP and no inline script', async () => {
    const res = await fetch(url('/'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/text\/html/)
    const csp = res.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    const html = await res.text()
    expect(html).toContain('<script src="/app.js">')
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
    expect(html).not.toMatch(/\son[a-z]+=/i)
  })

  it('serves the script and stylesheet with their content types', async () => {
    const js = await fetch(url('/app.js'))
    expect(js.headers.get('content-type')).toMatch(/javascript/)
    const css = await fetch(url('/app.css'))
    expect(css.headers.get('content-type')).toMatch(/text\/css/)
    expect((await fetch(url('/nope.txt'))).status).toBe(404)
  })

  it('refuses a request whose Host is not this server', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(server.url)
      const req = httpRequest(
        {
          host: u.hostname,
          port: Number(u.port),
          path: '/api/ping',
          headers: { Host: 'evil.example:80' },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(403)
  })
})

describe('read API', () => {
  it('ping identifies the server', async () => {
    const body = (await (await fetch(url('/api/ping'))).json()) as Record<string, unknown>
    expect(body).toMatchObject({ ok: true, name: 'scns-meta-dashboard', url: server.url })
  })

  it('overview reflects the registry: running child + idle child', async () => {
    const o = (await (await fetch(url('/api/overview'))).json()) as {
      children: Array<{ id: string; state: string; sessions: unknown[] }>
      global: { state: string }
    }
    expect(o.global.state).toBe('running')
    expect(o.children.map((c) => [c.id, c.state])).toEqual([
      ['p1', 'running'],
      ['p2', 'stopped-idle'],
    ])
    expect(o.children[0]?.sessions).toHaveLength(1)
  })

  it('a broker message pull goes through the client for a live child, 409 for a parked one', async () => {
    const ok = await fetch(url('/api/brokers/p1/messages?limit=5'))
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { messages: Array<{ id: string; brokerId: string }> }
    expect(body.messages[0]).toMatchObject({ id: 'm-live', brokerId: 'p1' })
    expect((await fetch(url('/api/brokers/p2/messages'))).status).toBe(409)
    expect((await fetch(url('/api/brokers/nope/messages'))).status).toBe(404)
  })

  it('the SSE stream opens with an overview event', async () => {
    const first = await new Promise<string>((resolve, reject) => {
      const u = new URL(server.url)
      const req = httpRequest(
        { host: u.hostname, port: Number(u.port), path: '/api/stream', headers: { Host: u.host } },
        (res) => {
          let buf = ''
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8')
            if (buf.includes('event: overview')) {
              res.destroy()
              resolve(buf)
            }
          })
          res.on('error', () => resolve(buf))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(first).toContain('retry: 3000')
    expect(first).toContain('event: overview')
  })
})

describe('operator actions', () => {
  it('wakes an idle child and the registry row flips to registered', async () => {
    const res = await post('/api/brokers/p2/wake')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; detail: string }
    expect(body.ok).toBe(true)
    const db = new Database(metaDbPath, { readonly: true })
    expect(getProject(db, 'p2')?.status).toBe('registered')
    db.close()
    const act = (await (await fetch(url('/api/activity'))).json()) as {
      entries: Array<{ kind: string; text: string }>
    }
    expect(act.entries[0]).toMatchObject({ kind: 'operator-action' })
    expect(act.entries[0]?.text).toMatch(/woke 'p2'/)
  })

  it('stop records an operator stop and keeps the runtime identity for the supervisor', async () => {
    const res = await post('/api/brokers/p1/stop')
    expect(res.status).toBe(200)
    const db = new Database(metaDbPath, { readonly: true })
    expect(getProject(db, 'p1')).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: 3504,
      instanceId: 'inst-1',
    })
    db.close()
    const o = (await (await fetch(url('/api/overview?fresh=1'))).json()) as {
      children: Array<{ id: string; state: string }>
    }
    expect(o.children.find((c) => c.id === 'p1')?.state).toBe('stop-requested')
  })

  it('maps refusals to HTTP status codes', async () => {
    expect((await post('/api/brokers/p1/wake')).status).toBe(409) // running: nothing to wake
    expect((await post('/api/brokers/global/wake')).status).toBe(409)
    expect((await post('/api/brokers/nope/wake')).status).toBe(404)
    expect((await post('/api/brokers/p1/dance')).status).toBe(404)
    expect((await post('/api/brokers/p1/remove')).status).toBe(409) // live child
  })

  it('refuses cross-origin POSTs', async () => {
    const res = await post('/api/brokers/p2/wake', undefined, { Origin: 'http://evil.example' })
    expect(res.status).toBe(403)
    const db = new Database(metaDbPath, { readonly: true })
    expect(getProject(db, 'p2')?.status).toBe('stopped')
    db.close()
    const site = await post('/api/brokers/p2/wake', undefined, { 'Sec-Fetch-Site': 'cross-site' })
    expect(site.status).toBe(403)
  })

  it('registers a project only from an absolute path and rejects garbage', async () => {
    expect((await post('/api/projects', { path: 'relative/thing' })).status).toBe(400)
    const res = await post('/api/projects', { path: process.cwd() })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; project: { projectId: string } }
    expect(body.ok).toBe(true)
    // The id is <checkout-dir-slug>-<path hash>, so compute it rather than
    // assuming the checkout directory is named 'scns' (worktrees are not).
    expect(body.project.projectId).toBe(deriveProjectId(process.cwd()))
  })
})

describe('operator messages', () => {
  it('registers the operator on the target broker and sends, then narrates it', async () => {
    const res = await post('/api/brokers/p1/messages', {
      content: 'pause edits',
      receiverId: 'sess-a',
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { ok: boolean; senderId: string; message: { id: string } }
    expect(body).toMatchObject({ ok: true, senderId: 'meta-dashboard-operator' })
    expect(sent.map((s) => s.kind)).toEqual(['register', 'send'])
    expect(sent[0]?.payload).toMatchObject({
      baseUrl: 'http://127.0.0.1:3504',
      id: 'meta-dashboard-operator',
      workingDir: '/abs/p1',
    })
    expect(sent[1]?.payload).toMatchObject({ receiverId: 'sess-a', content: 'pause edits' })
    const act = (await (await fetch(url('/api/activity'))).json()) as {
      entries: Array<{ text: string }>
    }
    expect(act.entries[0]?.text).toMatch(/operator → sess-a on p1: pause edits/)
  })

  it('routes a teamId to the team channel and a bare content to broadcast', async () => {
    await post('/api/brokers/p1/messages', { content: 'team up', teamId: 't1' })
    expect(sent.at(-1)).toMatchObject({
      kind: 'team',
      payload: { teamId: 't1', content: 'team up' },
    })
    await post('/api/brokers/p1/messages', { content: 'everyone' })
    expect(sent.at(-1)).toMatchObject({
      kind: 'send',
      payload: { receiverId: null, content: 'everyone' },
    })
  })

  it('validates the body: JSON only, content required, live broker required', async () => {
    const plain = await fetch(url('/api/brokers/p1/messages'), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'hi',
    })
    expect(plain.status).toBe(415)
    expect((await post('/api/brokers/p1/messages', { content: '   ' })).status).toBe(400)
    expect((await post('/api/brokers/p2/messages', { content: 'hi' })).status).toBe(409)
    expect(sent).toHaveLength(0)
  })
})
