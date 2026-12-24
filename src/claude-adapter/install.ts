/**
 * Installer for the Claude Code adapter (`scns install-claude-adapter`).
 *
 * Copies the self-contained hook script to a stable location
 * (`~/.scns/claude-adapter/`) and merges its hook entries into Claude Code's
 * user-level settings (`~/.claude/settings.json`). The merge is idempotent —
 * re-running replaces the adapter's own entries (recognized by the script
 * marker in the command) and never touches anything else in the file. A
 * timestamped backup is written before the settings file is modified.
 *
 * The memory tools are a second script (`scns-claude-mcp.mjs`, an MCP server
 * over stdio) copied beside the hook script. Claude Code keeps its MCP servers
 * in a file of its own that running sessions also write, so registration goes
 * through the `claude mcp` command and that file is never edited here.
 *
 * Event wiring, chosen deliberately:
 *  - SessionStart / PostToolUse run `async` — pure forwards, zero latency
 *    added to the session.
 *  - UserPromptSubmit / PostToolUseFailure run sync — they can inject
 *    context (memory briefing; situational recall) and the script
 *    self-caps its requests far below the hook timeout.
 *  - SessionEnd runs sync with a 3s hook timeout; Claude Code grants all
 *    SessionEnd hooks a shared 1.5s budget, so the script caps its one
 *    request at 900ms.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const ADAPTER_SCRIPT_NAME = 'scns-claude-hook.mjs'
/** The memory tools: an MCP server over stdio, installed beside the hook script. */
export const ADAPTER_MCP_SCRIPT_NAME = 'scns-claude-mcp.mjs'
/** The name the tools are registered under; tools appear as `mcp__scns__<tool>`. */
export const ADAPTER_MCP_SERVER_NAME = 'scns'

/** Marker used to recognize (and replace) this adapter's own hook entries. */
const COMMAND_MARKER = ADAPTER_SCRIPT_NAME

interface HookCommand {
  readonly type: 'command'
  readonly command: string
  readonly timeout: number
  readonly async?: boolean
}

interface HookEntry {
  readonly matcher?: string
  readonly hooks: ReadonlyArray<HookCommand>
}

const ADAPTER_EVENTS: ReadonlyArray<{
  readonly event: string
  readonly timeout: number
  readonly async: boolean
}> = [
  { event: 'SessionStart', timeout: 10, async: true },
  { event: 'UserPromptSubmit', timeout: 5, async: false },
  { event: 'PostToolUse', timeout: 10, async: true },
  { event: 'PostToolUseFailure', timeout: 5, async: false },
  { event: 'SessionEnd', timeout: 3, async: false },
]

function isAdapterEntry(entry: unknown): boolean {
  if (entry === null || typeof entry !== 'object') return false
  const hooks = (entry as { hooks?: unknown }).hooks
  if (!Array.isArray(hooks)) return false
  return hooks.some(
    (h) =>
      h !== null &&
      typeof h === 'object' &&
      typeof (h as { command?: unknown }).command === 'string' &&
      (h as { command: string }).command.includes(COMMAND_MARKER),
  )
}

/**
 * Pure merge: returns a NEW settings object with the adapter's hook entries
 * present exactly once per event, every foreign entry untouched. Passing
 * `remove: true` strips the adapter's entries instead (and drops hook arrays
 * — or the whole hooks object — left empty by the removal).
 */
export function mergeAdapterHooks(
  settings: Record<string, unknown>,
  scriptPath: string,
  nodeBin: string,
  opts?: { remove?: boolean },
): Record<string, unknown> {
  const existingHooks =
    settings['hooks'] !== null &&
    typeof settings['hooks'] === 'object' &&
    !Array.isArray(settings['hooks'])
      ? (settings['hooks'] as Record<string, unknown>)
      : {}
  const hooks: Record<string, unknown> = {}
  for (const [event, entries] of Object.entries(existingHooks)) {
    const kept = Array.isArray(entries) ? entries.filter((e) => !isAdapterEntry(e)) : entries
    if (!Array.isArray(kept) || kept.length > 0) hooks[event] = kept
  }
  if (!opts?.remove) {
    for (const { event, timeout, async } of ADAPTER_EVENTS) {
      const entry: HookEntry = {
        hooks: [
          {
            type: 'command',
            command: `"${nodeBin}" "${scriptPath}" ${event}`,
            timeout,
            ...(async ? { async: true } : {}),
          },
        ],
      }
      const existing = hooks[event]
      hooks[event] = Array.isArray(existing) ? [...existing, entry] : [entry]
    }
  }
  const next: Record<string, unknown> = { ...settings }
  if (Object.keys(hooks).length > 0) next['hooks'] = hooks
  else delete next['hooks']
  return next
}

export interface InstallClaudeAdapterOptions {
  /** Claude Code settings file; default `~/.claude/settings.json`. */
  readonly settingsPath?: string
  /** Where the hook script is installed; default `~/.scns/claude-adapter`. */
  readonly targetDir?: string
  /** The built script to copy (dist location); required. */
  readonly scriptSourcePath: string
  /** The built memory-tools script to copy beside it. Omit for a hooks-only install. */
  readonly mcpScriptSourcePath?: string
  /** Node binary baked into the hook command; default `process.execPath`. */
  readonly nodeBin?: string
  /** Strip the adapter's entries instead of installing. */
  readonly remove?: boolean
}

export interface InstallClaudeAdapterResult {
  readonly settingsPath: string
  readonly scriptPath: string
  /** Where the memory-tools script was copied; null when none was installed. */
  readonly mcpScriptPath: string | null
  readonly backupPath: string | null
  readonly removed: boolean
}

export function installClaudeAdapter(
  opts: InstallClaudeAdapterOptions,
): InstallClaudeAdapterResult {
  const settingsPath = opts.settingsPath ?? join(homedir(), '.claude', 'settings.json')
  const targetDir = opts.targetDir ?? join(homedir(), '.scns', 'claude-adapter')
  const nodeBin = opts.nodeBin ?? process.execPath
  const scriptPath = join(targetDir, ADAPTER_SCRIPT_NAME)
  let mcpScriptPath: string | null = null

  if (!opts.remove) {
    // Both sources are checked before anything is written.
    if (!existsSync(opts.scriptSourcePath)) {
      throw new Error(`installClaudeAdapter: hook script not found at ${opts.scriptSourcePath}`)
    }
    if (opts.mcpScriptSourcePath !== undefined && !existsSync(opts.mcpScriptSourcePath)) {
      throw new Error(`installClaudeAdapter: tools script not found at ${opts.mcpScriptSourcePath}`)
    }
    mkdirSync(targetDir, { recursive: true })
    copyFileSync(opts.scriptSourcePath, scriptPath)
    if (opts.mcpScriptSourcePath !== undefined) {
      mcpScriptPath = join(targetDir, ADAPTER_MCP_SCRIPT_NAME)
      copyFileSync(opts.mcpScriptSourcePath, mcpScriptPath)
    }
  }

  let settings: Record<string, unknown> = {}
  let backupPath: string | null = null
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, 'utf8')
    const parsed: unknown = JSON.parse(raw) // malformed settings must FAIL, never be overwritten
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`installClaudeAdapter: ${settingsPath} is not a JSON object`)
    }
    settings = parsed as Record<string, unknown>
    backupPath = `${settingsPath}.bak-scns-${Date.now()}`
    writeFileSync(backupPath, raw)
  } else {
    mkdirSync(dirname(settingsPath), { recursive: true })
  }

  const merged = mergeAdapterHooks(settings, scriptPath, nodeBin, { remove: opts.remove ?? false })
  writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + '\n')
  return { settingsPath, scriptPath, mcpScriptPath, backupPath, removed: opts.remove ?? false }
}

// ── Memory tools: registration with the `claude` CLI ───────────────

export interface ClaudeMcpArgsOptions {
  readonly nodeBin?: string
  readonly scriptPath?: string
  readonly remove?: boolean
}

/** Arguments for `claude` that add (or remove) the tools at user scope. */
export function claudeMcpArgs(opts: ClaudeMcpArgsOptions): string[] {
  if (opts.remove) return ['mcp', 'remove', '--scope', 'user', ADAPTER_MCP_SERVER_NAME]
  return [
    'mcp',
    'add',
    '--scope',
    'user',
    ADAPTER_MCP_SERVER_NAME,
    '--',
    opts.nodeBin ?? process.execPath,
    opts.scriptPath ?? '',
  ]
}

/** The CLI answers in well under a second; this only stops a hung one from hanging the installer. */
const CLAUDE_CLI_TIMEOUT_MS = 30_000

/** For a command shown to a person to paste into a POSIX shell. */
const shellQuote = (arg: string): string => (/[^\w@%+=:,./-]/.test(arg) ? JSON.stringify(arg) : arg)

/**
 * The command line handed to a Windows shell, where the CLI is a `.cmd` shim
 * that only a shell can start. Every argument is quoted, so `&`, `|`, spaces
 * and the like cannot split the command. Two characters stay dangerous even
 * inside quotes: `%` (variable expansion) and `"` itself. An argument holding
 * either is refused (null) and the caller prints the command to run by hand.
 */
export function windowsCommandLine(args: ReadonlyArray<string>, bin = 'claude'): string | null {
  const words = [bin, ...args]
  if (words.some((word) => /[%"]/.test(word))) return null
  return words.map((word) => `"${word}"`).join(' ')
}

function runClaude(args: ReadonlyArray<string>): void {
  if (process.platform === 'win32') {
    const commandLine = windowsCommandLine(args)
    if (commandLine === null) {
      throw new Error('a path contains % or ", which cannot be passed safely to the Windows shell')
    }
    execFileSync(commandLine, {
      stdio: 'pipe',
      shell: true,
      windowsHide: true,
      timeout: CLAUDE_CLI_TIMEOUT_MS,
    })
    return
  }
  execFileSync('claude', [...args], {
    stdio: 'pipe',
    windowsHide: true,
    timeout: CLAUDE_CLI_TIMEOUT_MS,
  })
}

export interface RegisterClaudeMcpOptions extends ClaudeMcpArgsOptions {
  /** Runs `claude <args>` and throws on failure. Injected by tests. */
  readonly run?: (args: ReadonlyArray<string>) => void
}

export interface RegisterClaudeMcpResult {
  readonly ok: boolean
  readonly action: 'registered' | 'removed'
  /** Why it failed, when it did. */
  readonly error?: string
  /** The command a person can run instead, when it failed. */
  readonly manualCommand?: string
}

/** Everything a failed CLI run said, for telling "nothing to remove" from a real failure. */
function failureText(err: unknown): string {
  const parts = [err instanceof Error ? err.message : String(err)]
  for (const stream of ['stderr', 'stdout'] as const) {
    const value = (err as Record<string, unknown> | null)?.[stream]
    if (typeof value === 'string') parts.push(value)
    else if (Buffer.isBuffer(value)) parts.push(value.toString('utf8'))
  }
  return parts.join('\n')
}

/** The CLI ran and said there is no such server: the wanted end state already holds. */
const nothingToRemove = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code !== 'ENOENT' &&
  /no mcp server|not found|does not exist/i.test(failureText(err))

/**
 * Register the memory tools with Claude Code, or remove them.
 *
 * Registering first removes any earlier entry of the same name, so a re-run
 * (or a moved install) replaces it instead of failing on "already exists".
 * Never throws: a missing or failing `claude` CLI comes back as `ok: false`
 * with the command to run by hand, because the hooks half of the install is
 * still good without the tools. A remove counts as done only when the CLI ran
 * and either removed the entry or said there was none; any other failure is
 * reported, so "removed" is never printed over a registration still in place.
 */
export function registerClaudeMcp(opts: RegisterClaudeMcpOptions): RegisterClaudeMcpResult {
  const run = opts.run ?? runClaude
  const removeArgs = claudeMcpArgs({ remove: true })
  const manual = (args: ReadonlyArray<string>): string =>
    ['claude', ...args].map(shellQuote).join(' ')
  const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

  if (opts.remove) {
    try {
      run(removeArgs)
    } catch (err) {
      if (!nothingToRemove(err)) {
        return {
          ok: false,
          action: 'removed',
          error: message(err),
          manualCommand: manual(removeArgs),
        }
      }
    }
    return { ok: true, action: 'removed' }
  }

  const addArgs = claudeMcpArgs(opts)
  try {
    try {
      run(removeArgs)
    } catch (err) {
      // "No such server" is the normal first-install answer. Anything else
      // (no CLI, a config it cannot write) will fail the add too: stop here.
      if (!nothingToRemove(err)) throw err
    }
    run(addArgs)
    return { ok: true, action: 'registered' }
  } catch (err) {
    return {
      ok: false,
      action: 'registered',
      error: message(err),
      manualCommand: manual(addArgs),
    }
  }
}

// ── Inspection and refresh (doctor, update) ───────────────────────────

export interface AdapterHookStatus {
  /** Adapter events that have an entry, in the installer's order. */
  readonly events: ReadonlyArray<string>
  /** Adapter events with no entry. All of them when nothing is installed. */
  readonly missingEvents: ReadonlyArray<string>
  /** Distinct hook-script paths the entries invoke (normally exactly one). */
  readonly scriptPaths: ReadonlyArray<string>
}

/** The script path inside an adapter hook command (`"<node>" "<script>" <Event>`). */
function scriptPathFromCommand(command: string): string | null {
  const quoted = /"([^"]*)"/g
  for (let m = quoted.exec(command); m !== null; m = quoted.exec(command)) {
    if (m[1]!.includes(COMMAND_MARKER)) return m[1]!
  }
  // A hand-edited, unquoted command.
  return command.split(/\s+/).find((token) => token.includes(COMMAND_MARKER)) ?? null
}

/**
 * Pure read of what the installer left in a Claude Code settings object.
 * Accepts anything (a parsed file may be any JSON value) and never throws.
 */
export function inspectAdapterHooks(settings: unknown): AdapterHookStatus {
  const hooks =
    settings !== null && typeof settings === 'object' && !Array.isArray(settings)
      ? (settings as { hooks?: unknown }).hooks
      : undefined
  const byEvent =
    hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)
      ? (hooks as Record<string, unknown>)
      : {}
  const events: string[] = []
  const missingEvents: string[] = []
  const scriptPaths = new Set<string>()
  for (const { event } of ADAPTER_EVENTS) {
    const entries = byEvent[event]
    const own = Array.isArray(entries) ? entries.filter((e) => isAdapterEntry(e)) : []
    if (own.length === 0) {
      missingEvents.push(event)
      continue
    }
    events.push(event)
    for (const entry of own) {
      for (const h of (entry as { hooks: ReadonlyArray<{ command?: unknown }> }).hooks) {
        if (typeof h?.command !== 'string') continue
        const scriptPath = scriptPathFromCommand(h.command)
        if (scriptPath !== null) scriptPaths.add(scriptPath)
      }
    }
  }
  return { events, missingEvents, scriptPaths: [...scriptPaths] }
}

export interface RefreshAdapterScriptOptions {
  /** Claude Code settings file; default `~/.claude/settings.json`. */
  readonly settingsPath?: string
  /** The freshly built script (dist location). */
  readonly scriptSourcePath: string
  /** The freshly built memory-tools script, refreshed where one is installed. */
  readonly mcpScriptSourcePath?: string
}

/**
 * Bring the INSTALLED adapter scripts up to date with this build (`scns update`).
 *
 * The installer copies the script to a stable path, so a rebuild alone leaves
 * the hooks running the old one. This rewrites only that copy: the settings
 * file is not touched (the hook commands already point at the right path) and
 * no backup is written.
 *
 * Quietly does nothing when the adapter is not installed, the settings are
 * unreadable, or the built script is missing. Never creates a script that is
 * not already there: hooks pointing at a missing script are a broken install
 * for `doctor` to report and `install-claude-adapter` to repair. A failed
 * copy throws, so the caller can say so.
 */
export function refreshInstalledAdapterScript(opts: RefreshAdapterScriptOptions): {
  readonly refreshed: ReadonlyArray<string>
} {
  const settingsPath = opts.settingsPath ?? join(homedir(), '.claude', 'settings.json')
  const refreshed: string[] = []
  if (!existsSync(opts.scriptSourcePath) || !existsSync(settingsPath)) return { refreshed }
  let settings: unknown
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  } catch {
    return { refreshed }
  }
  const source = readFileSync(opts.scriptSourcePath)
  const mcpSource =
    opts.mcpScriptSourcePath !== undefined && existsSync(opts.mcpScriptSourcePath)
      ? readFileSync(opts.mcpScriptSourcePath)
      : null
  for (const scriptPath of inspectAdapterHooks(settings).scriptPaths) {
    if (basename(scriptPath) !== ADAPTER_SCRIPT_NAME) continue
    if (existsSync(scriptPath) && !readFileSync(scriptPath).equals(source)) {
      copyFileSync(opts.scriptSourcePath, scriptPath)
      refreshed.push(scriptPath)
    }
    // The tools script sits beside the hook script. Only an installed copy is
    // refreshed: creating one would not register it with Claude Code.
    const mcpPath = join(dirname(scriptPath), ADAPTER_MCP_SCRIPT_NAME)
    if (mcpSource !== null && existsSync(mcpPath) && !readFileSync(mcpPath).equals(mcpSource)) {
      copyFileSync(opts.mcpScriptSourcePath!, mcpPath)
      refreshed.push(mcpPath)
    }
  }
  return { refreshed }
}
