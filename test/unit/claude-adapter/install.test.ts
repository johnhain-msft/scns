import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ADAPTER_SCRIPT_NAME,
  ADAPTER_MCP_SCRIPT_NAME,
  ADAPTER_MCP_SERVER_NAME,
  claudeMcpArgs,
  registerClaudeMcp,
  windowsCommandLine,
  installClaudeAdapter,
  mergeAdapterHooks,
  inspectAdapterHooks,
  refreshInstalledAdapterScript,
} from '../../../src/claude-adapter/install.js'

const SCRIPT = '/opt/scns/claude-adapter/scns-claude-hook.mjs'
const NODE = '/usr/local/bin/node'

describe('mergeAdapterHooks', () => {
  it('adds one entry per adapter event to empty settings', () => {
    const merged = mergeAdapterHooks({}, SCRIPT, NODE)
    const hooks = merged['hooks'] as Record<string, Array<{ hooks: Array<{ command: string }> }>>
    for (const event of [
      'SessionStart',
      'UserPromptSubmit',
      'PostToolUse',
      'PostToolUseFailure',
      'SessionEnd',
    ]) {
      expect(hooks[event]).toHaveLength(1)
      expect(hooks[event]![0]!.hooks[0]!.command).toBe(`"${NODE}" "${SCRIPT}" ${event}`)
    }
  })

  it('forwards run async; injectors and session-end run sync', () => {
    const merged = mergeAdapterHooks({}, SCRIPT, NODE)
    const hooks = merged['hooks'] as Record<
      string,
      Array<{ hooks: Array<{ async?: boolean; timeout: number }> }>
    >
    expect(hooks['SessionStart']![0]!.hooks[0]!.async).toBe(true)
    expect(hooks['PostToolUse']![0]!.hooks[0]!.async).toBe(true)
    expect(hooks['UserPromptSubmit']![0]!.hooks[0]!.async).toBeUndefined()
    expect(hooks['PostToolUseFailure']![0]!.hooks[0]!.async).toBeUndefined()
    expect(hooks['SessionEnd']![0]!.hooks[0]!.async).toBeUndefined()
    // SessionEnd hooks share a 1.5s budget — the entry keeps a small timeout.
    expect(hooks['SessionEnd']![0]!.hooks[0]!.timeout).toBeLessThanOrEqual(5)
  })

  it('preserves foreign hook entries and other settings keys', () => {
    const settings = {
      model: 'opus',
      hooks: {
        PostToolUse: [
          { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'prettier-hook.sh' }] },
        ],
        Stop: [{ hooks: [{ type: 'command', command: 'usage-analytics.sh' }] }],
      },
    }
    const merged = mergeAdapterHooks(settings, SCRIPT, NODE)
    expect(merged['model']).toBe('opus')
    const hooks = merged['hooks'] as Record<string, Array<{ hooks: Array<{ command: string }> }>>
    expect(hooks['PostToolUse']).toHaveLength(2)
    expect(hooks['PostToolUse']![0]!.hooks[0]!.command).toBe('prettier-hook.sh')
    expect(hooks['Stop']).toHaveLength(1)
    // The input object is not mutated.
    expect(settings.hooks.PostToolUse).toHaveLength(1)
  })

  it('is idempotent: re-running replaces its own entries, never stacks them', () => {
    const once = mergeAdapterHooks({}, SCRIPT, NODE)
    const twice = mergeAdapterHooks(once, '/elsewhere/scns-claude-hook.mjs', NODE)
    const hooks = twice['hooks'] as Record<string, Array<{ hooks: Array<{ command: string }> }>>
    expect(hooks['PostToolUse']).toHaveLength(1)
    expect(hooks['PostToolUse']![0]!.hooks[0]!.command).toContain('/elsewhere/')
  })

  it('remove strips adapter entries and drops emptied arrays', () => {
    const withForeign = mergeAdapterHooks(
      { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'keep-me.sh' }] }] } },
      SCRIPT,
      NODE,
    )
    const removed = mergeAdapterHooks(withForeign, SCRIPT, NODE, { remove: true })
    const hooks = removed['hooks'] as Record<string, unknown>
    expect(hooks['PostToolUse']).toBeUndefined()
    expect(hooks['SessionEnd']).toBeUndefined()
    expect(Array.isArray(hooks['Stop'])).toBe(true)
  })

  it('remove on adapter-only settings drops the hooks object entirely', () => {
    const removed = mergeAdapterHooks(mergeAdapterHooks({}, SCRIPT, NODE), SCRIPT, NODE, {
      remove: true,
    })
    expect(removed['hooks']).toBeUndefined()
  })
})

describe('installClaudeAdapter', () => {
  let tempDir: string
  let settingsPath: string
  let targetDir: string
  let sourcePath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-claude-adapter-'))
    settingsPath = join(tempDir, 'claude', 'settings.json')
    targetDir = join(tempDir, 'scns', 'claude-adapter')
    sourcePath = join(tempDir, ADAPTER_SCRIPT_NAME)
    writeFileSync(sourcePath, '// hook script fixture\n')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('copies the script, creates settings, reports no backup for a fresh file', () => {
    const result = installClaudeAdapter({
      settingsPath,
      targetDir,
      scriptSourcePath: sourcePath,
      nodeBin: NODE,
    })
    expect(result.backupPath).toBeNull()
    expect(existsSync(result.scriptPath)).toBe(true)
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    const hooks = settings['hooks'] as Record<string, unknown>
    expect(Object.keys(hooks)).toContain('PostToolUseFailure')
  })

  it('backs up an existing settings file and preserves its content', () => {
    mkdirSync(join(tempDir, 'claude'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({ model: 'opus' }))
    const result = installClaudeAdapter({
      settingsPath,
      targetDir,
      scriptSourcePath: sourcePath,
      nodeBin: NODE,
    })
    expect(result.backupPath).not.toBeNull()
    expect(JSON.parse(readFileSync(result.backupPath!, 'utf8'))).toEqual({ model: 'opus' })
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(settings['model']).toBe('opus')
  })

  it('refuses to clobber a malformed settings file', () => {
    mkdirSync(join(tempDir, 'claude'), { recursive: true })
    writeFileSync(settingsPath, '{ not json')
    expect(() =>
      installClaudeAdapter({
        settingsPath,
        targetDir,
        scriptSourcePath: sourcePath,
        nodeBin: NODE,
      }),
    ).toThrow()
    expect(readFileSync(settingsPath, 'utf8')).toBe('{ not json')
  })

  it('remove strips the adapter entries from settings', () => {
    installClaudeAdapter({ settingsPath, targetDir, scriptSourcePath: sourcePath, nodeBin: NODE })
    const result = installClaudeAdapter({
      settingsPath,
      targetDir,
      scriptSourcePath: sourcePath,
      nodeBin: NODE,
      remove: true,
    })
    expect(result.removed).toBe(true)
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(settings['hooks']).toBeUndefined()
  })
})

describe('inspectAdapterHooks', () => {
  const ALL = [
    'SessionStart',
    'UserPromptSubmit',
    'PostToolUse',
    'PostToolUseFailure',
    'SessionEnd',
  ]

  it('reports every event and the script path after an install', () => {
    const status = inspectAdapterHooks(mergeAdapterHooks({}, SCRIPT, NODE))
    expect(status.events).toEqual(ALL)
    expect(status.missingEvents).toEqual([])
    expect(status.scriptPaths).toEqual([SCRIPT])
  })

  it('reports nothing installed for settings without adapter entries', () => {
    const foreignOnly = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x.sh' }] }] } }
    for (const settings of [{}, { hooks: {} }, foreignOnly, null, 'nope', []]) {
      const status = inspectAdapterHooks(settings)
      expect(status.events).toEqual([])
      expect(status.missingEvents).toEqual(ALL)
      expect(status.scriptPaths).toEqual([])
    }
  })

  it('names the events a partial install is missing', () => {
    const merged = mergeAdapterHooks({}, SCRIPT, NODE) as { hooks: Record<string, unknown> }
    delete merged.hooks['SessionEnd']
    delete merged.hooks['PostToolUseFailure']
    const status = inspectAdapterHooks(merged)
    expect(status.events).toEqual(['SessionStart', 'UserPromptSubmit', 'PostToolUse'])
    expect(status.missingEvents).toEqual(['PostToolUseFailure', 'SessionEnd'])
  })

  it('reads a script path that contains spaces', () => {
    const spaced = '/Users/Jo Doe/.scns/claude-adapter/scns-claude-hook.mjs'
    const status = inspectAdapterHooks(mergeAdapterHooks({}, spaced, '/opt/my node/bin/node'))
    expect(status.scriptPaths).toEqual([spaced])
  })
})

describe('refreshInstalledAdapterScript', () => {
  let dir: string
  let settingsPath: string
  let installed: string
  let built: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scns-adapter-refresh-'))
    settingsPath = join(dir, 'settings.json')
    installed = join(dir, 'installed', ADAPTER_SCRIPT_NAME)
    built = join(dir, 'dist', ADAPTER_SCRIPT_NAME)
    mkdirSync(join(dir, 'installed'))
    mkdirSync(join(dir, 'dist'))
    writeFileSync(built, '// build 2\n')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('copies the built script over a stale installed copy and leaves settings alone', () => {
    writeFileSync(installed, '// build 1\n')
    const settings = JSON.stringify(mergeAdapterHooks({ model: 'x' }, installed, NODE))
    writeFileSync(settingsPath, settings)

    const result = refreshInstalledAdapterScript({ settingsPath, scriptSourcePath: built })

    expect(result.refreshed).toEqual([installed])
    expect(readFileSync(installed, 'utf8')).toBe('// build 2\n')
    expect(readFileSync(settingsPath, 'utf8')).toBe(settings)
  })

  it('does nothing when the installed copy is already current', () => {
    writeFileSync(installed, '// build 2\n')
    writeFileSync(settingsPath, JSON.stringify(mergeAdapterHooks({}, installed, NODE)))
    const result = refreshInstalledAdapterScript({ settingsPath, scriptSourcePath: built })
    expect(result.refreshed).toEqual([])
  })

  it('does nothing when the adapter is not installed', () => {
    // No settings file at all.
    expect(
      refreshInstalledAdapterScript({ settingsPath, scriptSourcePath: built }).refreshed,
    ).toEqual([])
    // Settings without adapter entries.
    writeFileSync(settingsPath, JSON.stringify({ model: 'x' }))
    expect(
      refreshInstalledAdapterScript({ settingsPath, scriptSourcePath: built }).refreshed,
    ).toEqual([])
    // Malformed settings: never throws, never writes.
    writeFileSync(settingsPath, '{ not json')
    expect(
      refreshInstalledAdapterScript({ settingsPath, scriptSourcePath: built }).refreshed,
    ).toEqual([])
  })

  it('never creates a script the hooks point at but that is not there', () => {
    // Hooks reference a script that was deleted: that is a broken install for
    // `doctor` to report and `install-claude-adapter` to repair, not something
    // an update should paper over by writing into an arbitrary path.
    writeFileSync(settingsPath, JSON.stringify(mergeAdapterHooks({}, installed, NODE)))
    const result = refreshInstalledAdapterScript({ settingsPath, scriptSourcePath: built })
    expect(result.refreshed).toEqual([])
    expect(existsSync(installed)).toBe(false)
  })

  it('does nothing when the built script is missing', () => {
    writeFileSync(installed, '// build 1\n')
    writeFileSync(settingsPath, JSON.stringify(mergeAdapterHooks({}, installed, NODE)))
    const result = refreshInstalledAdapterScript({
      settingsPath,
      scriptSourcePath: join(dir, 'dist', 'missing.mjs'),
    })
    expect(result.refreshed).toEqual([])
    expect(readFileSync(installed, 'utf8')).toBe('// build 1\n')
  })
})

// ── The memory tools (MCP server) ─────────────────────────────
// Hooks alone let the broker watch a Claude Code session. The tools script is
// what lets the session act on memory; the installer copies it beside the hook
// script and asks the `claude` CLI to register it. The CLI owns the file MCP
// servers are kept in, so the installer never edits that file itself.
describe('memory tools: script copy', () => {
  let dir: string
  let hookSource: string
  let mcpSource: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scns-adapter-mcp-'))
    hookSource = join(dir, 'built', ADAPTER_SCRIPT_NAME)
    mcpSource = join(dir, 'built', ADAPTER_MCP_SCRIPT_NAME)
    mkdirSync(join(dir, 'built'), { recursive: true })
    writeFileSync(hookSource, '// hook v2\n')
    writeFileSync(mcpSource, '// tools v2\n')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const install = (extra?: Record<string, unknown>) =>
    installClaudeAdapter({
      scriptSourcePath: hookSource,
      settingsPath: join(dir, 'settings.json'),
      targetDir: join(dir, 'target'),
      nodeBin: NODE,
      ...extra,
    })

  it('copies the tools script beside the hook script and reports its path', () => {
    const result = install({ mcpScriptSourcePath: mcpSource })
    expect(result.mcpScriptPath).toBe(join(dir, 'target', ADAPTER_MCP_SCRIPT_NAME))
    expect(readFileSync(result.mcpScriptPath!, 'utf8')).toBe('// tools v2\n')
  })

  it('installs hooks only when no tools script is given', () => {
    const result = install()
    expect(result.mcpScriptPath).toBeNull()
    expect(existsSync(join(dir, 'target', ADAPTER_MCP_SCRIPT_NAME))).toBe(false)
  })

  it('fails before touching settings when the tools script is missing', () => {
    expect(() => install({ mcpScriptSourcePath: join(dir, 'built', 'absent.mjs') })).toThrow(
      /tools script not found/,
    )
    expect(existsSync(join(dir, 'settings.json'))).toBe(false)
  })

  it('update refreshes a stale installed tools script, and never creates one', () => {
    install({ mcpScriptSourcePath: mcpSource })
    const installed = join(dir, 'target', ADAPTER_MCP_SCRIPT_NAME)
    writeFileSync(installed, '// tools v1\n')
    const first = refreshInstalledAdapterScript({
      settingsPath: join(dir, 'settings.json'),
      scriptSourcePath: hookSource,
      mcpScriptSourcePath: mcpSource,
    })
    expect(first.refreshed).toEqual([installed])
    expect(readFileSync(installed, 'utf8')).toBe('// tools v2\n')

    // A hooks-only install has no tools script; a refresh must not add one,
    // because nothing registered it with Claude Code.
    rmSync(installed)
    const second = refreshInstalledAdapterScript({
      settingsPath: join(dir, 'settings.json'),
      scriptSourcePath: hookSource,
      mcpScriptSourcePath: mcpSource,
    })
    expect(second.refreshed).toEqual([])
    expect(existsSync(installed)).toBe(false)
  })
})

describe('memory tools: registration with the claude CLI', () => {
  const MCP = '/home/u/.scns/claude-adapter/scns-claude-mcp.mjs'

  it('builds the add and remove argument lists', () => {
    expect(ADAPTER_MCP_SERVER_NAME).toBe('scns')
    expect(claudeMcpArgs({ nodeBin: NODE, scriptPath: MCP })).toEqual([
      'mcp',
      'add',
      '--scope',
      'user',
      'scns',
      '--',
      NODE,
      MCP,
    ])
    expect(claudeMcpArgs({ remove: true })).toEqual(['mcp', 'remove', '--scope', 'user', 'scns'])
  })

  it('removes any earlier registration, then adds: re-running never fails on "already exists"', () => {
    const calls: string[][] = []
    const result = registerClaudeMcp({
      nodeBin: NODE,
      scriptPath: MCP,
      run: (args) => {
        calls.push([...args])
        if (args[1] === 'remove') throw new Error('No MCP server found with name: scns')
      },
    })
    expect(calls.map((c) => c[1])).toEqual(['remove', 'add'])
    expect(result).toEqual({ ok: true, action: 'registered' })
  })

  it('reports the command to run by hand when the claude CLI is not there', () => {
    const result = registerClaudeMcp({
      nodeBin: '/opt/my node/bin/node',
      scriptPath: MCP,
      run: () => {
        throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })
      },
    })
    expect(result.ok).toBe(false)
    expect(result.action).toBe('registered')
    expect(result.error).toMatch(/ENOENT/)
    expect(result.manualCommand).toBe(
      `claude mcp add --scope user scns -- "/opt/my node/bin/node" ${MCP}`,
    )
  })

  it('remove is quiet about a registration that was never there', () => {
    const result = registerClaudeMcp({
      remove: true,
      run: () => {
        throw new Error('No MCP server found with name: scns')
      },
    })
    expect(result).toEqual({ ok: true, action: 'removed' })
  })

  // Saying "removed" when the CLI could not be run leaves the tools registered and the person
  // believing otherwise.
  it('remove reports failure when the claude CLI is missing or fails for another reason', () => {
    for (const failure of [
      Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }),
      new Error('EACCES: permission denied, open config'),
    ]) {
      const result = registerClaudeMcp({
        remove: true,
        run: () => {
          throw failure
        },
      })
      expect(result.ok).toBe(false)
      expect(result.action).toBe('removed')
      expect(result.manualCommand).toBe('claude mcp remove --scope user scns')
    }
  })

  it('a failed add after the old entry was removed says so and gives the command', () => {
    const result = registerClaudeMcp({
      nodeBin: NODE,
      scriptPath: MCP,
      run: (args) => {
        if (args[1] === 'add') throw new Error('Invalid configuration')
      },
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/Invalid configuration/)
    expect(result.manualCommand).toContain('claude mcp add --scope user scns --')
  })
})

describe('memory tools: the command line built for a Windows shell', () => {
  it('quotes every argument, so & and spaces cannot split the command', () => {
    expect(windowsCommandLine(['mcp', 'add', 'C:\\A&B\\node.exe', 'C:\\my dir\\s.mjs'])).toBe(
      '"claude" "mcp" "add" "C:\\A&B\\node.exe" "C:\\my dir\\s.mjs"',
    )
  })

  it('refuses an argument the shell would still rewrite inside quotes', () => {
    expect(windowsCommandLine(['mcp', 'add', 'C:\\%TEMP%\\node.exe'])).toBeNull()
    expect(windowsCommandLine(['mcp', 'add', 'C:\\a"b\\node.exe'])).toBeNull()
  })

  it('takes another binary, under the same rules', () => {
    expect(windowsCommandLine(['-p', ''], 'C:\\my dir\\claude.cmd')).toBe(
      '"C:\\my dir\\claude.cmd" "-p" ""',
    )
    expect(windowsCommandLine(['-p'], '%APPDATA%\\claude.cmd')).toBeNull()
  })
})
