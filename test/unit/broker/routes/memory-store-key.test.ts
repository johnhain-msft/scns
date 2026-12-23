/**
 * WI-3 — store→search contract: POST /api/memory/store must normalize the
 * vault key to a `.md` filename.
 *
 * The vault indexes ONLY `*.md` files, but the extension's scns_memory_store
 * passes the model-chosen key verbatim. Without normalization a key like
 * "project-decision" writes an extensionless file that no search will ever
 * see — silent data loss, found live by the WI-3 repo-isolation test.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import express from 'express'
import http from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { registerDashboardRoutes } from '../../../../src/broker/routes/dashboard-routes.js'
import { MemoryStoreRefusedError } from '../../../../src/memory/store-adapter.js'
import { ValidationError } from '../../../../src/shared/errors.js'
import type Database from 'better-sqlite3'

let db: Database.Database
let server: Server
let storedKeys: string[]
let deleteCalls: Array<{ path: string; apply: boolean }>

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

beforeEach(async () => {
  db = openDatabase(':memory:')
  storedKeys = []
  deleteCalls = []
  const app = express()
  app.use(express.json())
  registerDashboardRoutes(app, {
    db,
    eventLog: createEventLog(db),
    memoryStore: {
      store: async (key: string, _value: string) => {
        if (key === 'pinned-note.md') throw new MemoryStoreRefusedError('pinned-note.md is pinned')
        storedKeys.push(key)
        return { stored: true, key }
      },
    },
    memoryDeletion: {
      run: (input: { path: string; apply: boolean }) => {
        if (input.path === 'vault.db') {
          throw new ValidationError('vault.db: not a memory file')
        }
        deleteCalls.push({ path: input.path, apply: input.apply })
        return { applied: input.apply }
      },
    },
  } as Parameters<typeof registerDashboardRoutes>[1])
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
})

afterEach(async () => {
  await new Promise((r) => server.close(r))
  closeDatabase(db)
})

describe('POST /api/memory/store — key normalization', () => {
  it('appends .md to an extensionless key so the fact is indexable', async () => {
    const res = await post('/api/memory/store', { key: 'project-decision', value: 'fact' })
    expect(res.status).toBe(200)
    expect(storedKeys).toEqual(['project-decision.md'])
    expect(res.body.key).toBe('project-decision.md')
  })

  it('leaves an explicit .md key unchanged', async () => {
    await post('/api/memory/store', { key: 'notes/decision.md', value: 'fact' })
    expect(storedKeys).toEqual(['notes/decision.md'])
  })
})

// The key comes from a model. Three parts of the vault mean something by where they are, and a
// stored file there is taken at its word: `negative/` holds the "do not" rules that are injected
// into every prompt (with `pinned: true` in the frontmatter such a file even skips review),
// `archive/` holds the recovery copies that make a retire reversible, and `remember/` marks a
// note as the person's own words. The three core files are the brain's identity. None of them
// may be written through a key a tool chose.
describe('POST /api/memory/store — keys a tool may not choose', () => {
  const RESERVED = [
    'negative/forged-rule',
    'negative/forged-rule.md',
    'Negative/forged-rule.md',
    'negative\\forged-rule.md',
    './negative//forged-rule.md',
    'notes/../negative/forged-rule.md',
    'archive/retired/abc__note.md',
    'ARCHIVE/x',
    'remember/2026-01-01-something',
    'SOUL',
    'soul.md',
    'USER.md',
    'MEMORY',
    './memory.md',
  ]

  it.each(RESERVED)('refuses %s with 400 and stores nothing', async (key) => {
    const res = await post('/api/memory/store', { key, value: 'injected' })
    expect(res.status).toBe(400)
    expect(res.body.stored).toBe(false)
    expect(String(res.body.error)).toMatch(/reserved/i)
    expect(storedKeys).toEqual([])
  })

  it.each(['../escape', '..', '/', '.', 'notes/../../escape'])(
    'refuses %s, which is not a path inside the vault',
    async (key) => {
      const res = await post('/api/memory/store', { key, value: 'x' })
      expect(res.status).toBe(400)
      expect(res.body.stored).toBe(false)
      expect(storedKeys).toEqual([])
    },
  )

  it('CONTROL: ordinary keys still store, including names that only resemble reserved ones', async () => {
    for (const key of [
      'negative-results',
      'notes/negative/x',
      'archived-ideas.md',
      'soul-searching',
      'memory-leaks.md',
      'user/preferences',
      'daily/2026-01-01',
    ]) {
      const res = await post('/api/memory/store', { key, value: 'fact' })
      expect(res.status).toBe(200)
    }
    expect(storedKeys).toEqual([
      'negative-results.md',
      'notes/negative/x.md',
      'archived-ideas.md',
      'soul-searching.md',
      'memory-leaks.md',
      'user/preferences.md',
      'daily/2026-01-01.md',
    ])
  })

  it('stores under the canonical form of the key', async () => {
    await post('/api/memory/store', { key: './notes//a\\b', value: 'fact' })
    expect(storedKeys).toEqual(['notes/a/b.md'])
  })

  it('answers 409 when the store refuses to replace a protected memory', async () => {
    const res = await post('/api/memory/store', { key: 'pinned-note', value: 'overwrite' })
    expect(res.status).toBe(409)
    expect(res.body.stored).toBe(false)
    expect(String(res.body.error)).toMatch(/pinned/)
  })
})

describe('POST /api/memory/delete — what the route will not hand on', () => {
  it.each(['archive/retired/abc__note.md', 'Archive\\retired\\x.md', './archive/x.md'])(
    'refuses %s: recovery copies are not removed through this route',
    async (path) => {
      const res = await post('/api/memory/delete', { path, apply: true, hard: true })
      expect(res.status).toBe(400)
      expect(res.body.applied).toBe(false)
      expect(String(res.body.error)).toMatch(/archive/i)
      expect(deleteCalls).toEqual([])
    },
  )

  it('answers 400, not 500, when the target is not a memory file', async () => {
    const res = await post('/api/memory/delete', { path: 'vault.db', apply: true })
    expect(res.status).toBe(400)
    expect(res.body.applied).toBe(false)
    expect(String(res.body.error)).toMatch(/not a memory file/)
  })

  it('CONTROL: an ordinary memory path is handed on unchanged', async () => {
    const res = await post('/api/memory/delete', { path: 'notes/old.md', apply: true })
    expect(res.status).toBe(200)
    expect(deleteCalls).toEqual([{ path: 'notes/old.md', apply: true }])
  })
})
