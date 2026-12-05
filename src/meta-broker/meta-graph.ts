/**
 * Meta coordination graph — storage and queries.
 *
 * Implements docs/plans/meta-coordination-graph.md: a graph the meta level
 * can READ across registered child brokers with — answer questions, relate
 * projects, attribute knowledge to the broker that owns it — while making
 * no decisions and owning no child's state.
 *
 * Tables (`meta_nodes`/`meta_edges`) live in `meta-broker.db` and are created
 * by `applyMetaSchema` (registry.ts). Structure derived from the registry
 * (project/broker/target-repo nodes and their edges) is cheap and REBUILT on
 * every refresh; digest content pulled from children is keyed on stable
 * content hashes so unchanged rows survive rebuilds. No GraphStore
 * abstraction — raw tables plus free functions taking `db` first.
 */
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'

import { GLOBAL_BROKER_ID, getGlobalTargets, listProjects, type ProjectRow } from './registry.js'

export type MetaNodeKind = 'project' | 'broker' | 'target-repo' | 'concept' | 'lesson-digest'
export type MetaEdgeType = 'owns' | 'writes-to' | 'fetches-from' | 'mentions' | 'similar-to'
export type MetaNodeSource = 'registry' | 'child-http' | 'semantic'

export interface MetaNode {
  readonly nodeId: string
  readonly kind: MetaNodeKind
  readonly projectId: string | null
  readonly label: string
  readonly content: string | null
  readonly contentKey: string | null
  readonly source: MetaNodeSource
  readonly createdAt: string
  readonly updatedAt: string
}

export interface MetaEdge {
  readonly srcNode: string
  readonly dstNode: string
  readonly edgeType: MetaEdgeType
  readonly weight: number
  readonly source: MetaNodeSource
  readonly confidence: number | null
}

interface RawNodeRow {
  readonly node_id: string
  readonly kind: MetaNodeKind
  readonly project_id: string | null
  readonly label: string
  readonly content: string | null
  readonly content_key: string | null
  readonly source: MetaNodeSource
  readonly created_at: string
  readonly updated_at: string
}

interface RawEdgeRow {
  readonly src_node: string
  readonly dst_node: string
  readonly edge_type: MetaEdgeType
  readonly weight: number
  readonly source: MetaNodeSource
  readonly confidence: number | null
}

function rowToNode(r: RawNodeRow): MetaNode {
  return {
    nodeId: r.node_id,
    kind: r.kind,
    projectId: r.project_id,
    label: r.label,
    content: r.content,
    contentKey: r.content_key,
    source: r.source,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function rowToEdge(r: RawEdgeRow): MetaEdge {
  return {
    srcNode: r.src_node,
    dstNode: r.dst_node,
    edgeType: r.edge_type,
    weight: r.weight,
    source: r.source,
    confidence: r.confidence,
  }
}

/** Stable key for digest content — unchanged digests keep their row. */
export function digestContentKey(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 24)
}

/** True when the graph tables exist (a reader opened a pre-graph registry otherwise). */
export function metaGraphTablesExist(db: Database.Database): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta_nodes'")
    .get()
  return row !== undefined
}

// ── Registry-derived structure (rebuilt on every refresh) ─────────────

export function projectNodeId(projectId: string): string {
  return `project:${projectId}`
}

export function brokerNodeId(projectId: string): string {
  return `broker:${projectId}`
}

function targetRepoNodeId(repo: string): string {
  return `target-repo:${repo}`
}

interface DerivedGraph {
  readonly nodes: ReadonlyArray<{
    nodeId: string
    kind: MetaNodeKind
    projectId: string | null
    label: string
    content: string | null
  }>
  readonly edges: ReadonlyArray<{ srcNode: string; dstNode: string; edgeType: MetaEdgeType }>
}

/**
 * Pure derivation: registry rows → the graph's structural skeleton.
 * One project node + one broker node per registered project, a shared
 * target-repo node per distinct repo, `owns`/`writes-to`/`fetches-from`
 * edges — the #63 target graph made queryable. The reserved global row
 * contributes the singleton's own broker node and target edges.
 */
export function deriveRegistryGraph(
  projects: ReadonlyArray<ProjectRow>,
  globalTargets: { upstreamRepo: string | null; writeTargetRepo: string | null } | null,
): DerivedGraph {
  const nodes: Array<DerivedGraph['nodes'][number]> = []
  const edges: Array<DerivedGraph['edges'][number]> = []
  const targetRepos = new Set<string>()

  const addTargetEdges = (
    srcNode: string,
    targets: { upstreamRepo: string | null; writeTargetRepo: string | null },
  ): void => {
    if (targets.writeTargetRepo) {
      targetRepos.add(targets.writeTargetRepo)
      edges.push({
        srcNode,
        dstNode: targetRepoNodeId(targets.writeTargetRepo),
        edgeType: 'writes-to',
      })
    }
    if (targets.upstreamRepo) {
      targetRepos.add(targets.upstreamRepo)
      edges.push({
        srcNode,
        dstNode: targetRepoNodeId(targets.upstreamRepo),
        edgeType: 'fetches-from',
      })
    }
  }

  nodes.push({
    nodeId: brokerNodeId(GLOBAL_BROKER_ID),
    kind: 'broker',
    projectId: null,
    label: 'global broker (singleton)',
    content: null,
  })
  if (globalTargets) {
    addTargetEdges(brokerNodeId(GLOBAL_BROKER_ID), globalTargets)
  }

  for (const p of projects) {
    nodes.push({
      nodeId: projectNodeId(p.projectId),
      kind: 'project',
      projectId: p.projectId,
      label: p.projectId,
      content: `root=${p.projectRoot} status=${p.status}`,
    })
    nodes.push({
      nodeId: brokerNodeId(p.projectId),
      kind: 'broker',
      projectId: p.projectId,
      label: `${p.projectId} broker`,
      content: `status=${p.status} port=${p.boundPort ?? 'none'}`,
    })
    edges.push({
      srcNode: projectNodeId(p.projectId),
      dstNode: brokerNodeId(p.projectId),
      edgeType: 'owns',
    })
    addTargetEdges(projectNodeId(p.projectId), {
      upstreamRepo: p.upstreamRepo,
      writeTargetRepo: p.writeTargetRepo,
    })
  }

  for (const repo of targetRepos) {
    nodes.push({
      nodeId: targetRepoNodeId(repo),
      kind: 'target-repo',
      projectId: null,
      label: repo,
      content: null,
    })
  }

  return { nodes, edges }
}

/**
 * Rebuild the registry-derived skeleton in place (one transaction): drop all
 * `source='registry'` rows and re-insert from the current registry, then drop
 * non-registry nodes whose owning project is gone (decay-or-drop) and sweep
 * edges left dangling by either deletion. Digest rows (`child-http`) with a
 * still-registered project are untouched — their stability comes from
 * content-keyed node ids, not from this pass.
 */
export function rebuildRegistryGraph(db: Database.Database): { nodes: number; edges: number } {
  const projects = listProjects(db)
  const derived = deriveRegistryGraph(projects, getGlobalTargets(db))

  const insertNode = db.prepare(
    `INSERT INTO meta_nodes (node_id, kind, project_id, label, content, source)
     VALUES (@nodeId, @kind, @projectId, @label, @content, 'registry')`,
  )
  const insertEdge = db.prepare(
    `INSERT OR IGNORE INTO meta_edges (src_node, dst_node, edge_type, source)
     VALUES (@srcNode, @dstNode, @edgeType, 'registry')`,
  )

  const rebuild = db.transaction(() => {
    db.prepare("DELETE FROM meta_nodes WHERE source = 'registry'").run()
    db.prepare("DELETE FROM meta_edges WHERE source = 'registry'").run()
    for (const node of derived.nodes) insertNode.run(node)
    for (const edge of derived.edges) insertEdge.run(edge)
    // Decay-or-drop: a removed project takes its digest nodes with it.
    db.prepare(
      `DELETE FROM meta_nodes
       WHERE project_id IS NOT NULL
         AND project_id NOT IN (SELECT project_id FROM projects)`,
    ).run()
    // Sweep edges dangling after either deletion above.
    db.prepare(
      `DELETE FROM meta_edges
       WHERE src_node NOT IN (SELECT node_id FROM meta_nodes)
          OR dst_node NOT IN (SELECT node_id FROM meta_nodes)`,
    ).run()
  })
  rebuild()

  return {
    nodes: (db.prepare('SELECT COUNT(*) AS n FROM meta_nodes').get() as { n: number }).n,
    edges: (db.prepare('SELECT COUNT(*) AS n FROM meta_edges').get() as { n: number }).n,
  }
}

// ── Child digests (content-keyed; survive rebuilds while unchanged) ───

export interface ProjectDigest {
  /** Short own-words digest line — titles and counts, never raw memory bodies. */
  readonly content: string
  readonly kind: 'lesson-digest' | 'concept'
}

/**
 * Replace a project's digest node set. Unchanged digests (same content hash)
 * keep their row and `created_at`; digests no longer reported are dropped,
 * new ones inserted, each `mentions`-linked from the project node.
 */
export function upsertProjectDigests(
  db: Database.Database,
  projectId: string,
  digests: ReadonlyArray<ProjectDigest>,
): { kept: number; added: number; dropped: number } {
  const keyed = digests.map((d) => ({
    ...d,
    contentKey: digestContentKey(d.content),
  }))
  const nodeIds = keyed.map((d) => `${d.kind}:${projectId}:${d.contentKey}`)

  const insertNode = db.prepare(
    `INSERT OR IGNORE INTO meta_nodes (node_id, kind, project_id, label, content, content_key, source)
     VALUES (@nodeId, @kind, @projectId, @label, @content, @contentKey, 'child-http')`,
  )
  const insertEdge = db.prepare(
    `INSERT OR IGNORE INTO meta_edges (src_node, dst_node, edge_type, source)
     VALUES (@srcNode, @dstNode, 'mentions', 'child-http')`,
  )

  let added = 0
  let dropped = 0
  const apply = db.transaction(() => {
    const existing = db
      .prepare("SELECT node_id FROM meta_nodes WHERE project_id = ? AND source = 'child-http'")
      .all(projectId) as Array<{ node_id: string }>
    const wanted = new Set(nodeIds)
    for (const row of existing) {
      if (!wanted.has(row.node_id)) {
        db.prepare('DELETE FROM meta_nodes WHERE node_id = ?').run(row.node_id)
        db.prepare('DELETE FROM meta_edges WHERE src_node = ? OR dst_node = ?').run(
          row.node_id,
          row.node_id,
        )
        dropped += 1
      }
    }
    for (let i = 0; i < keyed.length; i += 1) {
      const d = keyed[i]!
      const result = insertNode.run({
        nodeId: nodeIds[i]!,
        kind: d.kind,
        projectId,
        label: d.content.slice(0, 120),
        content: d.content,
        contentKey: d.contentKey,
      })
      if (result.changes > 0) added += 1
      insertEdge.run({ srcNode: projectNodeId(projectId), dstNode: nodeIds[i]! })
    }
  })
  apply()
  return { kept: keyed.length - added, added, dropped }
}

/** Refresh a broker node's digest line (status/port/memory counts) in place. */
export function updateBrokerNodeContent(
  db: Database.Database,
  projectId: string,
  content: string,
): void {
  db.prepare(
    `UPDATE meta_nodes SET content = ?, updated_at = datetime('now') WHERE node_id = ?`,
  ).run(content, brokerNodeId(projectId))
}

// ── Reads (the routes' query layer) ───────────────────────────────────

export interface GraphOverview {
  readonly nodes: ReadonlyArray<MetaNode>
  readonly edges: ReadonlyArray<MetaEdge>
  readonly projects: ReadonlyArray<{
    readonly projectId: string
    readonly nodeCount: number
  }>
}

export function getGraphOverview(db: Database.Database): GraphOverview {
  const nodes = (
    db.prepare('SELECT * FROM meta_nodes ORDER BY kind, node_id').all() as RawNodeRow[]
  ).map(rowToNode)
  const edges = (
    db.prepare('SELECT * FROM meta_edges ORDER BY edge_type, src_node').all() as RawEdgeRow[]
  ).map(rowToEdge)
  const projects = db
    .prepare(
      `SELECT project_id AS projectId, COUNT(*) AS nodeCount
       FROM meta_nodes WHERE project_id IS NOT NULL
       GROUP BY project_id ORDER BY project_id`,
    )
    .all() as Array<{ projectId: string; nodeCount: number }>
  return { nodes, edges, projects }
}

export interface ProjectNeighborhood {
  readonly projectId: string
  readonly nodes: ReadonlyArray<MetaNode>
  readonly edges: ReadonlyArray<MetaEdge>
}

/**
 * One project's neighborhood: its own nodes, plus every edge touching them
 * and the nodes on the far side of those edges (targets, cross-project links).
 */
export function getProjectNeighborhood(
  db: Database.Database,
  projectId: string,
): ProjectNeighborhood | null {
  const own = (
    db.prepare('SELECT * FROM meta_nodes WHERE project_id = ?').all(projectId) as RawNodeRow[]
  ).map(rowToNode)
  if (own.length === 0) return null

  const ownIds = own.map((n) => n.nodeId)
  const placeholders = ownIds.map(() => '?').join(',')
  const edges = (
    db
      .prepare(
        `SELECT * FROM meta_edges
         WHERE src_node IN (${placeholders}) OR dst_node IN (${placeholders})`,
      )
      .all(...ownIds, ...ownIds) as RawEdgeRow[]
  ).map(rowToEdge)

  const farIds = new Set<string>()
  for (const e of edges) {
    if (!ownIds.includes(e.srcNode)) farIds.add(e.srcNode)
    if (!ownIds.includes(e.dstNode)) farIds.add(e.dstNode)
  }
  const far =
    farIds.size === 0
      ? []
      : (
          db
            .prepare(
              `SELECT * FROM meta_nodes WHERE node_id IN (${Array.from(farIds)
                .map(() => '?')
                .join(',')})`,
            )
            .all(...Array.from(farIds)) as RawNodeRow[]
        ).map(rowToNode)

  return { projectId, nodes: [...own, ...far], edges }
}
