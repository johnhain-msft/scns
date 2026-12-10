/**
 * Issue #61, option A — session-start reconciliation.
 *
 * Every Windows persistence trigger reachable from a non-admin account is
 * logon-scoped, and the affected host routinely goes days without a logon —
 * which is exactly how an 11h47m outage went unnoticed. The Copilot extension
 * runs at every session start, needs no privileges, and is self-limiting (no
 * Copilot session, no need for a broker), so it is the highest-frequency
 * trigger available.
 *
 * These tests pin the decision, and — because the runtime copy of it is emitted
 * as JavaScript text into the generated extension — cross-check the emitted
 * function against this one over the whole input space, so the two cannot drift.
 */

import { describe, it, expect } from 'vitest'
import {
  decideReconcile,
  reconcileRuntimeJs,
  supervisionRootAlive,
  buildDetachedCommandLine,
  buildWmiCreateScript,
  parseWmiCreateOutput,
  DEFAULT_RECONCILE_LOCK_TTL_MS,
  type ReconcileState,
  type SupervisorPidfileState,
} from '../../../src/copilot-extension/broker-reconcile.js'

const DEAD: ReconcileState = {
  healthy: false,
  supervisorAlive: true,
  enabled: true,
  teamMode: false,
  startCommandConfigured: true,
  lockAgeMs: null,
}

describe('decideReconcile', () => {
  it('does nothing when the broker answered', () => {
    expect(decideReconcile({ ...DEAD, healthy: true })).toEqual({
      action: 'none',
      reason: 'healthy',
    })
  })

  it('starts the stack when the broker is dead', () => {
    expect(decideReconcile(DEAD)).toEqual({ action: 'start', reason: 'broker-down' })
  })

  it('does nothing when reconciliation is switched off', () => {
    expect(decideReconcile({ ...DEAD, enabled: false })).toEqual({
      action: 'none',
      reason: 'disabled',
    })
  })

  it('never starts anything in team mode — the spawner owns that broker', () => {
    expect(decideReconcile({ ...DEAD, teamMode: true })).toEqual({
      action: 'none',
      reason: 'team-mode',
    })
  })

  it('does nothing when no start command was baked in at install time', () => {
    expect(decideReconcile({ ...DEAD, startCommandConfigured: false })).toEqual({
      action: 'none',
      reason: 'no-start-command',
    })
  })

  it('waits instead of starting when a peer session is already starting the stack', () => {
    expect(decideReconcile({ ...DEAD, lockAgeMs: 1_000 })).toEqual({
      action: 'wait',
      reason: 'peer-starting',
    })
  })

  it('ignores a STALE lock — a session that died mid-start must not wedge the next one', () => {
    expect(decideReconcile({ ...DEAD, lockAgeMs: DEFAULT_RECONCILE_LOCK_TTL_MS + 1 })).toEqual({
      action: 'start',
      reason: 'broker-down',
    })
  })

  it('treats a lock exactly at the TTL as stale (boundary)', () => {
    expect(decideReconcile({ ...DEAD, lockAgeMs: DEFAULT_RECONCILE_LOCK_TTL_MS }).action).toBe(
      'start',
    )
  })

  it('health beats every other consideration — a live, supervised broker is never touched', () => {
    for (const enabled of [true, false]) {
      for (const teamMode of [true, false]) {
        expect(decideReconcile({ ...DEAD, healthy: true, enabled, teamMode }).action).toBe('none')
      }
    }
  })

  // 2026-12-09: the supervision root died with the Copilot session that
  // started it. An unsupervised broker kept answering /api/health, so every
  // later session called the stack healthy and no child broker ever came back.
  it('starts the supervision root when the broker answers but nothing supervises it', () => {
    expect(decideReconcile({ ...DEAD, healthy: true, supervisorAlive: false })).toEqual({
      action: 'start',
      reason: 'supervisor-down',
    })
  })

  it('a dead supervisor still respects the kill-switch, team mode and a peer start', () => {
    const unsupervised = { ...DEAD, healthy: true, supervisorAlive: false }
    expect(decideReconcile({ ...unsupervised, enabled: false }).reason).toBe('disabled')
    expect(decideReconcile({ ...unsupervised, teamMode: true }).reason).toBe('team-mode')
    expect(decideReconcile({ ...unsupervised, lockAgeMs: 1_000 }).action).toBe('wait')
  })
})

describe('supervisionRootAlive', () => {
  const LIVE: SupervisorPidfileState = {
    pid: 4242,
    pidAlive: true,
    heartbeatMs: 10_000,
    leaseAgeMs: 2_000,
  }

  it('is alive while the pid runs and its lease is fresh', () => {
    expect(supervisionRootAlive(LIVE)).toBe(true)
  })

  it('is dead with no pidfile, or when the recorded pid is gone', () => {
    expect(supervisionRootAlive({ ...LIVE, pid: null, pidAlive: false })).toBe(false)
    expect(supervisionRootAlive({ ...LIVE, pidAlive: false })).toBe(false)
  })

  it('is dead when the lease lapsed — the pid now belongs to someone else', () => {
    expect(supervisionRootAlive({ ...LIVE, leaseAgeMs: 10 * 60_000 })).toBe(false)
  })

  it('trusts liveness alone for a holder that keeps no lease (older builds)', () => {
    expect(supervisionRootAlive({ ...LIVE, heartbeatMs: null, leaseAgeMs: 10 * 60_000 })).toBe(true)
  })
})

describe('buildDetachedCommandLine', () => {
  it('quotes every token and appends the log redirection', () => {
    expect(
      buildDetachedCommandLine(
        'C:\\Program Files (x86)\\node\\node.exe',
        ['C:\\scns\\dist\\cli.js', 'watchdog', 'run'],
        'C:\\Users\\jh\\.scns\\logs\\watchdog.log',
      ),
    ).toBe(
      'cmd.exe /d /s /c ""C:\\Program Files (x86)\\node\\node.exe" "C:\\scns\\dist\\cli.js" ' +
        '"watchdog" "run" >> "C:\\Users\\jh\\.scns\\logs\\watchdog.log" 2>&1"',
    )
  })

  it('discards output when no log is configured', () => {
    expect(buildDetachedCommandLine('node', ['a.js'], null)).toBe(
      'cmd.exe /d /s /c ""node" "a.js" >> NUL 2>&1"',
    )
  })

  it('doubles a trailing backslash so it cannot escape the closing quote', () => {
    expect(buildDetachedCommandLine('node', ['C:\\dir\\'], null)).toBe(
      'cmd.exe /d /s /c ""node" "C:\\dir\\\\" >> NUL 2>&1"',
    )
  })

  it('refuses tokens cmd.exe would reinterpret, rather than mangle them', () => {
    for (const bad of ['has"quote', '100%', 'two\nlines']) {
      expect(buildDetachedCommandLine('node', [bad], null)).toBeNull()
    }
    expect(buildDetachedCommandLine('node', ['a.js'], 'C:\\%TEMP%\\w.log')).toBeNull()
  })
})

describe('buildWmiCreateScript / parseWmiCreateOutput', () => {
  it('creates the process through WMI, hidden, with the command line as a literal', () => {
    const script = buildWmiCreateScript(`cmd.exe /d /s /c ""C:\\it's\\node.exe""`)
    expect(script).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create')
    expect(script).toContain('ShowWindow = [uint16]0')
    expect(script).toContain(`'cmd.exe /d /s /c ""C:\\it''s\\node.exe""'`)
  })

  it('reads the pid only from a successful Create', () => {
    expect(parseWmiCreateOutput('0 1234')).toEqual({ ok: true, pid: 1234, returnValue: 0 })
    expect(parseWmiCreateOutput('9 0')).toEqual({ ok: false, pid: null, returnValue: 9 })
    expect(parseWmiCreateOutput('')).toEqual({ ok: false, pid: null, returnValue: null })
  })
})

// ── anti-drift: the emitted runtime must agree with the TS core ──────

describe('reconcileRuntimeJs', () => {
  it('emits a self-contained decideReconcile function', () => {
    const js = reconcileRuntimeJs()
    expect(js).toContain('function decideReconcile')
    expect(js).not.toContain('import ')
    expect(js).not.toContain('require(')
  })

  it('agrees with the TypeScript core across the entire input space', () => {
    const js = reconcileRuntimeJs()
    const emitted = new Function(`${js}; return decideReconcile;`)() as typeof decideReconcile

    const lockAges = [
      null,
      0,
      1_000,
      DEFAULT_RECONCILE_LOCK_TTL_MS,
      DEFAULT_RECONCILE_LOCK_TTL_MS + 1,
    ]
    let cases = 0
    for (const healthy of [true, false]) {
      for (const supervisorAlive of [true, false]) {
        for (const enabled of [true, false]) {
          for (const teamMode of [true, false]) {
            for (const startCommandConfigured of [true, false]) {
              for (const lockAgeMs of lockAges) {
                const state: ReconcileState = {
                  healthy,
                  supervisorAlive,
                  enabled,
                  teamMode,
                  startCommandConfigured,
                  lockAgeMs,
                }
                expect(emitted(state)).toEqual(decideReconcile(state))
                cases += 1
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(2 * 2 * 2 * 2 * 2 * lockAges.length)
  })

  it('emits supervision and launch helpers that agree with the TypeScript core', () => {
    const emitted = new Function(
      `${reconcileRuntimeJs()}; return { supervisionRootAlive, buildDetachedCommandLine, buildWmiCreateScript, parseWmiCreateOutput };`,
    )() as {
      supervisionRootAlive: typeof supervisionRootAlive
      buildDetachedCommandLine: typeof buildDetachedCommandLine
      buildWmiCreateScript: typeof buildWmiCreateScript
      parseWmiCreateOutput: typeof parseWmiCreateOutput
    }

    for (const pid of [null, 4242]) {
      for (const pidAlive of [true, false]) {
        for (const heartbeatMs of [null, 1_000, 10_000, 60_000]) {
          for (const leaseAgeMs of [null, 0, 29_999, 30_001, 39_999, 40_001, 240_001]) {
            const state: SupervisorPidfileState = { pid, pidAlive, heartbeatMs, leaseAgeMs }
            expect(emitted.supervisionRootAlive(state)).toBe(supervisionRootAlive(state))
          }
        }
      }
    }

    const lines: Array<[string, string[], string | null]> = [
      ['C:\\Program Files\\node.exe', ['C:\\scns\\cli.js', 'watchdog', 'run'], 'C:\\l\\w.log'],
      ['node', ['C:\\dir\\', 'x y'], null],
      ['node', ['100%'], null],
      ['node', ['a"b'], 'C:\\l\\w.log'],
      ['node', ['ok'], 'C:\\%T%\\w.log'],
    ]
    for (const [command, args, log] of lines) {
      expect(emitted.buildDetachedCommandLine(command, args, log)).toBe(
        buildDetachedCommandLine(command, args, log),
      )
    }

    for (const cl of [`cmd.exe /c "x"`, `it's`, `''`]) {
      expect(emitted.buildWmiCreateScript(cl)).toBe(buildWmiCreateScript(cl))
    }

    for (const out of ['0 1234', ' 0 77 ', '9 0', '0 0', '', 'garbage', '2']) {
      expect(emitted.parseWmiCreateOutput(out)).toEqual(parseWmiCreateOutput(out))
    }
  })
})
