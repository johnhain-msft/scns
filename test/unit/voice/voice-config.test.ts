import { describe, it, expect, beforeEach, afterEach } from 'vitest'

import { openDatabase, closeDatabase } from '../../../src/broker/storage/db.js'
import {
  DEFAULT_VOICE_CONFIG,
  readVoiceConfig,
  writeVoiceConfig,
  validateVoiceConfig,
} from '../../../src/voice/voice-config.js'

describe('voice config (dashboard-settable, stored in shared_state)', () => {
  let db: ReturnType<typeof openDatabase>

  beforeEach(() => {
    db = openDatabase(':memory:')
  })

  afterEach(() => {
    closeDatabase(db)
  })

  it('defaults to OFF with per-backend model defaults', () => {
    expect(DEFAULT_VOICE_CONFIG.backend).toBe('off')
    expect(readVoiceConfig(db)).toEqual(DEFAULT_VOICE_CONFIG)
  })

  it('round-trips a written config', () => {
    const cfg = {
      backend: 'claude' as const,
      askModel: 'claude-haiku-4-5',
      reflectionModel: 'claude-sonnet-5',
    }
    writeVoiceConfig(db, cfg)
    expect(readVoiceConfig(db)).toEqual(cfg)
  })

  it('falls back to defaults when the stored value is corrupt', () => {
    writeVoiceConfig(db, {
      backend: 'copilot',
      askModel: '',
      reflectionModel: '',
    })
    db.prepare("UPDATE shared_state SET value = 'not json' WHERE key = 'voice.config'").run()
    expect(readVoiceConfig(db)).toEqual(DEFAULT_VOICE_CONFIG)
  })

  it('validateVoiceConfig rejects unknown backends and non-string models', () => {
    expect(validateVoiceConfig({ backend: 'gpt', askModel: 'x', reflectionModel: 'y' })).toBeNull()
    expect(validateVoiceConfig({ backend: 'claude', askModel: 7, reflectionModel: 'y' })).toBeNull()
    expect(validateVoiceConfig(null)).toBeNull()
    expect(validateVoiceConfig({ backend: 'off', askModel: '', reflectionModel: '' })).toEqual({
      backend: 'off',
      askModel: '',
      reflectionModel: '',
    })
  })

  it('empty models mean "the backend default" and are preserved', () => {
    writeVoiceConfig(db, { backend: 'copilot', askModel: '', reflectionModel: '' })
    expect(readVoiceConfig(db)).toEqual({
      backend: 'copilot',
      askModel: '',
      reflectionModel: '',
    })
  })
})
