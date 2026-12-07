/**
 * "Remember this" route — the explicit human memory verb (W4 verb (b), 2026-12-07).
 *
 * Pins the verb's contract: the person supplies only their words; the SERVER derives the key so
 * every kept note lands under `remember/` (path-as-provenance = human-explicit, the one memory
 * class that needs no harvest); and the words are stored VERBATIM — no header or wrapper that
 * would pollute retrieval snippets.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import http from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { registerDashboardRoutes } from '../../../../src/broker/routes/dashboard-routes.js'
import type Database from 'better-sqlite3'

let db: Database.Database
let server: Server
let stored: Array<{ key: string; value: string }>
let storeWired: boolean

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
    ...(storeWired
      ? {
          memoryStore: {
            store: async (key: string, value: string) => {
              stored.push({ key, value })
              return { stored: true, key }
            },
          },
        }
      : {}),
  } as Parameters<typeof registerDashboardRoutes>[1])
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
}

beforeEach(() => {
  db = openDatabase(':memory:')
  stored = []
  storeWired = true
})

afterEach(async () => {
  await new Promise((r) => server.close(r))
  closeDatabase(db)
})

describe('POST /api/memory/remember', () => {
  it('stores the person words VERBATIM under a server-derived remember/ key', async () => {
    await startServer()
    const text = 'The oven runs hot — use 160 instead of 180.'
    const res = await post('/api/memory/remember', { text })
    expect(res.status).toBe(200)
    expect(stored).toHaveLength(1)
    expect(stored[0]!.value).toBe(text)
    expect(stored[0]!.key).toMatch(/^remember\/\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$/)
    expect(res.body.stored).toBe(true)
    expect(res.body.rememberedAs).toBe(stored[0]!.key)
  })

  it('refuses an empty or missing text with 400 and stores nothing', async () => {
    await startServer()
    expect((await post('/api/memory/remember', { text: '' })).status).toBe(400)
    expect((await post('/api/memory/remember', {})).status).toBe(400)
    expect(stored).toHaveLength(0)
  })

  it('ignores a client-supplied key — the server owns provenance', async () => {
    await startServer()
    const res = await post('/api/memory/remember', {
      text: 'keep this',
      key: 'notes/evil-override.md',
    })
    expect(res.status).toBe(200)
    expect(stored[0]!.key.startsWith('remember/')).toBe(true)
  })

  it('answers 503 when the memory store is not wired', async () => {
    storeWired = false
    await startServer()
    const res = await post('/api/memory/remember', { text: 'keep this' })
    expect(res.status).toBe(503)
    expect(res.body.stored).toBe(false)
  })
})
