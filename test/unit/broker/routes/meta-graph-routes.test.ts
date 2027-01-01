import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { createEventLog } from '../../../../src/broker/services/event-log.js'
import { createBrokerServer, type BrokerServer } from '../../../../src/broker/server.js'
import {
  applyMetaSchema,
  registerProject,
  updateChildState,
} from '../../../../src/meta-broker/registry.js'
import { rebuildRegistryGraph } from '../../../../src/meta-broker/meta-graph.js'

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

/** A recorder child: logs every request's method/url/headers, answers like a broker. */
interface RecorderChild {
  readonly server: Server
  readonly port: number
  readonly requests: Array<{ method: string; url: string; headers: Record<string, unknown> }>
}

function startRecorderChild(): Promise<RecorderChild> {
  const requests: RecorderChild['requests'] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      headers: { ...req.headers },
    })
    res.setHeader('Content-Type', 'application/json')
    if (req.url?.startsWith('/api/memory/search')) {
      res.end(
        JSON.stringify({
          results: [{ chunkId: 1, filePath: 'lessons/alpha.md', content: 'alpha lesson text' }],
        }),
      )
      return
    }
    if (req.url?.startsWith('/api/memory/stats')) {
      res.end(JSON.stringify({ available: true, totalFiles: 3, indexedChunks: 9 }))
      return
    }
    if (req.url?.startsWith('/api/memory/lessons')) {
      res.end(JSON.stringify({ lessons: [{ type: 'user', name: 'Alpha lesson', content: 'raw' }] }))
      return
    }
    if (req.url?.startsWith('/api/affect/state')) {
      res.end(
        JSON.stringify({
          available: true,
          state: {
            mood: { valence: 0.12, arousal: 0.05 },
            region: 'positive-calm',
            dominantShare: 'rest',
            activeConcepts: [],
            sessionsFolded: 4,
            updatedAtMs: Date.now(),
          },
        }),
      )
      return
    }
    res.end(JSON.stringify({ status: 'ready' }))
  })
  return new Promise((resolve) => {
    server.listen(0, () => {
      resolve({ server, port: (server.address() as { port: number }).port, requests })
    })
  })
}

/** A child whose /api/memory/search returns exactly the given results. */
function startChildWith(
  results: Array<Record<string, unknown>>,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url?.startsWith('/api/memory/search')) {
      res.end(JSON.stringify({ results }))
      return
    }
    res.end(JSON.stringify({ status: 'ready' }))
  })
  return new Promise((resolve) => {
    server.listen(0, () => {
      resolve({ server, port: (server.address() as { port: number }).port })
    })
  })
}

describe('meta coordination graph routes (GET /api/meta/graph/*)', () => {
  let db: Database.Database
  let broker: BrokerServer
  let server: Server
  let tempDir: string
  let metaDbPath: string
  const flagBefore = process.env['SCNS_META_GRAPH']

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-meta-graph-routes-'))
    metaDbPath = join(tempDir, 'meta-broker.db')
    process.env['SCNS_META_GRAPH'] = '1'
    db = openDatabase(':memory:')
    const eventLog = createEventLog(db)
    broker = createBrokerServer(db, eventLog, undefined, undefined, {
      metaRegistryDbPath: metaDbPath,
    })
    server = createServer(broker.app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  })

  afterEach(async () => {
    if (flagBefore === undefined) delete process.env['SCNS_META_GRAPH']
    else process.env['SCNS_META_GRAPH'] = flagBefore
    await broker.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
    rmSync(tempDir, { recursive: true, force: true })
  })

  function seedRegistry(childPort: number | null): void {
    const meta = new Database(metaDbPath)
    applyMetaSchema(meta)
    registerProject(meta, {
      projectId: 'atlas',
      projectRoot: '/Users/j/Coding_Projects/atlas',
      writeTargetRepo: 'acme/atlas-notes',
    })
    registerProject(meta, { projectId: 'parked', projectRoot: '/Users/j/parked' })
    if (childPort !== null) {
      updateChildState(meta, 'atlas', {
        status: 'running',
        boundPort: childPort,
        childPid: 1,
        instanceId: 'i1',
        lastSeenAt: new Date().toISOString(),
      })
    }
    rebuildRegistryGraph(meta)
    meta.close()
  }

  it('answers 404 naming the flag on every route while dark', async () => {
    delete process.env['SCNS_META_GRAPH']
    for (const path of [
      '/api/meta/graph/overview',
      '/api/meta/graph/project/atlas',
      '/api/meta/graph/ask?q=test',
    ]) {
      const res = await request(server, path)
      expect(res.status).toBe(404)
      expect(res.body.error).toBe('meta graph not enabled (SCNS_META_GRAPH=1)')
    }
  })

  it('overview reports no-meta-registry explicitly when the registry is missing', async () => {
    const res = await request(server, '/api/meta/graph/overview')
    expect(res.status).toBe(200)
    expect(res.body.available).toBe(false)
    expect(res.body.reason).toBe('no-meta-registry')
  })

  it('overview reports graph-not-built on a registry the refresh never touched', async () => {
    // A pre-graph registry: projects table only, no meta_nodes.
    const meta = new Database(metaDbPath)
    meta.exec('CREATE TABLE projects (project_id TEXT PRIMARY KEY, project_root TEXT NOT NULL)')
    meta.close()
    const res = await request(server, '/api/meta/graph/overview')
    expect(res.status).toBe(200)
    expect(res.body.available).toBe(false)
    expect(String(res.body.reason)).toContain('graph-not-built')
  })

  it('overview returns the registry-derived graph with per-project attribution', async () => {
    seedRegistry(null)
    const res = await request(server, '/api/meta/graph/overview')
    expect(res.status).toBe(200)
    expect(res.body.available).toBe(true)
    const nodes = res.body.nodes as Array<{ nodeId: string; kind: string }>
    expect(nodes.some((n) => n.nodeId === 'project:atlas')).toBe(true)
    expect(nodes.some((n) => n.nodeId === 'target-repo:acme/atlas-notes')).toBe(true)
    const projects = res.body.projects as Array<{ projectId: string; nodeCount: number }>
    expect(projects.map((p) => p.projectId).sort()).toEqual(['atlas', 'parked'])
  })

  it('project/:id returns one neighborhood; an unknown id is a 404', async () => {
    seedRegistry(null)
    const hit = await request(server, '/api/meta/graph/project/atlas')
    expect(hit.status).toBe(200)
    const ids = (hit.body.nodes as Array<{ nodeId: string }>).map((n) => n.nodeId)
    expect(ids).toContain('project:atlas')
    expect(ids).toContain('target-repo:acme/atlas-notes')
    expect(ids).not.toContain('project:parked')

    const miss = await request(server, '/api/meta/graph/project/nope')
    expect(miss.status).toBe(404)
  })

  it('ask 400s on a missing question', async () => {
    seedRegistry(null)
    const res = await request(server, '/api/meta/graph/ask')
    expect(res.status).toBe(400)
  })

  it('ask fans out to running children, merges with provenance, and skips the rest', async () => {
    const child = await startRecorderChild()
    try {
      seedRegistry(child.port)
      const res = await request(server, '/api/meta/graph/ask?q=alpha%20lesson')
      expect(res.status).toBe(200)
      expect(res.body.available).toBe(true)
      const answers = res.body.answers as Array<{
        projectId: string
        hits: Array<{ filePath: string; snippet: string }>
      }>
      expect(answers).toHaveLength(1)
      expect(answers[0]!.projectId).toBe('atlas')
      expect(answers[0]!.hits[0]!.filePath).toBe('lessons/alpha.md')
      expect(answers[0]!.hits[0]!.snippet).toContain('alpha lesson')
      const skipped = res.body.skipped as Array<{ projectId: string; reason: string }>
      expect(skipped).toEqual([
        { projectId: 'parked', status: 'registered', reason: 'not-running' },
      ])
      // The child search carried the experience opt-out rider.
      const searchReq = child.requests.find((r) => r.url.startsWith('/api/memory/search'))
      expect(searchReq).toBeDefined()
      expect(searchReq!.url).toContain('experience=0')
    } finally {
      await new Promise<void>((resolve) => child.server.close(() => resolve()))
    }
  })

  it('a dead child degrades to absence, never an error', async () => {
    // Register a "running" child on a port nothing listens on.
    seedRegistry(1) // port 1: connection refused
    const res = await request(server, '/api/meta/graph/ask?q=anything')
    expect(res.status).toBe(200)
    expect(res.body.answers).toEqual([])
    const skipped = res.body.skipped as Array<{ projectId: string; reason: string }>
    expect(skipped.some((s) => s.projectId === 'atlas' && s.reason === 'unreachable')).toBe(true)
  })

  it('the singleton answers under provenance global, never charging the learning loop', async () => {
    seedRegistry(null)
    const calls: Array<{ query: string; opts: unknown }> = []
    broker.setDashboardDeps({
      memorySearch: {
        search: async (query: string, _topK: number, opts?: { skipExperience?: boolean }) => {
          calls.push({ query, opts })
          return {
            results: [{ chunkId: 1, filePath: 'lessons/global.md', content: 'global knowledge' }],
            experienceId: 99,
          }
        },
      },
    })
    const res = await request(server, '/api/meta/graph/ask?q=global%20knowledge')
    expect(res.status).toBe(200)
    const globalAnswer = res.body.global as { queried: boolean; hits: Array<{ snippet: string }> }
    expect(globalAnswer.queried).toBe(true)
    expect(globalAnswer.hits[0]!.snippet).toContain('global knowledge')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.opts).toEqual({ skipExperience: true })
  })

  it('cleans ask hits: floor drops noise, dups collapse, frontmatter strips (#179/#180/#181)', async () => {
    const lesson =
      'User request: why did the broker deploy fail today? The restart script never rebuilds.'
    const child = await startChildWith([
      { chunkId: 1, filePath: 'monthly/2026-05.md', content: lesson, score: 0.5 },
      { chunkId: 2, filePath: 'monthly/2026-06.md', content: lesson, score: 0.49 },
      {
        chunkId: 3,
        filePath: 'daily/2026-12-01.md',
        content:
          '---\nid: n1\ntype: project\n---\n\nThe broker deploy failed because the restart script never rebuilds the dist.',
        score: 0.9,
      },
      {
        chunkId: 4,
        filePath: 'decisions/reject.md',
        content: 'Rejected: create workflow automation for the game project.',
        score: 0.036,
      },
    ])
    try {
      seedRegistry(child.port)
      const res = await request(
        server,
        `/api/meta/graph/ask?q=${encodeURIComponent('why does the broker deploy keep failing')}`,
      )
      expect(res.status).toBe(200)
      const hits = res.body.answers[0].hits as Array<{
        filePath: string
        snippet: string
        recurrence?: number
      }>
      expect(hits.some((h) => h.filePath === 'decisions/reject.md')).toBe(false)
      const primary = hits.find((h) => h.filePath === 'daily/2026-12-01.md')
      expect(primary).toBeDefined()
      expect(primary!.snippet.startsWith('The broker deploy failed')).toBe(true)
      const rollups = hits.filter((h) => h.filePath.startsWith('monthly/'))
      expect(rollups).toHaveLength(1)
      expect(rollups[0]!.recurrence).toBe(2)
      expect(hits[0]!.filePath).toBe('daily/2026-12-01.md')
    } finally {
      await new Promise<void>((resolve) => child.server.close(() => resolve()))
    }
  })

  it('a brain whose hits all fall below the floor stays listed with empty hits', async () => {
    const child = await startChildWith([
      {
        chunkId: 4,
        filePath: 'decisions/reject.md',
        content: 'Rejected: create workflow automation for the game project.',
        score: 0.036,
      },
    ])
    try {
      seedRegistry(child.port)
      const res = await request(
        server,
        `/api/meta/graph/ask?q=${encodeURIComponent('newsletter cron schedule timing')}`,
      )
      expect(res.status).toBe(200)
      const answers = res.body.answers as Array<{ projectId: string; hits: unknown[] }>
      expect(answers).toHaveLength(1)
      expect(answers[0]!.projectId).toBe('atlas')
      expect(answers[0]!.hits).toEqual([])
    } finally {
      await new Promise<void>((resolve) => child.server.close(() => resolve()))
    }
  })

  it('SCNS_ASK_RELEVANCE=0 restores the unfloored merge', async () => {
    const child = await startChildWith([
      {
        chunkId: 4,
        filePath: 'decisions/reject.md',
        content: 'Rejected: create workflow automation for the game project.',
        score: 0.036,
      },
    ])
    const leverBefore = process.env['SCNS_ASK_RELEVANCE']
    process.env['SCNS_ASK_RELEVANCE'] = '0'
    try {
      seedRegistry(child.port)
      const res = await request(
        server,
        `/api/meta/graph/ask?q=${encodeURIComponent('newsletter cron schedule timing')}`,
      )
      const hits = res.body.answers[0].hits as Array<{ filePath: string }>
      expect(hits).toHaveLength(1)
      expect(hits[0]!.filePath).toBe('decisions/reject.md')
    } finally {
      if (leverBefore === undefined) delete process.env['SCNS_ASK_RELEVANCE']
      else process.env['SCNS_ASK_RELEVANCE'] = leverBefore
      await new Promise<void>((resolve) => child.server.close(() => resolve()))
    }
  })

  it('carries per-brain mesh state from running children, read-only (#184)', async () => {
    const child = await startRecorderChild()
    try {
      seedRegistry(child.port)
      const res = await request(server, '/api/meta/graph/ask?q=alpha%20lesson')
      expect(res.status).toBe(200)
      const mesh = res.body.meshState as {
        brains: Array<{ projectId: string; sampledFrom: string; state: { region: string } }>
      }
      const atlas = mesh.brains.find((b) => b.projectId === 'atlas')
      expect(atlas).toBeDefined()
      expect(atlas!.sampledFrom).toBe('live')
      expect(atlas!.state.region).toBe('positive-calm')
      // The state read rode the fan-out as a GET and emitted nothing here.
      const events = db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'affect_input'")
        .get() as { n: number }
      expect(events.n).toBe(0)
    } finally {
      await new Promise<void>((resolve) => child.server.close(() => resolve()))
    }
  })

  it('a brain with no folded state is simply absent from the mesh', async () => {
    const child = await startChildWith([])
    try {
      // startChildWith only answers search; /api/affect/state falls through
      // to the generic handler, which has no `available` field -> null.
      seedRegistry(child.port)
      const res = await request(server, '/api/meta/graph/ask?q=anything')
      const mesh = res.body.meshState as { brains: unknown[] }
      expect(mesh.brains).toEqual([])
    } finally {
      await new Promise<void>((resolve) => child.server.close(() => resolve()))
    }
  })

  // ── W5 — ask-channel affect: owning-broker folds, the fan-out never ──

  describe('ask-exchange affect emit (dark behind SCNS_AFFECT_ASK_CHANNEL)', () => {
    const askFlagBefore = process.env['SCNS_AFFECT_ASK_CHANNEL']
    afterEach(() => {
      if (askFlagBefore === undefined) delete process.env['SCNS_AFFECT_ASK_CHANNEL']
      else process.env['SCNS_AFFECT_ASK_CHANNEL'] = askFlagBefore
    })

    const askEvents = () =>
      db
        .prepare("SELECT session_id, payload FROM events WHERE event_type = 'affect_input'")
        .all() as Array<{ session_id: string | null; payload: string }>

    const wireGlobalSearch = () =>
      broker.setDashboardDeps({
        memorySearch: {
          search: async () => ({
            results: [{ chunkId: 1, filePath: 'lessons/global.md', content: 'global knowledge' }],
          }),
        },
      })

    it('NEGATIVE CONTROL: flag off (default) ⇒ a fully answered ask emits NOTHING', async () => {
      delete process.env['SCNS_AFFECT_ASK_CHANNEL']
      seedRegistry(null)
      wireGlobalSearch()
      await request(server, '/api/meta/graph/ask?q=anything')
      expect(askEvents()).toEqual([])
    })

    it('flag on ⇒ exactly ONE session-less event — the global brain answering, not the fan-out', async () => {
      process.env['SCNS_AFFECT_ASK_CHANNEL'] = '1'
      const child = await startRecorderChild()
      try {
        seedRegistry(child.port)
        wireGlobalSearch()
        const res = await request(server, '/api/meta/graph/ask?q=anything')
        expect(res.status).toBe(200)
        expect((res.body.answers as unknown[]).length).toBe(1) // the child answered too
        const events = askEvents()
        // One event, not two: the child folds its own ask-event in its own
        // process at its own seam — the meta layer never emits on its behalf.
        expect(events).toHaveLength(1)
        expect(events[0]!.session_id).toBeNull()
        const payload = JSON.parse(events[0]!.payload) as Record<string, unknown>
        expect(payload['kind']).toBe('ask-exchange')
        expect(payload['surface']).toBe('ask-self')
      } finally {
        await new Promise<void>((resolve) => child.server.close(() => resolve()))
      }
    })

    it('flag on but the global brain did not answer (no self-search wired) ⇒ zero events', async () => {
      process.env['SCNS_AFFECT_ASK_CHANNEL'] = '1'
      const child = await startRecorderChild()
      try {
        seedRegistry(child.port)
        const res = await request(server, '/api/meta/graph/ask?q=anything')
        expect(res.status).toBe(200)
        // Children answered through the fan-out, yet this broker's log stays
        // empty — the pin that the meta route itself never emits.
        expect((res.body.answers as unknown[]).length).toBe(1)
        expect(askEvents()).toEqual([])
      } finally {
        await new Promise<void>((resolve) => child.server.close(() => resolve()))
      }
    })
  })

  it('a full overview + project + ask cycle sends ZERO non-GET requests to the child', async () => {
    const child = await startRecorderChild()
    try {
      seedRegistry(child.port)
      await request(server, '/api/meta/graph/overview')
      await request(server, '/api/meta/graph/project/atlas')
      await request(server, '/api/meta/graph/ask?q=alpha')
      // The structural guarantee (meta-coordination-graph.md §5): the graph's
      // client has no code path that can write to a child.
      expect(child.requests.length).toBeGreaterThan(0)
      for (const req of child.requests) {
        expect(req.method).toBe('GET')
        // No cwd claim either — even a buggy future write would meet the
        // child's server-side write guard as an identity-less request.
        expect(req.headers['x-scns-cwd']).toBeUndefined()
      }
    } finally {
      await new Promise<void>((resolve) => child.server.close(() => resolve()))
    }
  })

  // ── W3 — the state preamble (personality seam, user-initiated only) ──

  function seedAffectState(): void {
    db.exec(`CREATE TABLE IF NOT EXISTS affect_repo_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mood_valence REAL NOT NULL,
      mood_arousal REAL NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      sessions_folded INTEGER NOT NULL DEFAULT 0,
      tool_rates TEXT,
      fold_version INTEGER NOT NULL
    )`)
    db.prepare(
      `INSERT OR REPLACE INTO affect_repo_state
       (id, mood_valence, mood_arousal, updated_at_ms, sessions_folded, fold_version)
       VALUES (1, -0.2, 0.1, 1700000000000, 7, 2)`,
    ).run()
  }

  it('ask carries the honest state digest when the affect layer has folded here', async () => {
    seedRegistry(null)
    seedAffectState()
    const res = await request(server, '/api/meta/graph/ask?q=anything')
    expect(res.status).toBe(200)
    const state = res.body.state as {
      region: string
      dominantShare: string
      sessionsFolded: number
      activeConcepts: string[]
    }
    expect(state).not.toBeNull()
    expect(state.region).toBe('negative-calm')
    expect(state.sessionsFolded).toBe(7)
    expect(Array.isArray(state.activeConcepts)).toBe(true)
  })

  it('ask state is null when the affect layer never ran (no table)', async () => {
    seedRegistry(null)
    const res = await request(server, '/api/meta/graph/ask?q=anything')
    expect(res.status).toBe(200)
    expect(res.body.state).toBeNull()
  })

  it('the digest never flows into session injection: the extension context is byte-identical with the graph on or off, before and after an ask', async () => {
    seedRegistry(null)
    seedAffectState()

    const postContext = (): Promise<{ status: number; body: Record<string, unknown> }> =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify({ prompt: 'what do we know about the parser?' })
        const req = httpRequest(
          {
            hostname: 'localhost',
            port: (server.address() as { port: number }).port,
            path: '/api/extension/context',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(data),
            },
          },
          (res) => {
            let body = ''
            res.on('data', (c: Buffer) => {
              body += c.toString()
            })
            res.on('end', () =>
              resolve({
                status: res.statusCode!,
                body: JSON.parse(body) as Record<string, unknown>,
              }),
            )
          },
        )
        req.on('error', reject)
        req.write(data)
        req.end()
      })

    // Flag ON, ask performed (state digest present in the ask response)…
    const ask = await request(server, '/api/meta/graph/ask?q=anything')
    expect(ask.body.state).not.toBeNull()
    const contextWithGraphOn = await postContext()

    // …flag OFF, no ask…
    delete process.env['SCNS_META_GRAPH']
    const contextWithGraphOff = await postContext()

    // …and the injection surface is identical either way: no state, no
    // region words, no digest vocabulary anywhere in it.
    expect(contextWithGraphOn.body).toEqual(contextWithGraphOff.body)
    const serialized = JSON.stringify(contextWithGraphOn.body)
    for (const marker of ['dominantShare', 'activeConcepts', 'negative-calm', '"state"']) {
      expect(serialized).not.toContain(marker)
    }
  })
})
