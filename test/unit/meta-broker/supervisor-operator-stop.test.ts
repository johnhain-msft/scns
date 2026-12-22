/**
 * Operator stop through the registry (`requestOperatorStop` → `stop-operator`).
 *
 * Before this existed there was no way to stop a child broker on purpose from
 * outside the supervisor: a hand-edited `stopped` row plus a kill was
 * overwritten with `failing` by the exit handler and respawned within a tick
 * (see supervisor-deliberate-stop.test.ts). The meta-dashboard's Stop button
 * is exactly that operator intent, so the supervisor now EXECUTES it:
 *
 *   1. the registry row flips to stopped/operator but keeps its identity;
 *   2. the planner sees "stopped/operator with a bound port" → `stop-operator`;
 *   3. the supervisor runs the verified stop and clears the identity;
 *   4. nothing respawns until an explicit reset.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import Database from 'better-sqlite3'
import {
  applyMetaSchema,
  getProject,
  registerProject,
  requestOperatorStop,
  resetProject,
  updateChildState,
} from '../../../src/meta-broker/registry.js'
import { planTick } from '../../../src/meta-broker/supervisor-tick.js'
import {
  createMetaSupervisor,
  type ChildProbeResult,
  type MetaSupervisor,
} from '../../../src/meta-broker/meta-supervisor.js'

class FakeChild extends EventEmitter {
  public killed = false
  public exitCode: number | null = null
  public signalCode: NodeJS.Signals | null = null
  constructor(public readonly pid: number) {
    super()
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.killed = true
    this.signalCode = signal ?? 'SIGTERM'
    setImmediate(() => this.emit('exit', null, signal ?? 'SIGTERM'))
    return true
  }
}

let db: Database.Database
let spawned: FakeChild[] = []
let nextPid = 5000
let portInUse = false

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (): ChildProcess => {
      const child = new FakeChild(nextPid++)
      spawned.push(child)
      return child as unknown as ChildProcess
    },
  }
})

const probe = async (): Promise<ChildProbeResult> => ({
  ok: true,
  lastRequestAgeMs: null,
  pid: null,
})

function makeSupervisor(): MetaSupervisor {
  return createMetaSupervisor({
    db,
    brokerEntry: '/fake/dist/cli.js',
    projectDbDir: '/fake/projects',
    intervalMs: 60_000,
    childProbe: probe,
    isPortInUse: async () => portInUse,
    forceStopPid: () => undefined,
  })
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(() => setImmediate(r)))

const POLICY = { minFailures: 3, cooldownMs: 30_000, maxRestartsPerWindow: 3, windowMs: 600_000 }

beforeEach(() => {
  db = new Database(':memory:')
  applyMetaSchema(db)
  spawned = []
  nextPid = 5000
  portInUse = false
})

afterEach(() => {
  db.close()
  vi.restoreAllMocks()
})

function runningRow(projectId = 'p1', port = 3500): void {
  registerProject(db, { projectId, projectRoot: '/repo/' + projectId, desiredPort: port })
  updateChildState(db, projectId, {
    status: 'running',
    boundPort: port,
    childPid: 777,
    instanceId: 'inst-1',
    lastSeenAt: '2026-10-24T00:00:00.000Z',
  })
}

describe('requestOperatorStop (registry)', () => {
  it('flips a live row to stopped/operator and KEEPS bound_port, child_pid and instance_id', () => {
    runningRow()
    expect(requestOperatorStop(db, 'p1')).toBe(true)
    expect(getProject(db, 'p1')).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: 3500,
      childPid: 777,
      instanceId: 'inst-1',
    })
  })

  it('pins an idle-reaped row down and is a no-op on an existing operator stop', () => {
    runningRow()
    updateChildState(db, 'p1', {
      status: 'stopped',
      stoppedReason: 'idle',
      boundPort: null,
      childPid: null,
      instanceId: null,
      lastSeenAt: null,
    })
    expect(requestOperatorStop(db, 'p1')).toBe(true)
    expect(getProject(db, 'p1')).toMatchObject({ status: 'stopped', stoppedReason: 'operator' })
    expect(requestOperatorStop(db, 'p1')).toBe(false)
  })

  it('accepts registered, starting, failing and failed rows too', () => {
    for (const status of ['registered', 'starting', 'failing', 'failed'] as const) {
      registerProject(db, { projectId: status, projectRoot: '/repo/' + status })
      if (status !== 'registered') {
        updateChildState(db, status, {
          status,
          boundPort: 3600,
          childPid: 1,
          instanceId: 'i',
          lastSeenAt: null,
        })
      }
      expect(requestOperatorStop(db, status)).toBe(true)
      expect(getProject(db, status)?.status).toBe('stopped')
    }
  })
})

describe('planTick: stop-operator', () => {
  const plan = (extra: Partial<Parameters<typeof planTick>[1]> = {}) =>
    planTick(db, {
      nowMs: 1_000_000,
      policy: POLICY,
      restartHistoryByProject: new Map(),
      lastRestartByProject: new Map(),
      ...extra,
    })

  it('plans a stop-operator for a stopped/operator row that still has a bound port', () => {
    runningRow()
    requestOperatorStop(db, 'p1')
    expect(plan().actions).toEqual([
      expect.objectContaining({ kind: 'stop-operator', projectId: 'p1', boundPort: 3500 }),
    ])
  })

  it('plans nothing once the identity is cleared, and nothing for an idle stop', () => {
    runningRow()
    updateChildState(db, 'p1', {
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: null,
      childPid: null,
      instanceId: null,
      lastSeenAt: null,
    })
    expect(plan().actions).toEqual([])
    updateChildState(db, 'p1', {
      status: 'stopped',
      stoppedReason: 'idle',
      boundPort: 3500,
      childPid: 1,
      instanceId: 'i',
      lastSeenAt: null,
    })
    expect(plan().actions).toEqual([])
  })

  it('paces a refused stop by the reap cooldown', () => {
    runningRow()
    requestOperatorStop(db, 'p1')
    const recent = new Map([['p1', 1_000_000 - 1_000]])
    expect(plan({ lastReapAttemptByProject: recent }).actions).toEqual([])
    const old = new Map([['p1', 1_000_000 - 700_000]])
    expect(plan({ lastReapAttemptByProject: old }).actions).toHaveLength(1)
  })
})

describe('createMetaSupervisor: executing an operator stop', () => {
  it('ACCEPTANCE: stops the tracked child, settles the row, and never respawns until reset', async () => {
    registerProject(db, { projectId: 'p1', projectRoot: '/repo/a', desiredPort: 3500 })
    const sup = makeSupervisor()
    await sup.tickOnce() // spawn
    await sup.tickOnce() // probe → running
    expect(getProject(db, 'p1')?.status).toBe('running')
    expect(spawned).toHaveLength(1)

    // The dashboard's Stop button.
    expect(requestOperatorStop(db, 'p1')).toBe(true)

    await sup.tickOnce()
    await flush()
    expect(spawned[0]!.killed).toBe(true)
    expect(getProject(db, 'p1')).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: null,
      childPid: null,
      instanceId: null,
    })

    await sup.tickOnce()
    await sup.tickOnce()
    expect(spawned).toHaveLength(1)
    expect(getProject(db, 'p1')?.status).toBe('stopped')

    // Reset is the only way back.
    expect(resetProject(db, 'p1')).toBe(true)
    await sup.tickOnce()
    expect(spawned).toHaveLength(2)
    expect(getProject(db, 'p1')?.status).toBe('starting')
  })

  it('settles a stop request for a child nobody tracks when its port is free', async () => {
    // A supervisor that restarted after the request was recorded: no live
    // handle, and the old process is gone.
    runningRow('p1', 3500)
    requestOperatorStop(db, 'p1')
    portInUse = false
    const sup = makeSupervisor()
    await sup.tickOnce()
    expect(getProject(db, 'p1')).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: null,
      instanceId: null,
    })
    expect(spawned).toHaveLength(0)
  })

  it('leaves the request pending when the port is held by something it cannot identify', async () => {
    runningRow('p1', 3500)
    requestOperatorStop(db, 'p1')
    portInUse = true
    // Probe answers but reports no pid → cannot adopt → must not kill a stranger.
    const sup = makeSupervisor()
    await sup.tickOnce()
    expect(getProject(db, 'p1')).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: 3500,
      instanceId: 'inst-1',
    })
    expect(spawned).toHaveLength(0)
  })

  it('the exit handler honors a hand-marked stopped row instead of writing failing', async () => {
    registerProject(db, { projectId: 'p1', projectRoot: '/repo/a', desiredPort: 3500 })
    const sup = makeSupervisor()
    await sup.tickOnce()
    await sup.tickOnce()
    expect(getProject(db, 'p1')?.status).toBe('running')

    // The pre-dashboard incident: mark stopped by hand, then kill the pid.
    requestOperatorStop(db, 'p1')
    spawned[0]!.emit('exit', null, 'SIGKILL')
    await flush()
    expect(getProject(db, 'p1')).toMatchObject({
      status: 'stopped',
      stoppedReason: 'operator',
      boundPort: null,
      childPid: null,
    })
    await sup.tickOnce()
    await sup.tickOnce()
    expect(spawned).toHaveLength(1)
  })

  it('negative control: an unexplained exit of a RUNNING child still records failing', async () => {
    registerProject(db, { projectId: 'p1', projectRoot: '/repo/a', desiredPort: 3500 })
    const sup = makeSupervisor()
    await sup.tickOnce()
    await sup.tickOnce()
    spawned[0]!.emit('exit', 1, null)
    await flush()
    expect(getProject(db, 'p1')?.status).toBe('failing')
  })
})
