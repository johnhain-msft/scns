import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import {
  applyMetaSchema,
  registerProject,
  removeProject,
  setGlobalTargets,
  updateChildState,
} from '../../../src/meta-broker/registry.js'
import {
  deriveRegistryGraph,
  digestContentKey,
  getGraphOverview,
  getProjectNeighborhood,
  metaGraphTablesExist,
  rebuildRegistryGraph,
  updateBrokerNodeContent,
  upsertProjectDigests,
} from '../../../src/meta-broker/meta-graph.js'
import { runMetaGraphRefresh } from '../../../src/meta-broker/meta-graph-refresh.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

function seedTwoProjects(db: Database.Database): void {
  registerProject(db, {
    projectId: 'atlas',
    projectRoot: '/Users/j/Coding_Projects/atlas',
    writeTargetRepo: 'acme/atlas-notes',
  })
  registerProject(db, {
    projectId: 'webapp',
    projectRoot: '/Users/j/Coding_Projects/webapp',
    upstreamRepo: 'john/webapp-upstream',
    writeTargetRepo: 'john/webapp',
  })
  updateChildState(db, 'atlas', {
    status: 'running',
    boundPort: 3500,
    childPid: 1,
    instanceId: 'i1',
    lastSeenAt: new Date().toISOString(),
  })
}

describe('meta coordination graph — storage and queries', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    applyMetaSchema(db)
  })

  afterEach(() => {
    db.close()
  })

  it('applyMetaSchema creates the graph tables idempotently', () => {
    expect(metaGraphTablesExist(db)).toBe(true)
    applyMetaSchema(db) // second call must not throw
    expect(metaGraphTablesExist(db)).toBe(true)
  })

  it('metaGraphTablesExist is false on a pre-graph registry', () => {
    const legacy = new Database(':memory:')
    legacy.exec('CREATE TABLE projects (project_id TEXT PRIMARY KEY, project_root TEXT NOT NULL)')
    expect(metaGraphTablesExist(legacy)).toBe(false)
    legacy.close()
  })

  it('derives project/broker/target-repo nodes with owns/writes-to/fetches-from edges', () => {
    seedTwoProjects(db)
    setGlobalTargets(db, { upstreamRepo: 'johnhain-msft/scns', writeTargetRepo: 'john/scns-home' })

    const counts = rebuildRegistryGraph(db)
    const overview = getGraphOverview(db)

    // 2 projects × (project + broker) + global broker + 5 distinct target repos
    expect(overview.nodes.filter((n) => n.kind === 'project')).toHaveLength(2)
    expect(overview.nodes.filter((n) => n.kind === 'broker')).toHaveLength(3)
    expect(overview.nodes.filter((n) => n.kind === 'target-repo')).toHaveLength(5)
    expect(counts.nodes).toBe(overview.nodes.length)

    const edgeTypes = overview.edges.map((e) => e.edgeType)
    expect(edgeTypes.filter((t) => t === 'owns')).toHaveLength(2)
    // atlas writes-to, webapp writes-to, global writes-to
    expect(edgeTypes.filter((t) => t === 'writes-to')).toHaveLength(3)
    // webapp fetches-from, global fetches-from
    expect(edgeTypes.filter((t) => t === 'fetches-from')).toHaveLength(2)

    // Attribution: every project-owned node carries its project id.
    const atlasNodes = overview.nodes.filter((n) => n.projectId === 'atlas')
    expect(atlasNodes.map((n) => n.kind).sort()).toEqual(['broker', 'project'])
  })

  it('rebuild is idempotent — same registry, same graph', () => {
    seedTwoProjects(db)
    const first = rebuildRegistryGraph(db)
    const second = rebuildRegistryGraph(db)
    expect(second).toEqual(first)
  })

  it('a removed project takes its nodes, digests, and edges with it', () => {
    seedTwoProjects(db)
    rebuildRegistryGraph(db)
    upsertProjectDigests(db, 'atlas', [{ kind: 'lesson-digest', content: 'user: alpha lesson' }])

    removeProject(db, 'atlas')
    rebuildRegistryGraph(db)

    const overview = getGraphOverview(db)
    expect(overview.nodes.some((n) => n.projectId === 'atlas')).toBe(false)
    expect(
      overview.edges.some((e) => e.srcNode.includes('atlas') || e.dstNode.includes('atlas')),
    ).toBe(false)
    // The surviving project keeps its skeleton.
    expect(overview.nodes.some((n) => n.projectId === 'webapp')).toBe(true)
  })

  it('digest rows are content-keyed: unchanged digests keep their row across refreshes', () => {
    seedTwoProjects(db)
    rebuildRegistryGraph(db)

    const digest = { kind: 'lesson-digest' as const, content: 'user: Prettier churn lesson' }
    const first = upsertProjectDigests(db, 'atlas', [digest])
    expect(first).toEqual({ kept: 0, added: 1, dropped: 0 })

    const createdAt = (
      db.prepare("SELECT created_at FROM meta_nodes WHERE source = 'child-http'").get() as {
        created_at: string
      }
    ).created_at

    // Registry rebuild + identical digest set: the row survives untouched.
    rebuildRegistryGraph(db)
    const second = upsertProjectDigests(db, 'atlas', [digest])
    expect(second).toEqual({ kept: 1, added: 0, dropped: 0 })
    const after = (
      db.prepare("SELECT created_at FROM meta_nodes WHERE source = 'child-http'").get() as {
        created_at: string
      }
    ).created_at
    expect(after).toBe(createdAt)

    // A changed digest set drops the stale row and adds the new one.
    const third = upsertProjectDigests(db, 'atlas', [
      { kind: 'lesson-digest', content: 'user: a different lesson' },
    ])
    expect(third).toEqual({ kept: 0, added: 1, dropped: 1 })
  })

  it('digest content keys are stable and content-derived', () => {
    expect(digestContentKey('same text')).toBe(digestContentKey('same text'))
    expect(digestContentKey('same text')).not.toBe(digestContentKey('other text'))
  })

  it('project neighborhood returns own nodes plus far-side nodes of touching edges', () => {
    seedTwoProjects(db)
    rebuildRegistryGraph(db)

    const hood = getProjectNeighborhood(db, 'webapp')
    expect(hood).not.toBeNull()
    const ids = hood!.nodes.map((n) => n.nodeId)
    expect(ids).toContain('project:webapp')
    expect(ids).toContain('broker:webapp')
    expect(ids).toContain('target-repo:john/webapp')
    expect(ids).toContain('target-repo:john/webapp-upstream')
    // Another project's nodes stay out of this neighborhood.
    expect(ids).not.toContain('project:atlas')
    expect(getProjectNeighborhood(db, 'nope')).toBeNull()
  })
})

describe('runMetaGraphRefresh', () => {
  let tempDir: string
  let metaDbPath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-meta-graph-refresh-'))
    metaDbPath = join(tempDir, 'meta-broker.db')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('skips explicitly when there is no meta registry', async () => {
    const result = await runMetaGraphRefresh({ metaDbPath: join(tempDir, 'absent.db') })
    expect(result.status).toBe('skipped')
    expect(result.detail).toContain('no meta registry')
  })

  it('rebuilds the skeleton and pulls digests — HTTP for running, vault for stopped', async () => {
    const seed = new Database(metaDbPath)
    applyMetaSchema(seed)
    seedTwoProjects(seed) // atlas running:3500, webapp registered (not running)
    seed.close()

    const httpPulls: number[] = []
    const vaultPulls: string[] = []
    const result = await runMetaGraphRefresh({
      metaDbPath,
      projectDbDir: tempDir,
      pullRunning: async (port) => {
        httpPulls.push(port)
        return {
          statsLine: 'memory files=10 chunks=40',
          digests: [{ kind: 'lesson-digest', content: 'user: alpha lesson title' }],
        }
      },
      pullStopped: (projectId) => {
        vaultPulls.push(projectId)
        return { statsLine: null, digests: [] }
      },
    })

    expect(result.status).toBe('success')
    expect(result.childrenQueried).toBe(1)
    expect(httpPulls).toEqual([3500])
    expect(vaultPulls).toEqual(['webapp'])

    const db = new Database(metaDbPath, { readonly: true })
    const brokerNode = db
      .prepare("SELECT content FROM meta_nodes WHERE node_id = 'broker:atlas'")
      .get() as { content: string }
    expect(brokerNode.content).toContain('memory files=10 chunks=40')
    const digest = db
      .prepare("SELECT content, project_id FROM meta_nodes WHERE kind = 'lesson-digest'")
      .get() as { content: string; project_id: string }
    expect(digest.content).toBe('user: alpha lesson title')
    expect(digest.project_id).toBe('atlas')
    db.close()
  })

  it('updateBrokerNodeContent touches only the named broker node', () => {
    const db = new Database(':memory:')
    applyMetaSchema(db)
    seedTwoProjects(db)
    rebuildRegistryGraph(db)
    updateBrokerNodeContent(db, 'atlas', 'status=running port=3500 memory files=1 chunks=2')
    const atlas = db
      .prepare("SELECT content FROM meta_nodes WHERE node_id = 'broker:atlas'")
      .get() as { content: string }
    const webapp = db
      .prepare("SELECT content FROM meta_nodes WHERE node_id = 'broker:webapp'")
      .get() as { content: string }
    expect(atlas.content).toContain('memory files=1')
    expect(webapp.content).not.toContain('memory files')
    db.close()
  })
})

describe('deriveRegistryGraph (pure)', () => {
  it('handles an empty registry: just the global broker node', () => {
    const derived = deriveRegistryGraph([], null)
    expect(derived.nodes).toHaveLength(1)
    expect(derived.nodes[0]!.nodeId).toBe('broker:global')
    expect(derived.edges).toHaveLength(0)
  })

  it('deduplicates a repo shared between projects into one target node', () => {
    const base = {
      desiredPort: null,
      boundPort: null,
      status: 'registered' as const,
      instanceId: null,
      childPid: null,
      lastSeenAt: null,
      lastError: null,
      healthFailures: 0,
      autonomyLevel: null,
      autoApproveThreshold: null,
      selfIssueRepo: null,
      upstreamRepo: 'shared/upstream',
      writeTargetRepo: null,
      createdAt: '',
      updatedAt: '',
    }
    const derived = deriveRegistryGraph(
      [
        { ...base, projectId: 'a', projectRoot: '/a' },
        { ...base, projectId: 'b', projectRoot: '/b' },
      ],
      null,
    )
    expect(derived.nodes.filter((n) => n.kind === 'target-repo')).toHaveLength(1)
    expect(derived.edges.filter((e) => e.edgeType === 'fetches-from')).toHaveLength(2)
  })
})
