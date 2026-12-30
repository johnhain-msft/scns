/**
 * Issue #61 — broker pidfile.
 *
 * On macOS the supervisor knows the broker's identity because launchd owns the
 * process. On Windows the external watchdog is a separate, unrelated process:
 * to restart a *hung* broker it must first stop it, and to stop it, it has to
 * know which pid it is. Nothing recorded that.
 *
 * These tests pin the record format, the staleness rules, and the two failure
 * modes that matter — an unreadable/garbage pidfile and a recycled pid.
 */

import { describe, it, expect, vi } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
  statSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  brokerPidfilePath,
  writeBrokerPidfile,
  readBrokerPidfile,
  removeBrokerPidfile,
  isProcessAlive,
  readLiveBrokerPid,
  heartbeatPidfile,
  processStartTimeMs,
  type BrokerPidRecord,
} from '../../../../src/broker/services/broker-pidfile.js'

function tmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'scns-pidfile-'))
}

const RECORD: BrokerPidRecord = {
  pid: 4242,
  port: 3456,
  startedAt: 1_700_000_000_000,
  execPath: 'C:\\node\\node.exe',
}

describe('brokerPidfilePath', () => {
  it('lives under <scnsHome>/.scns/run and is namespaced by port', () => {
    const p = brokerPidfilePath('/home/x', 3456)
    expect(p).toContain(`.scns${sep}run`)
    expect(p).toContain('3456')
  })

  it('gives different ports different files (child brokers must not collide)', () => {
    expect(brokerPidfilePath('/home/x', 3456)).not.toBe(brokerPidfilePath('/home/x', 3457))
  })
})

describe('write/read/remove round-trip', () => {
  it('round-trips a record through a real file', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, RECORD)
      expect(existsSync(p)).toBe(true)
      expect(readBrokerPidfile(p)).toEqual(RECORD)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('creates the parent directory rather than throwing', () => {
    const home = tmpHome()
    try {
      const p = join(home, 'deep', 'nested', 'broker.pid')
      writeBrokerPidfile(p, RECORD)
      expect(JSON.parse(readFileSync(p, 'utf-8')).pid).toBe(4242)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('removeBrokerPidfile is idempotent on a missing file', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      expect(() => removeBrokerPidfile(p)).not.toThrow()
      writeBrokerPidfile(p, RECORD)
      removeBrokerPidfile(p)
      expect(existsSync(p)).toBe(false)
      expect(() => removeBrokerPidfile(p)).not.toThrow()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('returns null for a missing pidfile', () => {
    expect(readBrokerPidfile(join(tmpdir(), 'scns-does-not-exist-61.pid'))).toBeNull()
  })

  it('returns null for garbage rather than throwing', () => {
    const home = tmpHome()
    try {
      const p = join(home, 'broker.pid')
      writeFileSync(p, 'not json at all', 'utf-8')
      expect(readBrokerPidfile(p)).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('returns null for JSON missing a usable pid', () => {
    const home = tmpHome()
    try {
      const p = join(home, 'broker.pid')
      for (const body of ['{}', '{"pid":0}', '{"pid":-1}', '{"pid":"abc"}', 'null', '[]']) {
        writeFileSync(p, body, 'utf-8')
        expect(readBrokerPidfile(p)).toBeNull()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('never throws when the write itself fails (best-effort bookkeeping)', () => {
    expect(() =>
      writeBrokerPidfile('/definitely/not/writable\u0000/broker.pid', RECORD),
    ).not.toThrow()
  })
})

describe('isProcessAlive', () => {
  it('is true for this process', () => {
    expect(isProcessAlive(process.pid)).toBe(true)
  })

  it('is false when the probe throws ESRCH (no such process)', () => {
    const kill = vi.fn(() => {
      const e = new Error('kill ESRCH') as NodeJS.ErrnoException
      e.code = 'ESRCH'
      throw e
    })
    expect(isProcessAlive(9_999_999, kill)).toBe(false)
  })

  it('is TRUE when the probe throws EPERM — the process exists, we just cannot signal it', () => {
    const kill = vi.fn(() => {
      const e = new Error('kill EPERM') as NodeJS.ErrnoException
      e.code = 'EPERM'
      throw e
    })
    expect(isProcessAlive(1, kill)).toBe(true)
  })

  it('rejects non-positive pids without probing', () => {
    const kill = vi.fn()
    expect(isProcessAlive(0, kill)).toBe(false)
    expect(isProcessAlive(-5, kill)).toBe(false)
    expect(kill).not.toHaveBeenCalled()
  })
})

describe('readLiveBrokerPid', () => {
  it('returns the pid when the recorded process is alive', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, RECORD)
      const alive = vi.fn() // signal 0 returns cleanly => process exists
      expect(readLiveBrokerPid(p, alive)).toBe(RECORD.pid)
      expect(alive).toHaveBeenCalledWith(RECORD.pid, 0)
      expect(existsSync(p)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('returns null and REMOVES a stale pidfile whose process is gone', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, RECORD)
      const kill = vi.fn(() => {
        const e = new Error('kill ESRCH') as NodeJS.ErrnoException
        e.code = 'ESRCH'
        throw e
      })
      expect(readLiveBrokerPid(p, kill)).toBeNull()
      expect(existsSync(p)).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('returns null when there is no pidfile at all', () => {
    expect(readLiveBrokerPid(join(tmpdir(), 'scns-absent-61.pid'))).toBeNull()
  })

  it('never returns our OWN pid — that would make a restarter kill itself', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, { ...RECORD, pid: process.pid })
      expect(readLiveBrokerPid(p, undefined, process.pid)).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

// A supervisor killed with its Copilot session leaves its pidfile behind, and
// Windows hands the pid to an unrelated process within hours (2026-12-09: the
// dead watchdog's 8848 became a tool shell). Signal 0 then reports a phantom
// holder, and every successor exits "already supervising".
describe('readLiveBrokerPid — recycled pids', () => {
  const alive = (): void => {} // signal 0 succeeds: SOME process holds the pid

  it('drops a live pid whose process started AFTER the record was written', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, RECORD)
      const startTimeOf = vi.fn(() => RECORD.startedAt + 60_000)
      expect(
        readLiveBrokerPid(p, alive, process.pid, { verifyIdentity: true, startTimeOf }),
      ).toBeNull()
      expect(existsSync(p)).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps a genuine holder, whose process predates its own record', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, RECORD)
      const startTimeOf = vi.fn(() => RECORD.startedAt - 2_000)
      expect(readLiveBrokerPid(p, alive, process.pid, { verifyIdentity: true, startTimeOf })).toBe(
        RECORD.pid,
      )
      expect(existsSync(p)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('skips the costly identity check while the holder keeps its lease fresh', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, { ...RECORD, heartbeatMs: 10_000 })
      const startTimeOf = vi.fn(() => RECORD.startedAt + 60_000)
      expect(readLiveBrokerPid(p, alive, process.pid, { startTimeOf })).toBe(RECORD.pid)
      expect(startTimeOf).not.toHaveBeenCalled()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('checks identity once the lease has gone stale, and drops a recycled pid', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, { ...RECORD, heartbeatMs: 10_000 })
      const tenMinutesAgo = new Date(Date.now() - 600_000)
      utimesSync(p, tenMinutesAgo, tenMinutesAgo)
      const startTimeOf = vi.fn(() => RECORD.startedAt + 60_000)
      expect(readLiveBrokerPid(p, alive, process.pid, { startTimeOf })).toBeNull()
      expect(startTimeOf).toHaveBeenCalledWith(RECORD.pid)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps a lapsed-lease pidfile when startTimeOf transiently returns null (never split-brains a sleeping holder)', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, { ...RECORD, heartbeatMs: 10_000 })
      const tenMinutesAgo = new Date(Date.now() - 600_000)
      utimesSync(p, tenMinutesAgo, tenMinutesAgo)
      const startTimeOf = vi.fn(() => null)
      expect(readLiveBrokerPid(p, alive, process.pid, { startTimeOf })).toBe(RECORD.pid)
      expect(existsSync(p)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps a genuine holder with a lapsed lease when startTimeOf confirms it predates the record', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, { ...RECORD, heartbeatMs: 10_000 })
      const tenMinutesAgo = new Date(Date.now() - 600_000)
      utimesSync(p, tenMinutesAgo, tenMinutesAgo)
      const startTimeOf = vi.fn(() => RECORD.startedAt - 2_000)
      expect(readLiveBrokerPid(p, alive, process.pid, { startTimeOf })).toBe(RECORD.pid)
      expect(existsSync(p)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps a non-leased pidfile when startTimeOf returns null (older builds / unsupported OS)', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, RECORD)
      const startTimeOf = vi.fn(() => null)
      expect(readLiveBrokerPid(p, alive, process.pid, { verifyIdentity: true, startTimeOf })).toBe(
        RECORD.pid,
      )
      expect(existsSync(p)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('heartbeatPidfile', () => {
  it('refreshes the lease only while the pidfile still names this process', () => {
    const home = tmpHome()
    try {
      const p = brokerPidfilePath(home, 3456)
      writeBrokerPidfile(p, { ...RECORD, heartbeatMs: 10_000 })
      const old = new Date(Date.now() - 600_000)
      utimesSync(p, old, old)

      expect(heartbeatPidfile(p, 1111)).toBe(false)
      expect(Date.now() - statSync(p).mtimeMs).toBeGreaterThan(500_000)

      expect(heartbeatPidfile(p, RECORD.pid)).toBe(true)
      expect(Date.now() - statSync(p).mtimeMs).toBeLessThan(5_000)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('processStartTimeMs', () => {
  // Implemented for win32 (CIM), linux (/proc) and darwin (`ps -o lstart=`);
  // everywhere else the documented behaviour is null, degrading to
  // liveness-only checks.
  const hasImplementation =
    process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin'

  it.runIf(!hasImplementation)('returns null on platforms without an implementation', () => {
    expect(processStartTimeMs(process.pid)).toBeNull()
  })

  it.runIf(hasImplementation)(
    'reports when a real process started',
    () => {
      const before = Date.now()
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        stdio: 'ignore',
      })
      const after = Date.now()
      try {
        const started = processStartTimeMs(child.pid!)
        expect(started).not.toBeNull()
        expect(started!).toBeGreaterThanOrEqual(before - 2_000)
        expect(started!).toBeLessThanOrEqual(after + 2_000)
      } finally {
        child.kill()
      }
    },
    30_000,
  )

  it.runIf(process.platform === 'win32')(
    'reads start time for a SYSTEM-owned process (svchost) and reclaims a stale pidfile holding it',
    () => {
      const lookup = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-CimInstance Win32_Process -Filter "Name=\'svchost.exe\'" | Select-Object -First 1).ProcessId',
        ],
        { encoding: 'utf-8', windowsHide: true, timeout: 15_000 },
      )
      const svchostPid = Number(lookup.stdout.trim())
      expect(Number.isInteger(svchostPid) && svchostPid > 0).toBe(true)

      const started = processStartTimeMs(svchostPid)
      expect(started).not.toBeNull()

      const home = tmpHome()
      try {
        const p = brokerPidfilePath(home, 3456)
        writeBrokerPidfile(p, {
          pid: svchostPid,
          port: 3456,
          startedAt: started! - 3_600_000,
          execPath: process.execPath,
          heartbeatMs: 10_000,
        })
        const oneHourAgo = new Date(Date.now() - 3_600_000)
        utimesSync(p, oneHourAgo, oneHourAgo)
        expect(readLiveBrokerPid(p, process.kill, process.pid, { verifyIdentity: true })).toBeNull()
        expect(existsSync(p)).toBe(false)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    },
    30_000,
  )

  it.runIf(process.platform === 'darwin')(
    'reads start time for a root-owned process (launchd) and reclaims a stale pidfile holding it',
    () => {
      // pid 1 is launchd, owned by root: `ps -o lstart=` must work for a process
      // this user cannot signal, the same privilege question the win32 CIM branch
      // exists to answer.
      const started = processStartTimeMs(1)
      expect(started).not.toBeNull()

      const home = tmpHome()
      try {
        const p = brokerPidfilePath(home, 3456)
        writeBrokerPidfile(p, {
          pid: 1,
          port: 3456,
          startedAt: started! - 3_600_000,
          execPath: process.execPath,
          heartbeatMs: 10_000,
        })
        const oneHourAgo = new Date(Date.now() - 3_600_000)
        utimesSync(p, oneHourAgo, oneHourAgo)
        expect(readLiveBrokerPid(p, process.kill, process.pid, { verifyIdentity: true })).toBeNull()
        expect(existsSync(p)).toBe(false)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    },
    30_000,
  )
})
