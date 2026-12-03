import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import http from 'node:http'
import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { createBrokerServer, type BrokerServer } from '../../../../src/broker/server.js'
import type Database from 'better-sqlite3'

const PROJECT_ROOT = process.platform === 'win32' ? 'C:\\repo\\fabrikam' : '/repo/fabrikam'
const NESTED_DIR =
  process.platform === 'win32' ? 'C:\\repo\\fabrikam\\src\\app' : '/repo/fabrikam/src/app'
const FOREIGN_DIR = process.platform === 'win32' ? 'C:\\repo\\elsewhere' : '/repo/elsewhere'
const NO_REGISTRY =
  process.platform === 'win32' ? 'C:\\nonexistent\\meta.db' : '/nonexistent/meta.db'

interface Shaped {
  status: number
  body: Record<string, unknown>
}

function request(
  server: Server,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<Shaped> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined
    const req = http.request(
      {
        hostname: 'localhost',
        port: (server.address() as { port: number }).port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        let responseBody = ''
        res.on('data', (chunk: Buffer) => {
          responseBody += chunk.toString()
        })
        res.on('end', () => {
          let parsed: unknown
          try {
            parsed = JSON.parse(responseBody)
          } catch {
            parsed = responseBody
          }
          resolve({ status: res.statusCode!, body: parsed as Record<string, unknown> })
        })
      },
    )
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

/**
 * The server-side write guard (global-fallback context-bleed fix): a request
 * claiming a working directory outside this broker's root may READ but never
 * WRITE. Identity-less requests pass (operator surfaces carry no cwd).
 */
describe('write-guard middleware', () => {
  let db: Database.Database
  let broker: BrokerServer
  let server: Server
  const searchCalls: Array<{ skipExperience?: boolean } | undefined> = []
  const briefingCalls: Array<Record<string, unknown> | undefined> = []

  async function start(projectRoot?: string): Promise<void> {
    searchCalls.length = 0
    briefingCalls.length = 0
    db = openDatabase(':memory:')
    const eventLog = createEventLog(db)
    broker = createBrokerServer(db, eventLog, undefined, undefined, {
      ...(projectRoot ? { projectRoot, projectId: 'fabrikam-ee9a1386' } : {}),
      metaRegistryDbPath: NO_REGISTRY,
      dashboardReadinessTimeoutMs: 0,
    })
    broker.setDashboardDeps({
      memorySearch: {
        search: async (_q: string, _k: number, opts?: { skipExperience?: boolean }) => {
          searchCalls.push(opts)
          return {
            results: [{ content: 'a memory' }],
            ...(opts?.skipExperience ? {} : { experienceId: 42 }),
          }
        },
        briefing: async (_q: string, _k: number, opts?: Record<string, unknown>) => {
          briefingCalls.push(opts)
          return {
            text: 'Relevant SCNS memories:\nsomething',
            chunkIds: [1],
            ...(opts?.['skipExperience'] ? {} : { experienceId: 42 }),
          }
        },
      },
    })
    server = createServer(broker.app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  }

  afterEach(async () => {
    await broker.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
  })

  describe('on a broker with a project root', () => {
    it('refuses a write whose X-SCNS-Cwd header is foreign, and persists nothing', async () => {
      await start(PROJECT_ROOT)
      const res = await request(
        server,
        'POST',
        '/api/state',
        { key: 'k', value: 'v', session_id: 's1' },
        { 'X-SCNS-Cwd': FOREIGN_DIR },
      )
      expect(res.status).toBe(409)
      expect(res.body['error']).toBe('project_mismatch')
      expect(res.body['working_dir']).toBe(FOREIGN_DIR)
      const n = (db.prepare('SELECT COUNT(*) AS n FROM shared_state').get() as { n: number }).n
      expect(n).toBe(0)
    })

    it('accepts the same write when the claimed cwd is inside the root', async () => {
      await start(PROJECT_ROOT)
      const res = await request(
        server,
        'POST',
        '/api/state',
        { key: 'k', value: 'v', session_id: 's1' },
        { 'X-SCNS-Cwd': NESTED_DIR },
      )
      expect(res.status).not.toBe(409)
    })

    it('accepts an identity-less write (operator surfaces carry no cwd)', async () => {
      await start(PROJECT_ROOT)
      const res = await request(server, 'POST', '/api/state', {
        key: 'k',
        value: 'v',
        session_id: 's1',
      })
      expect(res.status).not.toBe(409)
    })

    it('always allows reads, foreign claim or not', async () => {
      await start(PROJECT_ROOT)
      const res = await request(server, 'GET', '/api/list_sessions', undefined, {
        'X-SCNS-Cwd': FOREIGN_DIR,
      })
      expect(res.status).toBe(200)
    })

    it('refuses a foreign-cwd hook before any session row is created', async () => {
      await start(PROJECT_ROOT)
      const res = await request(server, 'POST', '/api/hooks/user-prompt', {
        event: 'user-prompt',
        sessionId: '0f55b9e1-4c13-4e92-9f30-aaaaaaaaaaaa',
        timestamp: new Date().toISOString(),
        metadata: { cwd: FOREIGN_DIR, hookName: 'onUserPromptSubmitted' },
      })
      expect(res.status).toBe(409)
      const sessions = (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n
      expect(sessions).toBe(0)
      const events = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n
      expect(events).toBe(0)
    })

    it('leaves POST /api/affect/recall alone (read allowlist)', async () => {
      await start(PROJECT_ROOT)
      const res = await request(
        server,
        'POST',
        '/api/affect/recall',
        { sessionId: 's1', tool: 'bash' },
        { 'X-SCNS-Cwd': FOREIGN_DIR },
      )
      // Dark harness: the route 404s because no affect service is wired —
      // the point is the guard did NOT turn it into a 409.
      expect(res.status).toBe(404)
    })

    it('serves the context briefing to a foreign cwd but suppresses the experience write', async () => {
      await start(PROJECT_ROOT)
      const res = await request(server, 'POST', '/api/extension/context', {
        prompt: 'how do I deploy?',
        cwd: FOREIGN_DIR,
        sessionId: '0f55b9e1-4c13-4e92-9f30-bbbbbbbbbbbb',
      })
      expect(res.status).toBe(200)
      expect(res.body['additionalContext']).toBeTruthy()
      expect(res.body['experienceId']).toBeUndefined()
      expect(briefingCalls).toHaveLength(1)
      expect(briefingCalls[0]?.['skipExperience']).toBe(true)
    })

    it('keeps the experience write for a served cwd on the context briefing', async () => {
      await start(PROJECT_ROOT)
      const res = await request(server, 'POST', '/api/extension/context', {
        prompt: 'how do I deploy?',
        cwd: NESTED_DIR,
        sessionId: '0f55b9e1-4c13-4e92-9f30-cccccccccccc',
      })
      expect(res.status).toBe(200)
      expect(res.body['experienceId']).toBe(42)
      expect(briefingCalls[0]?.['skipExperience']).toBeUndefined()
    })

    it('answers memory search for a foreign cwd without an experience row or id', async () => {
      await start(PROJECT_ROOT)
      const res = await request(server, 'GET', '/api/memory/search?q=deploy', undefined, {
        'X-SCNS-Cwd': FOREIGN_DIR,
      })
      expect(res.status).toBe(200)
      expect(res.body['results']).toBeTruthy()
      expect(res.body['experienceId']).toBeUndefined()
      expect(searchCalls).toHaveLength(1)
      expect(searchCalls[0]?.skipExperience).toBe(true)
    })

    it('keeps the experienceId on memory search for a served cwd', async () => {
      await start(PROJECT_ROOT)
      const res = await request(server, 'GET', '/api/memory/search?q=deploy', undefined, {
        'X-SCNS-Cwd': NESTED_DIR,
      })
      expect(res.status).toBe(200)
      expect(res.body['experienceId']).toBe(42)
    })
  })

  describe('on a broker with no project root', () => {
    it('passes foreign-claimed writes through unchanged (no boundary to enforce)', async () => {
      await start()
      const res = await request(
        server,
        'POST',
        '/api/state',
        { key: 'k', value: 'v', session_id: 's1' },
        { 'X-SCNS-Cwd': FOREIGN_DIR },
      )
      expect(res.status).not.toBe(409)
    })
  })
})
