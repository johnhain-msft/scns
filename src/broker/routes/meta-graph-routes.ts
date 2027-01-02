/**
 * Meta coordination graph routes (docs/plans/meta-coordination-graph.md §1, §4).
 *
 * GET-only, on the SINGLETON broker, behind SCNS_META_GRAPH=1 — dark answers
 * 404 naming the flag (the affect-route pattern). Extends the
 * `GET /api/meta/resolve` precedent: the meta registry is opened read-only
 * per request, every failure mode is an explicit reason, never a throw.
 * Children never receive the flag, and their relocated SCNS_HOME has no
 * registry, so these routes degrade to explicit absence everywhere but the
 * singleton. Nothing returned here is wired into any session's briefing.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Request, Response } from 'express'
import type express from 'express'
import Database from 'better-sqlite3'

import { logger } from '../../shared/logger.js'
import { resolveScnsHome } from '../../shared/scns-home.js'
import { readAffectStateDigest } from '../../affect/state-digest.js'
import { cleanAskHits } from '../../meta-broker/ask-hygiene.js'
import { synthesizeAskVoice } from '../../voice/ask-voice.js'
import { readVoiceConfig } from '../../voice/voice-config.js'
import { listProjects, type ProjectRow } from '../../meta-broker/registry.js'
import {
  getGraphOverview,
  getProjectNeighborhood,
  metaGraphTablesExist,
} from '../../meta-broker/meta-graph.js'
import {
  fetchChildState,
  readStoppedChildState,
  searchChild,
  type ChildBrainState,
  type ChildSearchHit,
} from '../../meta-broker/meta-graph-client.js'

const log = logger.child({ module: 'meta-graph-routes' })

const DARK_ERROR = 'meta graph not enabled (SCNS_META_GRAPH=1)'

export interface MetaGraphRouteDeps {
  readonly metaRegistryDbPath: string
  /** Defaults to the SCNS_META_GRAPH=1 env check; injectable for tests. */
  readonly enabled?: () => boolean
  /** Injectable child search (tests); defaults to the GET-only client. */
  readonly searchChildFn?: typeof searchChild
  /** Injectable child state read (tests); defaults to the GET-only client. */
  readonly fetchChildStateFn?: typeof fetchChildState
  /** Injectable stopped-child disk state read (tests). */
  readonly readStoppedChildStateFn?: typeof readStoppedChildState
  /** Injectable voice synthesis (tests); defaults to the real one. */
  readonly synthesizeVoiceFn?: typeof synthesizeAskVoice
  /** Injectable persona read (tests); defaults to the global PERSONA.md. */
  readonly readPersonaFn?: () => string | null
  /** Per-project broker DB dir for disk-sampled state; client default otherwise. */
  readonly projectDbDir?: string
  /** Per-child fan-out timeout. */
  readonly childTimeoutMs?: number
  /**
   * The singleton's own memory search, late-bound (setDashboardDeps). The ask
   * fan-out includes the global brain's own vault under provenance 'global',
   * always with skipExperience — a meta read never charges the learning loop.
   */
  readonly getMemorySearch?: () =>
    | {
        search(query: string, topK: number, opts?: { skipExperience?: boolean }): Promise<unknown>
      }
    | undefined
  /**
   * W3 personality seam — the broker's own DB, read for the honest state
   * preamble (repo mood + #108 concepts) that the ASK RESPONSE may carry.
   * This user-initiated channel is the ONLY place the digest appears;
   * session injection keeps its neutral-text contract (pinned by test).
   */
  readonly brokerDb?: Database.Database
  /** Vault path for affect_concepts; defaults to the global vault. */
  readonly vaultDbPath?: string
  /**
   * W5 — the singleton's own event log, for the flag-gated ask-exchange
   * affect input the GLOBAL brain folds when its own vault answers an ask
   * (SCNS_AFFECT_ASK_CHANNEL=1). Owning-broker folding only: the fan-out
   * portion of the ask route never emits — children fold their own
   * ask-events at their own search seam, and the meta layer never writes
   * on anyone's behalf.
   */
  readonly eventLog?: {
    affectInput(sessionId: string | null, data: Record<string, unknown>): unknown
  }
}

interface AskAnswer {
  readonly projectId: string
  readonly hits: ReadonlyArray<ChildSearchHit>
}

function defaultEnabled(): boolean {
  return process.env['SCNS_META_GRAPH'] === '1'
}

export function registerMetaGraphRoutes(app: express.Express, deps: MetaGraphRouteDeps): void {
  const enabled = deps.enabled ?? defaultEnabled
  const searchChildFn = deps.searchChildFn ?? searchChild
  const fetchChildStateFn = deps.fetchChildStateFn ?? fetchChildState
  const readStoppedChildStateFn = deps.readStoppedChildStateFn ?? readStoppedChildState
  const synthesizeVoiceFn = deps.synthesizeVoiceFn ?? synthesizeAskVoice
  const readPersonaFn =
    deps.readPersonaFn ??
    ((): string | null => {
      // PERSONA.md is written by the nightly reflection (#185 part 2); its
      // absence simply means no reflection has run yet.
      try {
        return readFileSync(join(resolveScnsHome(), '.scns', 'memory', 'PERSONA.md'), 'utf-8')
      } catch {
        return null
      }
    })
  const childTimeoutMs = deps.childTimeoutMs ?? 3_000

  /** Open the registry read-only, hand it to `fn`, map failures to reasons. */
  function withRegistry(res: Response, fn: (db: Database.Database) => void): void {
    if (!existsSync(deps.metaRegistryDbPath)) {
      res.status(200).json({ available: false, reason: 'no-meta-registry' })
      return
    }
    let db: InstanceType<typeof Database> | null = null
    try {
      db = new Database(deps.metaRegistryDbPath, { readonly: true, fileMustExist: true })
      fn(db)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.warn({ err, metaRegistryDbPath: deps.metaRegistryDbPath }, 'meta-graph read failed')
      res.status(200).json({ available: false, reason: `registry-error: ${message}` })
    } finally {
      db?.close()
    }
  }

  function requireGraphTables(res: Response, db: Database.Database): boolean {
    if (metaGraphTablesExist(db)) return true
    res.status(200).json({
      available: false,
      reason: 'graph-not-built (the meta-graph-refresh task has not run yet)',
    })
    return false
  }

  app.get('/api/meta/graph/overview', (_req: Request, res: Response) => {
    if (!enabled()) {
      res.status(404).json({ error: DARK_ERROR })
      return
    }
    withRegistry(res, (db) => {
      if (!requireGraphTables(res, db)) return
      res.status(200).json({ available: true, ...getGraphOverview(db) })
    })
  })

  app.get('/api/meta/graph/project/:id', (req: Request, res: Response) => {
    if (!enabled()) {
      res.status(404).json({ error: DARK_ERROR })
      return
    }
    const raw = req.params['id']
    const projectId = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '')
    withRegistry(res, (db) => {
      if (!requireGraphTables(res, db)) return
      const neighborhood = getProjectNeighborhood(db, projectId)
      if (!neighborhood) {
        res.status(404).json({ error: `no graph nodes for project '${projectId}'` })
        return
      }
      res.status(200).json({ available: true, ...neighborhood })
    })
  })

  // "Which broker knows about X" — bounded parallel fan-out of the child
  // memory search to RUNNING children, merged with the owning project
  // attached to every hit. Coordination means exactly this: routing a
  // question and merging answers with provenance. It never forwards a
  // write, never picks an arm, never injects anything into any session.
  app.get('/api/meta/graph/ask', async (req: Request, res: Response) => {
    if (!enabled()) {
      res.status(404).json({ error: DARK_ERROR })
      return
    }
    const question = typeof req.query['q'] === 'string' ? req.query['q'].trim() : ''
    if (question === '') {
      res.status(400).json({ error: 'q query param must be a non-empty question' })
      return
    }
    const topK = Math.min(Math.max(parseInt(String(req.query['top_k'] ?? '5'), 10) || 5, 1), 20)

    if (!existsSync(deps.metaRegistryDbPath)) {
      res.status(200).json({ available: false, reason: 'no-meta-registry' })
      return
    }
    let projects: ReadonlyArray<ProjectRow>
    let registryDb: InstanceType<typeof Database> | null = null
    try {
      registryDb = new Database(deps.metaRegistryDbPath, { readonly: true, fileMustExist: true })
      projects = listProjects(registryDb)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      res.status(200).json({ available: false, reason: `registry-error: ${message}` })
      return
    } finally {
      registryDb?.close()
    }

    const running = projects.filter((p) => p.status === 'running' && p.boundPort !== null)
    const skipped = projects
      .filter((p) => !(p.status === 'running' && p.boundPort !== null))
      .map((p) => ({ projectId: p.projectId, status: p.status, reason: 'not-running' }))

    // Per-child timeout; a failed child degrades to absence, not an error.
    // State digests ride the same fan-out (#184, Shape A): read-only views
    // of what each brain already folded for itself — the meta layer never
    // folds, it shows.
    const [childAnswers, childStates] = await Promise.all([
      Promise.all(
        running.map(async (p): Promise<AskAnswer | null> => {
          const hits = await searchChildFn(p.boundPort!, question, topK, childTimeoutMs)
          return hits === null ? null : { projectId: p.projectId, hits }
        }),
      ),
      Promise.all(running.map((p) => fetchChildStateFn(p.boundPort!, childTimeoutMs))),
    ])
    const answers: AskAnswer[] = []
    const unreachable: Array<{ projectId: string; status: string; reason: string }> = []
    running.forEach((p, i) => {
      const answer = childAnswers[i]
      if (answer) answers.push(answer)
      else unreachable.push({ projectId: p.projectId, status: p.status, reason: 'unreachable' })
    })

    // The singleton's own vault answers under provenance 'global'.
    let globalHits: ReadonlyArray<ChildSearchHit> | null = null
    const memorySearch = deps.getMemorySearch?.()
    if (memorySearch) {
      try {
        const out = await memorySearch.search(question, topK, { skipExperience: true })
        const results =
          out !== null && typeof out === 'object' && 'results' in out
            ? (out as { results: unknown }).results
            : out
        if (Array.isArray(results)) {
          globalHits = (results as Array<Record<string, unknown>>).map((r) => ({
            filePath: typeof r['filePath'] === 'string' ? r['filePath'] : null,
            snippet: typeof r['content'] === 'string' ? r['content'].slice(0, 700) : '',
            score: typeof r['score'] === 'number' ? r['score'] : null,
          }))
        }
      } catch (err) {
        log.debug({ err }, 'global self-search failed during ask')
      }
    }

    // W5 — the GLOBAL brain answered this ask with its own vault: flag on,
    // that answering (never the fan-out above) folds one ask-exchange into
    // ITS mood. This in-process self-search bypasses /api/memory/search, so
    // the emit lives here; children already fold theirs at their own seam.
    // KNOWN SELF-REFERENCE, accepted by the operator (2026-12-07): with the
    // flag on, the state digest returned below already carries the influence
    // of previous asks — the ask channel is a self-shaping input by intent.
    // The digest stays an honest DESCRIPTION of state, including the state
    // asks created; it never performs.
    if (globalHits !== null && process.env['SCNS_AFFECT_ASK_CHANNEL'] === '1' && deps.eventLog) {
      try {
        deps.eventLog.affectInput(null, { kind: 'ask-exchange', surface: 'ask-self' })
      } catch {
        /* an affect emission must never break an answer */
      }
    }

    // W3 personality seam: a short, honest state digest, on this
    // user-initiated channel only. Degrades to null when the affect layer
    // has never run here. Nothing below is wired into any injection path.
    let state: ReturnType<typeof readAffectStateDigest> = null
    if (deps.brokerDb) {
      try {
        state = readAffectStateDigest(
          deps.brokerDb,
          deps.vaultDbPath ?? join(resolveScnsHome(), '.scns', 'memory', 'vault.db'),
        )
      } catch (err) {
        log.debug({ err }, 'state digest unavailable during ask')
      }
    }

    // Merge-side hygiene (#179/#180/#181): relevance floor, duplicate
    // collapse, rollup downweighting, frontmatter strip, word-safe snippets.
    // A brain whose hits all fall below the floor stays in the answer list
    // with empty hits, so the surfaces can say "nothing relevant" honestly.
    const cleanedAnswers = answers.map((a) => ({
      projectId: a.projectId,
      hits: cleanAskHits(question, a.hits, topK, process.env),
    }))

    // Mesh state (#184, Shape A): per-brain moods alongside the global one.
    // Running brains answered live above; stopped brains are sampled from
    // their database on disk (readonly, absence-not-error). Brains with no
    // folded state yet simply do not appear.
    const meshBrains: Array<{
      projectId: string
      state: ChildBrainState
      sampledFrom: 'live' | 'disk'
    }> = []
    running.forEach((p, i) => {
      const brainState = childStates[i]
      if (brainState) {
        meshBrains.push({ projectId: p.projectId, state: brainState, sampledFrom: 'live' })
      }
    })
    for (const p of projects) {
      if (p.status === 'running' && p.boundPort !== null) continue
      const brainState = readStoppedChildStateFn(p.projectId, deps.projectDbDir)
      if (brainState) {
        meshBrains.push({ projectId: p.projectId, state: brainState, sampledFrom: 'disk' })
      }
    }

    const cleanedGlobal =
      globalHits === null ? null : cleanAskHits(question, globalHits, topK, process.env)

    // The brain's own words (issue #185): when the operator has turned the
    // voice on, the configured backend synthesizes one first-person answer
    // over everything assembled above. Hits stay as receipts; any failure
    // means a voiceless answer, exactly as before. User-initiated channel
    // only — the standing personality pin.
    let voice: Awaited<ReturnType<typeof synthesizeAskVoice>> = null
    if (deps.brokerDb) {
      try {
        const voiceConfig = readVoiceConfig(deps.brokerDb)
        voice = await synthesizeVoiceFn(
          {
            question,
            state,
            meshBrains,
            answers: cleanedAnswers,
            globalHits: cleanedGlobal ?? [],
            persona: readPersonaFn(),
          },
          voiceConfig,
        )
      } catch (err) {
        log.debug({ err }, 'voice synthesis failed during ask')
      }
    }

    res.status(200).json({
      available: true,
      question,
      answers: cleanedAnswers,
      global: cleanedGlobal === null ? { queried: false } : { queried: true, hits: cleanedGlobal },
      skipped: [...skipped, ...unreachable],
      state,
      meshState: { brains: meshBrains },
      voice,
    })
  })
}
