/**
 * One prompt in, one text answer out — the voice's only way of running a
 * model (issue #185). Shared by the ask-time voice and the nightly
 * reflection so there is exactly one place that spawns a backend:
 *   - 'claude'  → claude-worker-client (`claude -p`, think-only, no tools,
 *     not recorded as a human turn, daily-capped)
 *   - 'copilot' → the ACP client (`copilot --acp`) under the deny-all policy
 * Both run in an isolated empty temp cwd, under the user's existing
 * subscription auth. Every failure returns null — absence, never an error.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { logger } from '../shared/logger.js'
import { createAcpClient, createDenyAllPermissionPolicy } from '../broker/services/acp-client.js'
import type { AcpClient } from '../broker/services/acp-client.js'
import { createClaudeWorkerClient } from '../broker/services/claude-worker-client.js'

const log = logger.child({ module: 'voice-one-shot' })

const DEFAULT_PROMPT_TIMEOUT_MS = 90_000
const DEFAULT_INIT_TIMEOUT_MS = 30_000

export interface OneShotOptions {
  readonly promptTimeoutMs?: number
  readonly initTimeoutMs?: number
  /** Injectable client factory (tests). Receives backend, resolved model, isolated cwd. */
  readonly makeClient?: (backend: 'claude' | 'copilot', model: string, cwd: string) => AcpClient
  readonly env?: Record<string, string | undefined>
}

function defaultMakeClient(
  backend: 'claude' | 'copilot',
  model: string,
  cwd: string,
  promptTimeoutMs: number,
  initTimeoutMs: number,
  env: Record<string, string | undefined>,
): AcpClient {
  if (backend === 'claude') {
    // Model selection rides the worker's own env seam; options.model is
    // deliberately ignored by the claude worker (it is a copilot name for
    // shared callers), so the override goes through deps.env instead.
    return createClaudeWorkerClient(
      { cwd, promptTimeoutMs, initTimeoutMs },
      { env: model === '' ? env : { ...env, SCNS_CLAUDE_WORKER_MODEL: model } },
    )
  }
  return createAcpClient({
    cwd,
    ...(model === '' ? {} : { model }),
    promptTimeoutMs,
    initTimeoutMs,
    permissionPolicy: createDenyAllPermissionPolicy(),
  })
}

/** Run one prompt on a backend; trimmed text, or null on any failure. */
export async function runVoiceOneShot(
  prompt: string,
  backend: 'claude' | 'copilot',
  model: string,
  options: OneShotOptions = {},
): Promise<string | null> {
  const promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
  const initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS
  const env = options.env ?? process.env

  const cwd = mkdtempSync(join(tmpdir(), 'scns-voice-'))
  let client: AcpClient | null = null
  try {
    client = options.makeClient
      ? options.makeClient(backend, model, cwd)
      : defaultMakeClient(backend, model, cwd, promptTimeoutMs, initTimeoutMs, env)
    await client.initialize()
    const sessionId = await client.createSession(cwd)
    const result = await client.sendPrompt(sessionId, prompt)
    const text = result.output.trim()
    return text === '' ? null : text
  } catch (err) {
    log.debug(
      { backend, err: err instanceof Error ? err.message : String(err) },
      'voice one-shot failed',
    )
    return null
  } finally {
    try {
      await client?.close()
    } catch {
      /* a close failure must never break the caller */
    }
    rmSync(cwd, { recursive: true, force: true })
  }
}
