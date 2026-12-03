/**
 * Affect state service (#104, fold v2 per #112) — persists the two-level
 * affect state the pure fold (src/affect/state-v2.ts) computes from
 * `hook_received` and `affect_input` events.
 *
 * Mechanism: the hooks endpoint already logs every session hook through
 * `eventLog.hookReceived(...)`; signal-computing subsystems emit
 * `affect_input` events (novelty, context pressure, settled outcomes).
 * This service subscribes to both streams — zero changes to the endpoints
 * or their payloads — and maintains one row per session plus one
 * repository-level row (mood + slow per-tool rates). Reads come back
 * decay-applied toward the repository rest point.
 *
 * The tables are a CACHE of the fold, never the source of truth: replaying
 * the event log through the same fold reproduces them exactly (that is how
 * the offline bench validates constants).
 *
 * Posture rules, all load-bearing and unchanged from v1:
 *   - NEVER on the hook's critical path beyond one guarded upsert: the
 *     handler body is wrapped — a bad payload, a closed DB, anything —
 *     logs at debug and returns. A hook response must not know we exist.
 *   - Dark by default: the service is only CREATED when the operator sets
 *     SCNS_AFFECT=1 (cli wiring). Flag off → no subscriber, no table
 *     writes, no routes — golden-tested as byte-identical behavior.
 *   - Gain zero: this service EXPOSES state (GET /api/affect/:sessionId,
 *     a snapshot field on /api/extension/context). Nothing consumes it to
 *     change behavior; that is #106's job, and raising the gain above zero
 *     is a human decision gated on lab evidence.
 *
 * fold_version discipline: rows written here stamp fold_version=2. A row
 * stamped 1 (written by the v1 fold before this revision) is treated as
 * ABSENT on read and on fold — v2 never mixes v1 numbers into its math; a
 * session live across the upgrade simply restarts its fold from the
 * repository rest point. Dead sessions' v1 rows stay in the table,
 * distinguishable by their stamp, until normal retention handles them.
 */

import type Database from 'better-sqlite3'
import type { EventDispatcher } from '../event-dispatcher.js'
import { logger } from '../../shared/logger.js'
import {
  AFFECT_FOLD_VERSION_V2,
  RATE_SEED,
  decayedSessionAffect,
  foldAffectInputV2,
  foldHookEventV2,
  initialRepoAffect,
  initialSessionAffect,
  type AffectV2,
  type RepoAffectV2,
  type SessionAffectV2,
} from '../../affect/state-v2.js'
import { blendShares, type AffectShares } from '../../affect/blend.js'

const log = logger.child({ module: 'affect-state' })

export interface AffectSnapshot {
  readonly sessionId: string
  readonly foldVersion: number
  readonly valence: number
  readonly arousal: number
  readonly updatedAtMs: number
  readonly counts: SessionAffectV2['counts']
  /** Five-corner projection of the decayed state (#112). */
  readonly shares: AffectShares
  /** The repository mood — the rest point this session decays toward. */
  readonly mood: { readonly valence: number; readonly arousal: number }
}

export interface AffectStore {
  /** Decay-applied state for a session, or null when none recorded. */
  get(sessionId: string): AffectSnapshot | null
  /**
   * #113 — the expected success rate for a tool as the fold currently
   * believes it: the session's fast rate, else the repository's slow
   * rate, else the seed. This is the surprise gate's input; it never
   * returns NaN.
   */
  toolExpectation(sessionId: string, tool: string): number
}

export interface AffectStateService extends AffectStore {
  stop(): void
}

export interface AffectStateDeps {
  readonly db: Database.Database
  readonly dispatcher: EventDispatcher
  readonly now?: () => number
}

/** Mirrored in src/broker/storage/schema.sql for greenfield databases;
 *  this ensure covers databases created before the tables/columns existed
 *  (all additive, idempotent on reopen). */
export function ensureAffectStateTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS affect_state (
      session_id TEXT PRIMARY KEY,
      valence REAL NOT NULL,
      arousal REAL NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      events INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      denials INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      fold_version INTEGER NOT NULL
    )
  `)
  const cols = new Set(
    (db.prepare('PRAGMA table_info(affect_state)').all() as { name: string }[]).map((c) => c.name),
  )
  if (!cols.has('corrections'))
    db.exec('ALTER TABLE affect_state ADD COLUMN corrections INTEGER NOT NULL DEFAULT 0')
  if (!cols.has('tool_rates')) db.exec('ALTER TABLE affect_state ADD COLUMN tool_rates TEXT')
  if (!cols.has('pending_tools')) db.exec('ALTER TABLE affect_state ADD COLUMN pending_tools TEXT')
  if (!cols.has('saw_execution_complete'))
    db.exec('ALTER TABLE affect_state ADD COLUMN saw_execution_complete INTEGER NOT NULL DEFAULT 0')
  db.exec(`
    CREATE TABLE IF NOT EXISTS affect_repo_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mood_valence REAL NOT NULL,
      mood_arousal REAL NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      sessions_folded INTEGER NOT NULL DEFAULT 0,
      tool_rates TEXT,
      fold_version INTEGER NOT NULL
    )
  `)
}

interface SessionRow {
  readonly session_id: string
  readonly valence: number
  readonly arousal: number
  readonly updated_at_ms: number
  readonly events: number
  readonly failures: number
  readonly denials: number
  readonly errors: number
  readonly corrections: number
  readonly tool_rates: string | null
  readonly pending_tools: string | null
  readonly saw_execution_complete: number
  readonly fold_version: number
}

interface RepoRow {
  readonly mood_valence: number
  readonly mood_arousal: number
  readonly updated_at_ms: number
  readonly sessions_folded: number
  readonly tool_rates: string | null
  readonly fold_version: number
}

function reviveMap(json: string | null): Map<string, number> {
  if (!json) return new Map()
  try {
    const parsed = JSON.parse(json) as unknown
    if (!Array.isArray(parsed)) return new Map()
    const map = new Map<string, number>()
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number') {
        map.set(entry[0], entry[1])
      }
    }
    return map
  } catch {
    return new Map()
  }
}

function reviveStringMap(json: string | null): Map<string, string> {
  if (!json) return new Map()
  try {
    const parsed = JSON.parse(json) as unknown
    if (!Array.isArray(parsed)) return new Map()
    const map = new Map<string, string>()
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
        map.set(entry[0], entry[1])
      }
    }
    return map
  } catch {
    return new Map()
  }
}

function rowToSession(row: SessionRow): SessionAffectV2 {
  return {
    valence: row.valence,
    arousal: row.arousal,
    updatedAtMs: row.updated_at_ms,
    counts: {
      events: row.events,
      failures: row.failures,
      denials: row.denials,
      errors: row.errors,
      corrections: row.corrections,
    },
    toolRates: reviveMap(row.tool_rates),
    pendingTools: reviveStringMap(row.pending_tools),
    sawExecutionComplete: row.saw_execution_complete === 1,
  }
}

function rowToRepo(row: RepoRow): RepoAffectV2 {
  return {
    moodValence: row.mood_valence,
    moodArousal: row.mood_arousal,
    updatedAtMs: row.updated_at_ms,
    sessionsFolded: row.sessions_folded,
    toolRates: reviveMap(row.tool_rates),
  }
}

export function createAffectStateService(deps: AffectStateDeps): AffectStateService {
  const now = deps.now ?? (() => Date.now())
  ensureAffectStateTable(deps.db)

  const selectSession = deps.db.prepare<[string], SessionRow>(
    'SELECT * FROM affect_state WHERE session_id = ?',
  )
  const upsertSession = deps.db.prepare(
    `INSERT INTO affect_state
       (session_id, valence, arousal, updated_at_ms, events, failures, denials, errors,
        corrections, tool_rates, pending_tools, saw_execution_complete, fold_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       valence = excluded.valence,
       arousal = excluded.arousal,
       updated_at_ms = excluded.updated_at_ms,
       events = excluded.events,
       failures = excluded.failures,
       denials = excluded.denials,
       errors = excluded.errors,
       corrections = excluded.corrections,
       tool_rates = excluded.tool_rates,
       pending_tools = excluded.pending_tools,
       saw_execution_complete = excluded.saw_execution_complete,
       fold_version = excluded.fold_version`,
  )
  const selectRepo = deps.db.prepare<[], RepoRow>('SELECT * FROM affect_repo_state WHERE id = 1')
  const upsertRepo = deps.db.prepare(
    `INSERT INTO affect_repo_state
       (id, mood_valence, mood_arousal, updated_at_ms, sessions_folded, tool_rates, fold_version)
     VALUES (1, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       mood_valence = excluded.mood_valence,
       mood_arousal = excluded.mood_arousal,
       updated_at_ms = excluded.updated_at_ms,
       sessions_folded = excluded.sessions_folded,
       tool_rates = excluded.tool_rates,
       fold_version = excluded.fold_version`,
  )

  function loadRepo(t: number): RepoAffectV2 {
    const row = selectRepo.get()
    if (!row || row.fold_version !== AFFECT_FOLD_VERSION_V2) return initialRepoAffect(t)
    return rowToRepo(row)
  }

  function loadSession(sessionId: string, repo: RepoAffectV2, t: number): SessionAffectV2 {
    const row = selectSession.get(sessionId)
    // A v1-stamped row is ABSENT to the v2 fold (see module header).
    if (!row || row.fold_version !== AFFECT_FOLD_VERSION_V2) return initialSessionAffect(repo, t)
    return rowToSession(row)
  }

  function persist(sessionId: string | null, state: AffectV2, repoChanged: boolean): void {
    if (sessionId !== null) {
      const s = state.session
      upsertSession.run(
        sessionId,
        s.valence,
        s.arousal,
        s.updatedAtMs,
        s.counts.events,
        s.counts.failures,
        s.counts.denials,
        s.counts.errors,
        s.counts.corrections,
        JSON.stringify([...s.toolRates]),
        JSON.stringify([...s.pendingTools]),
        s.sawExecutionComplete ? 1 : 0,
        AFFECT_FOLD_VERSION_V2,
      )
    }
    if (!repoChanged) return
    const r = state.repo
    upsertRepo.run(
      r.moodValence,
      r.moodArousal,
      r.updatedAtMs,
      r.sessionsFolded,
      JSON.stringify([...r.toolRates]),
      AFFECT_FOLD_VERSION_V2,
    )
  }

  const unsubscribe = deps.dispatcher.subscribe(
    { event_types: ['hook_received', 'affect_input'] },
    (event): void => {
      // The hook path must never feel this handler: any failure is a debug
      // line, never a throw (the dispatcher also guards, but we don't lean
      // on that).
      try {
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(event.payload) as Record<string, unknown>
        } catch {
          return
        }
        if (payload === null || typeof payload !== 'object') return

        const t = now()
        const sessionId = event.session_id
        const repo = loadRepo(t)
        // A session-less `affect_input` (e.g. a settlement landing after
        // its session closed) folds through a throwaway session: only the
        // repository half of the result is persisted.
        const session =
          sessionId !== null ? loadSession(sessionId, repo, t) : initialSessionAffect(repo, t)
        const state: AffectV2 = { session, repo }

        const next =
          event.event_type === 'affect_input'
            ? foldAffectInputV2(state, payload, t)
            : foldHookEventV2(state, payload, t)
        // The fold returns the SAME references when an event carried no
        // information; persisting only on change keeps uninformative
        // events from minting rows (and matches v1's observable behavior).
        persist(
          next.session !== state.session && sessionId !== null ? sessionId : null,
          next,
          next.repo !== state.repo,
        )
      } catch (err) {
        log.debug({ err, eventId: event.id }, 'affect fold skipped')
      }
    },
  )

  return {
    get(sessionId: string): AffectSnapshot | null {
      const row = selectSession.get(sessionId)
      if (!row || row.fold_version !== AFFECT_FOLD_VERSION_V2) return null
      const t = now()
      const repo = loadRepo(t)
      const decayed = decayedSessionAffect(rowToSession(row), repo, t)
      return {
        sessionId,
        foldVersion: row.fold_version,
        valence: decayed.valence,
        arousal: decayed.arousal,
        updatedAtMs: decayed.updatedAtMs,
        counts: decayed.counts,
        shares: blendShares(decayed.valence, decayed.arousal, repo.moodValence),
        mood: { valence: repo.moodValence, arousal: repo.moodArousal },
      }
    },
    toolExpectation(sessionId: string, tool: string): number {
      try {
        const row = selectSession.get(sessionId)
        if (row && row.fold_version === AFFECT_FOLD_VERSION_V2) {
          const fast = reviveMap(row.tool_rates).get(tool)
          if (fast !== undefined && Number.isFinite(fast)) return fast
        }
        const repoRow = selectRepo.get()
        if (repoRow && repoRow.fold_version === AFFECT_FOLD_VERSION_V2) {
          const slow = reviveMap(repoRow.tool_rates).get(tool)
          if (slow !== undefined && Number.isFinite(slow)) return slow
        }
        return RATE_SEED
      } catch {
        return RATE_SEED
      }
    },
    stop(): void {
      unsubscribe()
    },
  }
}
