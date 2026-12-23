/**
 * Meta-dashboard — sampling a PARKED child from its database on disk (#158).
 *
 * Idle-reap (`meta-broker/supervisor-tick.ts`) parks a child broker that
 * nobody is using; the child wakes on demand. Observability must not undo
 * that: sampling a parked child over HTTP either fails (nothing listens on
 * the port) or requires waking it, which punishes exactly the behaviour the
 * reaper encourages. The child's state is SQLite on this same machine, so a
 * stopped child is sampled by reading its `data.db` directly.
 *
 * Rules, in order of importance:
 *
 *  - READ-ONLY. The connection opens `{ readonly, fileMustExist }` and no
 *    schema or migration code ever runs here — a dashboard poll must never
 *    mutate (or create!) a database the child broker owns. A column this
 *    build expects but an old child DB lacks surfaces as a `disk:` error in
 *    the sample, never as an ALTER.
 *  - Reading the file is not demand. The child's demand signal is in-memory
 *    HTTP arrivals (`broker/request-activity.ts`); a disk read cannot touch
 *    it, so a parked child stays parked no matter how often the dashboard
 *    polls.
 *  - The sample says where it came from (`source: 'disk'`) so the UI labels
 *    disk state honestly instead of presenting it as a live broker.
 */
import DatabaseCtor from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { RawMessage, RawSession, RawTeam } from './broker-client.js'
import type { BrokerSample, SampleOptions } from './aggregator.js'

/** Where the meta-supervisor keeps per-project child DBs by default. */
export function defaultProjectsDir(): string {
  return join(homedir(), '.session-broker', 'projects')
}

/** The child's own broker DB — the same path the supervisor spawns it with. */
export function childDbPath(projectsDir: string, projectId: string): string {
  return join(projectsDir, projectId, 'data.db')
}

/**
 * `messageSince` windows → SQLite datetime modifiers. Anything else non-`all`
 * is treated as a timestamp for `datetime(?)` — an unparseable value yields
 * NULL and matches nothing, which fails toward "fewer rows", never an error.
 */
const WINDOW_MODIFIERS: Readonly<Record<string, string>> = {
  '1h': '-1 hours',
  '24h': '-24 hours',
  '7d': '-7 days',
}

function emptyDiskSample(errors: readonly string[]): BrokerSample {
  return {
    health: null,
    authed: null,
    sessions: null,
    teams: null,
    messages: null,
    errors,
    source: 'disk',
  }
}

/**
 * Build a {@link BrokerSample} for a parked child by reading its `data.db`.
 * Mirrors what the HTTP sampler asks a live broker: non-archived sessions,
 * non-archived teams, and recent messages (newest first, windowed, limited).
 * `health`/`authed` stay null — there is no live process to report them, and
 * `source: 'disk'` is the honest substitute.
 */
export function sampleChildFromDisk(dbPath: string, opts: SampleOptions = {}): BrokerSample {
  if (!existsSync(dbPath)) {
    return emptyDiskSample([`disk: no database at ${dbPath} — this child has not run yet`])
  }
  let db: DatabaseCtor.Database | null = null
  try {
    db = new DatabaseCtor(dbPath, { readonly: true, fileMustExist: true })
    const sessions = db
      .prepare(
        `SELECT id, purpose, working_dir, status, project_id, last_heartbeat, created_at
           FROM sessions WHERE archived_at IS NULL ORDER BY created_at DESC`,
      )
      .all() as RawSession[]
    const teams = db
      .prepare(
        `SELECT id, name, status, created_at
           FROM teams WHERE archived_at IS NULL ORDER BY created_at DESC`,
      )
      .all() as RawTeam[]

    const limit = Math.max(1, Math.trunc(opts.messageLimit ?? 100))
    const since = opts.messageSince ?? 'all'
    let where = ''
    const params: string[] = []
    if (since !== 'all') {
      const modifier = WINDOW_MODIFIERS[since]
      where =
        modifier === undefined
          ? 'WHERE created_at >= datetime(?)'
          : "WHERE created_at >= datetime('now', ?)"
      params.push(modifier ?? since)
    }
    const messages = db
      .prepare(
        `SELECT id, sender_id, receiver_id, content, team_id, seq, to_role, reply_to,
                created_at, delivered_at, read_at, disposition
           FROM messages ${where} ORDER BY created_at DESC, seq DESC LIMIT ?`,
      )
      .all(...params, limit) as RawMessage[]

    return { health: null, authed: null, sessions, teams, messages, errors: [], source: 'disk' }
  } catch (err) {
    return emptyDiskSample([`disk: ${dbPath}: ${err instanceof Error ? err.message : String(err)}`])
  } finally {
    db?.close()
  }
}
