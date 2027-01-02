/**
 * The Claude Code worker backend: an {@link AcpClient} for the think-only learning steps, on a
 * machine that has Claude Code and no Copilot. Selected by `createWorkerClient` (worker-client.ts).
 *
 * There is no long-lived agent behind it. Each `sendPrompt` is one `claude -p` process that reads
 * the prompt from stdin, prints one JSON object and exits:
 *   - THINK-ONLY: `--tools ""` and `--strict-mcp-config` leave the model no tool to call, so the
 *     ACP permission options have nothing to decide and are ignored. Never use this client for a
 *     caller that needs an agent to act.
 *   - NO FILES READ: the CLI would expand an `@path` in the prompt into that file's content, and a
 *     prompt here can quote text the caller did not write. {@link WORKER_ENV} turns that off, along
 *     with CLAUDE.md files and auto memory, so the model sees the prompt and nothing else.
 *   - NOT RECORDED: `--setting-sources ''` loads no settings (user, project or local), hence
 *     no scns hooks ever register (`--restricted` until Claude Code ~2.1 renamed it), and
 *     `SCNS_WORKER=1` silences those hooks if they run anyway. Either one keeps a worker prompt
 *     from being read as a human turn.
 *   - BOUNDED: a per-prompt timeout, and a daily cap on calls because they count against the
 *     user's Claude subscription.
 *
 * Error messages never quote the prompt, the model's text or stderr: callers log them.
 */

import { ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import type { SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { windowsCommandLine } from '../../claude-adapter/install.js'
import { logger } from '../../shared/logger.js'
import { resolveScnsHome } from '../../shared/scns-home.js'
import type { AcpSessionStateType } from '../types.js'
import {
  AcpBusyError,
  AcpError,
  AcpNotReadyError,
  AcpTimeoutError,
  killWindowsProcessTree,
} from './acp-client.js'
import type { AcpClient, AcpClientOptions, AcpPromptResult } from './acp-client.js'

const log = logger.child({ module: 'claude-worker-client' })

export const DEFAULT_CLAUDE_WORKER_DAILY_CAP = 100

const DEFAULT_PROMPT_TIMEOUT_MS = 300_000
/** How long a child may take to act on SIGTERM before it gets SIGKILL. */
const KILL_GRACE_MS = 2_000
/** The usage lock is held for a few file operations, so an old one was left by a dead process. */
const LOCK_STALE_MS = 10_000
/** The wait blocks the broker's event loop: keep the total (attempts x wait) well under a second. */
const LOCK_ATTEMPTS = 20
const LOCK_WAIT_MS = 20
/** Only the end of stderr is kept, and only to recognize a known setup problem. */
const STDERR_TAIL_CHARS = 4_096

/** Each caller's prompt carries its own instructions. No `%` or `"`: see `windowsCommandLine`. */
export const CLAUDE_WORKER_SYSTEM_PROMPT =
  'You are a text-only helper. Follow the instructions in the message exactly and reply with only the output they ask for.'

/** Set last on every child: neither the broker's environment nor a caller can override these. */
const WORKER_ENV = {
  SCNS_WORKER: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
  CLAUDE_CODE_DISABLE_ARTIFACT: '1',
}

type Env = Readonly<Record<string, string | undefined>>

export interface ClaudeWorkerSettings {
  readonly bin: string
  readonly model: string
  /** Calls allowed per UTC day; 0 allows none. */
  readonly dailyCap: number
  /** The cap that was set is not a whole number. `dailyCap` is then 0: a typo must not spend. */
  readonly dailyCapInvalid: boolean
}

export function resolveClaudeWorkerSettings(env: Env = process.env): ClaudeWorkerSettings {
  const cap = env['SCNS_CLAUDE_WORKER_DAILY_CAP']?.trim() ?? ''
  const valid = cap === '' || (/^\d+$/.test(cap) && Number.isSafeInteger(Number(cap)))
  return {
    bin: env['SCNS_CLAUDE_BIN']?.trim() || 'claude',
    model: env['SCNS_CLAUDE_WORKER_MODEL']?.trim() || 'opus',
    dailyCap: !valid ? 0 : cap === '' ? DEFAULT_CLAUDE_WORKER_DAILY_CAP : Number(cap),
    dailyCapInvalid: !valid,
  }
}

/** Per scns home, so the global broker and each project broker count separately. */
export function claudeWorkerUsagePath(): string {
  return join(resolveScnsHome(), '.scns', 'state', 'claude-worker-usage.json')
}

const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code

/** Calls already made on `day`. Throws when the file exists but cannot be read. */
function readUsage(path: string, day: string): number {
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return 0
    throw err
  }
  try {
    const saved = JSON.parse(text) as { day?: unknown; count?: unknown }
    if (
      typeof saved.day === 'string' &&
      Number.isSafeInteger(saved.count) &&
      (saved.count as number) >= 0
    ) {
      return saved.day === day ? (saved.count as number) : 0
    }
  } catch {
    // not JSON: corrupt, as below
  }
  // Deliberately zero, not a refusal: the caller rewrites the file, so one damaged write costs at
  // most one extra day's allowance instead of stopping the worker until someone repairs it.
  log.warn({ path }, 'the Claude worker call count is corrupt; counting from zero')
  return 0
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Remove a lock whose owner died. Two processes doing so at once may lose one count. */
function breakStaleLock(lock: string): void {
  try {
    // An absolute difference, so a lock from before a clock change expires too.
    if (Math.abs(Date.now() - statSync(lock).mtimeMs) > LOCK_STALE_MS) rmSync(lock, { force: true })
  } catch {
    // gone already, or not removable: the next attempt finds out
  }
}

/**
 * Run `work` holding `<path>.lock`: a CLI command and a broker can share one scns home. Waits
 * briefly for another holder, then throws an {@link AcpError}.
 */
function withUsageLock<T>(path: string, work: () => T): T {
  const lock = `${path}.lock`
  for (let attempt = 1; ; attempt++) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' })
      break
    } catch (err) {
      // Windows answers EPERM or EACCES while a deleted lock is still open somewhere.
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(errorCode(err) ?? '')) throw err
      if (attempt === LOCK_ATTEMPTS) {
        throw new AcpError(`Claude worker call refused: its daily count is locked (${lock})`)
      }
      breakStaleLock(lock)
      sleepSync(LOCK_WAIT_MS)
    }
  }
  try {
    return work()
  } finally {
    try {
      rmSync(lock, { force: true })
    } catch (err) {
      log.warn({ err, lock }, 'cannot remove the Claude worker usage lock')
    }
  }
}

/**
 * Take one call from today's allowance, or throw. Counted before the process starts, so a call
 * that fails still counts. Whenever the count cannot be read or saved the call is refused:
 * otherwise the cap would silently stop applying.
 */
function reserveCall(path: string, cap: number, now: Date): void {
  const day = now.toISOString().slice(0, 10)
  try {
    mkdirSync(dirname(path), { recursive: true })
    withUsageLock(path, () => {
      const used = readUsage(path, day)
      if (used >= cap) {
        throw new AcpError(
          `Claude worker daily cap reached (${cap} calls per UTC day, SCNS_CLAUDE_WORKER_DAILY_CAP)`,
        )
      }
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ day, count: used + 1 }))
      renameSync(tmp, path)
    })
  } catch (err) {
    if (err instanceof AcpError) throw err
    log.warn({ err, path }, 'cannot update the Claude worker call count')
    throw new AcpError('Claude worker call refused: its daily count could not be recorded')
  }
}

/** A hint for the setup problems a user can fix, without quoting any output. */
function setupHint(text: string): string {
  if (/unknown option/i.test(text)) return '; this version lacks a needed flag, update Claude Code'
  if (/\/login|not logged in|invalid api key|authentication/i.test(text)) {
    return '; check that Claude Code is logged in for this user'
  }
  return ''
}

/** Turn a finished process into the model's text, or throw an {@link AcpError}. */
function readReply(
  stdout: string,
  stderr: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): AcpPromptResult {
  let reply: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (typeof parsed === 'object') reply = parsed as Record<string, unknown> | null
  } catch {
    // reported below, after the exit code
  }
  const result = typeof reply?.['result'] === 'string' ? reply['result'] : ''

  if (code !== 0) {
    throw new AcpError(
      `Claude worker exited (code=${code}, signal=${signal})${setupHint(`${stderr}\n${result}`)}`,
    )
  }
  if (!reply) throw new AcpError('Claude worker output was not a JSON object')
  const subtype = String(reply['subtype'] ?? 'success')
  if (reply['is_error'] === true || subtype !== 'success') {
    throw new AcpError(`Claude worker reported an error (${subtype})${setupHint(result)}`)
  }
  if (result.trim() === '') throw new AcpError('Claude worker returned an empty result')
  const stopReason = reply['stop_reason']
  return { stopReason: typeof stopReason === 'string' ? stopReason : 'end_turn', output: result }
}

/** Seams for tests. */
export interface ClaudeWorkerDeps {
  readonly env?: Env
  readonly platform?: NodeJS.Platform
  readonly now?: () => Date
  readonly usagePath?: string
}

let warnedInvalidCap = false

interface RunningCall {
  readonly sessionId: string
  readonly child: ChildProcess
  /** Kill the child, then settle the prompt. */
  readonly abort: (outcome: AcpPromptResult | AcpError) => void
}

/**
 * `options.model` is ignored: callers pass Copilot model names. The model comes from
 * `SCNS_CLAUDE_WORKER_MODEL`.
 */
export function createClaudeWorkerClient(
  options: AcpClientOptions = {},
  deps: ClaudeWorkerDeps = {},
): AcpClient {
  const parentEnv = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const now = deps.now ?? (() => new Date())
  const settings = resolveClaudeWorkerSettings(parentEnv)
  if (settings.dailyCapInvalid && !warnedInvalidCap) {
    warnedInvalidCap = true
    log.warn('SCNS_CLAUDE_WORKER_DAILY_CAP is not a whole number; no worker calls will be made')
  }
  const spawnFn = options.spawnFn ?? nodeSpawn
  const promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS

  const sessions = new Map<string, string>()
  let state: AcpSessionStateType = 'closed'
  let running: RunningCall | null = null
  let processSpawnStartedAt: number | null = null
  let initializeResolvedAt: number | null = null
  let sessionNewAt: number | null = null

  function spawnClaude(cwd: string): ChildProcess {
    const args = [
      '-p',
      '--model',
      settings.model,
      '--setting-sources',
      '',
      '--tools',
      '',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--output-format',
      'json',
      '--system-prompt',
      CLAUDE_WORKER_SYSTEM_PROMPT,
    ]
    const env = { ...parentEnv, ...options.env, ...WORKER_ENV }
    const spawnOptions: SpawnOptions = {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }
    const spawn = spawnFn as (c: string, a: readonly string[], o: SpawnOptions) => ChildProcess
    if (platform !== 'win32') return spawn(settings.bin, args, spawnOptions)

    // An npm install of the CLI is a `.cmd` shim, which only a shell can start.
    const commandLine = windowsCommandLine(args, settings.bin)
    if (commandLine === null) {
      throw new Error(
        'SCNS_CLAUDE_BIN or SCNS_CLAUDE_WORKER_MODEL contains % or ", which cannot be passed safely to the Windows shell',
      )
    }
    return spawn(commandLine, [], {
      ...spawnOptions,
      shell: true,
      // cmd.exe looks in the cwd before PATH unless told not to.
      env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
    })
  }

  function killChild(child: ChildProcess): void {
    // Exited, but something it started still holds its stdout open: its pid may be reused.
    if (child.exitCode != null || child.signalCode != null) return
    if (
      typeof child.pid === 'number' &&
      child.pid > 0 &&
      (options.killProcessTree !== undefined || child instanceof ChildProcess)
    ) {
      try {
        ;(options.killProcessTree ?? killWindowsProcessTree)(child.pid)
      } catch (err) {
        log.warn({ err, pid: child.pid }, 'killProcessTree failed')
      }
    }
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS)
    force.unref()
    child.once('exit', () => clearTimeout(force))
  }

  function runPrompt(sessionId: string, cwd: string, prompt: string): Promise<AcpPromptResult> {
    return new Promise((resolve, reject) => {
      processSpawnStartedAt = Date.now()
      const child = spawnClaude(cwd)
      let settled = false
      const settle = (outcome: AcpPromptResult | Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (outcome instanceof Error) reject(outcome)
        else resolve(outcome)
      }
      const abort = (outcome: AcpPromptResult | AcpError): void => {
        if (settled) return
        killChild(child)
        settle(outcome)
      }
      const timer = setTimeout(
        () => abort(new AcpTimeoutError('claude worker prompt', promptTimeoutMs)),
        promptTimeoutMs,
      )
      running = { sessionId, child, abort }

      let stdout = ''
      let stderr = ''
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS)
      })
      child.on('error', (err) => settle(new AcpError(`Claude worker process: ${err.message}`)))
      child.on('exit', (code, signal) => {
        try {
          options.onProcessExit?.({ code, signal })
        } catch (err) {
          log.warn({ err }, 'onProcessExit handler threw')
        }
      })
      // 'close', not 'exit': stdout may still hold data when the process exits.
      child.on('close', (code, signal) => {
        try {
          settle(readReply(stdout, stderr, code, signal))
        } catch (err) {
          settle(err as AcpError)
        }
      })
      // A child that dies before reading its input breaks the pipe; its exit says why.
      child.stdin?.on('error', (err) => log.debug({ err }, 'claude worker stdin'))
      child.stdin?.end(prompt)
    })
  }

  return {
    get state() {
      return state
    },
    get pid() {
      return running?.child.pid ?? null
    },
    /** The process starts with each prompt, so its mark comes after the other three. */
    get timings() {
      return {
        processSpawnStartedAt,
        initializeResolvedAt,
        sessionNewStartedAt: sessionNewAt,
        sessionNewResolvedAt: sessionNewAt,
      }
    },

    /** Starts nothing, so it proves nothing about the CLI; the first prompt does. */
    async initialize() {
      state = 'ready'
      initializeResolvedAt = Date.now()
      return {
        protocolVersion: 0, // not an ACP agent
        agentCapabilities: {},
        agentInfo: { name: 'claude-code', version: 'unknown' },
      }
    },

    async createSession(cwd, mcpServers) {
      if (state !== 'ready') throw new AcpNotReadyError()
      if (cwd.trim() === '') throw new AcpError('Claude worker needs an isolated cwd')
      if (mcpServers?.length) throw new AcpError('Claude worker runs without MCP servers')
      const sessionId = randomUUID()
      sessions.set(sessionId, cwd)
      sessionNewAt = Date.now()
      return sessionId
    },

    async sendPrompt(sessionId, prompt) {
      if (running) throw new AcpBusyError(sessionId)
      if (state !== 'ready') throw new AcpNotReadyError()
      const cwd = sessions.get(sessionId)
      if (cwd === undefined) throw new AcpError(`Unknown Claude worker session ${sessionId}`)
      if (settings.dailyCapInvalid) {
        throw new AcpError(
          'Claude worker call refused: SCNS_CLAUDE_WORKER_DAILY_CAP is not a whole number',
        )
      }
      reserveCall(deps.usagePath ?? claudeWorkerUsagePath(), settings.dailyCap, now())

      state = 'prompting'
      try {
        return await runPrompt(sessionId, cwd, prompt)
      } catch (err) {
        if (err instanceof AcpError) throw err
        throw new AcpError(
          `Claude worker could not start: ${err instanceof Error ? err.message : String(err)}`,
        )
      } finally {
        running = null
        // One process per prompt: a failed one says nothing about the next.
        if ((state as AcpSessionStateType) === 'prompting') state = 'ready'
      }
    },

    /** The reply arrives whole, so there are no updates to deliver. */
    onUpdate() {},

    getAvailableCommands() {
      return null
    },

    cancelSession(sessionId) {
      if (running?.sessionId === sessionId) running.abort({ stopReason: 'cancelled', output: '' })
    },

    async close() {
      state = 'closed'
      sessions.clear()
      running?.abort(new AcpError('Claude worker client closed'))
      running = null
    },
  }
}
