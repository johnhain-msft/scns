#!/usr/bin/env node
/**
 * SCNS adapter for Claude Code — the second client of the broker's HTTP API.
 *
 * Invoked by Claude Code hooks (settings.json entries written by
 * `scns install-claude-adapter`) as `node scns-claude-hook.mjs <EventName>`
 * with the hook's JSON on stdin. One short-lived process per event — unlike
 * the long-lived Copilot extension fork, so route resolution is cached on
 * disk and every request is tightly time-boxed.
 *
 * Contract mirrored from the Copilot extension (extension-template.ts):
 *  - Resolve the owning child broker via GET /api/meta/resolve?path=<cwd>;
 *    an unregistered cwd falls back to the global broker where WRITES are
 *    refused by the server-side guard — this script skips them client-side
 *    (reads, like the context briefing, stay allowed; the broker suppresses
 *    their write side-effects for foreign cwds).
 *  - Every request claims X-SCNS-Cwd so the write guard can judge it.
 *  - Hook forwards POST /api/hooks/<event> in SessionHookEventSchema shape;
 *    the broker auto-registers sessions from these, so there is no separate
 *    register call.
 *  - A failed tool consults POST /api/affect/recall and hands any lesson
 *    back as additionalContext; a user prompt consults
 *    POST /api/extension/context for the memory briefing the same way.
 *
 * Fail-open everywhere: no broker, slow broker, bad JSON — the hook exits 0
 * with no output and Claude Code proceeds untouched.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const GLOBAL_BROKER_URL = process.env.SCNS_BROKER_URL || 'http://127.0.0.1:3456'
const BROKER_TOKEN = process.env.BROKER_TOKEN || ''
const STATE_DIR = process.env.SCNS_ADAPTER_STATE_DIR || join(homedir(), '.scns', 'claude-adapter')
const ROUTE_TTL_MS = 60_000
const ROUTE_FAILURE_TTL_MS = 30_000
/**
 * How long a "registered, broker not up yet" answer is remembered. Asking is
 * what wakes an idle project, so that answer goes stale within seconds; the
 * next event has to ask again or the project looks unregistered for a minute.
 */
const ROUTE_WAKING_TTL_MS = 2_000
const WAKING_REASONS = ['child-registered', 'child-starting', 'child-failing', 'child-idle']
const FETCH_TIMEOUT_MS = 1_200
// SessionEnd hooks share a 1.5s budget across ALL hooks — stay well under it.
const SESSION_END_TIMEOUT_MS = 900
const LOG_MAX_BYTES = 1_000_000

// ── Pure mapping: Claude Code hook input → broker hook body ─────────────

/** Trim to the broker schema's field cap, never throwing on non-strings. */
function capped(value, max) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined
}

function parseExitCode(text) {
  if (typeof text !== 'string') return undefined
  const m = text.match(/exit code[: ]+(-?\d+)/i)
  return m ? parseInt(m[1], 10) : undefined
}

/**
 * Build the POST /api/hooks/<event> body for one Claude Code hook input, or
 * null when nothing should be forwarded. PostToolUse with an error-typed
 * response returns null: the runtime fires PostToolUseFailure for the same
 * call, and forwarding both would double-count one failure in the affect
 * fold.
 */
export function mapHookInput(eventName, input, nowIso) {
  const cwd = typeof input.cwd === 'string' ? input.cwd : undefined
  const sessionId = typeof input.session_id === 'string' ? input.session_id : undefined
  const base = {
    sessionId,
    timestamp: nowIso,
    metadata: { hookName: eventName, ...(cwd ? { cwd } : {}) },
  }
  switch (eventName) {
    case 'SessionStart':
      return {
        event: 'session-start',
        body: {
          ...base,
          event: 'session-start',
          ...(typeof input.model === 'string' ? { model: input.model } : {}),
          metadata: { ...base.metadata, source: input.source },
        },
      }
    case 'UserPromptSubmit':
      return {
        event: 'user-prompt',
        body: {
          ...base,
          event: 'user-prompt',
          metadata: { ...base.metadata, prompt: capped(input.prompt, 500) },
        },
      }
    case 'PostToolUse': {
      const responseType = input.tool_response?.type
      if (responseType === 'error') return null
      return {
        event: 'post-tool-use',
        body: {
          ...base,
          event: 'post-tool-use',
          tool: capped(input.tool_name, 256),
          toolArgs: input.tool_input ? capped(JSON.stringify(input.tool_input), 16_000) : undefined,
          toolResult: capped(input.tool_response?.text, 16_000),
          metadata: {
            ...base.metadata,
            resultType: 'success',
            ...(input.agent_type ? { agentType: input.agent_type } : {}),
          },
        },
      }
    }
    case 'PostToolUseFailure': {
      // Claude Code sends the failure text in `error` ("Exit code N" on the
      // first line for a command that ran). `tool_error` is kept only as a
      // fallback: earlier builds of this script read that name, which the
      // runtime never sent.
      const errorText = typeof input.error === 'string' ? input.error : input.tool_error
      const exitCode = parseExitCode(errorText)
      return {
        event: 'post-tool-use',
        body: {
          ...base,
          event: 'post-tool-use',
          tool: capped(input.tool_name, 256),
          errorMessage: capped(errorText, 4_096),
          ...(exitCode !== undefined ? { exitCode } : {}),
          metadata: {
            ...base.metadata,
            resultType: 'failure',
            ...(input.is_interrupt === true ? { interrupted: true } : {}),
            ...(input.agent_type ? { agentType: input.agent_type } : {}),
          },
        },
      }
    }
    case 'SessionEnd':
      return {
        event: 'session-end',
        body: {
          ...base,
          event: 'session-end',
          metadata: { ...base.metadata, reason: input.reason },
        },
      }
    default:
      return null
  }
}

// ── Route cache: cwd → owning broker, so one resolve serves a session ───

export function readRouteCache(cacheFile, cwd, nowMs) {
  try {
    const cache = JSON.parse(readFileSync(cacheFile, 'utf8'))
    const entry = cache[cwd]
    if (entry && typeof entry.expiresAtMs === 'number' && entry.expiresAtMs > nowMs) {
      return entry
    }
  } catch {
    /* absent or corrupt cache — resolve fresh */
  }
  return null
}

export function writeRouteCache(cacheFile, cwd, entry) {
  let cache = {}
  try {
    cache = JSON.parse(readFileSync(cacheFile, 'utf8'))
    if (cache === null || typeof cache !== 'object' || Array.isArray(cache)) cache = {}
  } catch {
    /* start fresh */
  }
  cache[cwd] = entry
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(cacheFile, JSON.stringify(cache))
  } catch {
    /* cache is an optimization, never a requirement */
  }
}

async function resolveRoute(cwd) {
  const fallback = { brokerUrl: GLOBAL_BROKER_URL, writesAllowed: false, projectId: null }
  if (!cwd) return fallback
  const cacheFile = join(STATE_DIR, 'route-cache.json')
  const cached = readRouteCache(cacheFile, cwd, Date.now())
  if (cached) {
    return {
      brokerUrl: cached.brokerUrl,
      writesAllowed: cached.writesAllowed,
      projectId: cached.projectId,
    }
  }
  let entry = { ...fallback, expiresAtMs: Date.now() + ROUTE_FAILURE_TTL_MS }
  try {
    const res = await fetch(
      GLOBAL_BROKER_URL + '/api/meta/resolve?path=' + encodeURIComponent(cwd),
      { headers: headers(cwd), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    )
    if (res.ok) {
      const data = await res.json()
      if (data && data.resolved && typeof data.brokerUrl === 'string') {
        entry = {
          brokerUrl: data.brokerUrl,
          writesAllowed: true,
          projectId: data.projectId ?? null,
          expiresAtMs: Date.now() + ROUTE_TTL_MS,
        }
      } else if (data && WAKING_REASONS.includes(data.reason)) {
        // Registered, and its broker is on the way up. This event falls back
        // to the global broker like any unresolved one; the next asks again.
        entry.expiresAtMs = Date.now() + ROUTE_WAKING_TTL_MS
      } else {
        // An unresolved cwd is a durable answer, not a failure: the global
        // broker serves reads; writes are skipped (the guard would refuse
        // them anyway).
        entry.expiresAtMs = Date.now() + ROUTE_TTL_MS
      }
    }
  } catch {
    /* broker unreachable — short-lived negative cache keeps hooks cheap */
  }
  writeRouteCache(cacheFile, cwd, entry)
  return {
    brokerUrl: entry.brokerUrl,
    writesAllowed: entry.writesAllowed,
    projectId: entry.projectId,
  }
}

// ── HTTP + logging ───────────────────────────────────────────────────────

function headers(cwd) {
  return {
    'Content-Type': 'application/json',
    ...(BROKER_TOKEN ? { Authorization: 'Bearer ' + BROKER_TOKEN } : {}),
    ...(cwd ? { 'X-SCNS-Cwd': cwd } : {}),
  }
}

async function postJson(brokerUrl, path, body, cwd, timeoutMs = FETCH_TIMEOUT_MS) {
  try {
    const res = await fetch(brokerUrl + path, {
      method: 'POST',
      headers: headers(cwd),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    return await res.json().catch(() => ({}))
  } catch {
    return null
  }
}

function log(line) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const file = join(STATE_DIR, 'adapter.log')
    try {
      if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, file + '.1')
    } catch {
      /* no log yet */
    }
    appendFileSync(file, new Date().toISOString() + ' ' + line + '\n')
  } catch {
    /* logging must never break a hook */
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    const timer = setTimeout(() => resolve(data), 3_000)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => (data += chunk))
    process.stdin.on('end', () => {
      clearTimeout(timer)
      resolve(data)
    })
    process.stdin.on('error', () => {
      clearTimeout(timer)
      resolve(data)
    })
  })
}

function emitContext(eventName, text) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: eventName, additionalContext: text },
    }),
  )
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main() {
  // A model-backed SCNS worker running on the `claude` CLI is itself a Claude
  // Code session. Its hooks must not feed the worker's own prompt back to the
  // broker as if a person had typed it. The spawner sets SCNS_WORKER=1 (hook
  // commands inherit the session's environment); nothing is read, sent or
  // printed then.
  if (process.env.SCNS_WORKER === '1') return
  const eventName = process.argv[2] || ''
  let input = {}
  try {
    input = JSON.parse(await readStdin())
  } catch {
    log(eventName + ' unparseable stdin — skipped')
    return
  }
  const cwd = typeof input.cwd === 'string' ? input.cwd : undefined
  const route = await resolveRoute(cwd)
  const mapped = mapHookInput(eventName, input, new Date().toISOString())

  if (mapped && route.writesAllowed) {
    const timeout = eventName === 'SessionEnd' ? SESSION_END_TIMEOUT_MS : FETCH_TIMEOUT_MS
    const ok = await postJson(
      route.brokerUrl,
      '/api/hooks/' + mapped.event,
      mapped.body,
      cwd,
      timeout,
    )
    log(
      eventName +
        ' → ' +
        mapped.event +
        ' @ ' +
        (route.projectId ?? 'global') +
        (ok === null ? ' FAILED' : ' ok'),
    )
  } else if (mapped) {
    log(eventName + ' skipped (cwd not registered to a project — writes refused by design)')
  }

  // Reads ride regardless of registration: an unregistered cwd may ask the
  // global brain questions (its write side-effects are suppressed server-side).
  if (eventName === 'UserPromptSubmit' && typeof input.prompt === 'string' && input.prompt) {
    const ctx = await postJson(
      route.brokerUrl,
      '/api/extension/context',
      {
        prompt: input.prompt.slice(0, 10_000),
        ...(cwd ? { cwd } : {}),
        ...(typeof input.session_id === 'string' ? { sessionId: input.session_id } : {}),
        clientTimeoutMs: FETCH_TIMEOUT_MS,
      },
      cwd,
    )
    if (ctx && typeof ctx.additionalContext === 'string' && ctx.additionalContext) {
      emitContext('UserPromptSubmit', ctx.additionalContext)
      log('UserPromptSubmit briefing injected (' + ctx.additionalContext.length + ' chars)')
    }
  }

  if (eventName === 'PostToolUseFailure' && typeof input.session_id === 'string') {
    const r = await postJson(
      route.brokerUrl,
      '/api/affect/recall',
      { sessionId: input.session_id, tool: input.tool_name },
      cwd,
    )
    if (r && typeof r.recall === 'string' && r.recall) {
      emitContext('PostToolUseFailure', r.recall)
      log('PostToolUseFailure recall delivered for ' + String(input.tool_name))
    }
  }
}

// Direct-run guard that holds on win32 too: argv[1] carries backslashes
// there, so a naive '/'-split basename comparison never matches and the
// hook silently does nothing. Compare canonical paths instead,
// case-insensitively on win32 (drive-letter casing varies by invoker).
const selfPath = fileURLToPath(import.meta.url)
const invokedPath = typeof process.argv[1] === 'string' ? resolve(process.argv[1]) : ''
const isDirectRun =
  process.platform === 'win32'
    ? selfPath.toLowerCase() === invokedPath.toLowerCase()
    : selfPath === invokedPath
if (isDirectRun) {
  main()
    .catch((err) => log('adapter error: ' + String(err && err.message ? err.message : err)))
    .finally(() => process.exit(0))
}
