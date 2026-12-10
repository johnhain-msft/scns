import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

interface FakeChildHandle extends EventEmitter {
  readonly pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  kill(): boolean
}

const logInfoSpy = vi.hoisted(() => vi.fn())
const spawnedChildren = vi.hoisted(() => [] as FakeChildHandle[])
const nextPidRef = vi.hoisted(() => ({ value: 7100 }))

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

vi.mock('../../../src/shared/logger.js', () => ({
  logger: {
    child: () => ({
      info: logInfoSpy,
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
    info: logInfoSpy,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}))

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

import { applyMetaSchema, registerProject } from '../../../src/meta-broker/registry.js'
import { createMetaSupervisor } from '../../../src/meta-broker/meta-supervisor.js'
import { formatExitLine } from '../../../src/shared/exit-line.js'

describe('meta-supervisor — logs child exitLine from child.log', () => {
  let db: Database.Database
  let projectDbDir: string

  beforeEach(() => {
    db = new Database(':memory:')
    applyMetaSchema(db)
    projectDbDir = mkdtempSync(join(tmpdir(), 'scns-sup-exit-'))
    logInfoSpy.mockClear()
    spawnedChildren.length = 0
  })

  afterEach(() => {
    db.close()
    rmSync(projectDbDir, { recursive: true, force: true })
  })

  it('logs the child exit line when child.log carries one for the exiting pid', async () => {
    registerProject(db, { projectId: 'proj-a', projectRoot: '/repo/a' })
    const sup = createMetaSupervisor({
      db,
      brokerEntry: '/fake/dist/cli.js',
      projectDbDir,
      intervalMs: 3_600_000,
      isPortInUse: async () => false,
    })

    await sup.tickOnce()
    const child = spawnedChildren[0]!
    const logDir = join(projectDbDir, 'proj-a')
    mkdirSync(logDir, { recursive: true })
    const expectedLine = formatExitLine({
      time: '2026-12-10T21:00:00.000Z',
      pid: child.pid,
      code: 1,
      uptimeSec: 15,
      reason: 'fatal:Uncaught exception: EPERM',
    })
    writeFileSync(join(logDir, 'child.log'), `booted\n${expectedLine}`, 'utf-8')

    child.exitCode = 1
    child.emit('exit', 1, null)

    const exitCall = logInfoSpy.mock.calls.find((c) => c[1] === 'meta-supervisor: child exited')
    expect(exitCall).toBeDefined()
    expect(exitCall![0]).toMatchObject({
      projectId: 'proj-a',
      pid: child.pid,
      code: 1,
      exitLine: expectedLine.trim(),
    })
  })

  it('logs exitLine: null when the child died silently (e.g. external TerminateProcess)', async () => {
    registerProject(db, { projectId: 'proj-b', projectRoot: '/repo/b' })
    const sup = createMetaSupervisor({
      db,
      brokerEntry: '/fake/dist/cli.js',
      projectDbDir,
      intervalMs: 3_600_000,
      isPortInUse: async () => false,
    })

    await sup.tickOnce()
    const child = spawnedChildren[0]!
    const logDir = join(projectDbDir, 'proj-b')
    mkdirSync(logDir, { recursive: true })
    // Even an older pid's exit line in the appended log must not masquerade as this pid's exit
    const olderExit = formatExitLine({
      time: '2026-12-10T10:00:00.000Z',
      pid: child.pid - 100,
      code: 0,
      uptimeSec: 500,
      reason: 'signal:SIGTERM',
    })
    writeFileSync(join(logDir, 'child.log'), olderExit + 'restarted\n', 'utf-8')

    child.exitCode = 1
    child.emit('exit', 1, null)

    const exitCall = logInfoSpy.mock.calls.find((c) => c[1] === 'meta-supervisor: child exited')
    expect(exitCall).toBeDefined()
    expect(exitCall![0]).toMatchObject({
      projectId: 'proj-b',
      pid: child.pid,
      code: 1,
      exitLine: null,
    })
  })
})
