/**
 * `meta-graph-refresh` — the scheduler task that keeps the meta coordination
 * graph current (docs/plans/meta-coordination-graph.md §6).
 *
 * Runs on the singleton broker's task-scheduler seam (30 min + on demand via
 * the dashboard run-now route), never on any hot path: rebuild the
 * registry-derived skeleton cheaply, pull digest content from each child
 * (HTTP when running, read-only vault file when stopped), and write ONLY
 * `meta_nodes`/`meta_edges` in `meta-broker.db` — tables no child reads and
 * the supervisor ignores, so the graph cannot steer supervision.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

import { logger } from '../shared/logger.js'
import { applyMetaSchema, listProjects } from './registry.js'
import {
  rebuildRegistryGraph,
  updateBrokerNodeContent,
  upsertProjectDigests,
} from './meta-graph.js'
import {
  fetchChildDigests,
  readStoppedChildDigests,
  type ChildDigestPull,
} from './meta-graph-client.js'

const log = logger.child({ module: 'meta-graph-refresh' })

export interface MetaGraphRefreshOptions {
  readonly metaDbPath: string
  /** Per-project broker DB dir. Defaults to `~/.session-broker/projects`. */
  readonly projectDbDir?: string
  /** Injectable for tests — defaults to the real HTTP/vault readers. */
  readonly pullRunning?: (port: number) => Promise<ChildDigestPull>
  readonly pullStopped?: (projectId: string, projectDbDir: string) => ChildDigestPull
}

export interface MetaGraphRefreshResult {
  readonly status: 'success' | 'skipped'
  readonly detail: string
  readonly nodes: number
  readonly edges: number
  readonly childrenQueried: number
}

export async function runMetaGraphRefresh(
  opts: MetaGraphRefreshOptions,
): Promise<MetaGraphRefreshResult> {
  if (!existsSync(opts.metaDbPath)) {
    return {
      status: 'skipped',
      detail: `no meta registry at ${opts.metaDbPath}`,
      nodes: 0,
      edges: 0,
      childrenQueried: 0,
    }
  }
  const projectDbDir = opts.projectDbDir ?? join(homedir(), '.session-broker', 'projects')
  const pullRunning = opts.pullRunning ?? fetchChildDigests
  const pullStopped = opts.pullStopped ?? readStoppedChildDigests

  const db = new Database(opts.metaDbPath)
  try {
    applyMetaSchema(db)
    const counts = rebuildRegistryGraph(db)

    let childrenQueried = 0
    for (const project of listProjects(db)) {
      let pull: ChildDigestPull
      if (project.status === 'running' && project.boundPort !== null) {
        pull = await pullRunning(project.boundPort)
        childrenQueried += 1
      } else {
        pull = pullStopped(project.projectId, projectDbDir)
      }
      if (pull.statsLine) {
        updateBrokerNodeContent(
          db,
          project.projectId,
          `status=${project.status} port=${project.boundPort ?? 'none'} ${pull.statsLine}`,
        )
      }
      if (pull.digests.length > 0 || pull.statsLine !== null) {
        const { kept, added, dropped } = upsertProjectDigests(db, project.projectId, pull.digests)
        log.debug({ projectId: project.projectId, kept, added, dropped }, 'digests refreshed')
      }
    }

    const finalCounts = {
      nodes: (db.prepare('SELECT COUNT(*) AS n FROM meta_nodes').get() as { n: number }).n,
      edges: (db.prepare('SELECT COUNT(*) AS n FROM meta_edges').get() as { n: number }).n,
    }
    return {
      status: 'success',
      detail: `rebuilt skeleton (${counts.nodes} nodes) → ${finalCounts.nodes} nodes / ${finalCounts.edges} edges, ${childrenQueried} running children queried`,
      ...finalCounts,
      childrenQueried,
    }
  } finally {
    db.close()
  }
}
