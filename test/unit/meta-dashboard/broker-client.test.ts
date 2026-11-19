/**
 * Meta-dashboard broker client — the wire contract with a broker.
 *
 * The one property that matters most: READS are marked as monitoring traffic
 * (`x-scns-meta-probe`) so the dashboard's polling cannot hold a child busy
 * and defeat idle reaping; ACTIONS are not, because they are real demand.
 */
import { describe, it, expect } from 'vitest'
import { META_PROBE_HEADER } from '../../../src/broker/request-activity.js'
import { BrokerHttpError, createBrokerClient } from '../../../src/meta-dashboard/broker-client.js'

interface Captured {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: unknown
}

function fakeFetch(respond: (c: Captured) => { status?: number; body?: unknown } = () => ({})) {
  const calls: Captured[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const captured: Captured = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(captured)
    const out = respond(captured)
    const status = out.status ?? 200
    const text = out.body === undefined ? '' : JSON.stringify(out.body)
    return new Response(text, { status })
  }) as typeof fetch
  return { calls, fetchImpl }
}

describe('createBrokerClient', () => {
  it('marks every read as monitoring and carries the bearer token', async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({
      body: { sessions: [], teams: [], messages: [] },
    }))
    const client = createBrokerClient({
      baseUrl: 'http://127.0.0.1:3504/',
      token: 'tok',
      fetchImpl,
    })
    await client.publicHealth()
    await client.authedHealth()
    await client.listSessions()
    await client.listTeams()
    await client.recentMessages({ limit: 7, since: '24h' })
    await client.resolve('C:\\repo')

    expect(calls.map((c) => c.url)).toEqual([
      'http://127.0.0.1:3504/health',
      'http://127.0.0.1:3504/api/health',
      'http://127.0.0.1:3504/api/list_sessions',
      'http://127.0.0.1:3504/api/teams',
      'http://127.0.0.1:3504/api/orchestrator/recent-messages?limit=7&since=24h',
      'http://127.0.0.1:3504/api/meta/resolve?path=C%3A%5Crepo',
    ])
    for (const c of calls) {
      expect(c.method).toBe('GET')
      expect(c.headers[META_PROBE_HEADER]).toBe('1')
      expect(c.headers['Authorization']).toBe('Bearer tok')
    }
  })

  it('does NOT mark actions as monitoring — they are real demand', async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ body: { id: 'x' } }))
    const client = createBrokerClient({ baseUrl: 'http://127.0.0.1:3504', token: null, fetchImpl })
    await client.registerSession({ id: 'op', purpose: 'console', workingDir: 'C:\\r' })
    await client.sendMessage({ senderId: 'op', receiverId: 'a', content: 'hi' })
    await client.sendTeamMessage('t1', { senderId: 'op', content: 'team hi', toRole: 'dev' })
    await client.shutdown()

    expect(calls.map((c) => [c.method, c.url.replace('http://127.0.0.1:3504', '')])).toEqual([
      ['POST', '/api/register'],
      ['POST', '/api/messages'],
      ['POST', '/api/teams/t1/messages'],
      ['POST', '/api/shutdown'],
    ])
    for (const c of calls) {
      expect(c.headers[META_PROBE_HEADER]).toBeUndefined()
      expect(c.headers['Authorization']).toBeUndefined()
      expect(c.headers['Content-Type']).toBe('application/json')
    }
    expect(calls[0]?.body).toEqual({ id: 'op', purpose: 'console', working_dir: 'C:\\r' })
    expect(calls[1]?.body).toEqual({ sender_id: 'op', receiver_id: 'a', content: 'hi' })
    expect(calls[2]?.body).toEqual({
      sender_id: 'op',
      content: 'team hi',
      to_agent_id: null,
      to_role: 'dev',
    })
  })

  it('unwraps list envelopes and tolerates a missing field', async () => {
    const { fetchImpl } = fakeFetch((c) =>
      c.url.endsWith('/api/teams') ? { body: {} } : { body: { sessions: [{ id: 's' }] } },
    )
    const client = createBrokerClient({ baseUrl: 'http://127.0.0.1:1', fetchImpl })
    expect(await client.listSessions()).toEqual([{ id: 's' }])
    expect(await client.listTeams()).toEqual([])
  })

  it('surfaces a non-2xx as BrokerHttpError with status and body', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 401, body: { error: 'Missing token' } }))
    const client = createBrokerClient({ baseUrl: 'http://127.0.0.1:1', fetchImpl })
    const err = await client.listSessions().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BrokerHttpError)
    expect((err as BrokerHttpError).status).toBe(401)
    expect((err as BrokerHttpError).body).toContain('Missing token')
  })
})
