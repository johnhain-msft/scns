import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { createBrokerServer, type BrokerServer } from '../../../../src/broker/server.js'

function request(
  server: Server,
  path: string,
): Promise<{ status: number; body: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: 'localhost',
        port: (server.address() as { port: number }).port,
        path,
        method: 'GET',
      },
      (res) => {
        let responseBody = ''
        res.on('data', (chunk: Buffer) => {
          responseBody += chunk.toString()
        })
        res.on('end', () => {
          resolve({
            status: res.statusCode!,
            body: JSON.parse(responseBody) as Record<string, any>,
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('GET /api/affect/state — the broker serves its own digest, read-only', () => {
  let db: ReturnType<typeof openDatabase>
  let broker: BrokerServer
  let server: Server
  let tempDir: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-affect-state-routes-'))
    db = openDatabase(':memory:')
    const eventLog = createEventLog(db)
    broker = createBrokerServer(db, eventLog, undefined, undefined, {
      metaRegistryDbPath: join(tempDir, 'meta-broker.db'),
      metaGraphVaultDbPath: join(tempDir, 'no-such-vault.db'),
    })
    server = createServer(broker.app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  })

  afterEach(async () => {
    await broker.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
    rmSync(tempDir, { recursive: true, force: true })
  })

  function seedRepoState(): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS affect_repo_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mood_valence REAL NOT NULL,
        mood_arousal REAL NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        sessions_folded INTEGER NOT NULL DEFAULT 0,
        tool_rates TEXT,
        fold_version INTEGER NOT NULL
      )
    `)
    db.prepare(
      `INSERT INTO affect_repo_state
         (id, mood_valence, mood_arousal, updated_at_ms, sessions_folded, fold_version)
       VALUES (1, 0.08, 0.09, ?, 7, 3)`,
    ).run(Date.now())
  }

  it('answers available:false before any fold has ever run', async () => {
    const res = await request(server, '/api/affect/state')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ available: false })
  })

  it('serves the folded digest once state exists', async () => {
    seedRepoState()
    const res = await request(server, '/api/affect/state')
    expect(res.status).toBe(200)
    expect(res.body.available).toBe(true)
    expect(res.body.state.mood).toEqual({ valence: 0.08, arousal: 0.09 })
    expect(typeof res.body.state.region).toBe('string')
    expect(res.body.state.sessionsFolded).toBe(7)
  })

  it('INVARIANT: serving the digest emits nothing — reads never fold', async () => {
    seedRepoState()
    await request(server, '/api/affect/state')
    await request(server, '/api/affect/state')
    const events = db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'affect_input'")
      .get() as { n: number }
    expect(events.n).toBe(0)
  })
})
