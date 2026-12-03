import type { Request, Response, NextFunction } from 'express'
import { isPathInside } from '../path-containment.js'

/**
 * Server-side write guard: a request that CLAIMS a working directory outside
 * this broker's project root must not write here — it belongs to another
 * broker (registered elsewhere) or to no broker at all (unregistered cwd),
 * and the unregistered case is exactly the global-fallback context bleed
 * this guard exists to stop. Reads are always allowed: an unregistered cwd
 * may ask the global brain questions; it may not feed it.
 *
 * Scope and limits, stated plainly:
 *  - The claim comes from the `X-SCNS-Cwd` header (sent by the Copilot
 *    extension on every request) or, failing that, the body fields the
 *    older clients already carry (`metadata.cwd`, `working_dir`, `cwd`).
 *  - A request with NO claim passes. Local operator surfaces (dashboard,
 *    CLI, curl) carry no cwd and are the broker's own operations; refusing
 *    them would break the instance without closing any bleed. The counter
 *    below keeps the residue observable.
 *  - `projectRoot === null` (no BROKER_PROJECT_ROOT, no option) disables
 *    the guard — there is no boundary to enforce. Production brokers always
 *    have one: children get it from the supervisor, the global broker from
 *    its plist.
 *
 * The refusal shape mirrors `rejectForeignWorkingDir` in routes/index.ts
 * (409 `project_mismatch`) so existing clients and tests see one contract.
 */

/** POST paths that are semantically reads (or whose write side-effects are
 *  suppressed in-route via res.locals — see scnsCwdContext). */
const READ_POST_PATHS: readonly string[] = ['/api/affect/recall', '/api/extension/context']
const READ_POST_PREFIXES: readonly string[] = ['/api/secrets/']

export interface WriteGuardOptions {
  projectRoot: string | null
  projectId: string | null
  /** Optional enrichment for refusal messages: classify the claimed path
   *  against the meta registry. Must never throw. */
  classifyForeignPath?: (path: string) => 'registered-elsewhere' | 'unregistered' | null
  /** Observability hook for writes that carried no cwd claim. */
  onUnclaimedWrite?: (path: string) => void
}

export interface ScnsCwdContext {
  /** The cwd the request claimed, if any. */
  claimed: string | null
  /** False when a claim exists and falls outside this broker's root. */
  served: boolean
}

/** Routes that need the claim verdict (context briefing, memory search)
 *  read it from res.locals under this key. */
export const SCNS_CWD_CONTEXT = 'scnsCwdContext'

function claimedCwd(req: Request): string | null {
  const header = req.headers['x-scns-cwd']
  if (typeof header === 'string' && header.trim() !== '') return header
  const body = req.body as Record<string, unknown> | undefined
  if (body && typeof body === 'object') {
    const metadata = body['metadata'] as Record<string, unknown> | undefined
    const fromMeta = metadata && typeof metadata === 'object' ? metadata['cwd'] : undefined
    for (const candidate of [fromMeta, body['working_dir'], body['cwd']]) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
    }
  }
  return null
}

function isGuardedWrite(req: Request): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return false
  if (READ_POST_PATHS.includes(req.path)) return false
  if (READ_POST_PREFIXES.some((p) => req.path.startsWith(p))) return false
  return true
}

export function createWriteGuardMiddleware(
  options: WriteGuardOptions,
): (req: Request, res: Response, next: NextFunction) => void {
  const { projectRoot, projectId } = options
  return (req: Request, res: Response, next: NextFunction): void => {
    if (projectRoot === null) {
      next()
      return
    }

    const claimed = claimedCwd(req)
    const served = claimed === null || isPathInside(claimed, projectRoot)
    const context: ScnsCwdContext = { claimed, served }
    res.locals[SCNS_CWD_CONTEXT] = context

    if (!isGuardedWrite(req)) {
      next()
      return
    }

    if (claimed === null) {
      try {
        options.onUnclaimedWrite?.(req.path)
      } catch {
        // observability must never block a request
      }
      next()
      return
    }

    if (served) {
      next()
      return
    }

    let classification: 'registered-elsewhere' | 'unregistered' | null = null
    try {
      classification = options.classifyForeignPath?.(claimed) ?? null
    } catch {
      classification = null
    }
    const guidance =
      classification === 'registered-elsewhere'
        ? 'the directory belongs to another project — start a new session there so the extension re-resolves its own broker'
        : classification === 'unregistered'
          ? 'the directory is not registered to any project — writes to the shared global brain are refused; register it with: scns meta-broker register <root>'
          : 'start a new session to re-resolve, or register the directory: scns meta-broker register <root>'

    res.status(409).json({
      error: 'project_mismatch',
      message:
        `broker for project '${projectId ?? 'unknown'}' does not serve working_dir ` +
        `'${claimed}' (outside '${projectRoot}') — ${guidance}`,
      project_id: projectId ?? null,
      project_root: projectRoot,
      working_dir: claimed,
      refusal: classification ?? 'foreign-cwd',
    })
  }
}
