/**
 * Issue #61, option A — session-start reconciliation.
 *
 * The SCNS extension already resolves a broker at every Copilot session start.
 * That made it the obvious place to notice the stack is DEAD, because the
 * startup banner reports the *resolved route*, not a liveness probe: a session
 * with a dead broker looked healthy, silently fell back to `global:fallback`,
 * and had its memory writes refused.
 *
 * Reconciliation is the long-tail half of the fix. The external watchdog
 * (option B) covers a crash during a logged-in session; this covers the host
 * that has not seen a logon in days, because a Copilot session is the only
 * unprivileged, high-frequency trigger left.
 *
 * The decision is kept pure and lives here once. The generated extension is a
 * standalone `.mjs` that cannot import from `src/`, so the runtime copy is
 * EMITTED from this module by `reconcileRuntimeJs()` and cross-checked against
 * `decideReconcile` over the full input space in the unit test.
 */

import {
  PIDFILE_LEASE_FLOOR_MS,
  PIDFILE_LEASE_MISSED_BEATS,
} from '../broker/services/broker-pidfile.js'

/** How long a peer session's start-lock is trusted before it is treated as stale. */
export const DEFAULT_RECONCILE_LOCK_TTL_MS = 60_000
/** How long to wait for a started stack to answer /api/health before giving up. */
export const DEFAULT_RECONCILE_READY_TIMEOUT_MS = 20_000
/** Poll interval while waiting for readiness. */
export const DEFAULT_RECONCILE_POLL_MS = 500
/** Health probe timeout. Short: a session start must not stall on a wedged broker. */
export const DEFAULT_RECONCILE_PROBE_TIMEOUT_MS = 2_000
/** Timeout for the WMI Win32_Process.Create PowerShell helper on Windows. */
export const DEFAULT_RECONCILE_WMI_TIMEOUT_MS = 30_000

export type ReconcileAction = 'none' | 'start' | 'wait'

export interface ReconcileState {
  /** True when the global broker answered a health probe with any HTTP status. */
  readonly healthy: boolean
  /** True when a live supervision root owns the stack (or none is monitored). */
  readonly supervisorAlive: boolean
  /** Reconciliation enabled for this install (baked in, env-overridable). */
  readonly enabled: boolean
  /** SCNS_BROKER_URL is pinned — a supervisor owns this broker, hands off. */
  readonly teamMode: boolean
  /** A start command was baked in at install time. */
  readonly startCommandConfigured: boolean
  /** Age of a peer session's start-lock in ms, or null when no lock is held. */
  readonly lockAgeMs: number | null
}

export interface ReconcileDecision {
  readonly action: ReconcileAction
  readonly reason: string
}

export interface SupervisorPidfileState {
  readonly pid: number | null
  readonly pidAlive: boolean
  readonly heartbeatMs: number | null
  readonly leaseAgeMs: number | null
}

export interface WmiCreateResult {
  readonly ok: boolean
  readonly pid: number | null
  readonly returnValue: number | null
}

/**
 * Decide what a starting session should do about the global broker and its
 * supervision root.
 *
 * Order matters and is load-bearing:
 *   healthy + supervised — a live, supervised broker is never touched.
 *   disabled             — operator opt-out beats everything that could spawn.
 *   team mode            — SCNS_BROKER_URL means a supervisor already owns a broker.
 *   no command           — nothing to start; say so rather than failing obscurely.
 *   peer lock            — another session is mid-start; wait rather than race it.
 */
export function decideReconcile(
  state: ReconcileState,
  lockTtlMs: number = DEFAULT_RECONCILE_LOCK_TTL_MS,
): ReconcileDecision {
  if (state.healthy && state.supervisorAlive) return { action: 'none', reason: 'healthy' }
  if (!state.enabled) return { action: 'none', reason: 'disabled' }
  if (state.teamMode) return { action: 'none', reason: 'team-mode' }
  if (!state.startCommandConfigured) return { action: 'none', reason: 'no-start-command' }
  if (state.lockAgeMs !== null && state.lockAgeMs < lockTtlMs) {
    return { action: 'wait', reason: 'peer-starting' }
  }
  return { action: 'start', reason: state.healthy ? 'supervisor-down' : 'broker-down' }
}

/**
 * True when the supervision root recorded in a pidfile is alive and its lease
 * (when recorded) has not lapsed. A lapsed lease indicates the holder died and
 * its PID may have been reused by an unrelated process.
 */
export function supervisionRootAlive(state: SupervisorPidfileState): boolean {
  if (state.pid === null || state.pid <= 0 || !state.pidAlive) return false
  if (
    state.heartbeatMs !== null &&
    state.heartbeatMs > 0 &&
    state.leaseAgeMs !== null &&
    state.leaseAgeMs >
      Math.max(state.heartbeatMs * PIDFILE_LEASE_MISSED_BEATS, PIDFILE_LEASE_FLOOR_MS)
  ) {
    return false
  }
  return true
}

const UNSAFE_CMD_CHARS = /["%\r\n]/

function quoteCmdToken(token: string): string | null {
  if (UNSAFE_CMD_CHARS.test(token)) return null
  const escaped = token.replace(/\\+$/, (m) => m + m)
  return `"${escaped}"`
}

/**
 * Build a `cmd.exe /d /s /c "..."` command line that runs `command` with `args`
 * and redirects stdout/stderr to `logPath` (or `NUL` when null). Returns null
 * when any token contains characters `cmd.exe` would reinterpret (`"`, `%`,
 * CR, LF).
 */
export function buildDetachedCommandLine(
  command: string,
  args: readonly string[],
  logPath: string | null,
): string | null {
  const quotedParts: string[] = []
  for (const token of [command, ...args]) {
    const q = quoteCmdToken(token)
    if (q === null) return null
    quotedParts.push(q)
  }
  let redirect: string
  if (logPath === null) {
    redirect = '>> NUL 2>&1'
  } else {
    const qLog = quoteCmdToken(logPath)
    if (qLog === null) return null
    redirect = `>> ${qLog} 2>&1`
  }
  return `cmd.exe /d /s /c "${quotedParts.join(' ')} ${redirect}"`
}

/**
 * Build the PowerShell one-liner that invokes `Win32_Process.Create` via CIM
 * with `ShowWindow = 0` so the launched supervision root runs outside the
 * Copilot extension's kill-on-close Job Object.
 */
export function buildWmiCreateScript(commandLine: string): string {
  const literal = `'${commandLine.replace(/'/g, "''")}'`
  return [
    "$ErrorActionPreference = 'Stop'",
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${literal}; ProcessStartupInformation = $startup }`,
    "[Console]::Out.Write(('{0} {1}' -f $r.ReturnValue, $r.ProcessId))",
  ].join('; ')
}

/** Parse the `"<ReturnValue> <ProcessId>"` output from `buildWmiCreateScript`. */
export function parseWmiCreateOutput(text: string): WmiCreateResult {
  const match = text.trim().match(/^(\d+)(?:\s+(\d+))?$/)
  if (!match) return { ok: false, pid: null, returnValue: null }
  const returnValue = Number(match[1])
  const pid = match[2] !== undefined ? Number(match[2]) : null
  if (returnValue === 0 && pid !== null && pid > 0) {
    return { ok: true, pid, returnValue: 0 }
  }
  return { ok: false, pid: null, returnValue }
}

/**
 * The same decision and launch helpers as standalone JavaScript, for embedding
 * in the generated extension. Unit tests evaluate this and compare it with the
 * TypeScript functions above across the input space, so drift fails immediately.
 */
export function reconcileRuntimeJs(): string {
  return `function decideReconcile(state, lockTtlMs) {
  if (lockTtlMs === undefined) lockTtlMs = ${DEFAULT_RECONCILE_LOCK_TTL_MS};
  if (state.healthy && state.supervisorAlive) return { action: "none", reason: "healthy" };
  if (!state.enabled) return { action: "none", reason: "disabled" };
  if (state.teamMode) return { action: "none", reason: "team-mode" };
  if (!state.startCommandConfigured) return { action: "none", reason: "no-start-command" };
  if (state.lockAgeMs !== null && state.lockAgeMs < lockTtlMs) {
    return { action: "wait", reason: "peer-starting" };
  }
  return { action: "start", reason: state.healthy ? "supervisor-down" : "broker-down" };
}

function supervisionRootAlive(state) {
  if (state.pid === null || state.pid <= 0 || !state.pidAlive) return false;
  if (
    state.heartbeatMs !== null &&
    state.heartbeatMs > 0 &&
    state.leaseAgeMs !== null &&
    state.leaseAgeMs > Math.max(state.heartbeatMs * ${PIDFILE_LEASE_MISSED_BEATS}, ${PIDFILE_LEASE_FLOOR_MS})
  ) {
    return false;
  }
  return true;
}

function buildDetachedCommandLine(command, args, logPath) {
  var unsafe = /["%\\r\\n]/;
  function quote(token) {
    if (unsafe.test(token)) return null;
    return '"' + token.replace(/\\\\+$/, function (m) { return m + m; }) + '"';
  }
  var parts = [];
  var all = [command].concat(args);
  for (var i = 0; i < all.length; i++) {
    var q = quote(all[i]);
    if (q === null) return null;
    parts.push(q);
  }
  var redirect;
  if (logPath === null) {
    redirect = ">> NUL 2>&1";
  } else {
    var qLog = quote(logPath);
    if (qLog === null) return null;
    redirect = ">> " + qLog + " 2>&1";
  }
  return 'cmd.exe /d /s /c "' + parts.join(" ") + " " + redirect + '"';
}

function buildWmiCreateScript(commandLine) {
  var literal = "'" + commandLine.replace(/'/g, "''") + "'";
  return [
    "$ErrorActionPreference = 'Stop'",
    "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
    "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = " + literal + "; ProcessStartupInformation = $startup }",
    "[Console]::Out.Write(('{0} {1}' -f $r.ReturnValue, $r.ProcessId))",
  ].join("; ");
}

function parseWmiCreateOutput(text) {
  var match = text.trim().match(/^(\\d+)(?:\\s+(\\d+))?$/);
  if (!match) return { ok: false, pid: null, returnValue: null };
  var returnValue = Number(match[1]);
  var pid = match[2] !== undefined ? Number(match[2]) : null;
  if (returnValue === 0 && pid !== null && pid > 0) {
    return { ok: true, pid: pid, returnValue: 0 };
  }
  return { ok: false, pid: null, returnValue: returnValue };
}`
}

/**
 * Emit the synchronous `launchSupervisionRoot()` helper. On Windows it starts
 * the supervision root via WMI `Win32_Process.Create` so it escapes Copilot's
 * kill-on-close Job Object, falling back to a detached spawn (with error detail)
 * if WMI fails or the command line cannot be safely represented.
 *
 * Uses only `spawn`, `execFileSync`, `mkdirSync`, `dirname`, `process`, the
 * `RECONCILE_*` constants, and helpers emitted by `reconcileRuntimeJs()`.
 */
export function supervisionLaunchRuntimeJs(): string {
  return `function launchSupervisionRoot() {
  if (process.platform === "win32") {
    var wmiError = null;
    var commandLine = buildDetachedCommandLine(RECONCILE_COMMAND, RECONCILE_ARGS, RECONCILE_LOG_PATH);
    if (commandLine === null) {
      wmiError = "command line contains characters cmd.exe cannot safely carry";
    } else {
      try {
        if (RECONCILE_LOG_PATH) {
          mkdirSync(dirname(RECONCILE_LOG_PATH), { recursive: true });
        }
        var script = buildWmiCreateScript(commandLine);
        var out = execFileSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", script],
          { encoding: "utf-8", windowsHide: true, timeout: RECONCILE_WMI_TIMEOUT_MS },
        );
        var parsed = parseWmiCreateOutput(String(out || ""));
        if (parsed.ok) {
          return { method: "wmi", pid: parsed.pid };
        }
        wmiError = "WMI Win32_Process.Create failed (returnValue=" + parsed.returnValue + ")";
      } catch (err) {
        wmiError = (err && err.message) || String(err);
      }
    }
    var fallback = spawn(RECONCILE_COMMAND, RECONCILE_ARGS, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    fallback.unref();
    return { method: "spawn", pid: fallback.pid || null, error: wmiError };
  }
  var child = spawn(RECONCILE_COMMAND, RECONCILE_ARGS, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return { method: "spawn", pid: child.pid || null };
}`
}
