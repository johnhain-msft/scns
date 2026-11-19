/**
 * Meta-dashboard — operator actions against the meta-broker registry.
 *
 * The registry IS the control channel: the supervisor has no HTTP listener,
 * and every lifecycle decision it makes is a reaction to a row's state. So
 * "wake", "reset", "stop" and "register" are all registry writes here, and the
 * supervisor's next tick does the process work — exactly how `meta-broker
 * reset` and `/api/meta/resolve` already behave. Nothing in this file touches
 * a process directly.
 *
 * Every action returns a result rather than throwing, with a stable `code`,
 * because the same function serves the HTTP route, the CLI and the canvas
 * agent action, and all three need to explain a refusal, not crash on it.
 */
import { existsSync, statSync } from 'node:fs'
import nodePath from 'node:path'
import type Database from 'better-sqlite3'
import { deriveProjectId } from '../broker/project-identity.js'
import { deriveSelfIssueRepoFromGit } from '../brain/self-issue-source.js'
import {
  getProject,
  registerProject,
  removeProject,
  requestOperatorStop,
  resetProject,
  wakeIdleProject,
  type ProjectRow,
} from '../meta-broker/registry.js'
import { isAbsolutePath } from '../shared/paths.js'
import { openRegistryForWrite } from './aggregator.js'

export type ActionCode =
  'ok' | 'no-registry' | 'not-found' | 'invalid-state' | 'invalid-input' | 'error'

export interface ActionResult {
  readonly ok: boolean
  readonly code: ActionCode
  readonly detail: string
  readonly project: ProjectRow | null
}

export interface RegistryActionDeps {
  readonly metaDbPath: string
  /** Seam: open the registry read-write (tests pass an in-memory DB). */
  readonly openDb?: (metaDbPath: string) => Database.Database
  readonly deriveIssueRepo?: (projectRoot: string) => Promise<string | null>
}

function withDb<T>(deps: RegistryActionDeps, fn: (db: Database.Database) => T): T {
  const db = (deps.openDb ?? openRegistryForWrite)(deps.metaDbPath)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function result(
  ok: boolean,
  code: ActionCode,
  detail: string,
  project: ProjectRow | null = null,
): ActionResult {
  return { ok, code, detail, project }
}

function requireRegistry(deps: RegistryActionDeps): ActionResult | null {
  if (deps.openDb) return null
  if (!existsSync(deps.metaDbPath)) {
    return result(false, 'no-registry', `no meta-broker registry at ${deps.metaDbPath}`)
  }
  return null
}

/** Wake an idle-reaped child: `stopped/idle` → `registered`, spawned next tick. */
export function wakeProject(deps: RegistryActionDeps, projectId: string): ActionResult {
  const missing = requireRegistry(deps)
  if (missing) return missing
  return withDb(deps, (db) => {
    const before = getProject(db, projectId)
    if (!before) return result(false, 'not-found', `project '${projectId}' is not registered`)
    if (wakeIdleProject(db, projectId)) {
      return result(
        true,
        'ok',
        `woke '${projectId}' — the supervisor spawns it on its next tick`,
        getProject(db, projectId),
      )
    }
    if (before.status === 'stopped') {
      return result(
        false,
        'invalid-state',
        `'${projectId}' was stopped by an operator (reason '${before.stoppedReason ?? 'unspecified'}') — use reset instead`,
        before,
      )
    }
    return result(
      false,
      'invalid-state',
      `'${projectId}' is '${before.status}', not idle-stopped — nothing to wake`,
      before,
    )
  })
}

/** Clear a terminal state (`failed` / `stopped`) so the supervisor respawns. */
export function resetProjectAction(deps: RegistryActionDeps, projectId: string): ActionResult {
  const missing = requireRegistry(deps)
  if (missing) return missing
  return withDb(deps, (db) => {
    const before = getProject(db, projectId)
    if (!before) return result(false, 'not-found', `project '${projectId}' is not registered`)
    if (resetProject(db, projectId)) {
      return result(
        true,
        'ok',
        `reset '${projectId}' from '${before.status}' — the supervisor respawns it on its next tick`,
        getProject(db, projectId),
      )
    }
    return result(
      false,
      'invalid-state',
      `'${projectId}' is '${before.status}', not failed/stopped — only a suspended project needs clearing`,
      before,
    )
  })
}

/**
 * Ask the supervisor to stop a child. The row flips to `stopped/operator` with
 * its runtime identity intact; the supervisor's `stop-operator` tick action
 * performs the kill and clears the identity once the stop is verified. Until
 * then the dashboard shows the project as `stop-requested`.
 */
export function stopProjectAction(deps: RegistryActionDeps, projectId: string): ActionResult {
  const missing = requireRegistry(deps)
  if (missing) return missing
  return withDb(deps, (db) => {
    const before = getProject(db, projectId)
    if (!before) return result(false, 'not-found', `project '${projectId}' is not registered`)
    if (requestOperatorStop(db, projectId)) {
      const after = getProject(db, projectId)
      const detail =
        after?.boundPort !== null && after?.boundPort !== undefined
          ? `stop requested for '${projectId}' — the supervisor stops the child on its next tick`
          : `'${projectId}' marked stopped by operator — it will not be spawned until reset`
      return result(true, 'ok', detail, after)
    }
    return result(
      false,
      'invalid-state',
      `'${projectId}' is already stopped by an operator`,
      before,
    )
  })
}

export interface RegisterInput {
  readonly path: string
  readonly port?: number | null
  readonly autonomyLevel?: number | null
}

/** Register (or re-register) a project root. Creates the registry if absent. */
export async function registerProjectAction(
  deps: RegistryActionDeps,
  input: RegisterInput,
): Promise<ActionResult> {
  const raw = typeof input.path === 'string' ? input.path.trim() : ''
  if (raw === '') return result(false, 'invalid-input', 'path is required')
  const root = nodePath.resolve(raw)
  if (!isAbsolutePath(root)) {
    return result(false, 'invalid-input', `path must be absolute: ${raw}`)
  }
  if (!deps.openDb) {
    if (!existsSync(root)) return result(false, 'invalid-input', `path does not exist: ${root}`)
    try {
      if (!statSync(root).isDirectory()) {
        return result(false, 'invalid-input', `path is not a directory: ${root}`)
      }
    } catch (err) {
      return result(false, 'invalid-input', `cannot stat ${root}: ${(err as Error).message}`)
    }
  }
  if (input.port !== undefined && input.port !== null) {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      return result(false, 'invalid-input', `port must be an integer in 1–65535: ${input.port}`)
    }
  }
  if (input.autonomyLevel !== undefined && input.autonomyLevel !== null) {
    if (
      !Number.isInteger(input.autonomyLevel) ||
      input.autonomyLevel < 0 ||
      input.autonomyLevel > 3
    ) {
      return result(false, 'invalid-input', `autonomy must be 0–3: ${input.autonomyLevel}`)
    }
  }
  const derive = deps.deriveIssueRepo ?? deriveSelfIssueRepoFromGit
  let selfIssueRepo: string | null = null
  try {
    selfIssueRepo = await derive(root)
  } catch {
    selfIssueRepo = null
  }
  try {
    return withDb(deps, (db) => {
      const projectId = deriveProjectId(root)
      const existed = getProject(db, projectId) !== null
      registerProject(db, {
        projectId,
        projectRoot: root,
        desiredPort: input.port ?? null,
        autonomyLevel: input.autonomyLevel ?? null,
        selfIssueRepo,
        writeTargetRepo: selfIssueRepo,
      })
      return result(
        true,
        'ok',
        existed
          ? `updated registration for '${projectId}'`
          : `registered '${projectId}' — the supervisor spawns its broker on its next tick`,
        getProject(db, projectId),
      )
    })
  } catch (err) {
    return result(false, 'error', err instanceof Error ? err.message : String(err))
  }
}

/** Remove a registration. Refused while a child may still be live. */
export function unregisterProjectAction(deps: RegistryActionDeps, projectId: string): ActionResult {
  const missing = requireRegistry(deps)
  if (missing) return missing
  return withDb(deps, (db) => {
    const before = getProject(db, projectId)
    if (!before) return result(false, 'not-found', `project '${projectId}' is not registered`)
    const live =
      before.status === 'running' || before.status === 'starting' || before.status === 'failing'
    if (live || (before.status === 'stopped' && before.boundPort !== null)) {
      return result(
        false,
        'invalid-state',
        `'${projectId}' is '${before.status}' with a bound port — stop it first, then remove`,
        before,
      )
    }
    removeProject(db, projectId)
    return result(true, 'ok', `removed '${projectId}' from the registry`, before)
  })
}
