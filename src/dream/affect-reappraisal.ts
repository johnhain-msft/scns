/**
 * Affect re-appraisal (#114, dream slow path; DARK behind SCNS_AFFECT=1).
 *
 * Sleep is where emotional conclusions get revisited. Two pieces:
 *
 *  - PRIORITIZED REPLAY ORDER ({@link orderEpisodesBySurprise}): the
 *    overconfident episodes first — gap < 0, "felt fine, was waste" — by
 *    descending surprise, then the pessimistic ones (gap ≥ 0), also by
 *    descending surprise (Schaul-style prioritized experience replay,
 *    with the gap SIGN as the leading key per src/affect/gap.ts: the two
 *    directions are not symmetric in value, and the system-confident-and-
 *    wrong lesson replays before any amount of felt-worse-than-it-was
 *    calibration; resolved tension 1, docs/affect-invariants.md). This is
 *    the canonical ordering for any dream pass that walks gap-bearing
 *    episodes; the settled, affect-tagged retrieval rows are today's
 *    gap-bearing corpus, and the concepts work (#108) clusters in this
 *    order.
 *
 *  - RESOLUTION SWEEP ({@link runAffectReappraisal}): an unpleasant
 *    episode counts as RESOLVED once a lesson was extracted from it and
 *    LINKED to it — concretely, its chunk has a graph edge to a chunk in
 *    a lesson tier (lessons/, negative/). Resolution sets `resolved_at`:
 *    the memory keeps its negative valence and is read with its arousal
 *    released (unpleasant-but-calm = a lesson learned; unpleasant-and-
 *    activated = a problem still open). Event nodes carry no settled
 *    outcome to gap against yet, so the sweep works the still-open
 *    problems first: highest captured arousal, then most negative
 *    valence. Idempotent by construction — `markEventNodeResolved` only
 *    ever fills a NULL, so a second pass over resolved episodes changes
 *    nothing.
 *
 * Flag off ⇒ the daemon never calls this module and the dream cycle is
 * byte-identical.
 */

import type Database from 'better-sqlite3'
import { markEventNodeResolved } from '../memory/event-nodes.js'
import { computeDuringAfterGap } from '../affect/gap.js'

/** A gap-bearing episode: how it felt at capture and how it settled. */
export interface GapEpisode {
  readonly id: number
  /** Capture-moment valence in [-1, 1]. */
  readonly duringValence: number
  /** Settled six-point outcome in [0, 1]. */
  readonly settledOutcome: number
}

export interface OrderedEpisode extends GapEpisode {
  readonly gap: number
  readonly surprise: number
}

/**
 * Prioritized replay: gap < 0 ("felt fine, was waste" — the system was
 * confident and wrong) replays before gap ≥ 0, then largest |during−after|
 * gap first within each class; ties break on the older episode (lower id)
 * so replay order is total and deterministic. Episodes whose gap cannot be
 * computed (junk readings) are dropped — there is nothing to re-appraise
 * without both sides.
 */
export function orderEpisodesBySurprise(
  episodes: readonly GapEpisode[],
): readonly OrderedEpisode[] {
  const ordered: OrderedEpisode[] = []
  for (const e of episodes) {
    const g = computeDuringAfterGap(e.duringValence, e.settledOutcome)
    if (g) ordered.push({ ...e, gap: g.gap, surprise: g.surprise })
  }
  const overconfident = (e: OrderedEpisode) => (e.gap < 0 ? 0 : 1)
  ordered.sort(
    (a, b) => overconfident(a) - overconfident(b) || b.surprise - a.surprise || a.id - b.id,
  )
  return ordered
}

export interface ReappraisalStats {
  /** Unpleasant, affect-tagged, unresolved nodes examined. */
  readonly considered: number
  /** Nodes whose lesson link was found and resolved this pass. */
  readonly resolved: number
}

export interface ReappraisalOptions {
  /** Cap on nodes examined per pass (still-open-problems-first). */
  readonly maxNodes?: number
  /** Vault tiers that count as extracted lessons. */
  readonly lessonPathPrefixes?: readonly string[]
}

const DEFAULT_MAX_NODES = 200
const DEFAULT_LESSON_PREFIXES = ['lessons/', 'negative/'] as const

interface CandidateRow {
  readonly event_key: string
  readonly chunk_id: number
}

/**
 * One resolution pass over the vault memory DB. Read-mostly: the only
 * write is `resolved_at` on nodes whose lesson link exists, through the
 * idempotent {@link markEventNodeResolved}. Tolerates a missing table
 * (returns zeros) and never throws into the dream cycle.
 */
export function runAffectReappraisal(
  db: Database.Database,
  nowIso: string,
  options: ReappraisalOptions = {},
): ReappraisalStats {
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES
  const prefixes = options.lessonPathPrefixes ?? DEFAULT_LESSON_PREFIXES
  try {
    const candidates = db
      .prepare(
        `SELECT event_key, chunk_id FROM event_nodes
          WHERE resolved_at IS NULL
            AND affect_valence IS NOT NULL AND affect_valence < 0
          ORDER BY affect_arousal DESC, affect_valence ASC, chunk_id ASC
          LIMIT ?`,
      )
      .all(maxNodes) as CandidateRow[]
    if (candidates.length === 0) return { considered: 0, resolved: 0 }

    // A lesson link is an edge in EITHER direction between the episode's
    // chunk and a chunk stored under a lesson tier.
    const prefixConds = prefixes.map(() => "c.file_path LIKE ? || '%'").join(' OR ')
    const linkStmt = db.prepare(
      `SELECT 1 FROM memory_edges e
         JOIN chunks c ON c.id = CASE WHEN e.src_chunk = @chunkId THEN e.dst_chunk ELSE e.src_chunk END
        WHERE (e.src_chunk = @chunkId OR e.dst_chunk = @chunkId)
          AND e.dst_chunk IS NOT NULL
          AND (${prefixConds})
        LIMIT 1`,
    )

    let resolved = 0
    for (const node of candidates) {
      const linked = linkStmt.get({ chunkId: node.chunk_id }, ...prefixes) as unknown
      if (linked && markEventNodeResolved(db, node.event_key, nowIso)) resolved++
    }
    return { considered: candidates.length, resolved }
  } catch {
    // The dream cycle must survive a partial schema (e.g. no event_nodes
    // or no memory_edges yet) — nothing to re-appraise is a clean zero.
    return { considered: 0, resolved: 0 }
  }
}
