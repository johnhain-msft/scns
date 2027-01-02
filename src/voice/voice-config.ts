/**
 * Voice configuration — which model backend speaks AS the brain, and with
 * which models (issue #185). Dashboard-settable, stored in the broker's
 * shared_state KV under one key, OFF by default (the repo's dark-by-default
 * convention: nothing generates a word until the operator turns it on).
 *
 * Backends ride the locally installed agent CLIs under the user's existing
 * subscription auth — never a raw API key:
 *   - 'claude'  → the claude-worker-client one-shot (`claude -p`, think-only)
 *   - 'copilot' → the ACP client (`copilot --acp`, deny-all policy)
 * An empty model string means "the backend's own default".
 */
import type Database from 'better-sqlite3'

import { getState, setState } from '../broker/storage/repositories/state-repository.js'

export type VoiceBackend = 'off' | 'claude' | 'copilot'

export interface VoiceConfig {
  readonly backend: VoiceBackend
  /** Model for ask-time synthesis; '' = backend default. */
  readonly askModel: string
  /** Model for the nightly reflection step; '' = backend default. */
  readonly reflectionModel: string
}

export const VOICE_CONFIG_KEY = 'voice.config'

/**
 * Claude defaults follow the household model policy: the cheap fast tier for
 * conversational synthesis, the stronger tier for the once-a-day reflection.
 */
export const DEFAULT_CLAUDE_ASK_MODEL = 'claude-haiku-4-5'
export const DEFAULT_CLAUDE_REFLECTION_MODEL = 'claude-sonnet-5'

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  backend: 'off',
  askModel: '',
  reflectionModel: '',
}

const BACKENDS: ReadonlyArray<VoiceBackend> = ['off', 'claude', 'copilot']

/** Shape-check an untrusted value into a VoiceConfig, or null. */
export function validateVoiceConfig(value: unknown): VoiceConfig | null {
  if (value === null || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  const backend = v['backend']
  if (typeof backend !== 'string' || !BACKENDS.includes(backend as VoiceBackend)) return null
  if (typeof v['askModel'] !== 'string' || typeof v['reflectionModel'] !== 'string') return null
  return {
    backend: backend as VoiceBackend,
    askModel: v['askModel'],
    reflectionModel: v['reflectionModel'],
  }
}

export function readVoiceConfig(db: Database.Database): VoiceConfig {
  const row = getState(db, VOICE_CONFIG_KEY)
  if (!row) return DEFAULT_VOICE_CONFIG
  try {
    return validateVoiceConfig(JSON.parse(row.value)) ?? DEFAULT_VOICE_CONFIG
  } catch {
    return DEFAULT_VOICE_CONFIG
  }
}

export function writeVoiceConfig(db: Database.Database, config: VoiceConfig): void {
  setState(db, {
    key: VOICE_CONFIG_KEY,
    value: JSON.stringify(config),
    story_id: null,
    session_id: null,
  })
}

/** The model a backend actually runs for ask-time synthesis. */
export function resolveAskModel(config: VoiceConfig): string {
  if (config.askModel.trim() !== '') return config.askModel.trim()
  return config.backend === 'claude' ? DEFAULT_CLAUDE_ASK_MODEL : ''
}

/** The model a backend actually runs for the reflection step. */
export function resolveReflectionModel(config: VoiceConfig): string {
  if (config.reflectionModel.trim() !== '') return config.reflectionModel.trim()
  return config.backend === 'claude' ? DEFAULT_CLAUDE_REFLECTION_MODEL : ''
}
