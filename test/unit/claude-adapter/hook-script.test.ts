import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
// The runtime script is plain JS; its pure helpers are exported for tests.
// @ts-expect-error — untyped .mjs module
import {
  mapHookInput,
  readRouteCache,
  writeRouteCache,
} from '../../../src/claude-adapter/scns-claude-hook.mjs'

const execFileAsync = promisify(execFile)
const SCRIPT = join(__dirname, '../../../src/claude-adapter/scns-claude-hook.mjs')
const NOW = '2026-12-06T12:00:00.000Z'

describe('mapHookInput', () => {
  it('maps SessionStart with source and model', () => {
    const mapped = mapHookInput(
      'SessionStart',
      { session_id: 's1', cwd: '/p', source: 'startup', model: 'claude-fable-5' },
      NOW,
    )
    expect(mapped.event).toBe('session-start')
    expect(mapped.body).toMatchObject({
      event: 'session-start',
      sessionId: 's1',
      timestamp: NOW,
      model: 'claude-fable-5',
      metadata: { hookName: 'SessionStart', cwd: '/p', source: 'startup' },
    })
  })

  it('maps a successful PostToolUse with resultType success', () => {
    const mapped = mapHookInput(
      'PostToolUse',
      {
        session_id: 's1',
        cwd: '/p',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_response: { type: 'text', text: 'file-a\nfile-b' },
      },
      NOW,
    )
    expect(mapped.event).toBe('post-tool-use')
    expect(mapped.body.tool).toBe('Bash')
    expect(mapped.body.toolArgs).toBe('{"command":"ls"}')
    expect(mapped.body.toolResult).toBe('file-a\nfile-b')
    expect(mapped.body.metadata.resultType).toBe('success')
  })

  it('returns null for an error-typed PostToolUse (PostToolUseFailure carries it)', () => {
    const mapped = mapHookInput(
      'PostToolUse',
      {
        session_id: 's1',
        cwd: '/p',
        tool_name: 'Bash',
        tool_response: { type: 'error', error: 'boom' },
      },
      NOW,
    )
    expect(mapped).toBeNull()
  })

  it('maps PostToolUseFailure with resultType failure and a parsed exit code', () => {
    const mapped = mapHookInput(
      'PostToolUseFailure',
      {
        session_id: 's1',
        cwd: '/p',
        tool_name: 'Bash',
        tool_error: 'command failed with exit code 2',
      },
      NOW,
    )
    expect(mapped.event).toBe('post-tool-use')
    expect(mapped.body.errorMessage).toContain('exit code 2')
    expect(mapped.body.exitCode).toBe(2)
    expect(mapped.body.metadata.resultType).toBe('failure')
  })

  // Claude Code passes the failure text in `error` (hooks reference,
  // PostToolUseFailure input: tool_name, tool_input, tool_use_id, error,
  // is_interrupt, duration_ms). The script read `tool_error`, a field that
  // does not exist, so every failure reached the broker with no message and
  // no exit code — and the test above passed because it used the same name.
  it('reads the failure text and exit code from `error`, the field Claude Code sends', () => {
    const mapped = mapHookInput(
      'PostToolUseFailure',
      {
        session_id: 's1',
        cwd: '/p',
        tool_name: 'Bash',
        tool_use_id: 'toolu_01',
        error: 'Exit code 127\nbash: line 1: nope: command not found',
        is_interrupt: false,
        duration_ms: 41,
      },
      NOW,
    )
    expect(mapped.event).toBe('post-tool-use')
    expect(mapped.body.errorMessage).toContain('command not found')
    expect(mapped.body.exitCode).toBe(127)
    expect(mapped.body.metadata.resultType).toBe('failure')
    expect(mapped.body.metadata.interrupted).toBeUndefined()
  })

  it('prefers `error` over a legacy `tool_error` and marks an interrupted call', () => {
    const mapped = mapHookInput(
      'PostToolUseFailure',
      {
        session_id: 's1',
        cwd: '/p',
        tool_name: 'Bash',
        error: 'Exit code 3',
        tool_error: 'exit code 9',
        is_interrupt: true,
      },
      NOW,
    )
    expect(mapped.body.exitCode).toBe(3)
    expect(mapped.body.metadata.interrupted).toBe(true)
  })

  it('maps UserPromptSubmit to user-prompt with a capped prompt', () => {
    const mapped = mapHookInput(
      'UserPromptSubmit',
      { session_id: 's1', cwd: '/p', prompt: 'x'.repeat(900) },
      NOW,
    )
    expect(mapped.event).toBe('user-prompt')
    expect(mapped.body.metadata.prompt).toHaveLength(500)
  })

  it('maps SessionEnd with its reason', () => {
    const mapped = mapHookInput(
      'SessionEnd',
      { session_id: 's1', cwd: '/p', reason: 'logout' },
      NOW,
    )
    expect(mapped.event).toBe('session-end')
    expect(mapped.body.metadata.reason).toBe('logout')
  })

  it('returns null for events the adapter does not forward', () => {
    expect(mapHookInput('Stop', { session_id: 's1', cwd: '/p' }, NOW)).toBeNull()
    expect(mapHookInput('PreCompact', { session_id: 's1', cwd: '/p' }, NOW)).toBeNull()
  })
})

describe('route cache', () => {
  let tempDir: string
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-route-cache-'))
  })
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('round-trips an entry and honors its TTL', () => {
    const file = join(tempDir, 'route-cache.json')
    const entry = {
      brokerUrl: 'http://127.0.0.1:3501',
      writesAllowed: true,
      projectId: 'p-1',
      expiresAtMs: 1000,
    }
    writeRouteCache(file, '/some/cwd', entry)
    expect(readRouteCache(file, '/some/cwd', 999)).toMatchObject({
      brokerUrl: 'http://127.0.0.1:3501',
    })
    expect(readRouteCache(file, '/some/cwd', 1001)).toBeNull()
    expect(readRouteCache(file, '/other/cwd', 999)).toBeNull()
  })

  it('tolerates a corrupt cache file', () => {
    const file = join(tempDir, 'route-cache.json')
    writeRouteCache(file, '/a', {
      brokerUrl: 'u',
      writesAllowed: false,
      projectId: null,
      expiresAtMs: 99,
    })
    expect(readRouteCache(join(tempDir, 'missing.json'), '/a', 0)).toBeNull()
  })
})

// ── End to end against a fake broker: the script runs as a real child
//    process, exactly as Claude Code invokes it. ──────────────────────────

interface Recorded {
  readonly path: string
  readonly cwdHeader: string | undefined
  readonly body: Record<string, unknown>
}

function startFakeBroker(opts: { resolved: boolean; reason?: string }): Promise<{
  server: Server
  url: string
  requests: Recorded[]
}> {
  const requests: Recorded[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (c: Buffer) => (raw += c.toString()))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      let body: Record<string, unknown> = {}
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      } catch {
        /* GET */
      }
      requests.push({
        path: url.pathname,
        cwdHeader: req.headers['x-scns-cwd'] as string | undefined,
        body,
      })
      res.setHeader('Content-Type', 'application/json')
      const port = (server.address() as { port: number }).port
      if (url.pathname === '/api/meta/resolve') {
        res.end(
          JSON.stringify(
            opts.resolved
              ? { resolved: true, projectId: 'proj-1', brokerUrl: `http://127.0.0.1:${port}` }
              : opts.reason
                ? { resolved: false, reason: opts.reason, projectId: 'proj-1' }
                : { resolved: false, reason: 'no-project-for-path' },
          ),
        )
        return
      }
      if (url.pathname === '/api/affect/recall') {
        res.end(JSON.stringify({ recall: 'Prior lesson: check the path first.', checkIn: false }))
        return
      }
      if (url.pathname === '/api/extension/context') {
        res.end(JSON.stringify({ additionalContext: 'Relevant SCNS memories: alpha.' }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, () => {
      const port = (server.address() as { port: number }).port
      resolve({ server, url: `http://127.0.0.1:${port}`, requests })
    })
  })
}

async function runScript(
  event: string,
  input: Record<string, unknown>,
  env: Record<string, string>,
): Promise<string> {
  const child = execFileAsync(process.execPath, [SCRIPT, event], {
    env: { ...process.env, ...env },
  })
  child.child.stdin!.end(JSON.stringify(input))
  const { stdout } = await child
  return stdout
}

describe('scns-claude-hook.mjs end to end (fake broker)', () => {
  let tempDir: string
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-hook-e2e-'))
  })
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('forwards a tool failure to the resolved child and emits the recall as additionalContext', async () => {
    const broker = await startFakeBroker({ resolved: true })
    try {
      const stdout = await runScript(
        'PostToolUseFailure',
        { session_id: 'sess-e2e', cwd: '/proj/dir', tool_name: 'Bash', tool_error: 'exit code 1' },
        { SCNS_BROKER_URL: broker.url, SCNS_ADAPTER_STATE_DIR: tempDir },
      )
      const out = JSON.parse(stdout) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string }
      }
      expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUseFailure')
      expect(out.hookSpecificOutput.additionalContext).toContain('Prior lesson')

      const hookPost = broker.requests.find((r) => r.path === '/api/hooks/post-tool-use')
      expect(hookPost).toBeDefined()
      expect(hookPost!.cwdHeader).toBe('/proj/dir')
      expect(hookPost!.body['sessionId']).toBe('sess-e2e')
      expect((hookPost!.body['metadata'] as Record<string, unknown>)['resultType']).toBe('failure')
      const recall = broker.requests.find((r) => r.path === '/api/affect/recall')
      expect(recall!.body).toMatchObject({ sessionId: 'sess-e2e', tool: 'Bash' })
    } finally {
      broker.server.close()
    }
  })

  // A model-backed SCNS worker that runs on the `claude` CLI is itself a
  // Claude Code session: without a guard its hooks would post the worker's
  // own prompt back to the broker as if a person had typed it. The spawner
  // sets SCNS_WORKER=1; the script must then do nothing at all.
  it('does nothing when SCNS_WORKER=1: no request to the broker, no output', async () => {
    const broker = await startFakeBroker({ resolved: true })
    try {
      for (const [event, input] of [
        ['SessionStart', { session_id: 'w1', cwd: '/proj/dir', source: 'startup' }],
        ['UserPromptSubmit', { session_id: 'w1', cwd: '/proj/dir', prompt: 'classify this pair' }],
        [
          'PostToolUseFailure',
          { session_id: 'w1', cwd: '/proj/dir', tool_name: 'Bash', error: 'Exit code 1' },
        ],
        ['SessionEnd', { session_id: 'w1', cwd: '/proj/dir' }],
      ] as const) {
        const stdout = await runScript(event, input, {
          SCNS_BROKER_URL: broker.url,
          SCNS_ADAPTER_STATE_DIR: tempDir,
          SCNS_WORKER: '1',
        })
        expect(stdout).toBe('')
      }
      expect(broker.requests).toEqual([])

      // Control: the same prompt without the marker does reach the broker.
      await runScript(
        'UserPromptSubmit',
        { session_id: 'u1', cwd: '/proj/dir', prompt: 'a real prompt' },
        { SCNS_BROKER_URL: broker.url, SCNS_ADAPTER_STATE_DIR: tempDir },
      )
      expect(broker.requests.length).toBeGreaterThan(0)
    } finally {
      broker.server.close()
    }
  })

  it('skips write forwards for an unregistered cwd but still serves the briefing', async () => {
    const broker = await startFakeBroker({ resolved: false })
    try {
      const stdout = await runScript(
        'UserPromptSubmit',
        { session_id: 'sess-e2e', cwd: '/unregistered/dir', prompt: 'what do we know?' },
        { SCNS_BROKER_URL: broker.url, SCNS_ADAPTER_STATE_DIR: tempDir },
      )
      const out = JSON.parse(stdout) as {
        hookSpecificOutput: { additionalContext: string }
      }
      expect(out.hookSpecificOutput.additionalContext).toContain('Relevant SCNS memories')
      expect(broker.requests.some((r) => r.path === '/api/hooks/user-prompt')).toBe(false)
      expect(broker.requests.some((r) => r.path === '/api/extension/context')).toBe(true)
    } finally {
      broker.server.close()
    }
  })

  // A project that has been idle has no broker running. The resolve that finds it that way
  // also wakes it, so the answer is good for a few seconds at most. Remembering it for the
  // full minute made a registered project look unregistered: its events were skipped and its
  // briefings came from the shared memory until the cache ran out.
  it.each(['child-idle', 'child-starting', 'child-failing', 'child-registered'])(
    'remembers a %s answer only briefly, so the next event asks again',
    async (reason) => {
      const broker = await startFakeBroker({ resolved: false, reason })
      try {
        const before = Date.now()
        await runScript(
          'SessionStart',
          { session_id: 's-wake', cwd: '/proj/dir', source: 'startup' },
          { SCNS_BROKER_URL: broker.url, SCNS_ADAPTER_STATE_DIR: tempDir },
        )
        const cache = JSON.parse(readFileSync(join(tempDir, 'route-cache.json'), 'utf8')) as Record<
          string,
          { expiresAtMs: number; writesAllowed: boolean }
        >
        expect(cache['/proj/dir']!.writesAllowed).toBe(false)
        expect(cache['/proj/dir']!.expiresAtMs - before).toBeLessThanOrEqual(5_000)
      } finally {
        broker.server.close()
      }
    },
  )

  it('CONTROL: a directory with no project is still remembered for the full minute', async () => {
    const broker = await startFakeBroker({ resolved: false })
    try {
      const before = Date.now()
      await runScript(
        'SessionStart',
        { session_id: 's-none', cwd: '/elsewhere', source: 'startup' },
        { SCNS_BROKER_URL: broker.url, SCNS_ADAPTER_STATE_DIR: tempDir },
      )
      const cache = JSON.parse(readFileSync(join(tempDir, 'route-cache.json'), 'utf8')) as Record<
        string,
        { expiresAtMs: number }
      >
      expect(cache['/elsewhere']!.expiresAtMs - before).toBeGreaterThan(50_000)
    } finally {
      broker.server.close()
    }
  })

  it('forwards session lifecycle for a registered cwd and reuses the cached route', async () => {
    const broker = await startFakeBroker({ resolved: true })
    try {
      await runScript(
        'SessionStart',
        { session_id: 'sess-e2e', cwd: '/proj/dir', source: 'startup' },
        { SCNS_BROKER_URL: broker.url, SCNS_ADAPTER_STATE_DIR: tempDir },
      )
      await runScript(
        'SessionEnd',
        { session_id: 'sess-e2e', cwd: '/proj/dir', reason: 'other' },
        { SCNS_BROKER_URL: broker.url, SCNS_ADAPTER_STATE_DIR: tempDir },
      )
      expect(broker.requests.some((r) => r.path === '/api/hooks/session-start')).toBe(true)
      expect(broker.requests.some((r) => r.path === '/api/hooks/session-end')).toBe(true)
      // Route resolved once, then served from the cache on the second run.
      expect(broker.requests.filter((r) => r.path === '/api/meta/resolve')).toHaveLength(1)
    } finally {
      broker.server.close()
    }
  })

  it('exits 0 silently when the broker is unreachable', async () => {
    const stdout = await runScript(
      'PostToolUse',
      {
        session_id: 'sess-e2e',
        cwd: '/proj/dir',
        tool_name: 'Read',
        tool_response: { type: 'text', text: 'ok' },
      },
      { SCNS_BROKER_URL: 'http://127.0.0.1:9', SCNS_ADAPTER_STATE_DIR: tempDir },
    )
    expect(stdout).toBe('')
  })
})
