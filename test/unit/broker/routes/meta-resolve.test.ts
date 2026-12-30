import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { createBrokerServer, type BrokerServer } from '../../../../src/broker/server.js'
import {
  applyMetaSchema,
  getProject,
  getSupervisorHeartbeatAt,
  recordHealthFailure,
  recordSupervisorHeartbeat,
  registerProject,
  updateChildState,
} from '../../../../src/meta-broker/registry.js'
import { createMetaSupervisor } from '../../../../src/meta-broker/meta-supervisor.js'

function request(
  server: Server,
  path: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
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
            body: JSON.parse(responseBody) as Record<string, unknown>,
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

describe('GET /api/meta/resolve (W5 per-project feedback routing)', () => {
  let db: Database.Database
  let broker: BrokerServer
  let server: Server
  let tempDir: string
  let metaDbPath: string

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-meta-resolve-'))
    metaDbPath = join(tempDir, 'meta-broker.db')
    db = openDatabase(':memory:')
    const eventLog = createEventLog(db)
    broker = createBrokerServer(db, eventLog, undefined, undefined, {
      metaRegistryDbPath: metaDbPath,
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

  function seedProject(
    status: 'running' | 'failed',
    boundPort: number | null,
    lastSeenAt: string = new Date().toISOString(),
  ): void {
    const meta = new Database(metaDbPath)
    applyMetaSchema(meta)
    registerProject(meta, {
      projectId: 'fabrikam-content',
      projectRoot: '/Users/j/Coding_Projects/Fabrikam_Content',
    })
    updateChildState(meta, 'fabrikam-content', {
      status,
      boundPort,
      childPid: 123,
      instanceId: 'iid-1',
      lastSeenAt,
    })
    meta.close()
  }

  it('resolves a running child for a subdirectory of its root', async () => {
    seedProject('running', 3500)
    const res = await request(
      server,
      '/api/meta/resolve?path=' +
        encodeURIComponent('/Users/j/Coding_Projects/Fabrikam_Content/src/deep'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(true)
    expect(res.body.projectId).toBe('fabrikam-content')
    expect(res.body.boundPort).toBe(3500)
    expect(res.body.brokerUrl).toBe('http://127.0.0.1:3500')
  })

  it('still resolves a running child with transient health failures recorded (#48)', async () => {
    // The supervisor keeps status='running' below the restart policy's
    // minFailures threshold; routing must key off status alone, so a
    // recorded blip never unroutes a healthy child.
    seedProject('running', 3500)
    const meta = new Database(metaDbPath)
    recordHealthFailure(meta, 'fabrikam-content', 'transient probe blip')
    meta.close()

    const res = await request(
      server,
      '/api/meta/resolve?path=' + encodeURIComponent('/Users/j/Coding_Projects/Fabrikam_Content'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(true)
    expect(res.body.boundPort).toBe(3500)
  })

  it('reports child-not-running instead of routing to a dead child', async () => {
    seedProject('failed', null)
    const res = await request(
      server,
      '/api/meta/resolve?path=' + encodeURIComponent('/Users/j/Coding_Projects/Fabrikam_Content'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(false)
    expect(res.body.reason).toBe('child-failed')
    expect(res.body.projectId).toBe('fabrikam-content')
  })

  // 2026-12-09: the supervisor was killed with the Copilot session that started
  // it, so nothing cleared these rows. They kept saying `running`, and a session
  // was handed http://127.0.0.1:3525 with nothing listening.
  it('does not hand out a running row that no supervisor has tended for minutes', async () => {
    seedProject('running', 3500, new Date(Date.now() - 5 * 60_000).toISOString())
    const res = await request(
      server,
      '/api/meta/resolve?path=' + encodeURIComponent('/Users/j/Coding_Projects/Fabrikam_Content'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(false)
    // In the extension's retryable set: the session waits for supervision to
    // return instead of latching a dead URL.
    expect(res.body.reason).toBe('child-failing')
    expect(res.body.stale).toBe(true)
    expect(res.body.projectId).toBe('fabrikam-content')
    expect(res.body.brokerUrl).toBeUndefined()

    const meta = new Database(metaDbPath, { readonly: true })
    expect(getProject(meta, 'fabrikam-content')!.lastResolvedAt).toBeNull()
    meta.close()
  })

  it('keeps a healthy running row routable while the supervisor heartbeat is fresh (slow serial tick)', async () => {
    // Another project's 55s restartChild can keep a healthy sibling's per-row
    // last_seen_at past 60s even though the supervisor is alive and ticking.
    seedProject('running', 3500, new Date(Date.now() - 90_000).toISOString())
    const meta = new Database(metaDbPath)
    recordSupervisorHeartbeat(meta, Date.now() - 5_000)
    meta.close()

    const res = await request(
      server,
      '/api/meta/resolve?path=' + encodeURIComponent('/Users/j/Coding_Projects/Fabrikam_Content'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(true)
    expect(res.body.brokerUrl).toBe('http://127.0.0.1:3500')
  })

  it('refuses a running row once both the supervisor heartbeat and row last_seen_at are stale (>60s)', async () => {
    seedProject('running', 3500, new Date(Date.now() - 90_000).toISOString())
    const meta = new Database(metaDbPath)
    recordSupervisorHeartbeat(meta, Date.now() - 90_000)
    meta.close()

    const res = await request(
      server,
      '/api/meta/resolve?path=' + encodeURIComponent('/Users/j/Coding_Projects/Fabrikam_Content'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(false)
    expect(res.body.reason).toBe('child-failing')
    expect(res.body.stale).toBe(true)

    const verifyMeta = new Database(metaDbPath, { readonly: true })
    expect(getProject(verifyMeta, 'fabrikam-content')!.lastResolvedAt).toBeNull()
    verifyMeta.close()
  })

  it('stays routable on a mixed-version rollback where row last_seen_at is fresh even if heartbeat is stale', async () => {
    seedProject('running', 3500, new Date(Date.now() - 10_000).toISOString())
    const meta = new Database(metaDbPath)
    recordSupervisorHeartbeat(meta, Date.now() - 90_000)
    meta.close()

    const res = await request(
      server,
      '/api/meta/resolve?path=' + encodeURIComponent('/Users/j/Coding_Projects/Fabrikam_Content'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(true)
    expect(res.body.brokerUrl).toBe('http://127.0.0.1:3500')
  })

  it('createMetaSupervisor stamps supervisor_heartbeat_at during tickOnce', async () => {
    const meta = new Database(metaDbPath)
    applyMetaSchema(meta)
    try {
      expect(getSupervisorHeartbeatAt(meta)).toBeNull()
      const sup = createMetaSupervisor({
        db: meta,
        brokerEntry: '/fake/dist/cli.js',
        projectDbDir: join(tempDir, 'projects'),
        intervalMs: 3_600_000,
        isPortInUse: async () => false,
      })
      await sup.tickOnce()
      const hb = getSupervisorHeartbeatAt(meta)
      expect(hb).not.toBeNull()
      expect(Date.now() - Date.parse(hb!)).toBeLessThan(5_000)
    } finally {
      meta.close()
    }
  })

  it('reports no-project-for-path for an unregistered path', async () => {
    seedProject('running', 3500)
    const res = await request(
      server,
      '/api/meta/resolve?path=' + encodeURIComponent('/somewhere/else'),
    )
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(false)
    expect(res.body.reason).toBe('no-project-for-path')
  })

  it('reports no-meta-registry when the registry DB does not exist', async () => {
    const res = await request(server, '/api/meta/resolve?path=' + encodeURIComponent('/x'))
    expect(res.status).toBe(200)
    expect(res.body.resolved).toBe(false)
    expect(res.body.reason).toBe('no-meta-registry')
  })

  it('400s on a missing/relative path param', async () => {
    const missing = await request(server, '/api/meta/resolve')
    expect(missing.status).toBe(400)
    const relative = await request(server, '/api/meta/resolve?path=relative/dir')
    expect(relative.status).toBe(400)
  })
})
