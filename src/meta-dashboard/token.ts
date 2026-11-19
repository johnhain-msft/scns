/**
 * Meta-dashboard — broker token resolution.
 *
 * Same order `scns install-extension` uses, so the dashboard presents the
 * token the brokers on this machine actually enforce: explicit value, then
 * `BROKER_TOKEN` in the environment, then the internal-token file. A tokenless
 * setup resolves to null and the client sends no `Authorization` header.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveScnsHome } from '../shared/scns-home.js'

export interface ResolveTokenOptions {
  readonly explicit?: string | null
  readonly env?: NodeJS.ProcessEnv
  readonly tokenPath?: string
}

export function internalTokenPath(scnsHome: string = resolveScnsHome()): string {
  return join(scnsHome, '.scns', '.internal-token')
}

export function resolveBrokerToken(opts: ResolveTokenOptions = {}): string | null {
  if (opts.explicit !== undefined && opts.explicit !== null) {
    const trimmed = opts.explicit.trim()
    return trimmed === '' ? null : trimmed
  }
  const env = opts.env ?? process.env
  const fromEnv = env['BROKER_TOKEN']?.trim()
  if (fromEnv) return fromEnv
  const path = opts.tokenPath ?? internalTokenPath()
  try {
    if (existsSync(path)) {
      const fromFile = readFileSync(path, 'utf8').trim()
      if (fromFile !== '') return fromFile
    }
  } catch {
    /* unreadable token file → tokenless, same as install-extension */
  }
  return null
}
