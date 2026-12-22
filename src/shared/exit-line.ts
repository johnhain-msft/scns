/**
 * Synchronous broker exit line (fix g).
 *
 * Every broker installs a `process.on('exit')` hook that writes one single-line
 * record straight to fd 1 via `fs.writeSync` — bypassing async log buffers so
 * even an abrupt `process.exit(code)` leaves a durable trail in `child.log` /
 * `broker.log`.
 *
 * An external hard kill (`TerminateProcess` / `SIGKILL`) NEVER runs Node's
 * `exit` event, so the presence or absence of a matching exit line in the tail
 * of `child.log` distinguishes a self-exit (and names its last recorded reason)
 * from an outside kill.
 */

import { closeSync, fstatSync, openSync, readSync, writeSync as fsWriteSync } from 'node:fs'

export const EXIT_LINE_PREFIX = '[scns:exit] '
export const EXIT_LINE_TAIL_BYTES = 8_192

export interface ExitLinePayload {
  readonly time: string
  readonly pid: number
  readonly code: number
  readonly uptimeSec: number
  readonly reason: string | null
}

let lastExitReason: string | null = null
let defaultInstalled = false

/** Record the last known reason this process is exiting (single-line sanitized). */
export function recordExitReason(reason: string): void {
  const sanitized = reason.replace(/[\r\n]+/g, ' ').trim()
  lastExitReason = sanitized === '' ? null : sanitized
}

export function getLastExitReason(): string | null {
  return lastExitReason
}

/** Reset recorded exit reason (tests). */
export function resetExitReason(): void {
  lastExitReason = null
}

/** Format a single-line exit record ending with `\n`. */
export function formatExitLine(payload: ExitLinePayload): string {
  return `${EXIT_LINE_PREFIX}${JSON.stringify(payload)}\n`
}

/** Parse a formatted exit line back into its structured payload, or null. */
export function parseExitLine(line: string): ExitLinePayload | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith(EXIT_LINE_PREFIX)) return null
  try {
    const parsed = JSON.parse(trimmed.slice(EXIT_LINE_PREFIX.length)) as Partial<ExitLinePayload>
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.time !== 'string' ||
      typeof parsed.pid !== 'number' ||
      typeof parsed.code !== 'number' ||
      typeof parsed.uptimeSec !== 'number'
    ) {
      return null
    }
    return {
      time: parsed.time,
      pid: parsed.pid,
      code: parsed.code,
      uptimeSec: parsed.uptimeSec,
      reason: typeof parsed.reason === 'string' ? parsed.reason : null,
    }
  } catch {
    return null
  }
}

export interface InstallBrokerExitLineOptions {
  readonly fd?: number
  readonly writeSync?: typeof fsWriteSync
  readonly now?: () => Date
  readonly uptime?: () => number
  readonly pid?: number
}

/**
 * Install the synchronous `process.on('exit')` writer.
 * Calling with no arguments is idempotent across the process lifetime.
 * Returns an uninstall function (primarily for tests).
 */
export function installBrokerExitLine(options?: InstallBrokerExitLineOptions): () => void {
  const isDefault = options === undefined
  if (isDefault && defaultInstalled) {
    return () => {}
  }

  const fd = options?.fd ?? 1
  const write = options?.writeSync ?? fsWriteSync
  const now = options?.now ?? (() => new Date())
  const uptime = options?.uptime ?? (() => process.uptime())
  const pid = options?.pid ?? process.pid

  const onExit = (code: number): void => {
    const line = formatExitLine({
      time: now().toISOString(),
      pid,
      code,
      uptimeSec: Math.round(uptime() * 1000) / 1000,
      reason: lastExitReason,
    })
    try {
      write(fd, line)
    } catch {
      /* stdout may already be closed or broken pipe */
    }
  }

  process.on('exit', onExit)
  if (isDefault) defaultInstalled = true

  return () => {
    process.off('exit', onExit)
    if (isDefault) defaultInstalled = false
  }
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

export interface ReadExitLineOptions {
  /** Only match an exit line emitted by this exact PID. */
  readonly pid?: number | undefined
  /** Bytes to read from the tail of the log file (default 8 KB). */
  readonly tailBytes?: number
}

/**
 * Read the last `tailBytes` (default 8 KB) of `logPath` and return the newest
 * `[scns:exit]` line (filtered by `pid` when supplied), or `null` if absent
 * or unreadable. Never throws.
 */
export function readLastExitLine(logPath: string, options?: ReadExitLineOptions): string | null {
  const tailBytes = options?.tailBytes ?? EXIT_LINE_TAIL_BYTES
  let fd: number | null = null
  try {
    fd = openSync(logPath, 'r')
    const { size } = fstatSync(fd)
    if (size <= 0) return null
    const start = Math.max(0, size - tailBytes)
    const length = size - start
    const buffer = Buffer.alloc(length)
    const bytesRead = readSync(fd, buffer, 0, length, start)
    const text = buffer.subarray(0, bytesRead).toString('utf-8').replace(ANSI_ESCAPE_RE, '')
    const lines = text.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]!.trim()
      if (!trimmed.startsWith(EXIT_LINE_PREFIX)) continue
      if (options?.pid !== undefined) {
        const parsed = parseExitLine(trimmed)
        if (parsed === null || parsed.pid !== options.pid) continue
      }
      return trimmed
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}
