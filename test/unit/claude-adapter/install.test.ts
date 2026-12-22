import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ADAPTER_SCRIPT_NAME,
  installClaudeAdapter,
  mergeAdapterHooks,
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
