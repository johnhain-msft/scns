/**
 * Fix e — cold-start parking of stale `running` rows.
 *
 * After a reboot (or a clean shutdown that left rows `running`), the
 * meta-supervisor starts with an empty `live` map. Previously it probed and
 * respawned every `running` row regardless of how long ago any session had
 * resolved it (e.g. 46h and 22h ago on 2026-12-10), only for the idle reaper to
 * stop them again 4 hours later.
 *
 * Instead, on cold start, a `running` row with no live process whose
 * `last_resolved_at` is already past the idle timeout is parked directly as
 * `stopped` / `stopped_reason = 'idle'` so it wakes on demand. Unknown age
 * (`last_resolved_at` null or unparseable) keeps today's respawn.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import Database from 'better-sqlite3'

interface FakeChildHandle extends EventEmitter {
  readonly pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  kill(): boolean
}

const spawnedChildren = vi.hoisted(() => [] as FakeChildHandle[])
const nextPidRef = vi.hoisted(() => ({ value: 8200 }))

class FakeChild extends EventEmitter implements FakeChildHandle {
  public exitCode: number | null = null
  public signalCode: NodeJS.Signals | null = null
  constructor(public readonly pid: number) {
    super()
  }
  kill(): boolean {
    return true
  }
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (): ChildProcess => {
      const child = new FakeChild(nextPidRef.value++)
      spawnedChildren.push(child)
      return child as unknown as ChildProcess
    },
  }
})

import {
  applyMetaSchema,
  getProject,
  persistDesiredPort,
  registerProject,
  updateChildState,
  wakeIdleProject,
} from '../../../src/meta-broker/registry.js'
import { createMetaSupervisor } from '../../../src/meta-broker/meta-supervisor.js'
import { DEFAULT_IDLE_TIMEOUT_MS } from '../../../src/meta-broker/supervisor-tick.js'

const NOW_MS = Date.parse('2026-12-10T15:00:00.000Z')
const HOUR_MS = 60 * 60 * 1000
const MIN_MS = 60 * 1000

describe('meta-supervisor — cold-start parking (fix e)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    applyMetaSchema(db)
    spawnedChildren.length = 0
  })

  afterEach(() => {
    db.close()
  })

  function seedRunningRow(projectId: string, port: number, lastResolvedAt: string | null): void {
    registerProject(db, { projectId, projectRoot: `/repo/${projectId}` })
    persistDesiredPort(db, projectId, port)
    updateChildState(db, projectId, {
      status: 'running',
      boundPort: port,
      childPid: 11111,
      instanceId: `old-iid-${projectId}`,
      lastSeenAt: new Date(NOW_MS - 6 * HOUR_MS).toISOString(),
    })
    if (lastResolvedAt !== null) {
      db.prepare('UPDATE projects SET last_resolved_at = ? WHERE project_id = ?').run(
        lastResolvedAt,
        projectId,
      )
    }
  }

  function makeSup(opts?: {
    idleTimeoutMs?: number
    isPortInUse?: (port: number) => Promise<boolean>
    answersAdopt?: boolean
  }) {
    return createMetaSupervisor({
      db,
      brokerEntry: '/fake/dist/cli.js',
      projectDbDir: '/fake/projects',
      intervalMs: 3_600_000,
      now: () => NOW_MS,
      isPortInUse: opts?.isPortInUse ?? (async () => false),
      childProbe: async (_port, _instanceId) => {
        if (opts?.answersAdopt) {
          return { ok: true, lastRequestAgeMs: 0, pid: 11111 }
        }
        return { ok: false, lastRequestAgeMs: null, pid: null }
      },
      policy: {
        minFailures: 1,
        cooldownMs: 0,
        maxRestartsPerWindow: 3,
        windowMs: 600_000,
        idleTimeoutMs: opts?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      },
    })
  }

  it('parks a running row resolved 5h ago as stopped/idle with no spawn, and wakes it on demand', async () => {
    seedRunningRow('proj-stale', 3517, new Date(NOW_MS - 5 * HOUR_MS).toISOString())
    const sup = makeSup()

    await sup.tickOnce()
    await sup.tickOnce()

    expect(spawnedChildren).toHaveLength(0)
    const row = getProject(db, 'proj-stale')!
    expect(row.status).toBe('stopped')
    expect(row.stoppedReason).toBe('idle')
    expect(row.boundPort).toBeNull()
    expect(row.childPid).toBeNull()
    expect(row.instanceId).toBeNull()
    // Sticky port stays anchored for the eventual wake
    expect(row.desiredPort).toBe(3517)

    // Demand wakes it cleanly
    expect(wakeIdleProject(db, 'proj-stale')).toBe(true)
    await sup.tickOnce()
    expect(spawnedChildren).toHaveLength(1)
    expect(getProject(db, 'proj-stale')!.status).toBe('starting')
  })

  it('respawns a running row resolved 10 min ago instead of parking it', async () => {
    seedRunningRow('proj-recent', 3525, new Date(NOW_MS - 10 * MIN_MS).toISOString())
    const sup = makeSup()

    // Tick 1: probe fails (minFailures=1 -> failing). Tick 2: restart spawns.
    await sup.tickOnce()
    await sup.tickOnce()

    expect(spawnedChildren).toHaveLength(1)
    const row = getProject(db, 'proj-recent')!
    expect(row.status).toBe('starting')
    expect(row.stoppedReason).toBeNull()
  })

  it('keeps today respawn when last_resolved_at is null (unknown age never reaps)', async () => {
    seedRunningRow('proj-null-age', 3530, null)
    const sup = makeSup()

    await sup.tickOnce()
    await sup.tickOnce()

    expect(spawnedChildren).toHaveLength(1)
    expect(getProject(db, 'proj-null-age')!.status).toBe('starting')
  })

  it('keeps today respawn when last_resolved_at is unparseable (unknown age never reaps)', async () => {
    seedRunningRow('proj-bad-date', 3531, 'not-a-timestamp')
    const sup = makeSup()

    await sup.tickOnce()
    await sup.tickOnce()

    expect(spawnedChildren).toHaveLength(1)
    expect(getProject(db, 'proj-bad-date')!.status).toBe('starting')
  })

  it('does NOT park a stale row when a live child is still holding its port (adopt path wins)', async () => {
    seedRunningRow('proj-orphan', 3535, new Date(NOW_MS - 10 * HOUR_MS).toISOString())
    const sup = makeSup({
      isPortInUse: async (p) => p === 3535,
      answersAdopt: true,
    })

    await sup.tickOnce()

    expect(spawnedChildren).toHaveLength(0)
    const row = getProject(db, 'proj-orphan')!
    expect(row.status).toBe('running')
    expect(row.childPid).toBe(11111)
    expect(sup.livePids().get('proj-orphan')).toBe(11111)
  })

  it('does NOT park when idleTimeoutMs is 0 (reaping disabled)', async () => {
    seedRunningRow('proj-noreap', 3540, new Date(NOW_MS - 10 * HOUR_MS).toISOString())
    const sup = makeSup({ idleTimeoutMs: 0 })

    await sup.tickOnce()
    await sup.tickOnce()

    expect(spawnedChildren).toHaveLength(1)
    expect(getProject(db, 'proj-noreap')!.status).toBe('starting')
  })
})
