/**
 * Issue #61 — broker pidfile.
 *
 * launchd owns the broker process on macOS, so the supervisor never needed to
 * ask "which pid is the broker?". The external watchdog does: to restart a
 * *hung* broker on a platform with no service manager it must stop the old
 * process before spawning a new one, and Node has no portable way to map a
 * listening port back to a pid.
 *
 * So the broker records itself. The file is best-effort bookkeeping, never a
 * lock: every failure path degrades to "no pid known", which the restarter
 * treats as "nothing to stop".
 *
 * Caveat, deliberately not papered over: a pid can be recycled by the OS after
 * an abrupt death. `startedAt` and `execPath` are recorded so a caller can add
 * corroboration, and `readLiveBrokerPid` refuses to hand back the caller's own
 * pid, but this is a developer-tool heuristic and not a guarantee.
 *
 * The corroboration is now real (2026-12-09: a dead watchdog's pid was handed
 * to an unrelated tool shell within hours, and every successor exited "already
 * supervising"). Asking the OS when a pid's process started is the identity
 * test, but on Windows it costs a PowerShell launch (~1s), too much for a probe
 * that runs every few seconds. So holders that can, keep a LEASE: they refresh
 * the file's mtime every `heartbeatMs`, a fresh lease is trusted cheaply, and
 * the start-time check runs only when a lease lapses or a caller asks for it.
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  type PathLike,
} from 'node:fs'
import { dirname, join } from 'node:path'

export interface BrokerPidRecord {
  readonly pid: number
  readonly port: number
  /** Epoch ms — lets a caller reject a pid that predates the record. */
  readonly startedAt: number
  /** Interpreter that ran the broker, for corroboration and diagnostics. */
  readonly execPath: string
  /**
   * Lease interval. When present the holder refreshes the file's mtime at least
   * this often (`heartbeatPidfile`); absent on records from holders that do not.
   */
  readonly heartbeatMs?: number
}

/** How often a supervisor refreshes its pidfile lease. */
export const DEFAULT_PIDFILE_HEARTBEAT_MS = 10_000
/** Beats a holder may miss before its lease lapses. */
export const PIDFILE_LEASE_MISSED_BEATS = 4
/** Floor on lease staleness, so a short heartbeat never makes a hair trigger. */
export const PIDFILE_LEASE_FLOOR_MS = 30_000

/** Age at which a lease has lapsed: four missed beats, never under 30s. */
export function pidfileLeaseStaleAfterMs(heartbeatMs: number): number {
  return Math.max(heartbeatMs * PIDFILE_LEASE_MISSED_BEATS, PIDFILE_LEASE_FLOOR_MS)
}

/** Clock slack between a process's start and the record its holder wrote. */
const PID_REUSE_TOLERANCE_MS = 2_000

/** `<scnsHome>/.scns/run/<name>.pid` — one place for every runtime pidfile. */
export function runPidfilePath(scnsHome: string, name: string): string {
  return join(scnsHome, '.scns', 'run', `${name}.pid`)
}

/** `<scnsHome>/.scns/run/broker-<port>.pid` — per-port so child brokers never collide. */
export function brokerPidfilePath(scnsHome: string, port: number): string {
  return runPidfilePath(scnsHome, `broker-${port}`)
}

/**
 * `<scnsHome>/.scns/run/watchdog-<port>.pid`.
 *
 * The supervision root must be a singleton: two watchdogs polling the same
 * broker would both decide to restart it, and the second restart would land on
 * a broker the first one just started. Per-port because a watchdog supervises
 * exactly one broker.
 */
export function watchdogPidfilePath(scnsHome: string, port: number): string {
  return runPidfilePath(scnsHome, `watchdog-${port}`)
}

/** Write the record, creating parents. Never throws — bookkeeping must not break startup. */
export function writeBrokerPidfile(path: string, record: BrokerPidRecord): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(record), 'utf-8')
  } catch {
    /* best-effort: a restarter simply won't find a pid to stop */
  }
}

/** Read the record. Returns null for missing, unreadable, malformed or pid-less content. */
export function readBrokerPidfile(path: string): BrokerPidRecord | null {
  let raw: string
  try {
    if (!existsSync(path)) return null
    raw = readFileSync(path, 'utf-8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const r = parsed as Partial<BrokerPidRecord>
  if (typeof r.pid !== 'number' || !Number.isInteger(r.pid) || r.pid <= 0) return null
  const heartbeatMs =
    typeof r.heartbeatMs === 'number' && Number.isFinite(r.heartbeatMs) && r.heartbeatMs > 0
      ? r.heartbeatMs
      : undefined
  return {
    pid: r.pid,
    port: typeof r.port === 'number' ? r.port : 0,
    startedAt: typeof r.startedAt === 'number' ? r.startedAt : 0,
    execPath: typeof r.execPath === 'string' ? r.execPath : '',
    ...(heartbeatMs !== undefined ? { heartbeatMs } : {}),
  }
}

/** Delete the pidfile. Idempotent and non-throwing. */
export function removeBrokerPidfile(path: string): void {
  try {
    rmSync(path as PathLike, { force: true })
  } catch {
    /* ignore */
  }
}

export type KillProbe = (pid: number, signal: number | NodeJS.Signals) => void

/**
 * Liveness probe via signal 0. EPERM means the process EXISTS but belongs to
 * another user — treating that as "dead" would let a restarter spawn a second
 * broker onto a still-bound port.
 */
export function isProcessAlive(pid: number, kill: KillProbe = process.kill): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * When the process now holding `pid` started (epoch ms), or null when the OS
 * cannot say. Null always degrades to the old liveness-only behaviour.
 *
 * win32 asks WMI/CIM (`Win32_Process`, one PowerShell launch, ~1s — readable
 * even for SYSTEM/elevated processes without admin); linux reads /proc; darwin
 * parses `ps -o lstart=`. Other platforms return null.
 */
export function processStartTimeMs(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    if (platform === 'win32') {
      // Query WMI/CIM rather than .NET Process.StartTime: GetProcessById().StartTime
      // fails with Access Denied for SYSTEM/service/elevated processes (svchost,
      // lsass, WmiPrvSE) when called without admin rights, whereas CIM Win32_Process
      // returns CreationDate for those processes under a standard user token.
      const res = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}' -Property CreationDate; if ($p -and $p.CreationDate) { [Console]::Out.Write($p.CreationDate.ToUniversalTime().ToString('o')) }`,
        ],
        { encoding: 'utf-8', windowsHide: true, timeout: 15_000 },
      )
      if (res.status !== 0) return null
      const started = Date.parse(res.stdout.trim())
      return Number.isFinite(started) ? started : null
    }
    if (platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
      // `comm` may contain spaces and parens; fields resume after the LAST ')'.
      // That remainder starts at field 3, so starttime (field 22) is index 19.
      const startTicks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
      const btimeLine = readFileSync('/proc/stat', 'utf-8')
        .split('\n')
        .find((line) => line.startsWith('btime '))
      const bootSeconds = btimeLine ? Number(btimeLine.split(/\s+/)[1]) : Number.NaN
      if (!Number.isFinite(startTicks) || !Number.isFinite(bootSeconds)) return null
      // USER_HZ is 100 on every mainstream Linux ABI.
      return bootSeconds * 1000 + startTicks * 10
    }
    if (platform === 'darwin') {
      // There is no /proc, and the kernel's real start time (proc_pidinfo) needs
      // a native binding. `ps -o lstart=` is the portable read, and unlike
      // win32's ~1s PowerShell launch it costs a ~5ms spawn, so no lease
      // fast-path is needed to keep it off the every-few-seconds probe. It is
      // readable for processes this user does not own (verified against pid 1).
      const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 15_000,
      })
      // A dead pid exits 1 with empty stdout; a missing `ps` leaves status null.
      if (res.status !== 0) return null
      // Local time with no zone ("Wed Dec 30 10:32:52 2026"), which is what ps
      // printed, so Date.parse's local reading is correct. The one-second
      // granularity sits inside PID_REUSE_TOLERANCE_MS, so reuse is still caught.
      const started = Date.parse(res.stdout.trim())
      return Number.isFinite(started) ? started : null
    }
  } catch {
    return null
  }
  return null
}

/**
 * True when the live process holding `record.pid` started after the record was
 * written — i.e. the recorded holder died and the OS reused its pid. A record
 * without `startedAt`, or an unknown start time, is never called recycled.
 */
export function isRecycledPid(
  record: BrokerPidRecord,
  startTimeOf: (pid: number) => number | null = processStartTimeMs,
): boolean {
  if (record.startedAt <= 0) return false
  const started = startTimeOf(record.pid)
  return started !== null && started > record.startedAt + PID_REUSE_TOLERANCE_MS
}

/**
 * Refresh the lease — only while the file still names `pid`, so a holder that
 * lost its claim can never keep a successor's record alive. Never throws.
 */
export function heartbeatPidfile(path: string, pid: number, nowMs: number = Date.now()): boolean {
  const record = readBrokerPidfile(path)
  if (record === null || record.pid !== pid) return false
  try {
    const at = new Date(nowMs)
    utimesSync(path, at, at)
    return true
  } catch {
    return false
  }
}

export interface LiveHolderOptions {
  /**
   * Ask the OS when the pid's process started even though its lease looks fresh.
   * For one-off decisions — claiming a singleton, picking a pid to kill — where
   * a recycled pid would do real damage and a slow answer costs nothing.
   */
  readonly verifyIdentity?: boolean
  readonly startTimeOf?: (pid: number) => number | null
  readonly now?: () => number
}

/**
 * The pid of a broker that is actually running, or null.
 *
 * Self-cleaning: a pidfile whose process is gone — or whose pid now belongs to
 * some other process — is removed, so a crashed holder leaves no trap for the
 * next restart. Refuses to return `selfPid`: the watchdog must never be handed
 * its own pid to kill.
 */
export function readLiveBrokerPid(
  path: string,
  kill: KillProbe = process.kill,
  selfPid: number = process.pid,
  options: LiveHolderOptions = {},
): number | null {
  const record = readBrokerPidfile(path)
  if (record === null) return null
  if (record.pid === selfPid) return null
  if (!isProcessAlive(record.pid, kill)) {
    removeBrokerPidfile(path)
    return null
  }
  const now = options.now ?? Date.now
  const leaseLapsed =
    record.heartbeatMs !== undefined &&
    leaseAgeMs(path, now) > pidfileLeaseStaleAfterMs(record.heartbeatMs)
  if (
    (options.verifyIdentity === true || leaseLapsed) &&
    isRecycledPid(record, options.startTimeOf)
  ) {
    removeBrokerPidfile(path)
    return null
  }
  // A lapsed lease on a GENUINE holder — or when the OS lookup transiently
  // fails — keeps the pidfile rather than risking two concurrent supervisors.
  // On Windows, CIM reads CreationDate even for SYSTEM/PPL processes, so real
  // recycled pids are caught by `isRecycledPid` above.
  return record.pid
}

function leaseAgeMs(path: string, now: () => number): number {
  try {
    return now() - statSync(path).mtimeMs
  } catch {
    return Number.POSITIVE_INFINITY
  }
}
