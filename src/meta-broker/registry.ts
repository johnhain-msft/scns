/**
 * P7 — Meta-broker project registry.
 *
 * Stores the canonical list of registered projects + their per-child runtime
 * state. Distinct from the per-project `~/.session-broker/projects/<id>/data.db`
 * (which holds teams/sessions/etc for ONE project). This registry lives at
 * `~/.scns/meta-broker.db` and is GLOBAL across projects.
 *
 * Design notes (rubber-duck P7 — 2026-06-03):
 *  - Per-project DBs are the long-term model per locked north-star. This
 *    module does NOT migrate the existing single-broker shared data.db.
 *    Existing single-broker setups keep working unchanged; the meta-broker
 *    is opt-in via `scns meta-broker run`.
 *  - status field is a small state machine:
 *      registered → starting → running ⇄ failing → failed | stopped
 *  - `instance_id` is a one-shot token meta passes to the child on spawn
 *    and validates against `/api/health`. Guards against PID reuse pointing
 *    at the wrong process.
 *  - `child_pid` is advisory only — never trust it for identity.
 *  - `health_failures` counts consecutive probe failures (reset on first
 *    success). Used by the restart-policy to decide when to act.
 */
import type Database from 'better-sqlite3'
import nodePath from 'node:path'

import { isAbsolutePath, resolveDeepestRootIndex, type PlatformPath } from '../shared/paths.js'

export type ProjectStatus = 'registered' | 'starting' | 'running' | 'failing' | 'failed' | 'stopped'

/**
 * Why a project is `stopped`. Lives in its own nullable column rather than as
 * a seventh `status` value because `status` carries a CHECK constraint, and
 * `CREATE TABLE IF NOT EXISTS` does not alter an existing table — adding
 * `'idle'` to the enum would throw on every registry DB already on disk.
 *
 *  - `'idle'`     — reaped by the supervisor after the idle timeout. NOT
 *                   terminal: `/api/meta/resolve` wakes it on demand, so a
 *                   session that needs the broker gets it back.
 *  - `'operator'` — a human stopped it. Terminal until `meta-broker reset`.
 *
 * `null` means "stopped by something that did not say why" — an older build, a
 * hand-edited row. Treated as operator intent, i.e. terminal: the safe reading
 * of an unexplained stop is that someone meant it.
 */
export type StoppedReason = 'idle' | 'operator'

/**
 * #63 — reserved project id for the singleton (global) broker's target-graph
 * row. The row is configuration, not a child: `listProjects` (and therefore
 * the supervisor's spawn loop and path routing) never returns it, and
 * `registerProject` refuses the id. Read/write it via `getGlobalTargets` /
 * `setGlobalTargets`.
 */
export const GLOBAL_BROKER_ID = 'global'

/**
 * How long a `running` row (or the supervisor heartbeat) may go untended before
 * routing stops trusting it.
 *
 * A live supervisor pulses `meta_state.supervisor_heartbeat_at` every 15s (even
 * while a slow serial tick is busy restarting another child) and stamps each
 * row's `last_seen_at` when probed. Once no supervisor pulse has landed for 60s
 * — or, on legacy DBs without a heartbeat row, once `last_seen_at` itself is
 * over 60s old — the supervisor is presumed dead (2026-12-09: killed with the
 * Copilot session that started it) and routing refuses to hand out the port.
 */
export const RUNNING_ROW_STALE_MS = 60_000

export const SUPERVISOR_HEARTBEAT_KEY = 'supervisor_heartbeat_at'

/**
 * True when a `running` row can no longer be trusted because supervision went
 * silent for more than {@link RUNNING_ROW_STALE_MS}.
 *
 * Freshness from EITHER the supervisor's `meta_state` heartbeat (protects
 * healthy siblings during a slow serial tick) OR the row's own `lastSeenAt`
 * (protects mixed-version rollbacks where an older meta-broker does not write
 * `meta_state`) counts as live. Stale only when every available timestamp is
 * older than {@link RUNNING_ROW_STALE_MS}.
 */
export function isRunningRowStale(
  row: Pick<ProjectRow, 'status' | 'lastSeenAt'>,
  nowMs: number = Date.now(),
  supervisorHeartbeatAt?: string | null,
): boolean {
  if (row.status !== 'running') return false
  const hb =
    supervisorHeartbeatAt !== undefined && supervisorHeartbeatAt !== null
      ? Date.parse(supervisorHeartbeatAt)
      : Number.NaN
  const seen = row.lastSeenAt !== null ? Date.parse(row.lastSeenAt) : Number.NaN
  const hasHb = Number.isFinite(hb)
  const hasSeen = Number.isFinite(seen)
  if (!hasHb && !hasSeen) return false
  if (hasHb && nowMs - hb <= RUNNING_ROW_STALE_MS) return false
  if (hasSeen && nowMs - seen <= RUNNING_ROW_STALE_MS) return false
  return true
}

/** Stamp the supervisor liveness heartbeat in `meta_state`. */
export function recordSupervisorHeartbeat(db: Database.Database, nowMs: number = Date.now()): void {
  db.prepare(
    `INSERT INTO meta_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(SUPERVISOR_HEARTBEAT_KEY, new Date(nowMs).toISOString())
}

/** Read the supervisor liveness heartbeat, or null if absent / legacy DB. */
export function getSupervisorHeartbeatAt(db: Database.Database): string | null {
  try {
    const row = db
      .prepare('SELECT value FROM meta_state WHERE key = ?')
      .get(SUPERVISOR_HEARTBEAT_KEY) as { value: string } | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

export interface ProjectRow {
  readonly projectId: string
  readonly projectRoot: string
  readonly desiredPort: number | null
  readonly boundPort: number | null
  readonly status: ProjectStatus
  /**
   * Set only while `status === 'stopped'`; cleared by any transition out of it
   * (see {@link updateChildState}). Null on every non-stopped row.
   */
  readonly stoppedReason: StoppedReason | null
  /**
   * When `/api/meta/resolve` last handed this project's broker URL to a
   * session. Demand evidence the CHILD cannot see: resolve is served by the
   * global broker and never contacts the child, so a session that resolves and
   * has not yet spoken is invisible to the child's own request clock. Folded
   * into the idle decision by `supervisor-tick.effectiveIdleMs`, where it may
   * only ever shorten the idle age.
   */
  readonly lastResolvedAt: string | null
  readonly instanceId: string | null
  readonly childPid: number | null
  readonly lastSeenAt: string | null
  readonly lastError: string | null
  readonly healthFailures: number
  /** Gap 5 — per-project autonomy level passed to the spawned child broker. */
  readonly autonomyLevel: number | null
  /** Gap 5 — per-project SCNS_SUGGEST_AUTO_APPROVE_THRESHOLD for the child. */
  readonly autoApproveThreshold: number | null
  /**
   * Track-2 — per-project GitHub `owner/name` for the child's self-issue-ingest.
   * Threaded to the child as `SCNS_SELF_ISSUE_REPO` so it ingests ITS OWN repo's
   * issues (never the SCNS singleton's). null → child does not ingest issues.
   *
   * #63: superseded by `writeTargetRepo`; kept as the raw legacy column until a
   * later migration retires it. Read `writeTargetRepo` instead — it carries the
   * alias.
   */
  readonly selfIssueRepo: string | null
  /**
   * #63 — where this broker's updates come from (`owner/name`). Fetch-only,
   * never a write target. Null for an ordinary registered project: a project
   * is its own upstream.
   */
  readonly upstreamRepo: string | null
  /**
   * #63 — the ONE repo this broker's writers may act on: push branches, open
   * PRs, file and ingest issues. EFFECTIVE value: `write_target_repo`, falling
   * back to the legacy `self_issue_repo` so pre-#63 rows keep their target
   * without a data migration.
   */
  readonly writeTargetRepo: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface RegisterProjectInput {
  readonly projectId: string
  readonly projectRoot: string
  readonly desiredPort?: number | null
  readonly autonomyLevel?: number | null
  readonly autoApproveThreshold?: number | null
  /** Legacy spelling of `writeTargetRepo` (#63) — still accepted. */
  readonly selfIssueRepo?: string | null
  readonly upstreamRepo?: string | null
  readonly writeTargetRepo?: string | null
}

export interface ProjectChildState {
  readonly status: ProjectStatus
  readonly boundPort: number | null
  readonly childPid: number | null
  readonly instanceId: string | null
  readonly lastSeenAt: string | null
  /**
   * Only meaningful when `status === 'stopped'`. Any other status writes NULL
   * regardless of what is passed, so a woken or respawned child can never keep
   * a stale "I was idle-reaped" marker and be refused by routing.
   */
  readonly stoppedReason?: StoppedReason | null
}

interface RawRow {
  readonly project_id: string
  readonly project_root: string
  readonly desired_port: number | null
  readonly bound_port: number | null
  readonly status: ProjectStatus
  /** Absent (undefined) on a registry DB that predates the column. */
  readonly stopped_reason?: StoppedReason | null
  /** Absent (undefined) on a registry DB that predates the column. */
  readonly last_resolved_at?: string | null
  readonly instance_id: string | null
  readonly child_pid: number | null
  readonly last_seen_at: string | null
  readonly last_error: string | null
  readonly health_failures: number
  readonly autonomy_level: number | null
  readonly auto_approve_threshold: number | null
  readonly self_issue_repo: string | null
  readonly upstream_repo: string | null
  readonly write_target_repo: string | null
  readonly created_at: string
  readonly updated_at: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  project_id      TEXT PRIMARY KEY,
  project_root    TEXT NOT NULL,
  desired_port    INTEGER,
  bound_port      INTEGER,
  status          TEXT NOT NULL DEFAULT 'registered'
                  CHECK (status IN ('registered','starting','running','failing','failed','stopped')),
  stopped_reason  TEXT,
  last_resolved_at TEXT,
  instance_id     TEXT,
  child_pid       INTEGER,
  last_seen_at    TEXT,
  last_error      TEXT,
  health_failures INTEGER NOT NULL DEFAULT 0,
  autonomy_level  INTEGER,
  auto_approve_threshold REAL,
  self_issue_repo TEXT,
  upstream_repo   TEXT,
  write_target_repo TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_projects_root ON projects(project_root);
CREATE TABLE IF NOT EXISTS meta_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Meta coordination graph (docs/plans/meta-coordination-graph.md).
-- Owned by the singleton broker's refresh pass; no child reads these tables
-- and the supervisor ignores them, so the graph cannot steer supervision.
CREATE TABLE IF NOT EXISTS meta_nodes (
  node_id     TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  project_id  TEXT,
  label       TEXT NOT NULL,
  content     TEXT,
  content_key TEXT,
  source      TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_meta_nodes_project ON meta_nodes(project_id);
CREATE INDEX IF NOT EXISTS idx_meta_nodes_source ON meta_nodes(source);

CREATE TABLE IF NOT EXISTS meta_edges (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  src_node    TEXT NOT NULL,
  dst_node    TEXT NOT NULL,
  edge_type   TEXT NOT NULL,
  weight      REAL NOT NULL DEFAULT 1.0,
  source      TEXT NOT NULL,
  confidence  REAL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(src_node, dst_node, edge_type)
);
CREATE INDEX IF NOT EXISTS idx_meta_edges_src ON meta_edges(src_node);
CREATE INDEX IF NOT EXISTS idx_meta_edges_dst ON meta_edges(dst_node);
`

export function applyMetaSchema(db: Database.Database): void {
  db.exec(SCHEMA)
  // Gap 5 — additive migration for registries created before per-project
  // config existed. Idempotent: only adds a column when it is missing.
  const cols = new Set(
    (db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((c) => c.name),
  )
  if (!cols.has('autonomy_level')) {
    db.exec('ALTER TABLE projects ADD COLUMN autonomy_level INTEGER')
  }
  if (!cols.has('auto_approve_threshold')) {
    db.exec('ALTER TABLE projects ADD COLUMN auto_approve_threshold REAL')
  }
  if (!cols.has('self_issue_repo')) {
    db.exec('ALTER TABLE projects ADD COLUMN self_issue_repo TEXT')
  }
  // Idle reaping — why a `stopped` row is stopped. Deliberately a separate
  // nullable column and NOT a new `status` value: `status` has a CHECK
  // constraint baked into CREATE TABLE, and `CREATE TABLE IF NOT EXISTS` is a
  // no-op against the tables already on disk, so a seventh enum member would
  // fail the constraint on every existing registry. A plain additive column
  // migrates cleanly and reads as NULL (= terminal) on old rows.
  if (!cols.has('stopped_reason')) {
    db.exec('ALTER TABLE projects ADD COLUMN stopped_reason TEXT')
  }
  // Idle reaping — demand evidence from `/api/meta/resolve`, which the child
  // itself cannot observe. Same additive pattern, same reason.
  if (!cols.has('last_resolved_at')) {
    db.exec('ALTER TABLE projects ADD COLUMN last_resolved_at TEXT')
  }
  // #63 — target graph: per-broker upstream + write-target repos.
  if (!cols.has('upstream_repo')) {
    db.exec('ALTER TABLE projects ADD COLUMN upstream_repo TEXT')
  }
  if (!cols.has('write_target_repo')) {
    db.exec('ALTER TABLE projects ADD COLUMN write_target_repo TEXT')
  }
}

function rowToProject(r: RawRow): ProjectRow {
  return {
    projectId: r.project_id,
    projectRoot: r.project_root,
    desiredPort: r.desired_port,
    boundPort: r.bound_port,
    status: r.status,
    // `?? null` is load-bearing: `/api/meta/resolve` opens the registry
    // read-only and never migrates it, so a `SELECT *` against a DB written by
    // an older build yields `undefined` here. Null reads as "no stated reason"
    // → terminal, which is the safe default for an unexplained stop.
    stoppedReason: r.stopped_reason ?? null,
    lastResolvedAt: r.last_resolved_at ?? null,
    instanceId: r.instance_id,
    childPid: r.child_pid,
    lastSeenAt: r.last_seen_at,
    lastError: r.last_error,
    healthFailures: r.health_failures,
    autonomyLevel: r.autonomy_level,
    autoApproveThreshold: r.auto_approve_threshold,
    selfIssueRepo: r.self_issue_repo,
    upstreamRepo: r.upstream_repo,
    // Read-side alias (#63): rows written before write_target_repo existed
    // keep their target through the superseded column.
    writeTargetRepo: r.write_target_repo ?? r.self_issue_repo,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function registerProject(
  db: Database.Database,
  input: RegisterProjectInput,
  pp: PlatformPath = nodePath,
): void {
  if (!input.projectId || input.projectId.trim() === '') {
    throw new Error('registerProject: projectId must be a non-empty string')
  }
  if (input.projectId === GLOBAL_BROKER_ID) {
    throw new Error(
      `registerProject: '${GLOBAL_BROKER_ID}' is the reserved singleton row — use setGlobalTargets`,
    )
  }
  if (!isAbsolutePath(input.projectRoot, pp)) {
    throw new Error('registerProject: projectRoot must be an absolute path')
  }
  db.prepare(
    `INSERT INTO projects (project_id, project_root, desired_port, autonomy_level, auto_approve_threshold, self_issue_repo, upstream_repo, write_target_repo)
     VALUES (@projectId, @projectRoot, @desiredPort, @autonomyLevel, @autoApproveThreshold, @selfIssueRepo, @upstreamRepo, @writeTargetRepo)
     ON CONFLICT(project_id) DO UPDATE SET
       project_root = excluded.project_root,
       desired_port = COALESCE(excluded.desired_port, projects.desired_port),
       autonomy_level = COALESCE(excluded.autonomy_level, projects.autonomy_level),
       auto_approve_threshold = COALESCE(excluded.auto_approve_threshold, projects.auto_approve_threshold),
       self_issue_repo = COALESCE(excluded.self_issue_repo, projects.self_issue_repo),
       upstream_repo = COALESCE(excluded.upstream_repo, projects.upstream_repo),
       write_target_repo = COALESCE(excluded.write_target_repo, projects.write_target_repo),
       updated_at = datetime('now')`,
  ).run({
    projectId: input.projectId,
    projectRoot: input.projectRoot,
    desiredPort: input.desiredPort ?? null,
    autonomyLevel: input.autonomyLevel ?? null,
    autoApproveThreshold: input.autoApproveThreshold ?? null,
    selfIssueRepo: input.selfIssueRepo ?? null,
    upstreamRepo: input.upstreamRepo ?? null,
    writeTargetRepo: input.writeTargetRepo ?? null,
  })
}

// ── #63 — the reserved global (singleton) row ────────────────────────

export interface GlobalTargets {
  readonly upstreamRepo: string | null
  readonly writeTargetRepo: string | null
}

/**
 * Upsert the singleton broker's target graph into the reserved row.
 * COALESCE semantics like `registerProject`: an omitted field never clears a
 * stored value. `project_root` is a non-path sentinel — the row must never
 * win a `resolveProjectForPath` lookup or read like a spawnable child.
 */
export function setGlobalTargets(db: Database.Database, targets: Partial<GlobalTargets>): void {
  db.prepare(
    `INSERT INTO projects (project_id, project_root, upstream_repo, write_target_repo)
     VALUES (@projectId, '', @upstreamRepo, @writeTargetRepo)
     ON CONFLICT(project_id) DO UPDATE SET
       upstream_repo = COALESCE(excluded.upstream_repo, projects.upstream_repo),
       write_target_repo = COALESCE(excluded.write_target_repo, projects.write_target_repo),
       updated_at = datetime('now')`,
  ).run({
    projectId: GLOBAL_BROKER_ID,
    upstreamRepo: targets.upstreamRepo ?? null,
    writeTargetRepo: targets.writeTargetRepo ?? null,
  })
}

/** The singleton's target graph, or null when the reserved row was never set. */
export function getGlobalTargets(db: Database.Database): GlobalTargets | null {
  const row = db
    .prepare(
      'SELECT upstream_repo, write_target_repo, self_issue_repo FROM projects WHERE project_id = ?',
    )
    .get(GLOBAL_BROKER_ID) as
    | {
        upstream_repo: string | null
        write_target_repo: string | null
        self_issue_repo: string | null
      }
    | undefined
  if (!row) return null
  return {
    upstreamRepo: row.upstream_repo,
    writeTargetRepo: row.write_target_repo ?? row.self_issue_repo,
  }
}

export function getProject(db: Database.Database, projectId: string): ProjectRow | null {
  if (projectId === GLOBAL_BROKER_ID) return null
  const row = db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId) as
    RawRow | undefined
  return row ? rowToProject(row) : null
}

export function getProjectByRoot(db: Database.Database, projectRoot: string): ProjectRow | null {
  const row = db
    .prepare('SELECT * FROM projects WHERE project_root = ? AND project_id != ? LIMIT 1')
    .get(projectRoot, GLOBAL_BROKER_ID) as RawRow | undefined
  return row ? rowToProject(row) : null
}

/**
 * W5 routing — resolve which registered project owns a filesystem path.
 * Returns the DEEPEST registered `project_root` containing `path`, so any
 * subdirectory of a project resolves to it and nested roots pick the longest
 * prefix. Sibling directories sharing a name prefix never match (comparison is
 * per whole path segment). On win32 the comparison is case-insensitive and
 * tolerates mixed separators; callers omit `pp` to get host semantics.
 */
export function resolveProjectForPath(
  db: Database.Database,
  path: string,
  pp: PlatformPath = nodePath,
): ProjectRow | null {
  const projects = listProjects(db)
  const idx = resolveDeepestRootIndex(
    projects.map((p) => p.projectRoot),
    path,
    pp,
  )
  return idx === -1 ? null : projects[idx]!
}

export function listProjects(db: Database.Database): ReadonlyArray<ProjectRow> {
  // The reserved global row (#63) is configuration, not a child: this list
  // feeds the supervisor's spawn loop and resolveProjectForPath's routing,
  // and both must never see it.
  const rows = db
    .prepare('SELECT * FROM projects WHERE project_id != ? ORDER BY created_at ASC, project_id ASC')
    .all(GLOBAL_BROKER_ID) as RawRow[]
  return rows.map(rowToProject)
}

export function removeProject(db: Database.Database, projectId: string): boolean {
  if (projectId === GLOBAL_BROKER_ID) return false
  return db.prepare('DELETE FROM projects WHERE project_id = ?').run(projectId).changes > 0
}

/**
 * Clear a terminal state so the supervisor will spawn the child again.
 *
 * `registerProject` deliberately upserts only operator-supplied configuration
 * (`project_root`, `desired_port`, autonomy, …) and never `status` — so
 * re-registering a suspended project is a no-op against `failed`, and the only
 * recovery was hand-editing the registry DB. This is that edit, as a supported
 * operation.
 *
 * `desired_port` is preserved on purpose: the project keeps the address its
 * sessions have pinned. So is any runtime identity (`bound_port`,
 * `instance_id`, `child_pid`, `last_seen_at`). A verified stop has already
 * cleared it, so a suspended row only still carries one when its process may be
 * alive — and the supervisor needs it to adopt that process, or to refuse to
 * start a second broker beside it. Clearing it here made a reset the one way to
 * put two brokers on one project's database.
 *
 * Restricted to `failed`/`stopped` — the statuses a project cannot leave on its
 * own. Resetting a `running` or `failing` row would drop the identity of a
 * child that is still alive, and the next tick would spawn a second broker for
 * the same project.
 *
 * @returns true when a row was actually reset.
 */
export function resetProject(db: Database.Database, projectId: string): boolean {
  if (projectId === GLOBAL_BROKER_ID) return false
  return (
    db
      .prepare(
        `UPDATE projects SET
           status = 'registered',
           health_failures = 0,
           last_error = NULL,
           stopped_reason = NULL,
           updated_at = datetime('now')
         WHERE project_id = ? AND status IN ('failed','stopped')`,
      )
      .run(projectId).changes > 0
  )
}

/**
 * Demand-driven wake for an idle-reaped child.
 *
 * Called from `/api/meta/resolve` the instant a session asks for a project
 * whose broker was reaped for idleness: flipping it back to `registered` is
 * what makes the next supervisor tick spawn it. Without this the reap would be
 * a one-way door, the session would see a non-retryable reason, and it would
 * latch `global:fallback` — refusing every memory write for its whole life,
 * which is the exact failure SCNS exists to prevent.
 *
 * The `stopped_reason = 'idle'` guard in the WHERE clause is the safety
 * property, not a nicety: an operator stop (reason `'operator'` or NULL) is
 * deliberate intent and MUST stay terminal, so no amount of session traffic can
 * resurrect it. The guard also makes the call idempotent and race-free — N
 * sessions resolving at once produce one transition and N-1 no-ops.
 *
 * `desired_port` is left alone so the woken child reclaims its own address.
 *
 * @returns true when this call performed the wake.
 */
export function wakeIdleProject(db: Database.Database, projectId: string): boolean {
  if (projectId === GLOBAL_BROKER_ID) return false
  return (
    db
      .prepare(
        `UPDATE projects SET
         status = 'registered',
         health_failures = 0,
         stopped_reason = NULL,
         last_error = NULL,
         updated_at = datetime('now')
       WHERE project_id = ? AND status = 'stopped' AND stopped_reason = 'idle'`,
      )
      .run(projectId).changes > 0
  )
}

/**
 * Operator stop, requested through the registry.
 *
 * The supervisor has no HTTP listener, so the registry is the only control
 * channel an operator (or the meta-dashboard) has. Before this existed the
 * only way to stop a child was to hand-edit the row AND kill the pid — and the
 * supervisor's exit handler then wrote `failing` over the edit and respawned
 * it within a tick (see `supervisor-deliberate-stop.test.ts`). There was, in
 * practice, no way to stop a child broker.
 *
 * This flips the row to `stopped`/`operator` but DELIBERATELY KEEPS
 * `bound_port`, `child_pid` and `instance_id`: a `stopped` row that still has
 * a bound port is the planner's cue (`stop-operator` in `supervisor-tick.ts`)
 * to perform the stop itself, through the same verified SIGTERM→SIGKILL path
 * the idle reaper uses, and to clear the identity only once the process is
 * provably gone. Until then the row reads as "stop requested".
 *
 * Accepts every non-terminal state plus `failed` (an operator may pin down a
 * project the retry backoff would otherwise keep respawning) and an
 * idle-reaped `stopped` row (so demand can no longer wake it). An existing
 * operator stop is a no-op — idempotent and race-free like `wakeIdleProject`.
 *
 * @returns true when this call recorded the request.
 */
export function requestOperatorStop(db: Database.Database, projectId: string): boolean {
  if (projectId === GLOBAL_BROKER_ID) return false
  return (
    db
      .prepare(
        `UPDATE projects SET
           status = 'stopped',
           stopped_reason = 'operator',
           updated_at = datetime('now')
         WHERE project_id = ?
           AND (status IN ('registered','starting','running','failing','failed')
                OR (status = 'stopped' AND stopped_reason = 'idle'))`,
      )
      .run(projectId).changes > 0
  )
}

/**
 * Record that a session was just handed this project's broker URL.
 *
 * Closes a blind spot in the idle signal: `/api/meta/resolve` runs on the
 * GLOBAL broker and never contacts the child, so a session that resolves at
 * 3h59m is invisible to the child's own request clock and its broker can be
 * reaped out from under it seconds later. The session recovers, but its first
 * write is refused — and near every idle boundary, it would happen again.
 *
 * Throttled by `minIntervalMs`: resolves cluster at session start, and the
 * value only needs to be accurate to within far less than the idle timeout.
 * Skipping the write when the stamp is already fresh keeps the hot resolve
 * path free of a disk write in the common case.
 *
 * @returns true when a write was actually performed.
 */
export function recordProjectResolved(
  db: Database.Database,
  projectId: string,
  opts: { readonly nowMs?: number; readonly minIntervalMs?: number } = {},
): boolean {
  const nowMs = opts.nowMs ?? Date.now()
  const minIntervalMs = opts.minIntervalMs ?? 60_000
  const row = db
    .prepare('SELECT last_resolved_at AS t FROM projects WHERE project_id = ?')
    .get(projectId) as { t: string | null } | undefined
  if (row === undefined) return false
  if (row.t !== null) {
    const prev = Date.parse(row.t)
    if (!Number.isNaN(prev) && nowMs - prev < minIntervalMs) return false
  }
  return (
    db
      .prepare('UPDATE projects SET last_resolved_at = @at WHERE project_id = @projectId')
      .run({ projectId, at: new Date(nowMs).toISOString() }).changes > 0
  )
}

/**
 * The port a project should try to reclaim on its next spawn.
 *
 * `desiredPort` is operator intent (`meta-broker register --port N`) and always
 * wins. Falling back to `boundPort` is what keeps ports STABLE across a
 * meta-broker restart: without it every row started with `desired_port` NULL,
 * `pickPort` passed `undefined`, and the allocator re-dealt the whole pool —
 * silently handing a live session's port to a different project.
 */
export function stickyDesiredPort(
  project: Pick<ProjectRow, 'desiredPort' | 'boundPort'>,
): number | undefined {
  return project.desiredPort ?? project.boundPort ?? undefined
}

/**
 * Record a health-verified port as the project's durable anchor.
 *
 * `bound_port` is cleared when a child exits, so it cannot be the only anchor —
 * a clean shutdown would lose it and the next start would re-deal. Only fills
 * a NULL `desired_port`, so an operator-registered port is never overwritten.
 */
export function persistDesiredPort(db: Database.Database, projectId: string, port: number): void {
  db.prepare(
    `UPDATE projects SET desired_port = @port, updated_at = datetime('now')
     WHERE project_id = @projectId AND desired_port IS NULL`,
  ).run({ projectId, port })
}

export function updateChildState(
  db: Database.Database,
  projectId: string,
  state: ProjectChildState,
): void {
  // Clearing the reason on every non-stopped write is the invariant that keeps
  // a woken child routable: if a respawn left `stopped_reason = 'idle'` behind,
  // the row would still read as idle-reaped and `/api/meta/resolve` would keep
  // answering `child-idle` for a broker that is up and serving.
  const stoppedReason = state.status === 'stopped' ? (state.stoppedReason ?? null) : null
  const result = db
    .prepare(
      `UPDATE projects SET
         status = @status,
         stopped_reason = @stoppedReason,
         bound_port = @boundPort,
         child_pid = @childPid,
         instance_id = @instanceId,
         last_seen_at = @lastSeenAt,
         updated_at = datetime('now')
       WHERE project_id = @projectId`,
    )
    .run({
      projectId,
      status: state.status,
      stoppedReason,
      boundPort: state.boundPort,
      childPid: state.childPid,
      instanceId: state.instanceId,
      lastSeenAt: state.lastSeenAt,
    })
  if (result.changes === 0) {
    throw new Error(`updateChildState: project '${projectId}' not registered`)
  }
}

export function recordHealthFailure(
  db: Database.Database,
  projectId: string,
  errorMessage: string,
): void {
  db.prepare(
    `UPDATE projects SET
       health_failures = health_failures + 1,
       last_error = @errorMessage,
       updated_at = datetime('now')
     WHERE project_id = @projectId`,
  ).run({ projectId, errorMessage })
}

export function resetHealthFailures(db: Database.Database, projectId: string): void {
  db.prepare(
    "UPDATE projects SET health_failures = 0, updated_at = datetime('now') WHERE project_id = ?",
  ).run(projectId)
}
