/**
 * Ask feedback route — POST /api/experience/feedback (W4 verb (a), 2026-12-07).
 *
 * Pins the route's contract: `context` is REQUIRED (an outcome-in-context, never a bare thumbs
 * up/down), outcome is bounded to the [0,1] gradient, a missing store 503s, and a store refusal
 * is reported honestly instead of pretending the verb landed.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import http from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { registerDashboardRoutes } from '../../../../src/broker/routes/dashboard-routes.js'
import type { AskFeedbackInput } from '../../../../src/memory/ask-feedback.js'
import type Database from 'better-sqlite3'

let db: Database.Database
let server: Server
let recorded: AskFeedbackInput[]
let recordResult: { experienceId: number; settled: boolean } | null
let wired: boolean

function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      },
      (res) => {
        let out = ''
        res.on('data', (c: Buffer) => (out += c.toString()))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(out) }))
      },
    )
    req.on('error', reject)
    req.write(data)
    req.end()
  })
}

async function startServer(): Promise<void> {
  const app = express()
  app.use(express.json())
  registerDashboardRoutes(app, {
    db,
    eventLog: createEventLog(db),
    ...(wired
      ? {
          experienceFeedback: {
            record: (input: AskFeedbackInput) => {
              recorded.push(input)
              return recordResult
            },
          },
        }
      : {}),
  } as Parameters<typeof registerDashboardRoutes>[1])
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
}

const VALID = {
  question: 'what temperature does the oven run at',
  answer: 'the recipes brain says: use 160 instead of 180',
  answeredBy: 'recipes-ab12cd34',
  outcome: 1.0,
  context: 'baking bread today — exactly the note I needed',
}

beforeEach(() => {
  db = openDatabase(':memory:')
  recorded = []
  recordResult = { experienceId: 7, settled: true }
  wired = true
})

afterEach(async () => {
  await new Promise((r) => server.close(r))
  closeDatabase(db)
})

describe('POST /api/experience/feedback', () => {
  it('records the exchange and reports the settled row', async () => {
    await startServer()
    const res = await post('/api/experience/feedback', VALID)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ recorded: true, experienceId: 7, settled: true })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.context).toBe(VALID.context)
  })

  it('REFUSES a bare verdict: feedback without context words is a 400, nothing recorded', async () => {
    await startServer()
    const { context: _dropped, ...noContext } = VALID
    expect((await post('/api/experience/feedback', noContext)).status).toBe(400)
    expect((await post('/api/experience/feedback', { ...VALID, context: '' })).status).toBe(400)
    expect(recorded).toHaveLength(0)
  })

  it('bounds the outcome to the [0,1] gradient', async () => {
    await startServer()
    expect((await post('/api/experience/feedback', { ...VALID, outcome: 1.5 })).status).toBe(400)
    expect((await post('/api/experience/feedback', { ...VALID, outcome: -0.1 })).status).toBe(400)
    expect(recorded).toHaveLength(0)
  })

  it('answers 503 when the broker has no experience store', async () => {
    wired = false
    await startServer()
    const res = await post('/api/experience/feedback', VALID)
    expect(res.status).toBe(503)
    expect(res.body.recorded).toBe(false)
  })

  it('reports a store refusal honestly (500, recorded:false)', async () => {
    recordResult = null
    await startServer()
    const res = await post('/api/experience/feedback', VALID)
    expect(res.status).toBe(500)
    expect(res.body.recorded).toBe(false)
  })
})
