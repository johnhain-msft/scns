/**
 * Meta registry projects routes — the ONE deliberate write on the singleton,
 * and its live companion read.
 *
 * Registration was CLI-only (`scns meta-broker register`); the non-technical
 * UI (docs/plans/non-technical-ui.md, Phase 2's "point it at a folder" door)
 * needs the same operation over HTTP. The meta GRAPH routes stay GET-only by
 * design — this is their companion write, in its own module, writing the META
 * registry (`~/.scns/meta-broker.db`) and never any project DB. The GET lists
 * the same registry LIVE (read-only per request), because the graph overview
 * is a cron-built snapshot up to 30 minutes stale — wrong surface for "which
 * brains exist right now and are they awake".
 *
 * Gating and scope, mirroring the sibling meta surfaces:
 *  - Behind SCNS_META_GRAPH=1; dark answers 404 naming the flag. Children
 *    never receive the flag, so the write answers only on the singleton.
 *  - The body field is deliberately named `root` — NOT `cwd`/`working_dir` —
 *    so the server-side write guard never reads the payload as a foreign-cwd
 *    claim (dashboard requests carry no claim and pass; a request that DOES
 *    claim a foreign cwd is still refused by the guard, as it should be).
 *  - Same semantics as the CLI command: id derived from the canonical root,
 *    write-target repo auto-derived from the folder's origin remote (null for
 *    folders without a GitHub remote), idempotent via the registry upsert.
 *    The supervisor's spawn loop picks up `registered` rows on its own tick —
 *    registration alone wakes the brain.
 *  - Unlike the GET surfaces (which degrade to explicit reasons), a failed
 *    WRITE reports failure loudly: 400 for bad input, 500 for registry errors.
 */
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Request, Response } from 'express'
import type express from 'express'
import Database from 'better-sqlite3'

import { logger } from '../../shared/logger.js'
import { isAbsolutePath } from '../../shared/paths.js'
import { deriveProjectId } from '../project-identity.js'
import {
  applyMetaSchema,
  getProject,
  listProjects,
  registerProject,
  type ProjectRow,
} from '../../meta-broker/registry.js'
import { deriveSelfIssueRepoFromGit } from '../../brain/self-issue-source.js'

const log = logger.child({ module: 'meta-projects-routes' })

const DARK_ERROR = 'meta graph not enabled (SCNS_META_GRAPH=1)'

export interface MetaProjectsRouteDeps {
  readonly metaRegistryDbPath: string
  /** Defaults to the SCNS_META_GRAPH=1 env check; injectable for tests. */
  readonly enabled?: () => boolean
  /** Injectable origin-remote derivation (tests); defaults to the git probe. */
  readonly deriveWriteTargetRepo?: (root: string) => Promise<string | null>
}

function defaultEnabled(): boolean {
  return process.env['SCNS_META_GRAPH'] === '1'
}

/** One registry row, trimmed to what the person-facing list actually shows. */
export interface MetaProjectListEntry {
  readonly projectId: string
  readonly projectRoot: string
  readonly status: string
  readonly boundPort: number | null
  readonly lastSeenAt: string | null
}

export function registerMetaProjectsRoutes(
  app: express.Express,
  deps: MetaProjectsRouteDeps,
): void {
  const enabled = deps.enabled ?? defaultEnabled
  const deriveRepo = deps.deriveWriteTargetRepo ?? deriveSelfIssueRepoFromGit

  // The LIVE companion read to the write below. The brain list used to come
  // from /api/meta/graph/overview — a snapshot the meta-graph-refresh cron
  // rebuilds every 30 minutes, so a freshly registered brain was missing from
  // the LIST for up to half an hour (live-confirmed 2026-12-06) and statuses
  // went stale across restarts. This reads the registry itself, read-only per
  // request, same gating and degrade-to-reason as the sibling meta GETs.
  app.get('/api/meta/projects', (_req: Request, res: Response) => {
    if (!enabled()) {
      res.status(404).json({ error: DARK_ERROR })
      return
    }
    if (!existsSync(deps.metaRegistryDbPath)) {
      res.status(200).json({ available: false, reason: 'no-meta-registry' })
      return
    }
    let db: InstanceType<typeof Database> | null = null
    try {
      db = new Database(deps.metaRegistryDbPath, { readonly: true, fileMustExist: true })
      const projects: MetaProjectListEntry[] = listProjects(db).map((p) => ({
        projectId: p.projectId,
        projectRoot: p.projectRoot,
        status: p.status,
        boundPort: p.boundPort,
        lastSeenAt: p.lastSeenAt,
      }))
      res.status(200).json({ available: true, projects })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.warn({ err, metaRegistryDbPath: deps.metaRegistryDbPath }, 'meta projects list failed')
      res.status(200).json({ available: false, reason: `registry-error: ${message}` })
    } finally {
      db?.close()
    }
  })

  app.post('/api/meta/projects', async (req: Request, res: Response) => {
    if (!enabled()) {
      res.status(404).json({ error: DARK_ERROR })
      return
    }
    const body = req.body as Record<string, unknown> | undefined
    const rawRoot = body && typeof body['root'] === 'string' ? body['root'].trim() : ''
    if (rawRoot === '') {
      res.status(400).json({ error: 'body must carry root: an absolute directory path' })
      return
    }
    if (!isAbsolutePath(rawRoot)) {
      res.status(400).json({ error: 'root must be an absolute path' })
      return
    }
    const root = resolve(rawRoot)
    let isDirectory = false
    try {
      isDirectory = statSync(root).isDirectory()
    } catch {
      isDirectory = false
    }
    if (!isDirectory) {
      res.status(400).json({ error: `root is not an existing directory: ${root}` })
      return
    }

    // Same derivation as `scns meta-broker register`: a folder with a GitHub
    // origin remote gets it as the child's one write target; any other folder
    // (the non-technical case) gets null and the child ingests nothing.
    const writeTargetRepo = await deriveRepo(root)

    let db: InstanceType<typeof Database> | null = null
    try {
      mkdirSync(dirname(deps.metaRegistryDbPath), { recursive: true })
      db = new Database(deps.metaRegistryDbPath)
      applyMetaSchema(db)
      const projectId = deriveProjectId(root)
      const created = getProject(db, projectId) === null
      registerProject(db, { projectId, projectRoot: root, writeTargetRepo })
      const project: ProjectRow = getProject(db, projectId)!
      res.status(created ? 201 : 200).json({ registered: true, created, project })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // Defense-in-depth: the registry refuses the reserved singleton id
      // itself; a derived id never collides with it, but keep the refusal a
      // client error rather than a server fault if it ever surfaces.
      if (message.includes('reserved singleton row')) {
        res.status(400).json({ error: message })
        return
      }
      log.warn({ err, metaRegistryDbPath: deps.metaRegistryDbPath }, 'meta project register failed')
      res.status(500).json({ error: `registration failed: ${message}` })
    } finally {
      db?.close()
    }
  })
}
