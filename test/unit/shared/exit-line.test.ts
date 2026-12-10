import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  EXIT_LINE_PREFIX,
  EXIT_LINE_TAIL_BYTES,
  formatExitLine,
  getLastExitReason,
  installBrokerExitLine,
  parseExitLine,
  readLastExitLine,
  recordExitReason,
  resetExitReason,
} from '../../../src/shared/exit-line.js'

const EXIT_LINE_MODULE_URL = pathToFileURL(resolve('src/shared/exit-line.ts')).href

describe('exit-line', () => {
  beforeEach(() => {
    resetExitReason()
  })

  afterEach(() => {
    resetExitReason()
  })

  it('tracks the last recorded reason and collapses newlines to a single line', () => {
    expect(getLastExitReason()).toBeNull()
    recordExitReason('fatal:uncaughtException\nEPERM: watch')
    expect(getLastExitReason()).toBe('fatal:uncaughtException EPERM: watch')
    recordExitReason('signal:SIGTERM')
    expect(getLastExitReason()).toBe('signal:SIGTERM')
  })

  it('formats and parses a synchronous exit line with time, pid, code, uptime, and reason', () => {
    const line = formatExitLine({
      time: '2026-12-10T21:00:00.000Z',
      pid: 4321,
      code: 1,
      uptimeSec: 12.34,
      reason: 'self-heal:memory',
    })
    expect(line.startsWith(EXIT_LINE_PREFIX)).toBe(true)
    expect(line.endsWith('\n')).toBe(true)
    expect(line.trim().includes('\n')).toBe(false)

    const parsed = parseExitLine(line)
    expect(parsed).toEqual({
      time: '2026-12-10T21:00:00.000Z',
      pid: 4321,
      code: 1,
      uptimeSec: 12.34,
      reason: 'self-heal:memory',
    })
  })

  it('installBrokerExitLine writes synchronously via writeSync on process exit', () => {
    const writes: Array<[number, string]> = []
    recordExitReason('signal:SIGINT')
    const uninstall = installBrokerExitLine({
      fd: 1,
      writeSync: ((fd: number, data: string) => {
        writes.push([fd, data])
        return Buffer.byteLength(data)
      }) as typeof import('node:fs').writeSync,
      now: () => new Date('2026-12-10T21:00:00.000Z'),
      uptime: () => 42.5,
      pid: 9876,
    })

    try {
      const listeners = process.listeners('exit')
      const handler = listeners.at(-1)!
      handler(3)
      expect(writes).toHaveLength(1)
      expect(writes[0]![0]).toBe(1)
      const parsed = parseExitLine(writes[0]![1])
      expect(parsed).toEqual({
        time: '2026-12-10T21:00:00.000Z',
        pid: 9876,
        code: 3,
        uptimeSec: 42.5,
        reason: 'signal:SIGINT',
      })
    } finally {
      uninstall()
    }
  })

  describe('readLastExitLine', () => {
    let dir: string

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'scns-exit-line-'))
    })

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('returns null when the log file is missing or has no exit line', () => {
      expect(readLastExitLine(join(dir, 'missing.log'))).toBeNull()
      const log = join(dir, 'plain.log')
      writeFileSync(log, 'hello\nworld\n', 'utf-8')
      expect(readLastExitLine(log)).toBeNull()
    })

    it('reads only the last 8 KB tail and still finds an exit line after >8 KB of noise', () => {
      expect(EXIT_LINE_TAIL_BYTES).toBe(8192)
      const log = join(dir, 'child.log')
      const oldLine = formatExitLine({
        time: '2026-12-10T10:00:00.000Z',
        pid: 1111,
        code: 1,
        uptimeSec: 10,
        reason: 'old',
      })
      const noise = 'x'.repeat(12_000) + '\n'
      const freshLine = formatExitLine({
        time: '2026-12-10T11:00:00.000Z',
        pid: 2222,
        code: 1,
        uptimeSec: 20,
        reason: 'fatal:Uncaught exception: boom',
      })
      writeFileSync(log, oldLine + noise + freshLine, 'utf-8')

      // Old line is beyond the 8 KB tail
      expect(readLastExitLine(log, { pid: 1111 })).toBeNull()
      // Fresh line inside the 8 KB tail is returned
      expect(readLastExitLine(log, { pid: 2222 })).toBe(freshLine.trim())
    })

    it('does not misattribute an earlier pid exit line when a later pid died silently', () => {
      const log = join(dir, 'child.log')
      const priorExit = formatExitLine({
        time: '2026-12-10T10:00:00.000Z',
        pid: 1001,
        code: 0,
        uptimeSec: 300,
        reason: 'signal:SIGTERM',
      })
      writeFileSync(log, priorExit + 'new child booted\n', 'utf-8')

      // pid 2002 was killed externally and left no exit line
      expect(readLastExitLine(log, { pid: 2002 })).toBeNull()
      // pid 1001 still matches when asked for 1001
      expect(readLastExitLine(log, { pid: 1001 })).toBe(priorExit.trim())
    })
  })

  describe('real spawned child processes', () => {
    let dir: string

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'scns-exit-child-'))
    })

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    it('a spawned node child calling process.exit(3) leaves the synchronous exit line', () => {
      const logPath = join(dir, 'child.log')
      const script = join(dir, 'exit-self.mjs')
      writeFileSync(
        script,
        `import { installBrokerExitLine, recordExitReason } from ${JSON.stringify(EXIT_LINE_MODULE_URL)};
installBrokerExitLine();
recordExitReason("startup-failure: EADDRINUSE");
process.exit(3);
`,
        'utf-8',
      )

      const fd = openSync(logPath, 'a')
      let res: ReturnType<typeof spawnSync>
      try {
        res = spawnSync(process.execPath, ['--import', 'tsx', script], {
          stdio: ['ignore', fd, fd],
          windowsHide: true,
          timeout: 30_000,
        })
      } finally {
        closeSync(fd)
      }

      expect(res.status).toBe(3)
      const line = readLastExitLine(logPath, { pid: res.pid })
      expect(line).not.toBeNull()
      const parsed = parseExitLine(line!)
      expect(parsed).toMatchObject({
        pid: res.pid,
        code: 3,
        reason: 'startup-failure: EADDRINUSE',
      })
      expect(typeof parsed!.time).toBe('string')
      expect(parsed!.uptimeSec).toBeGreaterThanOrEqual(0)
    }, 30_000)

    it('a spawned node child killed from outside leaves no exit line', async () => {
      const logPath = join(dir, 'child.log')
      const readyFile = join(dir, 'ready')
      const script = join(dir, 'stay-alive.mjs')
      writeFileSync(
        script,
        `import { writeFileSync } from "node:fs";
import { installBrokerExitLine } from ${JSON.stringify(EXIT_LINE_MODULE_URL)};
installBrokerExitLine();
writeFileSync(${JSON.stringify(readyFile)}, "ready");
setInterval(() => {}, 1000);
`,
        'utf-8',
      )

      const fd = openSync(logPath, 'a')
      const child = spawn(process.execPath, ['--import', 'tsx', script], {
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      })
      closeSync(fd)

      const pid = child.pid!
      const exitPromise = new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit())
      })

      // Wait for child to install the exit hook and write the ready sentinel
      const deadline = Date.now() + 20_000
      const { existsSync } = await import('node:fs')
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(existsSync(readyFile)).toBe(true)

      // External hard kill (SIGKILL calls TerminateProcess on Windows)
      child.kill('SIGKILL')
      await exitPromise

      expect(readLastExitLine(logPath, { pid })).toBeNull()
    }, 30_000)
  })
})
