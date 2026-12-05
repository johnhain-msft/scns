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
import {
  AFFECT_FOLD_VERSION_V3,
  decayedSessionAffectV3,
  foldAffectInputV3,
  foldHookEventV3,
  initialRepoAffectV3,
  initialSessionAffectV3,
} from '../../affect/state-v3.js'
import { activeFoldVersion } from '../../affect/fold-version.js'
import { blendShares, blendSharesV3, type AffectShares } from '../../affect/blend.js'

/**
 * The fold implementation the service runs — selected ONCE at creation from
 * SCNS_AFFECT_FOLD_VERSION (fold-version.ts). The v3 state shapes are
 * structurally identical to v2 (the retune changes readings and steps, not
 * the state), so one service body serves both; rows are stamped with the
 * active version and rows from any other version read as absent.
 */
interface FoldImpl {
  readonly version: number
  readonly foldHookEvent: typeof foldHookEventV2
  readonly foldAffectInput: typeof foldAffectInputV2
  readonly initialRepoAffect: typeof initialRepoAffect
  readonly initialSessionAffect: typeof initialSessionAffect
  readonly decayedSessionAffect: typeof decayedSessionAffect
  readonly blendShares: typeof blendShares
}

function selectFoldImpl(): FoldImpl {
  if (activeFoldVersion() === 3) {
    return {
      version: AFFECT_FOLD_VERSION_V3,
      foldHookEvent: foldHookEventV3,
      foldAffectInput: foldAffectInputV3,
      initialRepoAffect: initialRepoAffectV3,
      initialSessionAffect: initialSessionAffectV3,
      decayedSessionAffect: decayedSessionAffectV3,
      blendShares: blendSharesV3,
    }
  }
  return {
    version: AFFECT_FOLD_VERSION_V2,
    foldHookEvent: foldHookEventV2,
    foldAffectInput: foldAffectInputV2,
    initialRepoAffect,
    initialSessionAffect,
    decayedSessionAffect,
    blendShares,
  }
}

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
  /**
   * Fold one session's closing state into the repository mood exactly once
   * (#P1 — interactive session-ends are not reliably delivered, so the
   * reaper shares this path with the session-end handler).
   *
   * Semantics: the mood takes the session's state decayed to `atMs`; the
   * session row is reset to the repository rest point and stamped
   * `folded_at_ms`, so a later duplicate delivery is a no-op and a session
   * that RESUMES afterwards accumulates fresh from rest. Sessions with no
   * v2 row are ignored (never minted — their closing state would be the
   * rest point, a near-no-op fold).
   */
  foldSessionEnd(sessionId: string, atMs: number): 'folded' | 'already-folded' | 'no-row'
  /**
   * Sweep for sessions whose fold never arrived: a v2 row, not yet folded,
   * idle past `idleMs` by its own `updated_at_ms`, AND without a recent
   * sessions.last_heartbeat (live sessions heartbeat every ~15s even when
   * quiet, so a fresh heartbeat vetoes the reap). Each hit is folded AT ITS
   * OWN last-activity time — folding at sweep time would hand the mood a
   * fully-decayed, information-free state.
   */
  reapIdleSessions(opts?: { idleMs?: number; heartbeatGraceMs?: number; limit?: number }): {
    examined: number
    folded: number
  }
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
  if (!cols.has('folded_at_ms')) {
    db.exec('ALTER TABLE affect_state ADD COLUMN folded_at_ms INTEGER')
    // One-time backfill at column birth: rows that predate the marker have
    // an UNKNOWN fold state, and most of them (every worker session whose
    // session-end delivered) were already folded by the handler. Marking
    // them folded forfeits the fold of the few interactive sessions that
    // never delivered; leaving them NULL would let the first reaper sweep
    // RE-fold every already-folded session into the mood. Never double-
    // fold wins.
    db.exec('UPDATE affect_state SET folded_at_ms = updated_at_ms WHERE folded_at_ms IS NULL')
  }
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
  readonly folded_at_ms: number | null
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
  const fold = selectFoldImpl()
  ensureAffectStateTable(deps.db)

  const selectSession = deps.db.prepare<[string], SessionRow>(
    'SELECT * FROM affect_state WHERE session_id = ?',
  )
  const upsertSession = deps.db.prepare(
    `INSERT INTO affect_state
       (session_id, valence, arousal, updated_at_ms, events, failures, denials, errors,
        corrections, tool_rates, pending_tools, saw_execution_complete, fold_version,
        folded_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
       fold_version = excluded.fold_version,
       folded_at_ms = excluded.folded_at_ms`,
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
    if (!row || row.fold_version !== fold.version) return fold.initialRepoAffect(t)
    return rowToRepo(row)
  }

  function loadSession(sessionId: string, repo: RepoAffectV2, t: number): SessionAffectV2 {
    const row = selectSession.get(sessionId)
    // A v1-stamped row is ABSENT to the v2 fold (see module header).
    if (!row || row.fold_version !== fold.version) return fold.initialSessionAffect(repo, t)
    return rowToSession(row)
  }

  function persist(
    sessionId: string | null,
    state: AffectV2,
    repoChanged: boolean,
    foldedAtMs: number | null = null,
  ): void {
    if (sessionId !== null) {
      const s = state.session
      // A normal (informative) persist always CLEARS the fold marker: new
      // state means there is something to fold again later. Only the
      // session-end/reap path passes a timestamp here.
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
        fold.version,
        foldedAtMs,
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
      fold.version,
    )
  }

  /**
   * The ONE session-closure fold both delivery paths share (#P1). Loads the
   * session row, folds its decayed state into the mood at `atMs`, resets the
   * row to the repository rest point, and stamps `folded_at_ms`. Guarded by
   * the marker so handler-then-reaper (or a duplicate session-end delivery —
   * the extension has two client-side paths) folds exactly once.
   */
  function foldSessionEndOnce(
    sessionId: string,
    atMs: number,
  ): 'folded' | 'already-folded' | 'no-row' {
    const row = selectSession.get(sessionId)
    // No row (or a v1 row) — nothing accumulated, so the closing state IS
    // the rest point and the fold would be a near-no-op. Never mint.
    if (!row || row.fold_version !== fold.version) return 'no-row'
    if (row.folded_at_ms !== null) return 'already-folded'

    const repo = loadRepo(atMs)
    const state: AffectV2 = { session: rowToSession(row), repo }
    const next = fold.foldHookEvent(state, { hookEvent: 'session-end' }, atMs)
    // Reset the session to rest so a resumed session accumulates fresh —
    // re-folding the old accumulation would double-count it into the mood.
    const reset: AffectV2 = {
      session: fold.initialSessionAffect(next.repo, atMs),
      repo: next.repo,
    }
    persist(sessionId, reset, next.repo !== state.repo, atMs)
    return 'folded'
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

        // Session-end for a KNOWN session routes through the shared
        // fold-once path (#P1): marker-guarded against the duplicate
        // client delivery paths, and shared with the idle reaper. A
        // session-less session-end keeps the legacy throwaway-session
        // fold below (its closing state is the rest point — near-no-op).
        if (
          event.event_type !== 'affect_input' &&
          sessionId !== null &&
          payload['hookEvent'] === 'session-end'
        ) {
          foldSessionEndOnce(sessionId, t)
          return
        }

        const repo = loadRepo(t)
        // A session-less `affect_input` (e.g. a settlement landing after
        // its session closed) folds through a throwaway session: only the
        // repository half of the result is persisted.
        const session =
          sessionId !== null ? loadSession(sessionId, repo, t) : fold.initialSessionAffect(repo, t)
        const state: AffectV2 = { session, repo }

        const next =
          event.event_type === 'affect_input'
            ? fold.foldAffectInput(state, payload, t)
            : fold.foldHookEvent(state, payload, t)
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

  // Prepared lazily: the sessions table belongs to the broker schema and a
  // bare test database may not have it — then the heartbeat veto simply
  // has nothing to veto with.
  let reapStmt: Database.Statement<
    [number, string, number],
    { session_id: string; updated_at_ms: number }
  > | null = null
  function reapCandidates(
    idleCutoffMs: number,
    heartbeatCutoff: string,
    limit: number,
  ): Array<{ session_id: string; updated_at_ms: number }> {
    if (reapStmt === null) {
      const hasSessions = deps.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get()
      reapStmt = hasSessions
        ? deps.db.prepare(
            `SELECT a.session_id, a.updated_at_ms
               FROM affect_state a
               LEFT JOIN sessions s ON s.id = a.session_id
              WHERE a.fold_version = ${fold.version}
                AND a.folded_at_ms IS NULL
                AND a.updated_at_ms < ?
                AND (s.last_heartbeat IS NULL OR s.last_heartbeat < ?)
              ORDER BY a.updated_at_ms ASC
              LIMIT ?`,
          )
        : deps.db.prepare(
            `SELECT a.session_id, a.updated_at_ms
               FROM affect_state a
              WHERE a.fold_version = ${fold.version}
                AND a.folded_at_ms IS NULL
                AND a.updated_at_ms < ?
                AND ? != ''
              ORDER BY a.updated_at_ms ASC
              LIMIT ?`,
          )
    }
    return reapStmt.all(idleCutoffMs, heartbeatCutoff, limit)
  }

  /** Default idle threshold: 3× the session half-life — long enough that a
   *  genuinely open-but-quiet session (whose heartbeat vetoes anyway) is
   *  never a candidate on timing alone. */
  const REAP_IDLE_MS = 30 * 60 * 1000
  /** ~8 missed 15s heartbeats — one network blip never reaps (the probe-
   *  hysteresis instinct from #48/#51). */
  const REAP_HEARTBEAT_GRACE_MS = 120 * 1000
  const REAP_LIMIT = 50

  return {
    foldSessionEnd(sessionId: string, atMs: number): 'folded' | 'already-folded' | 'no-row' {
      return foldSessionEndOnce(sessionId, Number.isFinite(atMs) ? atMs : now())
    },
    reapIdleSessions(opts?: { idleMs?: number; heartbeatGraceMs?: number; limit?: number }): {
      examined: number
      folded: number
    } {
      const t = now()
      const idleMs = opts?.idleMs ?? REAP_IDLE_MS
      const graceMs = opts?.heartbeatGraceMs ?? REAP_HEARTBEAT_GRACE_MS
      const limit = opts?.limit ?? REAP_LIMIT
      // sessions.last_heartbeat is a sqlite datetime('now') string (UTC,
      // second granularity) — compare against the same shape.
      const heartbeatCutoff = new Date(t - graceMs).toISOString().slice(0, 19).replace('T', ' ')
      const candidates = reapCandidates(t - idleMs, heartbeatCutoff, limit)
      let folded = 0
      for (const c of candidates) {
        try {
          // Fold at the session's OWN last-activity time: folding at sweep
          // time hands the mood a fully-decayed, information-free state.
          if (foldSessionEndOnce(c.session_id, c.updated_at_ms) === 'folded') folded++
        } catch (err) {
          log.debug({ err, sessionId: c.session_id }, 'affect reap skipped one session')
        }
      }
      return { examined: candidates.length, folded }
    },
    get(sessionId: string): AffectSnapshot | null {
      const row = selectSession.get(sessionId)
      if (!row || row.fold_version !== fold.version) return null
      const t = now()
      const repo = loadRepo(t)
      const decayed = fold.decayedSessionAffect(rowToSession(row), repo, t)
      return {
        sessionId,
        foldVersion: row.fold_version,
        valence: decayed.valence,
        arousal: decayed.arousal,
        updatedAtMs: decayed.updatedAtMs,
        counts: decayed.counts,
        shares: fold.blendShares(decayed.valence, decayed.arousal, repo.moodValence),
        mood: { valence: repo.moodValence, arousal: repo.moodArousal },
      }
    },
    toolExpectation(sessionId: string, tool: string): number {
      try {
        const row = selectSession.get(sessionId)
        if (row && row.fold_version === fold.version) {
          const fast = reviveMap(row.tool_rates).get(tool)
          if (fast !== undefined && Number.isFinite(fast)) return fast
        }
        const repoRow = selectRepo.get()
        if (repoRow && repoRow.fold_version === fold.version) {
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
