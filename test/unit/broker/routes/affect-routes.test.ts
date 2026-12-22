/**
 * Affect exposure routes (#104) — the GOLDEN flag-off contract and the
 * enabled read path. Without an affectStore (SCNS_AFFECT unset), the
 * extension-context response is unchanged — no `affect` key anywhere —
 * and GET /api/affect/:sessionId answers 404. With a store late-bound via
 * setDashboardDeps (the production wiring), both surfaces expose the
 * state read-only.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import http from 'node:http'
import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { createBrokerServer, type BrokerServer } from '../../../../src/broker/server.js'
import { seedDefaultTasks } from '../../../../src/broker/storage/repositories/scheduler-repository.js'
import type Database from 'better-sqlite3'

function request(
  server: Server,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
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
          resolve({ status: res.statusCode!, body: parsed })
        })
      },
    )
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

const SNAPSHOT = {
  sessionId: 's1',
  valence: -0.4,
  arousal: 0.6,
  updatedAtMs: 1_700_000_000_000,
  counts: { events: 7, failures: 2, denials: 1, errors: 0 },
  foldVersion: 1,
}

describe('affect routes (#104)', () => {
  let db: Database.Database
  let broker: BrokerServer
  let server: Server

  beforeEach(async () => {
    db = openDatabase(':memory:')
    seedDefaultTasks(db)
    const eventLog = createEventLog(db)
    broker = createBrokerServer(db, eventLog, undefined, undefined, {
      dashboardReadinessTimeoutMs: 0,
    })
    server = createServer(broker.app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  })

  afterEach(async () => {
    await broker.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
  })

  describe('golden: no affect store wired (flag off)', () => {
    it('the extension-context response carries NO affect key', async () => {
      const res = await request(server, 'POST', '/api/extension/context', {
        prompt: 'anything at all',
        sessionId: 's1',
      })
      expect(res.status).toBe(200)
      expect(res.body as object).not.toHaveProperty('affect')
    })

    it('GET /api/affect/:sessionId answers 404', async () => {
      const res = await request(server, 'GET', '/api/affect/s1')
      expect(res.status).toBe(404)
    })

    it('never calls annotateAffect — no snapshot exists to record (#105 golden)', async () => {
      const annotated: unknown[] = []
      broker.setDashboardDeps({
        memorySearch: {
          search: async () => ({ results: [] }),
          briefing: async () => ({ text: 'Relevant SCNS memories:\n- x', experienceId: 42 }),
          annotateAffect: (...args: unknown[]) => {
            annotated.push(args)
          },
        },
      })
      const res = await request(server, 'POST', '/api/extension/context', {
        prompt: 'anything at all',
        sessionId: 's1',
      })
      expect(res.status).toBe(200)
      expect(annotated).toEqual([])
    })
  })

  describe('enabled: affect store late-bound via setDashboardDeps', () => {
    beforeEach(() => {
      broker.setDashboardDeps({
        affectStore: {
          get: (sessionId: string) => (sessionId === 's1' ? SNAPSHOT : null),
        },
      })
    })

    it('GET /api/affect/:sessionId returns the snapshot read-only', async () => {
      const res = await request(server, 'GET', '/api/affect/s1')
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({
        sessionId: 's1',
        valence: -0.4,
        arousal: 0.6,
        counts: { events: 7, failures: 2, denials: 1, errors: 0 },
        foldVersion: 1,
      })
      expect((res.body as { updatedAt: string }).updatedAt).toBe(
        new Date(SNAPSHOT.updatedAtMs).toISOString(),
      )
    })

    it('an unknown session still answers 404', async () => {
      const res = await request(server, 'GET', '/api/affect/nope')
      expect(res.status).toBe(404)
    })

    it('annotates the retrieval-moment sample onto the experience row the briefing created (#105)', async () => {
      const annotated: Array<{ experienceId: number; annotation: unknown }> = []
      broker.setDashboardDeps({
        memorySearch: {
          search: async () => ({ results: [] }),
          briefing: async () => ({ text: 'Relevant SCNS memories:\n- x', experienceId: 42 }),
          annotateAffect: (experienceId: number, annotation: unknown) => {
            annotated.push({ experienceId, annotation })
          },
        },
      })

      const res = await request(server, 'POST', '/api/extension/context', {
        prompt: 'anything at all',
        sessionId: 's1',
      })
      expect(res.status).toBe(200)
      expect(annotated).toEqual([
        {
          experienceId: 42,
          annotation: {
            valence: SNAPSHOT.valence,
            arousal: SNAPSHOT.arousal,
            capturedAtMs: SNAPSHOT.updatedAtMs,
            foldVersion: SNAPSHOT.foldVersion,
          },
        },
      ])

      // unknown session → no snapshot → no annotation, even with a row created
      const before = annotated.length
      await request(server, 'POST', '/api/extension/context', {
        prompt: 'anything at all',
        sessionId: 'nope',
      })
      expect(annotated.length).toBe(before)
    })

    it('the context response gains the snapshot rider for a known session only', async () => {
      const known = await request(server, 'POST', '/api/extension/context', {
        prompt: 'anything at all',
        sessionId: 's1',
      })
      expect(known.status).toBe(200)
      expect(known.body).toMatchObject({
        affect: { valence: -0.4, arousal: 0.6, updatedAtMs: SNAPSHOT.updatedAtMs },
      })

      const unknown = await request(server, 'POST', '/api/extension/context', {
        prompt: 'anything at all',
        sessionId: 'nope',
      })
      expect(unknown.body as object).not.toHaveProperty('affect')

      const noSession = await request(server, 'POST', '/api/extension/context', {
        prompt: 'anything at all',
      })
      expect(noSession.body as object).not.toHaveProperty('affect')
    })
  })
  // ── #113 — recall on failure ─────────────────────────────────────────

  describe('#113 recall route', () => {
    it('golden: without a failureRecall service the route answers 404', async () => {
      const res = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
      })
      expect(res.status).toBe(404)
    })

    it('returns the lesson text when enabled, null for junk bodies', async () => {
      broker.setDashboardDeps({
        failureRecall: {
          recallForFailure: async (sessionId: string, tool: string) =>
            `Prior lesson from this repository's memory, relevant to ${tool}: read the log. [${sessionId}]`,
        },
      })
      const ok = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
      })
      expect(ok.status).toBe(200)
      expect(String((ok.body as { recall: string }).recall)).toContain('shell')

      const junk = await request(server, 'POST', '/api/affect/recall', { tool: 42 })
      expect(junk.status).toBe(200)
      expect((junk.body as { recall: null }).recall).toBeNull()
    })

    it("event: 'success' dispatches to recallForSuccess; absent method answers null", async () => {
      // Surprising-success trigger (resolved tensions: recall is not
      // negative-only) — same route, same fail-open posture.
      broker.setDashboardDeps({
        failureRecall: {
          recallForFailure: async () => 'failure lesson',
          recallForSuccess: async (_s: string, tool: string) => `success lesson for ${tool}`,
        },
      })
      const success = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
        event: 'success',
      })
      expect((success.body as { recall: string }).recall).toBe('success lesson for shell')

      const failure = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
      })
      expect((failure.body as { recall: string }).recall).toBe('failure lesson')

      // A minimal dep without the success method stays valid: success
      // events degrade to null instead of erroring.
      broker.setDashboardDeps({
        failureRecall: { recallForFailure: async () => 'failure lesson' },
      })
      const degraded = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
        event: 'success',
      })
      expect(degraded.status).toBe(200)
      expect((degraded.body as { recall: null }).recall).toBeNull()
    })

    it('#107: checkIn rides the consult, gated by its own service', async () => {
      // check-in service alone (recall off): recall null, checkIn true
      broker.setDashboardDeps({
        pretoolCheckin: { shouldCheckIn: () => true },
      })
      const askOnly = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
      })
      expect(askOnly.status).toBe(200)
      expect(askOnly.body).toEqual({ recall: null, checkIn: true })

      // both wired: both fields carried; a throwing check-in degrades to false
      broker.setDashboardDeps({
        failureRecall: { recallForFailure: async () => 'lesson text' },
        pretoolCheckin: {
          shouldCheckIn: () => {
            throw new Error('boom')
          },
        },
      })
      const both = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
      })
      expect(both.body).toEqual({ recall: 'lesson text', checkIn: false })
    })

    it('a rejecting service degrades to {recall: null}, never an error', async () => {
      broker.setDashboardDeps({
        failureRecall: {
          recallForFailure: async () => {
            throw new Error('lookup exploded')
          },
        },
      })
      const res = await request(server, 'POST', '/api/affect/recall', {
        sessionId: 's1',
        tool: 'shell',
      })
      expect(res.status).toBe(200)
      expect((res.body as { recall: null }).recall).toBeNull()
    })

    it('MEASURED: the hooks route never waits on recall — a 3s-slow service leaves it fast', async () => {
      broker.setDashboardDeps({
        failureRecall: {
          recallForFailure: () =>
            new Promise<string | null>((resolve) => setTimeout(() => resolve('late'), 3_000)),
        },
      })
      const t0 = Date.now()
      const res = await request(server, 'POST', '/api/hooks/post-tool-use', {
        event: 'post-tool-use',
        sessionId: 's1',
        timestamp: new Date().toISOString(),
        tool: 'shell',
        metadata: { hookName: 'onPostToolUse', resultType: 'failure' },
      })
      const elapsed = Date.now() - t0
      expect(res.status).toBe(200)
      // generous bound for slow CI runners; the point is "not 3 seconds"
      expect(elapsed).toBeLessThan(1_500)
    })
  })
})
