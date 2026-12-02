/**
 * Affect state service (#104) — persists the per-session affect state the
 * pure core (src/affect/core.ts) folds from `hook_received` events.
 *
 * Mechanism: the hooks endpoint already logs every session hook through
 * `eventLog.hookReceived(...)`, which dispatches a `hook_received` broker
 * event. This service subscribes to that stream — zero changes to the
 * endpoint or its payload — and maintains one row per session. Reads come
 * back decay-applied, so a stale row reports a cooled-off state without
 * anything having to sweep it.
 *
 * Posture rules, all load-bearing:
 *   - NEVER on the hook's critical path beyond one guarded upsert: the
 *     handler body is wrapped — a bad payload, a closed DB, anything —
 *     logs at debug and returns. A hook response must not know we exist.
 *   - Dark by default: the service is only CREATED when the operator sets
 *     SCNS_AFFECT=1 (cli wiring). Flag off → no subscriber, no table
 *     writes, no routes — golden-tested as byte-identical behavior.
 *   - Gain zero: this service EXPOSES state (GET /api/affect/:sessionId,
 *     a snapshot field on /api/extension/context). Nothing consumes it to
 *     change behavior; that is #106's job, gated on #105's validation.
 */

import type Database from 'better-sqlite3'
import type { EventDispatcher } from '../event-dispatcher.js'
import { logger } from '../../shared/logger.js'
import {
  AFFECT_FOLD_VERSION,
  classifyHookPayload,
  decayedAffectState,
  foldAffectSignal,
  initialAffectState,
  type AffectState,
} from '../../affect/core.js'

const log = logger.child({ module: 'affect-state' })

export interface AffectSnapshot extends AffectState {
  readonly sessionId: string
  readonly foldVersion: number
}

export interface AffectStore {
  /** Decay-applied state for a session, or null when none recorded. */
  get(sessionId: string): AffectSnapshot | null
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
 *  this ensure covers databases created before the table existed. */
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
}

interface AffectRow {
  readonly session_id: string
  readonly valence: number
  readonly arousal: number
  readonly updated_at_ms: number
  readonly events: number
  readonly failures: number
  readonly denials: number
  readonly errors: number
  readonly fold_version: number
}

function rowToState(row: AffectRow): AffectState {
  return {
    valence: row.valence,
    arousal: row.arousal,
    updatedAtMs: row.updated_at_ms,
    counts: {
      events: row.events,
      failures: row.failures,
      denials: row.denials,
      errors: row.errors,
    },
  }
}

export function createAffectStateService(deps: AffectStateDeps): AffectStateService {
  const now = deps.now ?? (() => Date.now())
  ensureAffectStateTable(deps.db)

  const selectStmt = deps.db.prepare<[string], AffectRow>(
    'SELECT * FROM affect_state WHERE session_id = ?',
  )
  const upsertStmt = deps.db.prepare(
    `INSERT INTO affect_state
       (session_id, valence, arousal, updated_at_ms, events, failures, denials, errors, fold_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       valence = excluded.valence,
       arousal = excluded.arousal,
       updated_at_ms = excluded.updated_at_ms,
       events = excluded.events,
       failures = excluded.failures,
       denials = excluded.denials,
       errors = excluded.errors,
       fold_version = excluded.fold_version`,
  )

  function persist(sessionId: string, state: AffectState): void {
    upsertStmt.run(
      sessionId,
      state.valence,
      state.arousal,
      state.updatedAtMs,
      state.counts.events,
      state.counts.failures,
      state.counts.denials,
      state.counts.errors,
      AFFECT_FOLD_VERSION,
    )
  }

  const unsubscribe = deps.dispatcher.subscribe(
    { event_types: ['hook_received'] },
    (event): void => {
      // The hook path must never feel this handler: any failure is a debug
      // line, never a throw (the dispatcher also guards, but we don't lean
      // on that).
      try {
        const sessionId = event.session_id
        if (!sessionId) return
        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(event.payload) as Record<string, unknown>
        } catch {
          return
        }
        if (payload === null || typeof payload !== 'object') return

        const t = now()
        if (payload['hookEvent'] === 'session-start') {
          // A (re)start is a fresh episode: neutral state, zeroed counts.
          persist(sessionId, initialAffectState(t))
          return
        }

        const kind = classifyHookPayload(payload)
        if (kind === null) return

        const row = selectStmt.get(sessionId)
        const state = row ? rowToState(row) : initialAffectState(t)
        persist(sessionId, foldAffectSignal(state, kind, t))
      } catch (err) {
        log.debug({ err, eventId: event.id }, 'affect fold skipped')
      }
    },
  )

  return {
    get(sessionId: string): AffectSnapshot | null {
      const row = selectStmt.get(sessionId)
      if (!row) return null
      return {
        sessionId,
        foldVersion: row.fold_version,
        ...decayedAffectState(rowToState(row), now()),
      }
    },
    stop(): void {
      unsubscribe()
    },
  }
}
