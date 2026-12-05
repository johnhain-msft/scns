/**
 * Affect state service (#104, fold v2 per #112) — the broker-side
 * subscriber: real in-memory DB, real dispatcher. Hook and affect_input
 * events flow in exactly as the routes dispatch them; state rows come back
 * decay-applied toward the repository rest point; nothing here can throw
 * into the dispatch path; v1-stamped rows are invisible to the v2 fold.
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
import { AFFECT_FOLD_VERSION_V2, AFFECT_V2_HALF_LIFE_MS } from '../../../src/affect/state-v2.js'

const T0 = 1_700_000_000_000

describe('affect-state service (#104 service, #112 fold)', () => {
  let db: Database.Database
  let dispatcher: EventDispatcher
  let service: AffectStateService
  let nowMs: number

  function typedEvent(
    eventType: 'hook_received' | 'affect_input',
    sessionId: string | null,
    payload: unknown,
    id = 1,
  ): TypedEvent {
    return {
      id,
      event_type: eventType,
      session_id: sessionId,
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      created_at: new Date(nowMs).toISOString(),
    }
  }

  const hookEvent = (sessionId: string | null, payload: unknown, id = 1): TypedEvent =>
    typedEvent('hook_received', sessionId, payload, id)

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

  it('folds tool outcomes into per-session state, stamped fold_version 2', () => {
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'shell', resultType: 'failure' }),
    )
    nowMs += 10
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'pre-tool-use', permissionDecision: 'deny' }, 2),
    )
    const snap = service.get('s1')
    expect(snap).not.toBeNull()
    expect(snap!.valence).toBeLessThan(0)
    expect(snap!.arousal).toBeGreaterThan(0)
    expect(snap!.counts).toMatchObject({ events: 2, failures: 1, denials: 1, corrections: 0 })
    expect(snap!.foldVersion).toBe(AFFECT_FOLD_VERSION_V2)
    // #112 exposure: the five-corner projection and the mood ride along
    expect(snap!.shares.alarm).toBeGreaterThan(0)
    const total =
      snap!.shares.rest +
      snap!.shares.flow +
      snap!.shares.settled +
      snap!.shares.alarm +
      snap!.shares.stuck
    expect(total).toBeCloseTo(1, 9)
    expect(snap!.mood).toEqual({ valence: 0, arousal: 0 })
  })

  it('keeps sessions isolated', () => {
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' }),
    )
    dispatcher.dispatch(
      hookEvent('s2', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'success' }, 2),
    )
    expect(service.get('s1')!.valence).toBeLessThan(0)
    expect(service.get('s2')!.valence).toBeGreaterThan(0)
    expect(service.get('s3')).toBeNull()
  })

  it('session-start resets to the repository rest point', () => {
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' }),
    )
    expect(service.get('s1')!.counts.failures).toBe(1)

    nowMs += 1000
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'session-start' }, 2))
    const snap = service.get('s1')!
    expect(snap.valence).toBe(0)
    expect(snap.arousal).toBe(0)
    expect(snap.counts).toEqual({ events: 0, failures: 0, denials: 0, errors: 0, corrections: 0 })
  })

  it('session-end folds the mood; the next session rests on it', () => {
    for (let i = 0; i < 5; i++) {
      dispatcher.dispatch(
        hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' }, i + 1),
      )
      nowMs += 1000
    }
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'session-end', reason: 'complete' }, 6))
    nowMs += 1000
    dispatcher.dispatch(hookEvent('s2', { hookEvent: 'session-start', source: 'fresh' }, 7))
    const snap = service.get('s2')!
    expect(snap.valence).toBeLessThan(0)
    expect(snap.mood.valence).toBeLessThan(0)
    expect(snap.valence).toBeCloseTo(snap.mood.valence, 10)
  })

  it('reads come back decay-applied without a write', () => {
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' }),
    )
    const fresh = service.get('s1')!
    nowMs += AFFECT_V2_HALF_LIFE_MS
    const cooled = service.get('s1')!
    // mood is 0 here, so the rest point is 0 and one half-life halves it
    expect(cooled.valence).toBeCloseTo(fresh.valence / 2, 10)
    expect(cooled.counts).toEqual(fresh.counts)
  })

  it('consumes affect_input events (novelty; session-less settlements hit the mood)', () => {
    dispatcher.dispatch(typedEvent('affect_input', 's1', { kind: 'novelty', maxSim: 0.1 }))
    const snap = service.get('s1')!
    expect(snap.arousal).toBeGreaterThan(0)
    expect(snap.valence).toBe(0)

    // a settlement that outlived its session: no session row, mood moves
    dispatcher.dispatch(
      typedEvent('affect_input', null, { kind: 'settled-outcome', value: 0.2 }, 2),
    )
    expect(service.get('ghost')).toBeNull()
    expect(service.get('s1')!.mood.valence).toBeLessThan(0)
  })

  it('treats v1-stamped rows as absent and re-folds from the rest point', () => {
    db.prepare(
      `INSERT INTO affect_state
         (session_id, valence, arousal, updated_at_ms, events, failures, denials, errors, fold_version)
       VALUES ('s1', -0.9, 0.9, ?, 50, 20, 5, 5, 1)`,
    ).run(T0)
    expect(service.get('s1')).toBeNull()

    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'success' }),
    )
    const snap = service.get('s1')!
    expect(snap.foldVersion).toBe(AFFECT_FOLD_VERSION_V2)
    // the v1 numbers did NOT leak into the v2 fold
    expect(snap.valence).toBeGreaterThan(0)
    expect(snap.counts.events).toBe(1)
  })

  it('state survives a service restart on the same database', () => {
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'flaky', resultType: 'failure' }),
    )
    const before = service.get('s1')!
    service.stop()

    service = createAffectStateService({ db, dispatcher, now: () => nowMs })
    const after = service.get('s1')!
    expect(after.valence).toBe(before.valence)
    expect(after.counts).toEqual(before.counts)
    // the revived fast rate still habituates: a second identical failure
    // moves the state LESS than the first did from neutral
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'flaky', resultType: 'failure' }, 2),
    )
    const second = service.get('s1')!
    expect(Math.abs(second.valence - after.valence)).toBeLessThan(Math.abs(before.valence))
  })

  it('ignores events with no session, uninformative events, and junk payloads', () => {
    dispatcher.dispatch(hookEvent(null, { hookEvent: 'post-tool-use', resultType: 'failure' }))
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'pre-tool-use', tool: 'x' }, 2))
    dispatcher.dispatch(hookEvent('s1', 'not json at all', 3))
    dispatcher.dispatch(hookEvent('s1', '"a bare string"', 4))
    dispatcher.dispatch(typedEvent('affect_input', 's1', { kind: 'unknown' }, 5))
    expect(service.get('s1')).toBeNull()
  })

  it('toolExpectation: session fast rate, else repo slow rate, else the seed (#113)', () => {
    // unseen everywhere → seed
    expect(service.toolExpectation('s1', 'never-seen')).toBe(0.9)
    // one failure drives the SESSION fast rate below the repo rate
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'flaky', resultType: 'failure' }),
    )
    const fast = service.toolExpectation('s1', 'flaky')
    expect(fast).toBeLessThan(0.9)
    // another session falls back to the REPO slow rate (moved less)
    const repo = service.toolExpectation('other-session', 'flaky')
    expect(repo).toBeLessThan(0.9)
    expect(repo).toBeGreaterThan(fast)
  })

  it('a broken payload never throws into the dispatch path', () => {
    expect(() => dispatcher.dispatch(hookEvent('s1', '{truncated', 1))).not.toThrow()
    dispatcher.dispatch(hookEvent('s1', { hookEvent: 'user-prompt', prompt: 'keep going' }, 2))
    expect(service.get('s1')!.counts.events).toBe(1)
  })

  it('stop() unsubscribes — later events change nothing', () => {
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' }),
    )
    const before = service.get('s1')!
    service.stop()
    dispatcher.dispatch(
      hookEvent('s1', { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' }, 2),
    )
    expect(service.get('s1')!.counts).toEqual(before.counts)
    // re-create so afterEach's stop() has a live service to stop
    service = createAffectStateService({ db, dispatcher, now: () => nowMs })
  })

  it('ensureAffectStateTable is idempotent and upgrades pre-#112 shapes additively', () => {
    const bare = new DatabaseCtor(':memory:')
    // the v1 shape, as a pre-upgrade database would have it
    bare.exec(`
      CREATE TABLE affect_state (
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
    bare
      .prepare(
        `INSERT INTO affect_state
           (session_id, valence, arousal, updated_at_ms, fold_version)
         VALUES ('old', -0.5, 0.5, ?, 1)`,
      )
      .run(T0)
    ensureAffectStateTable(bare)
    ensureAffectStateTable(bare)
    const cols = (bare.prepare('PRAGMA table_info(affect_state)').all() as { name: string }[]).map(
      (c) => c.name,
    )
    expect(cols).toContain('corrections')
    expect(cols).toContain('tool_rates')
    expect(cols).toContain('saw_execution_complete')
    expect(cols).toContain('folded_at_ms')
    // the v1 row survived the upgrade untouched
    const row = bare
      .prepare("SELECT valence, fold_version FROM affect_state WHERE session_id = 'old'")
      .get() as { valence: number; fold_version: number }
    expect(row).toEqual({ valence: -0.5, fold_version: 1 })
    const tables = bare
      .prepare(
        "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='affect_repo_state'",
      )
      .get() as { n: number }
    expect(tables.n).toBe(1)
    bare.close()
  })
})

/**
 * P1 — fold-once session closure and the idle reaper. Interactive
 * session-ends are not reliably delivered (reproduced live 2026-12-03:
 * clean /exit, kill-pane, and Ctrl-C all left the fold undelivered), so
 * the handler path and a scheduler sweep now share one marker-guarded
 * fold: exactly once per session-lifetime, reset-to-rest afterwards.
 */
describe('P1 — fold-once session closure and the idle reaper', () => {
  let db: Database.Database
  let dispatcher: EventDispatcher
  let service: AffectStateService
  let nowMs: number

  const hook = (sessionId: string | null, payload: unknown, id = 1): TypedEvent => ({
    id,
    event_type: 'hook_received',
    session_id: sessionId,
    payload: JSON.stringify(payload),
    created_at: new Date(nowMs).toISOString(),
  })

  function moodRow(): { mood_valence: number; sessions_folded: number } | undefined {
    return db
      .prepare('SELECT mood_valence, sessions_folded FROM affect_repo_state WHERE id = 1')
      .get() as { mood_valence: number; sessions_folded: number } | undefined
  }

  function sessionRow(
    id: string,
  ): { valence: number; folded_at_ms: number | null; events: number } | undefined {
    return db
      .prepare('SELECT valence, folded_at_ms, events FROM affect_state WHERE session_id = ?')
      .get(id) as { valence: number; folded_at_ms: number | null; events: number } | undefined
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

  function accumulateFailures(sessionId: string, n: number, startId = 1): void {
    for (let i = 0; i < n; i++) {
      dispatcher.dispatch(
        hook(
          sessionId,
          { hookEvent: 'post-tool-use', tool: 'x', resultType: 'failure' },
          startId + i,
        ),
      )
      nowMs += 1000
    }
  }

  it('a duplicate session-end delivery folds the mood exactly once', () => {
    accumulateFailures('s1', 4)
    dispatcher.dispatch(hook('s1', { hookEvent: 'session-end', reason: 'exit' }, 10))
    const after = moodRow()!
    expect(after.sessions_folded).toBe(1)
    expect(after.mood_valence).toBeLessThan(0)

    // The extension has two client-side session-end paths; a second
    // delivery must be a no-op.
    nowMs += 500
    dispatcher.dispatch(hook('s1', { hookEvent: 'session-end', reason: 'exit' }, 11))
    const again = moodRow()!
    expect(again.sessions_folded).toBe(1)
    expect(again.mood_valence).toBe(after.mood_valence)
  })

  it('the fold resets the session row to rest and stamps the marker', () => {
    accumulateFailures('s1', 4)
    dispatcher.dispatch(hook('s1', { hookEvent: 'session-end', reason: 'exit' }, 10))
    const row = sessionRow('s1')!
    expect(row.folded_at_ms).toBe(nowMs)
    // Rest point = the (now negative) mood valence, fresh counters.
    expect(row.valence).toBeCloseTo(moodRow()!.mood_valence, 10)
    expect(row.events).toBe(0)
  })

  it('activity after a fold clears the marker and the session can fold again', () => {
    accumulateFailures('s1', 4)
    dispatcher.dispatch(hook('s1', { hookEvent: 'session-end', reason: 'exit' }, 10))
    expect(sessionRow('s1')!.folded_at_ms).not.toBeNull()

    // A resumed session accumulates FRESH from rest (the old accumulation
    // was already folded; re-folding it would double-count).
    nowMs += 1000
    accumulateFailures('s1', 2, 20)
    const row = sessionRow('s1')!
    expect(row.folded_at_ms).toBeNull()
    expect(row.events).toBe(2)

    dispatcher.dispatch(hook('s1', { hookEvent: 'session-end', reason: 'exit' }, 30))
    expect(moodRow()!.sessions_folded).toBe(2)
  })

  it('a session-end for a session with no row never mints one', () => {
    dispatcher.dispatch(hook('ghost', { hookEvent: 'session-end', reason: 'exit' }, 1))
    expect(sessionRow('ghost')).toBeUndefined()
  })

  it('reaps an idle unfolded session at its OWN last-activity time', () => {
    accumulateFailures('s1', 4)
    const lastActivity = nowMs - 1000

    // 31 minutes later the fold never arrived. A sweep-time fold would see
    // a fully decayed state (half-life 10 min → ~12% left); folding at the
    // session's own timestamp recovers the real signal.
    nowMs = lastActivity + 31 * 60 * 1000
    const result = service.reapIdleSessions()
    expect(result.folded).toBe(1)
    const mood = moodRow()!
    expect(mood.sessions_folded).toBe(1)
    expect(mood.mood_valence).toBeLessThan(-0.05)
    expect(sessionRow('s1')!.folded_at_ms).toBe(lastActivity)

    // The second sweep finds nothing.
    const again = service.reapIdleSessions()
    expect(again.folded).toBe(0)
    expect(moodRow()!.sessions_folded).toBe(1)
  })

  it('a recent heartbeat vetoes the reap (open-but-quiet is not dead)', () => {
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, last_heartbeat DATETIME)`)
    accumulateFailures('s1', 2)
    const freshBeat = new Date(nowMs + 30 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ')
    db.prepare('INSERT INTO sessions (id, last_heartbeat) VALUES (?, ?)').run('s1', freshBeat)

    nowMs += 31 * 60 * 1000
    expect(service.reapIdleSessions().folded).toBe(0)

    // Once the heartbeat goes stale too, the reap proceeds.
    db.prepare('UPDATE sessions SET last_heartbeat = ? WHERE id = ?').run(
      '2020-01-01 00:00:00',
      's1',
    )
    expect(service.reapIdleSessions().folded).toBe(1)
  })

  it('stays exactly-once across a service restart (marker is persisted)', () => {
    accumulateFailures('s1', 3)
    dispatcher.dispatch(hook('s1', { hookEvent: 'session-end', reason: 'exit' }, 10))
    expect(moodRow()!.sessions_folded).toBe(1)
    service.stop()

    service = createAffectStateService({ db, dispatcher, now: () => nowMs })
    expect(service.foldSessionEnd('s1', nowMs)).toBe('already-folded')
    nowMs += 31 * 60 * 1000
    expect(service.reapIdleSessions().folded).toBe(0)
    expect(moodRow()!.sessions_folded).toBe(1)
  })

  it('foldSessionEnd reports no-row for unknown sessions', () => {
    expect(service.foldSessionEnd('never-seen', nowMs)).toBe('no-row')
  })
})

describe('P1 — marker column birth backfills pre-existing rows as folded', () => {
  it('rows that predate folded_at_ms are stamped at migration, so the first sweep re-folds nothing', () => {
    const bare = new DatabaseCtor(':memory:')
    // A pre-marker table shape (post-#112, pre-P1).
    bare.exec(`
      CREATE TABLE affect_state (
        session_id TEXT PRIMARY KEY,
        valence REAL NOT NULL,
        arousal REAL NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        events INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        denials INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        corrections INTEGER NOT NULL DEFAULT 0,
        tool_rates TEXT,
        pending_tools TEXT,
        saw_execution_complete INTEGER NOT NULL DEFAULT 0,
        fold_version INTEGER NOT NULL
      )
    `)
    bare
      .prepare(
        `INSERT INTO affect_state (session_id, valence, arousal, updated_at_ms, fold_version)
         VALUES ('already-folded-by-handler', -0.2, 0.1, ?, 2)`,
      )
      .run(T0)
    ensureAffectStateTable(bare)
    const row = bare
      .prepare(
        "SELECT folded_at_ms FROM affect_state WHERE session_id = 'already-folded-by-handler'",
      )
      .get() as { folded_at_ms: number | null }
    expect(row.folded_at_ms).toBe(T0)

    // And a reaper over this database folds nothing.
    const dispatcher2 = createEventDispatcher()
    const svc = createAffectStateService({
      db: bare,
      dispatcher: dispatcher2,
      now: () => T0 + 60 * 60 * 1000,
    })
    expect(svc.reapIdleSessions().folded).toBe(0)
    svc.stop()
    bare.close()
  })
})

describe('fold v3 dispatch (#132 retune, dark by default)', () => {
  afterEach(() => {
    delete process.env['SCNS_AFFECT_FOLD_VERSION']
  })

  function hookFor(dispatcher: EventDispatcher, sessionId: string, payload: unknown): void {
    dispatcher.dispatch({
      id: 1,
      event_type: 'hook_received',
      session_id: sessionId,
      payload: JSON.stringify(payload),
      created_at: new Date(T0).toISOString(),
    })
  }

  it('default service stamps fold_version 2 — the retune ships dark', () => {
    delete process.env['SCNS_AFFECT_FOLD_VERSION']
    const db = new DatabaseCtor(':memory:')
    const dispatcher = createEventDispatcher()
    const service = createAffectStateService({ db, dispatcher, now: () => T0 })
    hookFor(dispatcher, 's-dark', { hookEvent: 'error', recoverable: false })
    const row = db
      .prepare('SELECT fold_version FROM affect_state WHERE session_id = ?')
      .get('s-dark') as { fold_version: number } | undefined
    expect(row?.fold_version).toBe(AFFECT_FOLD_VERSION_V2)
    service.stop()
    db.close()
  })

  it('SCNS_AFFECT_FOLD_VERSION=3 stamps 3, and v2 rows read as absent to it', () => {
    const db = new DatabaseCtor(':memory:')
    ensureAffectStateTable(db)
    // A pre-existing v2 row for the same session, deep negative.
    db.prepare(
      `INSERT INTO affect_state
         (session_id, valence, arousal, updated_at_ms, events, failures, denials, errors,
          corrections, fold_version, folded_at_ms)
       VALUES ('s-mix', -0.9, 0.9, ?, 50, 40, 0, 0, 0, 2, NULL)`,
    ).run(T0 - 1000)

    process.env['SCNS_AFFECT_FOLD_VERSION'] = '3'
    const dispatcher = createEventDispatcher()
    const service = createAffectStateService({ db, dispatcher, now: () => T0 })

    // The v2 row is invisible: the first v3 read is null…
    expect(service.get('s-mix')).toBeNull()

    // …and the first v3 fold starts from rest, not from the v2 numbers.
    hookFor(dispatcher, 's-mix', { hookEvent: 'error', recoverable: false })
    const snap = service.get('s-mix')
    expect(snap).not.toBeNull()
    expect(snap!.foldVersion).toBe(3)
    expect(snap!.valence).toBeGreaterThan(-0.5) // one error from rest, not v2's −0.9
    expect(snap!.counts.events).toBe(1)
    service.stop()
    db.close()
  })
})
