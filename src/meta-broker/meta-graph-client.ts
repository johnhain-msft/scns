/**
 * Meta graph child reader — the graph's ONLY path to a child broker.
 *
 * "Reads, never decides" is enforced structurally here: this module can
 * issue GET requests and nothing else — there is no code path that can send
 * a write to a child. Addresses are constructed from the registry's
 * `bound_port` exactly as the supervisor does (loopback + the shared
 * BROKER_TOKEN bearer), with a per-request timeout; every failure mode
 * degrades to null/absence, never a throw. The client carries no cwd claim,
 * so even a future bug here meets the child's server-side write guard.
 *
 * A stopped child's vault is read from disk instead (the pruning-runner
 * path): `{readonly: true, fileMustExist: true}`, null-not-throw, digests
 * only — counts and titles, never raw memory bodies.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

import { logger } from '../shared/logger.js'
import { readAffectStateDigest } from '../affect/state-digest.js'
import type { ProjectDigest } from './meta-graph.js'

const log = logger.child({ module: 'meta-graph-client' })

const DEFAULT_TIMEOUT_MS = 3_000
/** Digest cap per child — the graph stores pointers, not a mirror. */
const MAX_LESSON_DIGESTS = 20

function authHeaders(): Record<string, string> {
  // Children run the same auth middleware keyed on the SAME BROKER_TOKEN
  // (see meta-supervisor.ts defaultHttpProbe); absent token ⇒ open broker.
  const token = process.env['BROKER_TOKEN']?.trim()
  const headers: Record<string, string> = { 'x-scns-meta-graph': '1' }
  if (token) headers['Authorization'] = `Bearer ${token}`
  return headers
}

/**
 * GET a child route and parse JSON. The method is hard-coded — callers
 * cannot make this function write. Null on any failure (timeout, refused,
 * non-2xx, bad JSON); a child answering 404 means "route disabled there",
 * which reads as absence too.
 */
export async function childGetJson(
  port: number,
  path: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'GET',
      headers: authHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    return (await res.json()) as Record<string, unknown>
  } catch (err) {
    log.debug(
      { port, path, err: err instanceof Error ? err.message : String(err) },
      'child GET failed',
    )
    return null
  }
}

export interface ChildSearchHit {
  readonly filePath: string | null
  readonly snippet: string
  readonly score: number | null
}

/** Trim a raw memory body down to an answer-sized snippet. */
function toSnippet(content: unknown): string {
  return typeof content === 'string' ? content.slice(0, 700) : ''
}

/**
 * Fan one question out to a running child's memory search. The
 * `experience=0` rider tells the child not to append a retrieval_experience
 * row — a meta read must leave the child's learning loop untouched.
 */
export async function searchChild(
  port: number,
  question: string,
  topK: number,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ReadonlyArray<ChildSearchHit> | null> {
  const body = await childGetJson(
    port,
    `/api/memory/search?q=${encodeURIComponent(question)}&top_k=${topK}&experience=0`,
    timeoutMs,
  )
  if (!body || !Array.isArray(body['results'])) return null
  return (body['results'] as Array<Record<string, unknown>>).map((r) => ({
    filePath: typeof r['filePath'] === 'string' ? r['filePath'] : null,
    snippet: toSnippet(r['content']),
    score: typeof r['score'] === 'number' ? r['score'] : null,
  }))
}

export interface ChildDigestPull {
  /** Broker-level stat line for the broker node's content, null if unreachable. */
  readonly statsLine: string | null
  readonly digests: ReadonlyArray<ProjectDigest>
}

/**
 * Pull digest-level knowledge from a RUNNING child over HTTP: memory counts
 * from `/api/memory/stats` and lesson TITLES from `/api/memory/lessons`.
 * Titles only — a digest names what the child knows; the body stays home.
 */
export async function fetchChildDigests(
  port: number,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ChildDigestPull> {
  const [stats, lessons] = await Promise.all([
    childGetJson(port, '/api/memory/stats', timeoutMs),
    childGetJson(port, '/api/memory/lessons', timeoutMs),
  ])

  let statsLine: string | null = null
  if (stats && stats['available'] !== false) {
    const files = typeof stats['totalFiles'] === 'number' ? stats['totalFiles'] : 0
    const chunks = typeof stats['indexedChunks'] === 'number' ? stats['indexedChunks'] : 0
    statsLine = `memory files=${files} chunks=${chunks}`
  }

  const digests: ProjectDigest[] = []
  if (lessons && Array.isArray(lessons['lessons'])) {
    for (const lesson of (lessons['lessons'] as Array<Record<string, unknown>>).slice(
      0,
      MAX_LESSON_DIGESTS,
    )) {
      const name = typeof lesson['name'] === 'string' ? lesson['name'].trim() : ''
      if (name === '') continue
      const type = typeof lesson['type'] === 'string' ? lesson['type'] : 'lesson'
      digests.push({ kind: 'lesson-digest', content: `${type}: ${name}` })
    }
  }
  return { statsLine, digests }
}

/**
 * A stopped child's digest, read from its vault file on disk — the
 * pruning-runner path. The one-writer rule stands: when the child is
 * `running` its own broker answers; this is only for brokers that are not.
 */
export function readStoppedChildDigests(
  projectId: string,
  projectDbDir: string = join(homedir(), '.session-broker', 'projects'),
): ChildDigestPull {
  const vaultPath = join(projectDbDir, projectId, 'home', '.scns', 'memory', 'vault.db')
  if (!existsSync(vaultPath)) return { statsLine: null, digests: [] }
  let vault: InstanceType<typeof Database> | null = null
  try {
    vault = new Database(vaultPath, { readonly: true, fileMustExist: true })
    const files = (vault.prepare('SELECT COUNT(*) AS n FROM vault_files').get() as { n: number }).n
    const recent = vault
      .prepare('SELECT path FROM vault_files ORDER BY mtime_ms DESC LIMIT ?')
      .all(MAX_LESSON_DIGESTS) as Array<{ path: string }>
    return {
      statsLine: `memory files=${files} (vault file; broker stopped)`,
      digests: recent.map((r) => ({
        kind: 'lesson-digest' as const,
        content: `vault file: ${r.path}`,
      })),
    }
  } catch (err) {
    log.debug(
      { projectId, err: err instanceof Error ? err.message : String(err) },
      'stopped-child vault read failed',
    )
    return { statsLine: null, digests: [] }
  } finally {
    vault?.close()
  }
}

// ── Brain state (issue #184, Shape A: aggregation of states) ─────────────

/**
 * The digest-lite shape the ask channel carries per brain — the same fields
 * the global `state` block already uses (ask-render.ts). Affect stays where
 * it was folded; this is a read-only view of it.
 */
export interface ChildBrainState {
  readonly mood: { readonly valence: number; readonly arousal: number }
  readonly region: string
  readonly dominantShare: string
  readonly activeConcepts: ReadonlyArray<string>
  readonly sessionsFolded: number
  readonly updatedAtMs: number
}

function toBrainState(value: unknown): ChildBrainState | null {
  if (value === null || typeof value !== 'object') return null
  const s = value as Record<string, unknown>
  const mood = s['mood'] as Record<string, unknown> | undefined
  if (
    !mood ||
    typeof mood['valence'] !== 'number' ||
    typeof mood['arousal'] !== 'number' ||
    typeof s['region'] !== 'string' ||
    typeof s['dominantShare'] !== 'string' ||
    typeof s['sessionsFolded'] !== 'number' ||
    typeof s['updatedAtMs'] !== 'number'
  ) {
    return null
  }
  return {
    mood: { valence: mood['valence'], arousal: mood['arousal'] },
    region: s['region'],
    dominantShare: s['dominantShare'],
    activeConcepts: Array.isArray(s['activeConcepts'])
      ? (s['activeConcepts'] as unknown[]).filter((c): c is string => typeof c === 'string')
      : [],
    sessionsFolded: s['sessionsFolded'],
    updatedAtMs: s['updatedAtMs'],
  }
}

/**
 * Read a RUNNING child's affect state digest over HTTP (GET /api/affect/state).
 * Absence-not-error like every other read here; a child that has never folded
 * answers `available: false` and maps to null.
 */
export async function fetchChildState(
  port: number,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ChildBrainState | null> {
  const body = await childGetJson(port, '/api/affect/state', timeoutMs)
  if (!body || body['available'] !== true) return null
  return toBrainState(body['state'])
}

/**
 * A stopped child's affect state, sampled read-only from its database on
 * disk — the disk-sample pattern: `{readonly: true, fileMustExist: true}`,
 * null-not-throw, close always. The one-writer rule stands: a running
 * child answers over HTTP; this path exists only for brokers that are not.
 */
export function readStoppedChildState(
  projectId: string,
  projectDbDir: string = join(homedir(), '.session-broker', 'projects'),
): ChildBrainState | null {
  const dbPath = join(projectDbDir, projectId, 'data.db')
  if (!existsSync(dbPath)) return null
  let db: InstanceType<typeof Database> | null = null
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    const vaultPath = join(projectDbDir, projectId, 'home', '.scns', 'memory', 'vault.db')
    const digest = readAffectStateDigest(db, vaultPath)
    return digest ? toBrainState(digest) : null
  } catch (err) {
    log.debug(
      { projectId, err: err instanceof Error ? err.message : String(err) },
      'stopped-child affect state read failed',
    )
    return null
  } finally {
    db?.close()
  }
}
