/**
 * Affect state service (#104) — the broker-side subscriber: real in-memory
 * DB, real dispatcher. Hook events flow in exactly as the hooks route
 * dispatches them (payload = metadata spread + hookEvent/tool/model);
 * state rows come back decay-applied; nothing here can throw into the
 * dispatch path.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import DatabaseCtor from 'better-sqlite3'
import type Database from 'better-sqlite3'
import {
  createEventDispatcher,
  type EventDispatcher,
  type TypedEvent,
} from '../../../src/broker/event-dispatcher.js'
import {
  createAffectStateService,
  ensureAffectStateTable,
  type AffectStateService,
} from '../../../src/broker/services/affect-state.js'
import { AFFECT_HALF_LIFE_MS } from '../../../src/affect/core.js'

const T0 = 1_700_000_000_000

describe('affect-state service (#104)', () => {
  let db: Database.Database
  let dispatcher: EventDispatcher
  let service: AffectStateService
  let nowMs: number

  function hookEvent(sessionId: string | null, payload: unknown, id = 1): TypedEvent {
    return {
      id,
      event_type: 'hook_received',
      session_id: sessionId,
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      created_at: new Date(nowMs).toISOString(),
    }
  }

  beforeEach(() => {
    db = new DatabaseCtor(':memory:')
    dispatcher = createEventDispatcher()
    nowMs = T0
    service = createAffectStateService({ db, dispatcher, now: () => nowMs })
  })

  afterEach(() => {
    service.stop()
    db.close()
  })

  it('folds post-tool-use outcomes into per-session state', () => {
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'post-tool-use', resultType: 'failure' }))
    nowMs += 10
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'pre-tool-use', permissionDecision: 'deny' }, 2),
    )

    const snap = service.get('s1')
    expect(snap).not.toBeNull()
    expect(snap!.valence).toBeLessThan(0)
    expect(snap!.arousal).toBeGreaterThan(0)
    expect(snap!.counts).toMatchObject({ events: 2, failures: 1, denials: 1 })
    expect(snap!.foldVersion).toBe(1)
  })

  it('keeps sessions isolated', () => {
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'post-tool-use', resultType: 'failure' }))
    dispatcher.dispatch(hookEvent('s2', { hookEvent: 'post-tool-use', resultType: 'success' }, 2))
    expect(service.get('s1')!.valence).toBeLessThan(0)
    expect(service.get('s2')!.valence).toBeGreaterThan(0)
    expect(service.get('s3')).toBeNull()
  })

  it('session-start resets to a fresh neutral episode', () => {
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'post-tool-use', resultType: 'failure' }))
    expect(service.get('s1')!.counts.failures).toBe(1)

    nowMs += 1000
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'session-start' }, 2))
    const snap = service.get('s1')!
    expect(snap.valence).toBe(0)
    expect(snap.arousal).toBe(0)
    expect(snap.counts).toEqual({ events: 0, failures: 0, denials: 0, errors: 0 })
  })

  it('reads come back decay-applied without a write', () => {
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'post-tool-use', resultType: 'failure' }))
    const fresh = service.get('s1')!
    nowMs += AFFECT_HALF_LIFE_MS
    const cooled = service.get('s1')!
    expect(cooled.valence).toBeCloseTo(fresh.valence / 2, 10)
    expect(cooled.counts).toEqual(fresh.counts)
  })

  it('ignores events with no session, uninformative events, and junk payloads', () => {
    dispatcher.dispatch(hookEvent(null, { hookEvent: 'post-tool-use', resultType: 'failure' }))
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'session-end' }, 2))
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'pre-tool-use' }, 3))
    dispatcher.dispatch(hookEvent('s1', 'not json at all', 4))
    dispatcher.dispatch(hookEvent('s1', '"a bare string"', 5))
    expect(service.get('s1')).toBeNull()
  })

  it('a broken payload never throws into the dispatch path', () => {
    expect(() => dispatcher.dispatch(hookEvent('s1', '{truncated', 1))).not.toThrow()
    // and the service still works afterwards
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'user-prompt' }, 2))
    expect(service.get('s1')!.counts.events).toBe(1)
  })

  it('stop() unsubscribes — later events change nothing', () => {
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'post-tool-use', resultType: 'failure' }))
    const before = service.get('s1')!
    service.stop()
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'post-tool-use', resultType: 'failure' }, 2))
    expect(service.get('s1')!.counts).toEqual(before.counts)
  })

  it('ensureAffectStateTable is idempotent and covers pre-existing DBs', () => {
    ensureAffectStateTable(db)
    ensureAffectStateTable(db)
    const row = db
      .prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='affect_state'")
      .get() as { n: number }
    expect(row.n).toBe(1)
  })
})
