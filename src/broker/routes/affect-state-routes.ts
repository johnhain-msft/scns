/**
 * GET /api/affect/state — this broker's own affect state digest, read-only.
 *
 * Every broker (the singleton and every child) serves its own digest so the
 * meta layer can SHOW a mesh-wide emotional state without owning any of it
 * (issue #184, Shape A): each brain keeps folding its own experience, and
 * this route reads what the owning broker already wrote. Serving the digest
 * emits nothing — the ask-channel invariant (the meta fan-out never folds)
 * extends to state reads, pinned by test.
 */
import { join } from 'node:path'
import type { Request, Response } from 'express'
import type express from 'express'
import type Database from 'better-sqlite3'

import { logger } from '../../shared/logger.js'
import { resolveScnsHome } from '../../shared/scns-home.js'
import { readAffectStateDigest } from '../../affect/state-digest.js'

const log = logger.child({ module: 'affect-state-routes' })

export interface AffectStateRouteDeps {
  readonly brokerDb: Database.Database
  /** Vault path for affect_concepts; defaults to this broker's global vault. */
  readonly vaultDbPath?: string
}

export function registerAffectStateRoutes(
  app: express.Application,
  deps: AffectStateRouteDeps,
): void {
  app.get('/api/affect/state', (_req: Request, res: Response) => {
    try {
      const digest = readAffectStateDigest(
        deps.brokerDb,
        deps.vaultDbPath ?? join(resolveScnsHome(), '.scns', 'memory', 'vault.db'),
      )
      if (!digest) {
        res.status(200).json({ available: false })
        return
      }
      res.status(200).json({ available: true, state: digest })
    } catch (err) {
      log.debug({ err }, 'affect state digest read failed')
      res.status(200).json({ available: false })
    }
  })
}
