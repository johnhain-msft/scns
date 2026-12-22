/**
 * Meta-dashboard registry actions — the operator's writes.
 *
 * Each action is a guarded registry transition with a stable refusal code.
 * The `openDb` seam hands the actions an in-memory registry whose `close()`
 * is a no-op, so one DB survives the per-call open/close discipline.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import {
  applyMetaSchema,
  getProject,
  registerProject,
  updateChildState,
} from '../../../src/meta-broker/registry.js'
import {
  registerProjectAction,
  resetProjectAction,
  stopProjectAction,
  unregisterProjectAction,
  wakeProject,
  type RegistryActionDeps,
} from '../../../src/meta-dashboard/registry-actions.js'

let db: Database.Database
let deps: RegistryActionDeps

function keepOpen(real: Database.Database): Database.Database {
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'close') return () => undefined
      const value = Reflect.get(target, prop, receiver) as unknown
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value
    },
  })
}

beforeEach(() => {
  db = new Database(':memory:')
  applyMetaSchema(db)
  deps = { metaDbPath: ':memory:', openDb: () => keepOpen(db), deriveIssueRepo: async () => null }
})

afterEach(() => {
  db.close()
})

function running(projectId = 'p1'): void {
  registerProject(db, { projectId, projectRoot: '/abs/' + projectId, desiredPort: 3500 })
  updateChildState(db, projectId, {
    status: 'running',
    boundPort: 3500,
    childPid: 111,
    instanceId: 'inst',
    lastSeenAt: '2026-10-24T00:00:00.000Z',
  })
}

describe('wakeProject', () => {
  it('wakes an idle-reaped row back to registered', () => {
    running()
    updateChildState(db, 'p1', {
      status: 'stopped',
      stoppedReason: 'idle',
      boundPort: null,
      childPid: null,
      instanceId: null,
      lastSeenAt: null,
    })
    const r = wakeProject(deps, 'p1')
    expect(r).toMatchObject({ ok: true, code: 'ok' })
    expect(r.project?.status).toBe('registered')
  })

  it('refuses to wake an operator stop and points at reset', () => {
    running()
    updateChildState(db, 'p1', {
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: null,
      childPid: null,
      instanceId: null,
      lastSeenAt: null,
    })
    const r = wakeProject(deps, 'p1')
    expect(r).toMatchObject({ ok: false, code: 'invalid-state' })
    expect(r.detail).toMatch(/use reset instead/)
    expect(getProject(db, 'p1')?.status).toBe('stopped')
  })

  it('reports an unknown project', () => {
    expect(wakeProject(deps, 'nope')).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('a running project has nothing to wake', () => {
    running()
    expect(wakeProject(deps, 'p1')).toMatchObject({ ok: false, code: 'invalid-state' })
  })
})

describe('resetProjectAction', () => {
  it('clears failed and stopped rows, refuses running ones', () => {
    running()
    expect(resetProjectAction(deps, 'p1')).toMatchObject({ ok: false, code: 'invalid-state' })
    updateChildState(db, 'p1', {
      status: 'failed',
      boundPort: null,
      childPid: null,
      instanceId: null,
      lastSeenAt: null,
    })
    const r = resetProjectAction(deps, 'p1')
    expect(r).toMatchObject({ ok: true })
    expect(r.project).toMatchObject({ status: 'registered', healthFailures: 0, desiredPort: 3500 })
  })
})

describe('stopProjectAction', () => {
  it('records an operator stop on a running child and KEEPS its identity for the supervisor', () => {
    running()
    const r = stopProjectAction(deps, 'p1')
    expect(r).toMatchObject({ ok: true })
    expect(r.detail).toMatch(/supervisor stops the child on its next tick/)
    expect(r.project).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: 3500,
      childPid: 111,
      instanceId: 'inst',
    })
  })

  it('pins down an idle-parked row so demand cannot wake it', () => {
    running()
    updateChildState(db, 'p1', {
      status: 'stopped',
      stoppedReason: 'idle',
      boundPort: null,
      childPid: null,
      instanceId: null,
      lastSeenAt: null,
    })
    const r = stopProjectAction(deps, 'p1')
    expect(r).toMatchObject({ ok: true })
    expect(r.detail).toMatch(/will not be spawned until reset/)
    expect(r.project).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: null,
    })
  })

  it('is idempotent — a second stop is an invalid-state refusal, not a crash', () => {
    running()
    stopProjectAction(deps, 'p1')
    expect(stopProjectAction(deps, 'p1')).toMatchObject({ ok: false, code: 'invalid-state' })
  })
})

describe('registerProjectAction', () => {
  it('rejects an empty or relative path before touching the registry', async () => {
    expect(await registerProjectAction(deps, { path: '' })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    })
    expect(await registerProjectAction(deps, { path: '   ' })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    })
    expect(await registerProjectAction(deps, { path: '/abs/x', port: 70000 })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    })
    expect(await registerProjectAction(deps, { path: '/abs/x', autonomyLevel: 9 })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    })
  })

  it('derives the project id from the root and upserts configuration', async () => {
    const first = await registerProjectAction(deps, { path: '/abs/my-repo', port: 3511 })
    expect(first).toMatchObject({ ok: true })
    expect(first.project?.projectId).toMatch(/^my-repo-[0-9a-f]{8}$/)
    expect(first.project).toMatchObject({ desiredPort: 3511, status: 'registered' })
    expect(first.detail).toMatch(/^registered /)

    const again = await registerProjectAction(deps, { path: '/abs/my-repo', autonomyLevel: 2 })
    expect(again).toMatchObject({ ok: true })
    expect(again.detail).toMatch(/^updated registration/)
    expect(again.project).toMatchObject({ desiredPort: 3511, autonomyLevel: 2 })
  })
})

describe('unregisterProjectAction', () => {
  it('refuses while a child may be live, allows once it is settled', () => {
    running()
    expect(unregisterProjectAction(deps, 'p1')).toMatchObject({ ok: false, code: 'invalid-state' })
    // stop requested but not yet executed — still has a port → still refused
    stopProjectAction(deps, 'p1')
    expect(unregisterProjectAction(deps, 'p1')).toMatchObject({ ok: false, code: 'invalid-state' })
    updateChildState(db, 'p1', {
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: null,
      childPid: null,
      instanceId: null,
      lastSeenAt: null,
    })
    expect(unregisterProjectAction(deps, 'p1')).toMatchObject({ ok: true })
    expect(getProject(db, 'p1')).toBeNull()
  })
})
