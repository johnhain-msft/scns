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
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const ADAPTER_SCRIPT_NAME = 'scns-claude-hook.mjs'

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
  /** Node binary baked into the hook command; default `process.execPath`. */
  readonly nodeBin?: string
  /** Strip the adapter's entries instead of installing. */
  readonly remove?: boolean
}

export interface InstallClaudeAdapterResult {
  readonly settingsPath: string
  readonly scriptPath: string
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

  if (!opts.remove) {
    if (!existsSync(opts.scriptSourcePath)) {
      throw new Error(`installClaudeAdapter: hook script not found at ${opts.scriptSourcePath}`)
    }
    mkdirSync(targetDir, { recursive: true })
    copyFileSync(opts.scriptSourcePath, scriptPath)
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
  return { settingsPath, scriptPath, backupPath, removed: opts.remove ?? false }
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
}

/**
 * Bring an INSTALLED hook script up to date with this build (`scns update`).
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
  for (const scriptPath of inspectAdapterHooks(settings).scriptPaths) {
    if (basename(scriptPath) !== ADAPTER_SCRIPT_NAME) continue
    if (!existsSync(scriptPath)) continue
    if (readFileSync(scriptPath).equals(source)) continue
    copyFileSync(opts.scriptSourcePath, scriptPath)
    refreshed.push(scriptPath)
  }
  return { refreshed }
}
