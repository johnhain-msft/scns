/**
 * The Claude Code transcript ORACLE — the second transcript source for "did the human type this?".
 *
 * ## Why a second source
 * The GATE settle's ground truth has been the Copilot CLI's `session-store.db`
 * (`session-transcript.ts`). Claude Code keeps its OWN transcript instead, one JSONL file per
 * session at `~/.claude/projects/<cwd-slug>/<session-id>.jsonl`, and the adapter's `session_id`
 * (the `conversation_id` on adapter-created experience rows) IS that file's basename — verified
 * live 2026-12-06/07. Without this source every Claude-fed row is unlabelable and ages into a
 * `no-transcript` terminal mark; with it, authorship stays a LOOKUP for both CLIs.
 *
 * ## What counts as a human turn (measured on a live session, 2026-12-07)
 * The user slot in a Claude transcript is NOT "what the human typed": of 402 `type:"user"` records
 * in one live session, 391 were tool_result wrappers and several more were slash-command envelopes
 * (`<command-name>`/`<local-command-stdout>` — NOT flagged `isMeta`), interrupt notices, or
 * compaction continuations. Only ~8 were genuine prompts. The filter below is therefore
 * load-bearing: a machine turn read as human is exactly the authorship-contamination class that
 * fabricated ACCEPTs on the Copilot side (see prompt-authorship.ts).
 *
 * Hook-injected context — SCNS's own briefings included — lands in `type:"attachment"` records
 * (`hook_additional_context`), structurally separate from `type:"user"`. This module never reads
 * attachments, so a briefing can never be re-read as a human turn.
 *
 * ## Contract (mirrors session-transcript.ts exactly)
 * - **Read-only.** Plain file reads; nothing is ever created or written.
 * - **Fail-safe.** A missing/unreadable projects dir degrades to `mode: 'fallback'` with a
 *   human-readable `reason`; an unknown session id or unparsable file yields an empty turn list.
 *   Nothing here ever throws into the briefing or sweep path.
 * - **Overridable.** `SCNS_CLAUDE_PROJECTS_DIR` points at a different projects tree.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isSystemInjectedTurn } from './prompt-authorship.js'
import { parseTurnTimestamp, type HumanTurn, type SessionTranscript } from './session-transcript.js'

/** Env var that overrides the Claude Code projects-directory location. */
export const CLAUDE_PROJECTS_DIR_ENV = 'SCNS_CLAUDE_PROJECTS_DIR'

/** Session ids are hook-supplied and become a filename — accept only uuid-shaped ids so a
 *  hostile id can never walk the filesystem. */
const SESSION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/

/** Parsed transcripts are cached per session keyed by (mtime, size): the sweep reads the same
 *  conversation twice per pass (candidates + terminal classifier) and a live file can be MBs. */
const PARSE_CACHE_MAX = 64

/** Resolve the projects dir: explicit override first, else Claude Code's default home location. */
export function resolveClaudeProjectsDir(env: Record<string, string | undefined> = {}): string {
  const override = env[CLAUDE_PROJECTS_DIR_ENV]?.trim()
  if (override) return override
  const home = env['HOME']?.trim() || homedir()
  return join(home, '.claude', 'projects')
}

/**
 * Machine/system markers specific to the Claude Code user slot, ON TOP of the shared
 * `isSystemInjectedTurn` classes. Measured live rather than guessed:
 * - `<command-name>` / `<local-command-stdout>` — slash-command envelope and its output; these
 *   carry NO `isMeta` flag, so text is the only tell.
 * - `<local-command-caveat>` — the caveat wrapper around local-command blocks.
 * - `<task-notification>` — background-task events injected into the user slot.
 * - `[Request interrupted…]` — the harness's interrupt notice.
 * - "This session is being continued from a previous conversation…" — the compaction
 *   continuation summary, machine-authored by construction.
 */
export function isClaudeInjectedTurn(text: string | null | undefined): boolean {
  if (isSystemInjectedTurn(text)) return true
  const s = (text ?? '').trim().toLowerCase()
  if (/^<(command-name|local-command-stdout|local-command-caveat|task-notification)\b/.test(s)) {
    return true
  }
  if (s.startsWith('[request interrupted')) return true
  return s.startsWith('this session is being continued from a previous conversation')
}

interface TranscriptRecord {
  readonly type?: unknown
  readonly userType?: unknown
  readonly isMeta?: unknown
  readonly isSidechain?: unknown
  readonly timestamp?: unknown
  readonly message?: { role?: unknown; content?: unknown } | null
}

/** The prompt text of a user-slot record, or null when the record is not a prompt at all
 *  (tool_result wrapper, non-user record, sidechain, meta). Injected-turn filtering is SEPARATE —
 *  callers advance the turn index for every prompt-shaped record, filtered or not, mirroring the
 *  Copilot store's turn_index semantics. */
function promptText(rec: TranscriptRecord): string | null {
  if (rec.type !== 'user') return null
  if (rec.isSidechain === true) return null
  if (rec.isMeta === true) return null
  if (rec.userType !== 'external') return null
  const msg = rec.message
  if (!msg || msg.role !== 'user') return null
  const content = msg.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as { type?: unknown; text?: unknown }
    // A user-slot message carrying any tool_result is the tool-echo wrapper, never a prompt.
    if (b.type === 'tool_result') return null
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.length > 0 ? parts.join('\n') : null
}

/** Parse one transcript file into human turns. Fail-soft per line: a corrupt line is skipped,
 *  never fatal. */
export function parseClaudeTranscript(jsonl: string): readonly HumanTurn[] {
  const out: HumanTurn[] = []
  let turnIndex = -1
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let rec: TranscriptRecord
    try {
      rec = JSON.parse(trimmed) as TranscriptRecord
    } catch {
      continue
    }
    const text = promptText(rec)
    if (text === null) continue
    turnIndex += 1
    if (isClaudeInjectedTurn(text)) continue
    out.push({
      turnIndex,
      text: text.trim(),
      timestampMs: parseTurnTimestamp(typeof rec.timestamp === 'string' ? rec.timestamp : null),
    })
  }
  return out
}

export interface ClaudeTranscriptOptions {
  readonly dir?: string
  readonly env?: Record<string, string | undefined>
}

const EMPTY: readonly HumanTurn[] = Object.freeze([])

/**
 * Open the Claude Code transcript tree read-only. Never throws; inspect `mode` to learn whether
 * this source is available. An oracle-mode source still returns an empty list for session ids it
 * has no file for — the router treats that as "ask the next source".
 */
export function createClaudeSessionTranscript(
  opts: ClaudeTranscriptOptions = {},
): SessionTranscript {
  const env = opts.env ?? {}
  const explicit = opts.dir?.trim()
  const overridden = !explicit && !!env[CLAUDE_PROJECTS_DIR_ENV]?.trim()
  const dir = explicit || resolveClaudeProjectsDir(env)

  let isDir = false
  try {
    isDir = statSync(dir).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) {
    const why = `${dir} is not a readable directory`
    return {
      mode: 'fallback',
      reason: overridden ? `${CLAUDE_PROJECTS_DIR_ENV} misconfigured: ${why}` : why,
      path: dir,
      humanTurns: () => EMPTY,
      close: () => {},
    }
  }

  // session id -> transcript file path. A found path is stable (files are never moved), so a
  // cached hit skips the directory walk; a miss re-walks because new sessions appear constantly.
  const pathCache = new Map<string, string>()
  const parseCache = new Map<
    string,
    { mtimeMs: number; size: number; turns: readonly HumanTurn[] }
  >()

  function findTranscript(id: string): string | null {
    const cached = pathCache.get(id)
    if (cached && existsSync(cached)) return cached
    let subdirs: string[]
    try {
      subdirs = readdirSync(dir)
    } catch {
      return null
    }
    for (const sub of subdirs) {
      const candidate = join(dir, sub, `${id}.jsonl`)
      if (existsSync(candidate)) {
        pathCache.set(id, candidate)
        return candidate
      }
    }
    return null
  }

  return {
    mode: 'oracle',
    reason: '',
    path: dir,
    humanTurns(sessionId: string): readonly HumanTurn[] {
      const id = sessionId?.trim?.()
      if (!id || !SESSION_ID_SHAPE.test(id)) return EMPTY
      try {
        const file = findTranscript(id)
        if (file === null) return EMPTY
        const stat = statSync(file)
        const hit = parseCache.get(id)
        if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.turns
        const turns = parseClaudeTranscript(readFileSync(file, 'utf8'))
        if (parseCache.size >= PARSE_CACHE_MAX) {
          const oldest = parseCache.keys().next().value
          if (oldest !== undefined) parseCache.delete(oldest)
        }
        parseCache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, turns })
        return turns
      } catch {
        return EMPTY
      }
    },
    close() {
      pathCache.clear()
      parseCache.clear()
    },
  }
}
