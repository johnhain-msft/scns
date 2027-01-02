import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter, PassThrough, Writable } from 'node:stream'
import { spawn as realSpawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { inspect } from 'node:util'
import {
  claudeWorkerUsagePath,
  createClaudeWorkerClient,
  resolveClaudeWorkerSettings,
  CLAUDE_WORKER_SYSTEM_PROMPT,
  DEFAULT_CLAUDE_WORKER_DAILY_CAP,
  type ClaudeWorkerDeps,
} from '../../../../src/broker/services/claude-worker-client.js'
import {
  AcpBusyError,
  AcpError,
  AcpNotReadyError,
  AcpTimeoutError,
  type AcpClient,
  type AcpClientOptions,
} from '../../../../src/broker/services/acp-client.js'

const { logged } = vi.hoisted(() => ({ logged: [] as { level: string; args: unknown[] }[] }))

vi.mock('../../../../src/shared/logger.js', () => {
  const at =
    (level: string) =>
    (...args: unknown[]) =>
      void logged.push({ level, args })
  const child = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
  return { logger: { ...child, child: () => child } }
})

const warnings = (): string[] =>
  logged.filter((l) => l.level === 'warn').map((l) => inspect(l.args, { depth: 10 }))

// One `claude -p` process per prompt. Every test injects `spawnFn`: no real CLI is ever started.

const PROMPT = 'SECRET-PROMPT-TEXT: how are these two messages related?'

interface FakeChild {
  readonly process: ChildProcess
  readonly stdinText: () => string
  readonly kill: ReturnType<typeof vi.fn>
  /** Write stdout/stderr, then exit. */
  finish(opts?: { stdout?: string; stderr?: string; code?: number | null }): Promise<void>
}

function fakeChild(): FakeChild {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let received = ''
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      received += String(chunk)
      cb()
    },
  })
  const proc = new EventEmitter() as unknown as ChildProcess
  const kill = vi.fn(() => true)
  Object.assign(proc, { stdout, stderr, stdin, pid: 4242, kill })
  return {
    process: proc,
    stdinText: () => received,
    kill,
    async finish({ stdout: out = '', stderr: err = '', code = 0 } = {}) {
      stdout.end(out)
      stderr.end(err)
      await new Promise((r) => setImmediate(r))
      ;(proc as unknown as EventEmitter).emit('exit', code, null)
      ;(proc as unknown as EventEmitter).emit('close', code, null)
    },
  }
}

const reply = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'the answer',
    stop_reason: 'end_turn',
    num_turns: 1,
    ...over,
  })

let home: string
let cwd: string
let usagePath: string

beforeEach(() => {
  logged.length = 0
  home = mkdtempSync(join(tmpdir(), 'scns-claude-worker-'))
  cwd = join(home, 'isolated')
  mkdirSync(cwd)
  usagePath = join(home, 'state', 'usage.json')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function setup(opts: Partial<AcpClientOptions> = {}, deps: Partial<ClaudeWorkerDeps> = {}) {
  const children: FakeChild[] = []
  const spawnFn = vi.fn((_command: string, _args: readonly string[], _options: SpawnOptions) => {
    const child = fakeChild()
    children.push(child)
    return child.process
  })
  const client = createClaudeWorkerClient(
    { spawnFn: spawnFn as never, ...opts },
    { env: {}, platform: 'linux', usagePath, ...deps },
  )
  return { client, spawnFn, children }
}

async function open(client: AcpClient): Promise<string> {
  await client.initialize()
  return client.createSession(cwd)
}

/** Run one prompt to completion against a child that answers with `finish`. */
async function ask(
  env: ReturnType<typeof setup>,
  finish: Parameters<FakeChild['finish']>[0] = { stdout: reply() },
) {
  const sessionId = await open(env.client)
  const pending = env.client.sendPrompt(sessionId, PROMPT)
  pending.catch(() => {})
  await env.children.at(-1)?.finish(finish)
  return pending
}

const failure = async (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error('expected a rejection')
    },
    (err: Error) => err,
  )

describe('createClaudeWorkerClient — the call', () => {
  it('initialize and createSession start no process', async () => {
    const { client, spawnFn } = setup()
    const init = await client.initialize()
    expect(init.agentInfo.name).toBe('claude-code')
    expect(await client.createSession(cwd)).toMatch(/\S/)
    expect(client.state).toBe('ready')
    expect(client.pid).toBeNull()
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it('runs exactly the verified command line, in the session cwd', async () => {
    const env = setup({ cwd: join(home, 'other') })
    await ask(env)
    expect(env.spawnFn).toHaveBeenCalledTimes(1)
    const [command, args, options] = env.spawnFn.mock.calls[0]!
    expect(command).toBe('claude')
    expect(args).toEqual([
      '-p',
      '--model',
      'opus',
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
    ])
    expect(options.cwd).toBe(cwd)
    expect(options.windowsHide).toBe(true)
    expect(options.shell).toBeUndefined()
  })

  it('sends the prompt on stdin and never in argv', async () => {
    const env = setup()
    await ask(env)
    expect(env.children[0]!.stdinText()).toBe(PROMPT)
    const [command, args] = env.spawnFn.mock.calls[0]!
    expect([command, ...args].join(' ')).not.toContain('SECRET-PROMPT-TEXT')
  })

  it('returns the result text and stop reason', async () => {
    const env = setup()
    expect(await ask(env)).toEqual({ stopReason: 'end_turn', output: 'the answer' })
    expect(env.client.state).toBe('ready')
  })

  it('passes parent and caller env on, and SCNS_WORKER=1 wins over both', async () => {
    const env = setup(
      { env: { SCNS_WORKER: '0', CALLER: 'yes', SHARED: 'caller' } },
      { env: { SCNS_WORKER: '', PARENT: 'yes', SHARED: 'parent' } },
    )
    await ask(env)
    expect(env.spawnFn.mock.calls[0]![2].env).toMatchObject({
      SCNS_WORKER: '1',
      CALLER: 'yes',
      PARENT: 'yes',
      SHARED: 'caller',
    })
  })

  it('stops the CLI reading files into the prompt, whatever the parent or caller env says', async () => {
    const guards = [
      'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
      'CLAUDE_CODE_DISABLE_ATTACHMENTS',
      'CLAUDE_CODE_DISABLE_ARTIFACT',
    ]
    const all = (value: string) => Object.fromEntries(guards.map((name) => [name, value]))
    for (const env of [setup(), setup({ env: all('0') }, { env: all('') })]) {
      await ask(env)
      expect(env.spawnFn.mock.calls[0]![2].env).toMatchObject(all('1'))
    }
  })

  it('waits for close, not exit: stdout may still arrive after the process has exited', async () => {
    const { client, children } = setup()
    const pending = client.sendPrompt(await open(client), PROMPT)
    pending.catch(() => {})
    const proc = children[0]!.process
    const text = reply()
    ;(proc.stdout as PassThrough).write(text.slice(0, 10))
    ;(proc as unknown as EventEmitter).emit('exit', 0, null)
    await new Promise((r) => setImmediate(r))
    ;(proc.stdout as PassThrough).end(text.slice(10))
    await new Promise((r) => setImmediate(r))
    ;(proc as unknown as EventEmitter).emit('close', 0, null)
    await expect(pending).resolves.toEqual({ stopReason: 'end_turn', output: 'the answer' })
  })

  it('takes model and binary from the environment, ignoring the Copilot model name', async () => {
    const env = setup(
      { model: 'some-copilot-model' },
      { env: { SCNS_CLAUDE_WORKER_MODEL: 'haiku', SCNS_CLAUDE_BIN: 'my-claude' } },
    )
    await ask(env)
    const [command, args] = env.spawnFn.mock.calls[0]!
    expect(command).toBe('my-claude')
    expect(args[args.indexOf('--model') + 1]).toBe('haiku')
    expect(args).not.toContain('some-copilot-model')
  })

  it('goes through a quoted shell command line on Windows, where the CLI may be a .cmd shim', async () => {
    const env = setup(
      {},
      { platform: 'win32', env: { SCNS_CLAUDE_BIN: 'C:\\my tools\\claude.cmd' } },
    )
    await ask(env)
    const [command, args, options] = env.spawnFn.mock.calls[0]!
    expect(command).toMatch(/^"C:\\my tools\\claude\.cmd" "-p" "--model" "opus" /)
    expect(command).toContain('"--tools" "" "--strict-mcp-config"')
    expect(command).not.toContain('SECRET-PROMPT-TEXT')
    expect(args).toEqual([])
    expect(options.shell).toBe(true)
    // cmd.exe must not pick up a `claude` file that happens to sit in the cwd.
    expect(options.env).toMatchObject({ NoDefaultCurrentDirectoryInExePath: '1' })
  })

  it('refuses a Windows value that cannot be quoted safely', async () => {
    const env = setup({}, { platform: 'win32', env: { SCNS_CLAUDE_WORKER_MODEL: '%PATH%' } })
    const sessionId = await open(env.client)
    expect(await failure(env.client.sendPrompt(sessionId, PROMPT))).toBeInstanceOf(AcpError)
    expect(env.spawnFn).not.toHaveBeenCalled()
  })
})

describe('createClaudeWorkerClient — misuse', () => {
  it('needs initialize first', async () => {
    const { client } = setup()
    await expect(client.createSession(cwd)).rejects.toBeInstanceOf(AcpNotReadyError)
    await expect(client.sendPrompt('x', PROMPT)).rejects.toBeInstanceOf(AcpNotReadyError)
  })

  it('refuses an empty cwd, an unknown session and MCP servers', async () => {
    const { client, spawnFn } = setup()
    await client.initialize()
    await expect(client.createSession(' ')).rejects.toBeInstanceOf(AcpError)
    await expect(client.sendPrompt('nope', PROMPT)).rejects.toBeInstanceOf(AcpError)
    await expect(
      client.createSession(cwd, [
        { name: 'm', type: 'http', url: 'http://localhost:1/mcp', headers: [] },
      ]),
    ).rejects.toBeInstanceOf(AcpError)
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it('refuses a second prompt while one is running', async () => {
    const { client, children } = setup()
    const sessionId = await open(client)
    const first = client.sendPrompt(sessionId, PROMPT)
    await expect(client.sendPrompt(sessionId, PROMPT)).rejects.toBeInstanceOf(AcpBusyError)
    await children[0]!.finish({ stdout: reply() })
    await expect(first).resolves.toMatchObject({ output: 'the answer' })
  })
})

describe('createClaudeWorkerClient — failures', () => {
  it.each([
    ['is_error', { stdout: reply({ is_error: true, result: PROMPT }) }, /reported an error/],
    ['a non-success subtype', { stdout: reply({ subtype: 'error_max_turns' }) }, /error_max_turns/],
    ['a non-zero exit', { stdout: reply(), stderr: PROMPT, code: 3 }, /code=3/],
    ['garbage stdout', { stdout: `not json ${PROMPT}` }, /not a JSON object/],
    ['JSON that is not an object', { stdout: 'null' }, /not a JSON object/],
    ['no stdout', {}, /not a JSON object/],
    ['an empty result', { stdout: reply({ result: ' \n' }) }, /empty/],
    ['a missing result', { stdout: reply({ result: undefined }) }, /empty/],
  ])('%s rejects with an AcpError that does not quote the prompt', async (_n, finish, message) => {
    const err = await failure(ask(setup(), finish))
    expect(err).toBeInstanceOf(AcpError)
    expect(err.message).toMatch(message)
    expect(err.message).not.toContain('SECRET-PROMPT-TEXT')
  })

  it('names the two setup problems a user can fix', async () => {
    const old = await failure(
      ask(setup(), { stderr: "error: unknown option '--restricted'", code: 1 }),
    )
    expect(old.message).toMatch(/update Claude Code/i)
    const login = await failure(
      ask(setup(), {
        stdout: reply({ is_error: true, result: 'Not logged in · Please run /login' }),
        code: 1,
      }),
    )
    expect(login.message).toMatch(/logged in/i)
  })

  it('a missing binary rejects with an AcpError', async () => {
    const { client, children } = setup()
    const pending = client.sendPrompt(await open(client), PROMPT)
    ;(children[0]!.process as unknown as EventEmitter).emit(
      'error',
      new Error('spawn claude ENOENT'),
    )
    const err = await failure(pending)
    expect(err).toBeInstanceOf(AcpError)
    expect(err.message).toContain('ENOENT')
  })

  it('a spawn that throws rejects with an AcpError and leaves the client usable', async () => {
    const spawnFn = vi.fn(() => {
      throw new Error('spawn EINVAL')
    })
    const { client } = setup({ spawnFn: spawnFn as never })
    const err = await failure(client.sendPrompt(await open(client), PROMPT))
    expect(err).toBeInstanceOf(AcpError)
    expect(client.state).toBe('ready')
  })

  it('a child that closes stdin early does not crash the broker', async () => {
    const { client, children } = setup()
    const pending = client.sendPrompt(await open(client), PROMPT)
    children[0]!.process.stdin!.emit('error', new Error('write EPIPE'))
    await children[0]!.finish({ code: 1 })
    expect(await failure(pending)).toBeInstanceOf(AcpError)
  })

  it('a timeout kills the child and rejects with AcpTimeoutError', async () => {
    const killProcessTree = vi.fn()
    const { client, children } = setup({ promptTimeoutMs: 20, killProcessTree })
    const err = await failure(client.sendPrompt(await open(client), PROMPT))
    expect(err).toBeInstanceOf(AcpTimeoutError)
    expect(killProcessTree).toHaveBeenCalledWith(4242)
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it.each([{ exitCode: 0 }, { signalCode: 'SIGTERM' }])(
    'does not signal a child that has already exited (%j): its pid may be reused',
    async (exited) => {
      const killProcessTree = vi.fn()
      const { client, children } = setup({ promptTimeoutMs: 20, killProcessTree })
      const pending = failure(client.sendPrompt(await open(client), PROMPT))
      Object.assign(children[0]!.process, exited)
      expect(await pending).toBeInstanceOf(AcpTimeoutError)
      expect(killProcessTree).not.toHaveBeenCalled()
      expect(children[0]!.kill).not.toHaveBeenCalled()
    },
  )

  it('a child that ignores SIGTERM gets SIGKILL; one that exits does not', async () => {
    vi.useFakeTimers()
    const { client, children } = setup({ promptTimeoutMs: 20 })
    const sessionId = await open(client)

    const stuck = failure(client.sendPrompt(sessionId, PROMPT))
    await vi.advanceTimersByTimeAsync(20)
    await stuck
    await vi.advanceTimersByTimeAsync(10_000)
    expect(children[0]!.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])

    const polite = failure(client.sendPrompt(sessionId, PROMPT))
    await vi.advanceTimersByTimeAsync(20)
    await polite
    ;(children[1]!.process as unknown as EventEmitter).emit('exit', null, 'SIGTERM')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(children[1]!.kill.mock.calls).toEqual([['SIGTERM']])
  })
})

describe('createClaudeWorkerClient — close and cancel', () => {
  it('close during a call kills the child, rejects the call, and is safe twice', async () => {
    const { client, children } = setup()
    const pending = failure(client.sendPrompt(await open(client), PROMPT))
    await client.close()
    await client.close()
    const err = await pending
    expect(err).toBeInstanceOf(AcpError)
    expect(err.message).toMatch(/closed/)
    expect(children[0]!.kill).toHaveBeenCalledTimes(1)
    expect(client.state).toBe('closed')
    expect(client.pid).toBeNull()
  })

  it('close after a finished call kills nothing', async () => {
    const env = setup()
    await ask(env)
    await env.client.close()
    expect(env.children[0]!.kill).not.toHaveBeenCalled()
  })

  it('cancelSession ends the running prompt with stopReason cancelled', async () => {
    const { client, children } = setup()
    const sessionId = await open(client)
    client.cancelSession(sessionId) // nothing in flight: no-op
    const pending = client.sendPrompt(sessionId, PROMPT)
    client.cancelSession(sessionId)
    await expect(pending).resolves.toEqual({ stopReason: 'cancelled', output: '' })
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGTERM')
  })
})

describe('createClaudeWorkerClient — daily cap', () => {
  const at = (iso: string) => () => new Date(iso)
  const capped = (cap: string, now = at('2026-01-02T10:00:00Z')) =>
    setup({}, { env: { SCNS_CLAUDE_WORKER_DAILY_CAP: cap }, now })
  const writeUsage = (text: string): void => {
    mkdirSync(dirname(usagePath), { recursive: true })
    writeFileSync(usagePath, text)
  }
  const readUsage = (): unknown => JSON.parse(readFileSync(usagePath, 'utf-8'))

  it('counts across clients, allows up to the cap, then refuses without spawning', async () => {
    await ask(capped('2'))
    expect(readUsage()).toEqual({ day: '2026-01-02', count: 1 })
    await ask(capped('2'))
    expect(readUsage()).toEqual({ day: '2026-01-02', count: 2 })

    const over = capped('2')
    const err = await failure(ask(over))
    expect(err).toBeInstanceOf(AcpError)
    expect(err.message).toMatch(/daily cap.*reached/i)
    expect(over.spawnFn).not.toHaveBeenCalled()
    expect(over.client.state).toBe('ready')
    expect(readUsage()).toEqual({ day: '2026-01-02', count: 2 })
  })

  it('a failed call counts too', async () => {
    await failure(ask(capped('5'), { code: 1 }))
    expect(readUsage()).toEqual({ day: '2026-01-02', count: 1 })
  })

  it('0 means no calls at all', async () => {
    const env = capped('0')
    expect((await failure(ask(env))).message).toMatch(/daily cap.*reached/i)
    expect(env.spawnFn).not.toHaveBeenCalled()
  })

  it('starts again on the next UTC day', async () => {
    writeUsage(JSON.stringify({ day: '2026-01-02', count: 1 }))
    await failure(ask(capped('1', at('2026-01-02T23:59:59Z'))))
    await ask(capped('1', at('2026-01-03T00:00:00Z')))
    expect(readUsage()).toEqual({ day: '2026-01-03', count: 1 })
  })

  it.each([
    'not json',
    '',
    'null',
    '[]',
    '{"day":"2026-01-02","count":"9"}',
    '{"day":"2026-01-02","count":-4}',
    '{"count":3}',
  ])('warns about a corrupt state file (%j), counts it as zero and rewrites it', async (text) => {
    writeUsage(text)
    await ask(capped('1'))
    expect(warnings()).toHaveLength(1)
    expect(warnings()[0]).toMatch(/corrupt/)
    expect(readUsage()).toEqual({ day: '2026-01-02', count: 1 })
  })

  it('a missing file or one from another day is zero without a warning', async () => {
    await ask(capped('1'))
    await ask(capped('1', at('2026-01-03T00:00:00Z')))
    expect(warnings()).toEqual([])
  })

  it('refuses to call when the count exists but cannot be read', async () => {
    mkdirSync(usagePath, { recursive: true }) // reading a directory fails, and not with ENOENT
    const env = capped('5')
    expect((await failure(ask(env))).message).toMatch(/could not be recorded/)
    expect(env.spawnFn).not.toHaveBeenCalled()
  })

  describe('shared with another process', () => {
    const lock = (): string => `${usagePath}.lock`
    const holdLock = (ageMs = 0): void => {
      mkdirSync(dirname(usagePath), { recursive: true })
      writeFileSync(lock(), 'someone else')
      const then = new Date(Date.now() - ageMs)
      utimesSync(lock(), then, then)
    }

    it('refuses the call while the lock stays held, within a short wait', async () => {
      holdLock()
      const env = capped('5')
      const started = Date.now()
      const err = await failure(ask(env))
      expect(err).toBeInstanceOf(AcpError)
      expect(err.message).toMatch(/locked/)
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(env.spawnFn).not.toHaveBeenCalled()
      expect(existsSync(usagePath)).toBe(false)
      expect(readFileSync(lock(), 'utf-8')).toBe('someone else')
    })

    it('breaks a lock its owner left behind', async () => {
      holdLock(60_000)
      await ask(capped('5'))
      expect(readUsage()).toEqual({ day: '2026-01-02', count: 1 })
    })

    it('leaves nothing but the count behind, after a success, a refusal and a failure', async () => {
      const left = (): string[] => readdirSync(dirname(usagePath))
      await ask(capped('1'))
      expect(left()).toEqual(['usage.json'])
      await failure(ask(capped('1')))
      expect(left()).toEqual(['usage.json'])
      rmSync(usagePath)
      mkdirSync(usagePath)
      await failure(ask(capped('1')))
      expect(left()).toEqual(['usage.json'])
    })

    it('loses no count when another process competes', async () => {
      // The rival follows the lock protocol (create with wx, remove when done) in plain JS.
      const rival = `
        const fs = require('node:fs')
        const [usage] = process.argv.slice(1)
        const lock = usage + '.lock'
        for (let done = 0; done < 100; ) {
          try { fs.writeFileSync(lock, 'rival', { flag: 'wx' }) } catch { continue }
          let count = 0
          try { count = JSON.parse(fs.readFileSync(usage, 'utf-8')).count } catch {}
          fs.writeFileSync(usage, JSON.stringify({ day: '2026-01-02', count: count + 1 }))
          fs.rmSync(lock)
          done++
        }`
      mkdirSync(dirname(usagePath), { recursive: true })
      const child = realSpawn(process.execPath, ['-e', rival, usagePath], { stdio: 'ignore' })
      let exitCode: number | null | undefined
      child.once('exit', (code) => (exitCode = code))
      let taken = 0
      while (exitCode === undefined) {
        const outcome = await ask(capped('1000000')).catch((err: Error) => err)
        if (outcome instanceof Error) expect(outcome.message).toMatch(/locked/)
        else taken++
      }
      expect(exitCode).toBe(0)
      expect(taken).toBeGreaterThan(0)
      expect(readUsage()).toEqual({ day: '2026-01-02', count: 100 + taken })
    }, 30_000)
  })

  it('refuses to call when the count cannot be saved, so the cap always holds', async () => {
    writeFileSync(join(home, 'state'), 'a file where the directory should be')
    const env = capped('5')
    expect((await failure(ask(env))).message).toMatch(/could not be recorded/)
    expect(env.spawnFn).not.toHaveBeenCalled()
  })

  it('keeps its file under the resolved scns home', async () => {
    vi.stubEnv('SCNS_HOME', home)
    expect(claudeWorkerUsagePath()).toBe(join(home, '.scns', 'state', 'claude-worker-usage.json'))
    await ask(setup({}, { usagePath: undefined }))
    expect(existsSync(claudeWorkerUsagePath())).toBe(true)
  })
})

describe('resolveClaudeWorkerSettings', () => {
  it('has defaults, and blank values mean unset', () => {
    const defaults = {
      bin: 'claude',
      model: 'opus',
      dailyCap: DEFAULT_CLAUDE_WORKER_DAILY_CAP,
      dailyCapInvalid: false,
    }
    expect(defaults.dailyCap).toBe(100)
    expect(resolveClaudeWorkerSettings({})).toEqual(defaults)
    expect(
      resolveClaudeWorkerSettings({
        SCNS_CLAUDE_BIN: ' ',
        SCNS_CLAUDE_WORKER_MODEL: '',
        SCNS_CLAUDE_WORKER_DAILY_CAP: ' ',
      }),
    ).toEqual(defaults)
  })

  it.each([
    ['0', 0],
    [' 7 ', 7],
  ])('daily cap %j resolves to %d', (value, expected) => {
    const settings = resolveClaudeWorkerSettings({ SCNS_CLAUDE_WORKER_DAILY_CAP: value })
    expect(settings.dailyCap).toBe(expected)
    expect(settings.dailyCapInvalid).toBe(false)
  })

  it.each(['-1', '1.5', 'none', '10/day', '1e3', '99999999999999999999'])(
    'an invalid daily cap (%j) allows no calls',
    (value) => {
      const settings = resolveClaudeWorkerSettings({ SCNS_CLAUDE_WORKER_DAILY_CAP: value })
      expect(settings).toMatchObject({ dailyCap: 0, dailyCapInvalid: true })
    },
  )

  it('an invalid cap refuses calls, says why, and warns once', async () => {
    const invalid = () => setup({}, { env: { SCNS_CLAUDE_WORKER_DAILY_CAP: 'none' } })
    const env = invalid()
    const err = await failure(ask(env))
    expect(err).toBeInstanceOf(AcpError)
    expect(err.message).toMatch(/SCNS_CLAUDE_WORKER_DAILY_CAP is not a whole number/)
    await failure(ask(invalid()))
    expect(env.spawnFn).not.toHaveBeenCalled()
    expect(warnings()).toHaveLength(1)
  })
})

describe('createClaudeWorkerClient — what reaches the log', () => {
  const REPLY = 'SECRET-REPLY-TEXT'
  const STDERR = 'SECRET-STDERR-TEXT'

  it.each([
    ['success', { stdout: reply({ result: REPLY }), stderr: STDERR }],
    ['is_error', { stdout: reply({ is_error: true, result: REPLY }), stderr: STDERR }],
    ['non-zero exit', { stdout: reply({ result: REPLY }), stderr: STDERR, code: 1 }],
    ['garbage stdout', { stdout: `${REPLY} not json`, stderr: STDERR }],
    ['empty result', { stdout: reply({ result: '', extra: REPLY }), stderr: STDERR }],
  ])('%s: no prompt, reply or stderr', async (_name, finish) => {
    await ask(setup(), finish).catch((err: Error) => expect(err.message).not.toMatch(/SECRET/))
    expect(inspect(logged, { depth: 10 })).not.toMatch(/SECRET/)
  })

  it('timeout, close, a broken stdin, a failed spawn and a failing kill: the same', async () => {
    const chatty = (child: FakeChild): void => {
      ;(child.process.stdout as PassThrough).write(REPLY)
      ;(child.process.stderr as PassThrough).write(STDERR)
    }
    const killProcessTree = () => {
      throw new Error('taskkill failed')
    }
    const timedOut = setup({ promptTimeoutMs: 20, killProcessTree })
    const first = failure(timedOut.client.sendPrompt(await open(timedOut.client), PROMPT))
    chatty(timedOut.children[0]!)
    timedOut.children[0]!.process.stdin!.emit('error', new Error('write EPIPE'))
    await first

    const closed = setup()
    const second = failure(closed.client.sendPrompt(await open(closed.client), PROMPT))
    chatty(closed.children[0]!)
    await closed.client.close()
    await second

    const missing = setup()
    const third = failure(missing.client.sendPrompt(await open(missing.client), PROMPT))
    ;(missing.children[0]!.process as unknown as EventEmitter).emit('error', new Error('ENOENT'))
    await third

    expect(logged.length).toBeGreaterThan(0) // the capture works: these paths do log
    expect(inspect(logged, { depth: 10 })).not.toMatch(/SECRET/)
  })
})
