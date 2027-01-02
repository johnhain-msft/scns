/**
 * Voice configuration surface (issue #185) — the dashboard's picker for
 * which backend speaks as the brain and with which models.
 *
 * GET returns the stored config plus which backends are actually installed
 * on this machine (the picker greys out what is not there). PATCH validates
 * and stores (PATCH, not PUT: it is the mutation method the broker's CORS
 * preflight allows, the same one the otel config surface uses). Turning the voice on is a deliberate operator act on this
 * surface — nothing defaults it on.
 */
import { spawnSync } from 'node:child_process'
import type { Request, Response } from 'express'
import type express from 'express'
import type Database from 'better-sqlite3'

import { logger } from '../../shared/logger.js'
import {
  DEFAULT_CLAUDE_ASK_MODEL,
  DEFAULT_CLAUDE_REFLECTION_MODEL,
  readVoiceConfig,
  validateVoiceConfig,
  writeVoiceConfig,
} from '../../voice/voice-config.js'

const log = logger.child({ module: 'voice-routes' })

export interface VoiceRouteDeps {
  readonly brokerDb: Database.Database
  /** Injectable availability probe (tests). */
  readonly probeBinary?: (bin: string) => boolean
}

function defaultProbeBinary(bin: string): boolean {
  try {
    const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], {
      timeout: 3_000,
      windowsHide: true,
    })
    return result.status === 0
  } catch {
    return false
  }
}

export function registerVoiceRoutes(app: express.Application, deps: VoiceRouteDeps): void {
  const probe = deps.probeBinary ?? defaultProbeBinary
  // Probed once per process: installing a CLI mid-flight needs a restart anyway.
  let availability: { claude: boolean; copilot: boolean } | null = null

  app.get('/api/voice/config', (_req: Request, res: Response) => {
    availability ??= { claude: probe('claude'), copilot: probe('copilot') }
    res.status(200).json({
      config: readVoiceConfig(deps.brokerDb),
      available: availability,
      defaults: {
        claude: {
          askModel: DEFAULT_CLAUDE_ASK_MODEL,
          reflectionModel: DEFAULT_CLAUDE_REFLECTION_MODEL,
        },
      },
    })
  })

  app.patch('/api/voice/config', (req: Request, res: Response) => {
    const config = validateVoiceConfig(req.body)
    if (!config) {
      res.status(400).json({ error: 'invalid voice config', stored: false })
      return
    }
    try {
      writeVoiceConfig(deps.brokerDb, config)
      log.info({ backend: config.backend }, 'voice config updated')
      res.status(200).json({ stored: true, config })
    } catch (err) {
      log.warn({ err }, 'voice config write failed')
      res.status(500).json({ error: 'could not store voice config', stored: false })
    }
  })
}
