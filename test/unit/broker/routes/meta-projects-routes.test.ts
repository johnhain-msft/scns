import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { createBrokerServer, type BrokerServer } from '../../../../src/broker/server.js'
import { deriveProjectId } from '../../../../src/broker/project-identity.js'
import { getProject } from '../../../../src/meta-broker/registry.js'

function post(
  server: Server,
  path: string,
  body: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = httpRequest(
      {
        hostname: 'localhost',
        port: (server.address() as { port: number }).port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers,
        },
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
    req.end(payload)
  })
}

describe('meta projects registration (POST /api/meta/projects)', () => {
  let db: Database.Database
  let broker: BrokerServer
  let server: Server
  let tempDir: string
  let metaDbPath: string
  let projectDir: string
  const flagBefore = process.env['SCNS_META_GRAPH']

  async function startBroker(options?: { projectRoot?: string; projectId?: string }) {
    db = openDatabase(':memory:')
    const eventLog = createEventLog(db)
    broker = createBrokerServer(db, eventLog, undefined, undefined, {
      metaRegistryDbPath: metaDbPath,
      ...(options ?? {}),
    })
    server = createServer(broker.app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-meta-projects-routes-'))
    metaDbPath = join(tempDir, 'meta-broker.db')
    projectDir = join(tempDir, 'some-folder')
    mkdirSync(projectDir)
    process.env['SCNS_META_GRAPH'] = '1'
  })

  afterEach(async () => {
    if (flagBefore === undefined) delete process.env['SCNS_META_GRAPH']
    else process.env['SCNS_META_GRAPH'] = flagBefore
    await broker.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('answers 404 naming the flag when dark', async () => {
    process.env['SCNS_META_GRAPH'] = '0'
    await startBroker()
    const res = await post(server, '/api/meta/projects', { root: projectDir })
    expect(res.status).toBe(404)
    expect(String(res.body['error'])).toContain('SCNS_META_GRAPH=1')
  })

  it('rejects a missing root', async () => {
    await startBroker()
    const res = await post(server, '/api/meta/projects', {})
    expect(res.status).toBe(400)
    expect(String(res.body['error'])).toContain('root')
  })

  it('rejects a relative root', async () => {
    await startBroker()
    const res = await post(server, '/api/meta/projects', { root: 'some/relative/dir' })
    expect(res.status).toBe(400)
    expect(String(res.body['error'])).toContain('absolute')
  })

  it('rejects a root that does not exist', async () => {
    await startBroker()
    const res = await post(server, '/api/meta/projects', { root: join(tempDir, 'missing') })
    expect(res.status).toBe(400)
    expect(String(res.body['error'])).toContain('not an existing directory')
  })

  it('rejects a root that is a file, not a directory', async () => {
    await startBroker()
    const filePath = join(tempDir, 'a-file.txt')
    writeFileSync(filePath, 'not a directory')
    const res = await post(server, '/api/meta/projects', { root: filePath })
    expect(res.status).toBe(400)
    expect(String(res.body['error'])).toContain('not an existing directory')
  })

  it('registers a directory: 201, derived id, row persisted as registered', async () => {
    await startBroker()
    const res = await post(server, '/api/meta/projects', { root: projectDir })
    expect(res.status).toBe(201)
    expect(res.body['registered']).toBe(true)
    expect(res.body['created']).toBe(true)
    const project = res.body['project'] as Record<string, unknown>
    expect(project['projectId']).toBe(deriveProjectId(projectDir))
    expect(project['status']).toBe('registered')

    const meta = new Database(metaDbPath, { readonly: true })
    try {
      const row = getProject(meta, deriveProjectId(projectDir))
      expect(row).not.toBeNull()
      expect(row!.status).toBe('registered')
      expect(row!.projectRoot).toBe(project['projectRoot'])
    } finally {
      meta.close()
    }
  })

  it('is idempotent: re-registering the same directory answers 200, created:false', async () => {
    await startBroker()
    const first = await post(server, '/api/meta/projects', { root: projectDir })
    expect(first.status).toBe(201)
    const second = await post(server, '/api/meta/projects', { root: projectDir })
    expect(second.status).toBe(200)
    expect(second.body['created']).toBe(false)
    const project = second.body['project'] as Record<string, unknown>
    expect(project['projectId']).toBe(deriveProjectId(projectDir))
  })

  it('a non-git folder registers with no write-target repo', async () => {
    await startBroker()
    const res = await post(server, '/api/meta/projects', { root: projectDir })
    const project = res.body['project'] as Record<string, unknown>
    expect(project['writeTargetRepo']).toBeNull()
  })

  it('the write guard still refuses a request claiming a foreign cwd', async () => {
    // The registration body carries `root`, never a cwd claim — but a request
    // that DOES claim a foreign working dir must hit the standing write guard
    // like any other write.
    await startBroker({ projectRoot: join(tempDir, 'broker-root'), projectId: 'broker-project' })
    const res = await post(
      server,
      '/api/meta/projects',
      { root: projectDir },
      { 'X-SCNS-Cwd': join(tempDir, 'elsewhere') },
    )
    expect(res.status).toBe(409)
    expect(res.body['error']).toBe('project_mismatch')
  })
})

// ── GET /api/meta/projects — the LIVE companion read ──────────────────────────────────────────────
// The brain list used to come from the graph overview, a snapshot the meta-graph-refresh cron
// rebuilds every 30 minutes — a freshly registered brain was missing from the list for up to half
// an hour (live-confirmed 2026-12-06). This surface reads the registry itself, so registration is
// visible on the very next request.

describe('meta projects live list (GET /api/meta/projects)', () => {
  let db: Database.Database
  let broker: BrokerServer
  let server: Server
  let tempDir: string
  let metaDbPath: string
  let projectDir: string
  const flagBefore = process.env['SCNS_META_GRAPH']

  async function startBroker() {
    db = openDatabase(':memory:')
    const eventLog = createEventLog(db)
    broker = createBrokerServer(db, eventLog, undefined, undefined, {
      metaRegistryDbPath: metaDbPath,
    })
    server = createServer(broker.app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  }

  function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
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

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-meta-projects-list-'))
    metaDbPath = join(tempDir, 'meta-broker.db')
    projectDir = join(tempDir, 'some-folder')
    mkdirSync(projectDir)
    process.env['SCNS_META_GRAPH'] = '1'
  })

  afterEach(async () => {
    if (flagBefore === undefined) delete process.env['SCNS_META_GRAPH']
    else process.env['SCNS_META_GRAPH'] = flagBefore
    await broker.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('answers 404 naming the flag when dark', async () => {
    process.env['SCNS_META_GRAPH'] = '0'
    await startBroker()
    const res = await get('/api/meta/projects')
    expect(res.status).toBe(404)
    expect(String(res.body['error'])).toContain('SCNS_META_GRAPH=1')
  })

  it('degrades to a reason when no registry exists yet', async () => {
    await startBroker()
    const res = await get('/api/meta/projects')
    expect(res.status).toBe(200)
    expect(res.body['available']).toBe(false)
    expect(res.body['reason']).toBe('no-meta-registry')
  })

  it('a freshly registered brain is on the very next list — no snapshot lag', async () => {
    await startBroker()
    const registered = await post(server, '/api/meta/projects', { root: projectDir })
    expect(registered.status).toBe(201)

    const res = await get('/api/meta/projects')
    expect(res.status).toBe(200)
    expect(res.body['available']).toBe(true)
    const projects = res.body['projects'] as Array<Record<string, unknown>>
    expect(projects).toHaveLength(1)
    expect(projects[0]).toEqual({
      projectId: deriveProjectId(projectDir),
      projectRoot: projectDir,
      status: 'registered',
      boundPort: null,
      lastSeenAt: null,
    })
  })

  it('lists every registered project, trimmed to the UI fields', async () => {
    await startBroker()
    const otherDir = join(tempDir, 'another-folder')
    mkdirSync(otherDir)
    await post(server, '/api/meta/projects', { root: projectDir })
    await post(server, '/api/meta/projects', { root: otherDir })

    const res = await get('/api/meta/projects')
    const projects = res.body['projects'] as Array<Record<string, unknown>>
    expect(projects).toHaveLength(2)
    const ids = projects.map((p) => p['projectId'])
    expect(ids).toContain(deriveProjectId(projectDir))
    expect(ids).toContain(deriveProjectId(otherDir))
    // Trimmed on purpose: registry internals (pids, thresholds, write targets)
    // never reach the person-facing list.
    for (const p of projects) {
      expect(Object.keys(p).sort()).toEqual([
        'boundPort',
        'lastSeenAt',
        'projectId',
        'projectRoot',
        'status',
      ])
    }
  })
})
