/**
 * Meta-dashboard — snapshot aggregator.
 *
 * Reads the meta-broker registry (the supervisor's source of truth), fans out
 * one bounded HTTP sample to the global broker and to every child that has a
 * bound port, and folds the results into a single `MetaOverview`.
 *
 * Split in two on purpose:
 *   - the `build*` functions are PURE (registry rows + samples in, nodes out) so
 *     the state derivation — the part that decides what colour a broker is and
 *     what warning sits beside it — is unit-testable without a socket;
 *   - `collectOverview` is the I/O shell: it opens the registry read-only,
 *     samples brokers in parallel with `Promise.allSettled`, and never throws
 *     for a single broker being down. A dead child is a red cell, not an error.
 *
 * The registry is opened READ-ONLY here. Mutations go through
 * `registry-actions.ts`, which is the only place the dashboard writes.
 */
import { existsSync } from 'node:fs'
import DatabaseCtor from 'better-sqlite3'
import { isProcessAlive, readBrokerPidfile } from '../broker/services/broker-pidfile.js'
import { metaBrokerPidfilePath } from '../cli/meta-supervision.js'
import { applyMetaSchema, listProjects, type ProjectRow } from '../meta-broker/registry.js'
import { childDbPath, defaultProjectsDir, sampleChildFromDisk } from './disk-sample.js'
import {
  createBrokerClient,
  type AuthedHealth,
  type BrokerClient,
  type PublicHealth,
  type RawMessage,
  type RawSession,
  type RawTeam,
} from './broker-client.js'
import type {
  BrokerHealth,
  BrokerNode,
  BrokerState,
  HeartbeatHealth,
  MessageNode,
  MetaOverview,
  OverviewTotals,
  SessionNode,
  Severity,
  SupervisorNode,
  TeamNode,
} from './types.js'

/** The dashboard's own participant id on every broker it sends through. */
export const OPERATOR_SESSION_ID = 'meta-dashboard-operator'
export const GLOBAL_BROKER_ID = 'global'
/** A message younger than this is "recent" — animated in the topology view. */
export const RECENT_MESSAGE_WINDOW_MS = 10 * 60_000

const ALL_STATES: ReadonlyArray<BrokerState> = [
  'running',
  'starting',
  'failing',
  'failed',
  'stopped-idle',
  'stopped-operator',
  'stop-requested',
  'registered',
  'unreachable',
]

/** Everything one sampling pass learned about a broker. Nulls = that call failed. */
export interface BrokerSample {
  readonly health: PublicHealth | null
  readonly authed: AuthedHealth | null
  readonly sessions: ReadonlyArray<RawSession> | null
  readonly teams: ReadonlyArray<RawTeam> | null
  readonly messages: ReadonlyArray<RawMessage> | null
  readonly errors: ReadonlyArray<string>
  /**
   * Where the lists came from. `'disk'` = read from a parked child's database
   * (#158): health is legitimately null, and the blip heuristic must not count
   * it as a failed live probe. Absent = sampled over HTTP.
   */
  readonly source?: 'http' | 'disk'
}

export const EMPTY_SAMPLE: BrokerSample = {
  health: null,
  authed: null,
  sessions: null,
  teams: null,
  messages: null,
  errors: [],
}

export interface SampleOptions {
  readonly messageLimit?: number
  readonly messageSince?: string
}

/** One bounded fan-out to a broker. Never throws — failures land in `errors`. */
export async function sampleBroker(
  client: BrokerClient,
  opts: SampleOptions = {},
): Promise<BrokerSample> {
  const [health, authed, sessions, teams, messages] = await Promise.allSettled([
    client.publicHealth(),
    client.authedHealth(),
    client.listSessions(),
    client.listTeams(),
    client.recentMessages({
      limit: opts.messageLimit ?? 100,
      since: opts.messageSince ?? 'all',
    }),
  ])
  const errors: string[] = []
  const take = <T>(r: PromiseSettledResult<T>, what: string): T | null => {
    if (r.status === 'fulfilled') return r.value
    errors.push(`${what}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`)
    return null
  }
  return {
    health: take(health, 'health'),
    authed: take(authed, 'api/health'),
    sessions: take(sessions, 'sessions'),
    teams: take(teams, 'teams'),
    messages: take(messages, 'messages'),
    errors,
  }
}

// ── Time helpers ─────────────────────────────────────────────────────────────

/**
 * Broker timestamps come in two shapes: SQLite `datetime('now')` strings
 * (`YYYY-MM-DD HH:MM:SS`, UTC, no zone marker) and ISO-8601 with a zone. Treat
 * a zone-less value as UTC — reading it as local time would skew every age by
 * the machine's offset.
 */
export function parseBrokerTime(value: string | null | undefined): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const hasZone = /(?:Z|[+-]\d\d:?\d\d)$/i.test(trimmed)
  const iso = hasZone ? trimmed : `${trimmed.replace(' ', 'T')}Z`
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

export function toIso(value: string | null | undefined): string | null {
  const ms = parseBrokerTime(value)
  return ms === null ? null : new Date(ms).toISOString()
}

export function heartbeatHealth(ageMs: number | null): HeartbeatHealth {
  if (ageMs === null) return 'unknown'
  if (ageMs < 60_000) return 'healthy'
  if (ageMs < 300_000) return 'warning'
  return 'stale'
}

// ── Pure builders ────────────────────────────────────────────────────────────

export function buildHealth(sample: BrokerSample): BrokerHealth {
  const h = sample.health
  const a = sample.authed
  const reachable = h !== null || a !== null
  return {
    reachable,
    status: a?.status ?? h?.status ?? null,
    version: typeof h?.version === 'string' ? h.version : null,
    uptimeSeconds: typeof h?.uptime_seconds === 'number' ? h.uptime_seconds : null,
    memoryMb: typeof h?.memory_mb === 'number' ? h.memory_mb : null,
    sessionCounts: h?.sessions ?? null,
    teams: typeof h?.teams === 'number' ? h.teams : null,
    pendingTasks: typeof h?.tasks?.pending === 'number' ? h.tasks.pending : null,
    inProgressTasks: typeof h?.tasks?.in_progress === 'number' ? h.tasks.in_progress : null,
    pid: typeof a?.pid === 'number' ? a.pid : null,
    instanceId: typeof a?.instance_id === 'string' ? a.instance_id : null,
    lastRequestAgeSeconds:
      typeof a?.last_request_age_seconds === 'number' ? a.last_request_age_seconds : null,
    error: reachable ? null : (sample.errors[0] ?? 'unreachable'),
  }
}

export function buildSessions(
  brokerId: string,
  rows: ReadonlyArray<RawSession> | null,
  nowMs: number,
): ReadonlyArray<SessionNode> {
  if (!rows) return []
  return rows.map((s) => {
    const hb = parseBrokerTime(s.last_heartbeat)
    const ageMs = hb === null ? null : Math.max(0, nowMs - hb)
    return {
      id: s.id,
      brokerId,
      purpose: typeof s.purpose === 'string' ? s.purpose : '',
      workingDir: typeof s.working_dir === 'string' ? s.working_dir : null,
      status: typeof s.status === 'string' ? s.status : 'unknown',
      projectId: typeof s.project_id === 'string' ? s.project_id : null,
      createdAt: toIso(s.created_at),
      lastHeartbeat: toIso(s.last_heartbeat),
      heartbeatAgeMs: ageMs,
      heartbeatHealth: heartbeatHealth(ageMs),
      team: s.team ?? null,
      isOperator: s.id === OPERATOR_SESSION_ID,
    }
  })
}

export function buildTeams(
  brokerId: string,
  rows: ReadonlyArray<RawTeam> | null,
): ReadonlyArray<TeamNode> {
  if (!rows) return []
  return rows.map((t) => ({
    id: t.id,
    brokerId,
    name: t.name,
    status: typeof t.status === 'string' ? t.status : null,
    createdAt: toIso(t.created_at),
  }))
}

export function buildMessages(
  brokerId: string,
  rows: ReadonlyArray<RawMessage> | null,
  nowMs: number,
): ReadonlyArray<MessageNode> {
  if (!rows) return []
  return rows.map((m) => {
    const created = parseBrokerTime(m.created_at)
    return {
      id: m.id,
      brokerId,
      senderId: m.sender_id ?? null,
      receiverId: m.receiver_id ?? null,
      teamId: m.team_id ?? null,
      toRole: m.to_role ?? null,
      replyTo: m.reply_to ?? null,
      seq: typeof m.seq === 'number' ? m.seq : null,
      content: m.content,
      createdAt: toIso(m.created_at),
      deliveredAt: toIso(m.delivered_at),
      readAt: toIso(m.read_at),
      disposition: m.disposition ?? null,
      ageMs: created === null ? null : Math.max(0, nowMs - created),
    }
  })
}

export interface DerivedState {
  readonly state: BrokerState
  readonly severity: Severity
  readonly notes: ReadonlyArray<string>
}

/**
 * Fold registry intent + live observation into one state. The registry says
 * what the supervisor BELIEVES; the sample says what is actually answering.
 * Disagreements are the interesting part, so they become notes rather than
 * being silently resolved either way.
 */
export function deriveChildState(registry: ProjectRow, sample: BrokerSample): DerivedState {
  const health = buildHealth(sample)
  const notes: string[] = []
  const identityMismatch =
    health.reachable &&
    health.instanceId !== null &&
    registry.instanceId !== null &&
    health.instanceId !== registry.instanceId
  if (identityMismatch) {
    notes.push(
      `identity mismatch: port ${registry.boundPort} answers as instance ${health.instanceId}, registry expects ${registry.instanceId}`,
    )
  }
  if (registry.healthFailures > 0) {
    notes.push(`${registry.healthFailures} consecutive probe failure(s)`)
  }
  // A stale last_error lingers on parked rows (it was recorded by the probe
  // that preceded the reap). Only surface it while the health machinery is
  // actually unhappy — otherwise every idle child would read as broken.
  if (
    registry.lastError &&
    (registry.status === 'failing' || registry.status === 'failed' || registry.healthFailures > 0)
  ) {
    notes.push(`last error: ${registry.lastError}`)
  }

  switch (registry.status) {
    case 'registered':
      return { state: 'registered', severity: 'neutral', notes: ['spawn pending', ...notes] }
    case 'starting':
      return { state: 'starting', severity: 'warning', notes }
    case 'running':
      if (!health.reachable) {
        return {
          state: 'unreachable',
          severity: 'serious',
          notes: [
            `registry says running but port ${registry.boundPort} is not answering`,
            ...notes,
          ],
        }
      }
      return { state: 'running', severity: identityMismatch ? 'serious' : 'good', notes }
    case 'failing':
      return { state: 'failing', severity: 'serious', notes }
    case 'failed':
      if (health.reachable) notes.push('a process still answers on its port (survivor)')
      return { state: 'failed', severity: 'critical', notes }
    case 'stopped':
      if (registry.stoppedReason === 'idle') {
        if (health.reachable) notes.push('reaped as idle, but something still answers on its port')
        return { state: 'stopped-idle', severity: 'neutral', notes: ['wakes on demand', ...notes] }
      }
      if (registry.boundPort !== null) {
        return {
          state: 'stop-requested',
          severity: 'warning',
          notes: [
            health.reachable
              ? 'operator stop requested — child still answering; waiting for the supervisor to execute it'
              : 'operator stop requested — child no longer answering; waiting for the supervisor to settle the row',
            ...notes,
          ],
        }
      }
      return {
        state: 'stopped-operator',
        severity: 'neutral',
        notes: ['stopped by operator — reset to respawn', ...notes],
      }
  }
}

export function deriveGlobalState(sample: BrokerSample): DerivedState {
  const health = buildHealth(sample)
  if (!health.reachable) {
    return {
      state: 'unreachable',
      severity: 'critical',
      notes: [`global broker not answering: ${health.error ?? 'unreachable'}`],
    }
  }
  return { state: 'running', severity: 'good', notes: [] }
}

export interface BuildChildInput {
  readonly registry: ProjectRow
  readonly sample: BrokerSample
  readonly nowMs: number
}

export function buildChildNode(input: BuildChildInput): BrokerNode {
  const { registry, sample, nowMs } = input
  const derived = deriveChildState(registry, sample)
  const port = registry.boundPort ?? registry.desiredPort
  return {
    id: registry.projectId,
    kind: 'child',
    label: registry.projectId.replace(/-[0-9a-f]{8}$/i, ''),
    projectRoot: registry.projectRoot,
    port,
    url: registry.boundPort === null ? null : `http://127.0.0.1:${registry.boundPort}`,
    state: derived.state,
    severity: derived.severity,
    registry,
    health: buildHealth(sample),
    sessions: buildSessions(registry.projectId, sample.sessions, nowMs),
    teams: buildTeams(registry.projectId, sample.teams),
    messages: buildMessages(registry.projectId, sample.messages, nowMs),
    notes: [
      ...derived.notes,
      // Label disk-sourced data honestly: these lists are real, but the broker
      // behind them is parked — nothing here is a live observation.
      ...(sample.source === 'disk' && sample.sessions !== null
        ? ['data read from the database on disk — broker parked, not live']
        : []),
      ...sample.errors.filter((e) => !e.startsWith('health')),
    ],
    staleSince: null,
  }
}

export function buildGlobalNode(input: {
  readonly url: string
  readonly sample: BrokerSample
  readonly nowMs: number
}): BrokerNode {
  const derived = deriveGlobalState(input.sample)
  let port: number | null = null
  try {
    const parsed = new URL(input.url)
    port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  } catch {
    port = null
  }
  return {
    id: GLOBAL_BROKER_ID,
    kind: 'global',
    label: 'global broker',
    projectRoot: null,
    port,
    url: input.url,
    state: derived.state,
    severity: derived.severity,
    registry: null,
    health: buildHealth(input.sample),
    sessions: buildSessions(GLOBAL_BROKER_ID, input.sample.sessions, input.nowMs),
    teams: buildTeams(GLOBAL_BROKER_ID, input.sample.teams),
    messages: buildMessages(GLOBAL_BROKER_ID, input.sample.messages, input.nowMs),
    notes: derived.notes,
    staleSince: null,
  }
}

export function buildTotals(brokers: ReadonlyArray<BrokerNode>): OverviewTotals {
  const brokersByState = Object.fromEntries(ALL_STATES.map((s) => [s, 0])) as Record<
    BrokerState,
    number
  >
  const sessionsByStatus: Record<string, number> = {}
  let sessions = 0
  let teams = 0
  let messages = 0
  let recentMessages = 0
  for (const b of brokers) {
    if (b.kind === 'child') brokersByState[b.state] += 1
    for (const s of b.sessions) {
      if (s.isOperator) continue
      sessions += 1
      sessionsByStatus[s.status] = (sessionsByStatus[s.status] ?? 0) + 1
    }
    teams += b.teams.length
    messages += b.messages.length
    recentMessages += b.messages.filter(
      (m) => m.ageMs !== null && m.ageMs < RECENT_MESSAGE_WINDOW_MS,
    ).length
  }
  return { brokersByState, sessions, sessionsByStatus, teams, messages, recentMessages }
}

export function buildOverview(input: {
  readonly nowMs: number
  readonly collectMs: number
  readonly supervisor: SupervisorNode
  readonly global: BrokerNode
  readonly children: ReadonlyArray<BrokerNode>
  readonly warnings: ReadonlyArray<string>
}): MetaOverview {
  return {
    generatedAt: new Date(input.nowMs).toISOString(),
    collectMs: input.collectMs,
    supervisor: input.supervisor,
    global: input.global,
    children: input.children,
    totals: buildTotals([input.global, ...input.children]),
    warnings: input.warnings,
  }
}

// ── I/O shell ────────────────────────────────────────────────────────────────

export interface CollectorOptions {
  /** `~/.scns/meta-broker.db` */
  readonly metaDbPath: string
  /** Base for `~/.scns/run/*.pid` — the same value `resolveScnsHome()` yields. */
  readonly scnsHome: string
  readonly globalBrokerUrl: string
  readonly token: string | null
  readonly messageLimit?: number
  /** `1h` | `24h` | `7d` | `all` | ISO — forwarded to each broker. */
  readonly messageSince?: string
  readonly timeoutMs?: number
  readonly now?: () => number
  readonly fetchImpl?: typeof fetch
  readonly isProcessAlive?: (pid: number) => boolean
  /** Seam: replace the registry read (tests supply rows without a DB file). */
  readonly readRegistry?: (metaDbPath: string) => ReadonlyArray<ProjectRow>
  /**
   * Per-project child DB directory for parked-child disk sampling (#158).
   * Default: `~/.session-broker/projects`, the same place the supervisor
   * spawns children with.
   */
  readonly projectsDir?: string
  /** Seam: replace the disk sampler (tests supply samples without DB files). */
  readonly sampleFromDisk?: (dbPath: string, opts: SampleOptions) => BrokerSample
  /**
   * The snapshot before this one. When a broker's sample loses a list to a
   * transient failure, the previous list is carried forward (and annotated)
   * instead of rendering as "everyone left" — see {@link carryForward}.
   */
  readonly previous?: MetaOverview | null
}

/** Errors that mean "slow", not "gone": our own deadline fired. */
export function isTimeoutError(message: string): boolean {
  return /timeout|timed out|aborted/i.test(message)
}

/**
 * Keep the last known lists when this sample lost them to a transient error.
 *
 * Without this, one slow poll — a 10s deadline firing because the machine was
 * busy — rendered every session as having left and every message as deleted,
 * then brought them all back on the next poll. The activity feed narrated the
 * flap as real events. A failed FETCH is not an observation that the sessions
 * are gone; it is the absence of an observation, and the honest rendering is
 * "last known, stale", said out loud in the notes.
 *
 * Reachability is carried forward only when EVERY call timed out — the port is
 * open and the process is slow (or this process stalled). A refused connection
 * fails fast and is genuinely unreachable; that is never softened.
 */
/** How long a carried-forward observation may stand in for a fresh one. */
export const MAX_STALE_MS = 30_000

export interface CarryForwardOptions {
  readonly nowMs?: number
  /** generatedAt of the snapshot `previous` came from, in epoch ms. */
  readonly previousGeneratedAtMs?: number
  /**
   * The whole pass failed — every sampled broker, at once. That is a
   * dashboard-side blip (a stalled event loop, a spawn storm on the box),
   * not N independent outages, so reachability is carried too even when the
   * errors are not timeouts.
   */
  readonly assumeTransient?: boolean
}

export function carryForward(
  node: BrokerNode,
  sample: BrokerSample,
  previous: BrokerNode | null,
  opts: CarryForwardOptions = {},
): BrokerNode {
  if (!previous || sample.errors.length === 0) return node
  // Bounded: a carried observation ages from when it was actually seen, not
  // from the last poll that repeated it. Past the bound, show the failure.
  if (opts.previousGeneratedAtMs !== undefined && opts.nowMs !== undefined) {
    const seenAt = previous.staleSince
      ? Date.parse(previous.staleSince)
      : opts.previousGeneratedAtMs
    if (Number.isFinite(seenAt) && opts.nowMs - seenAt > MAX_STALE_MS) return node
  }
  const staleSince =
    previous.staleSince ??
    (opts.previousGeneratedAtMs !== undefined
      ? new Date(opts.previousGeneratedAtMs).toISOString()
      : null)
  const errorFor = (what: string): string | null =>
    sample.errors.find((e) => e.startsWith(`${what}:`)) ?? null
  let { sessions, teams, messages, state, severity, health } = node
  let notes = [...node.notes]
  const sessionsErr = errorFor('sessions')
  if (sample.sessions === null && sessionsErr) {
    sessions = previous.sessions
    notes.push(`sessions stale — ${sessionsErr}`)
  }
  const teamsErr = errorFor('teams')
  if (sample.teams === null && teamsErr) {
    teams = previous.teams
    notes.push(`teams stale — ${teamsErr}`)
  }
  const messagesErr = errorFor('messages')
  if (sample.messages === null && messagesErr) {
    messages = previous.messages
    notes.push(`messages stale — ${messagesErr}`)
  }
  if (
    !node.health.reachable &&
    previous.health.reachable &&
    (opts.assumeTransient === true || sample.errors.every((e) => isTimeoutError(e)))
  ) {
    state = previous.state
    severity =
      severity === 'critical'
        ? 'warning'
        : previous.severity === 'good'
          ? 'warning'
          : previous.severity
    health = { ...previous.health, error: node.health.error }
    notes = [
      opts.assumeTransient === true
        ? 'this poll reached no broker at all — showing the last known state'
        : 'slow: every probe timed out — showing the last known state',
      ...notes.filter((n) => !/not answering/.test(n)),
    ]
  }
  const carried =
    sessions !== node.sessions ||
    teams !== node.teams ||
    messages !== node.messages ||
    health !== node.health
  return {
    ...node,
    sessions,
    teams,
    messages,
    state,
    severity,
    health,
    notes,
    staleSince: carried ? staleSince : null,
  }
}

/**
 * Open the registry read-only and list every project. A missing file is an
 * empty registry, not an error — the meta-broker is opt-in and a machine with
 * only the singleton broker has no registry at all.
 */
export function readRegistryRows(metaDbPath: string): ReadonlyArray<ProjectRow> {
  if (!existsSync(metaDbPath)) return []
  const db = new DatabaseCtor(metaDbPath, { readonly: true, fileMustExist: true })
  try {
    return listProjects(db)
  } finally {
    db.close()
  }
}

/** Ensure the schema exists — used by the write path only. */
export function openRegistryForWrite(metaDbPath: string): InstanceType<typeof DatabaseCtor> {
  const db = new DatabaseCtor(metaDbPath)
  applyMetaSchema(db)
  return db
}

export function readSupervisor(
  scnsHome: string,
  metaDbPath: string,
  alive: (pid: number) => boolean = isProcessAlive,
): SupervisorNode {
  const pidfilePath = metaBrokerPidfilePath(scnsHome)
  const record = readBrokerPidfile(pidfilePath)
  const isAlive = record !== null && alive(record.pid)
  return {
    pidfilePath,
    pid: record?.pid ?? null,
    alive: isAlive,
    startedAt: record ? new Date(record.startedAt).toISOString() : null,
    registryPath: metaDbPath,
    registryExists: existsSync(metaDbPath),
  }
}

export function clientForPort(opts: CollectorOptions, port: number): BrokerClient {
  return createBrokerClient({
    baseUrl: `http://127.0.0.1:${port}`,
    token: opts.token,
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
  })
}

export async function collectOverview(opts: CollectorOptions): Promise<MetaOverview> {
  const now = opts.now ?? Date.now
  const started = now()
  const warnings: string[] = []

  let rows: ReadonlyArray<ProjectRow> = []
  try {
    rows = (opts.readRegistry ?? readRegistryRows)(opts.metaDbPath)
  } catch (err) {
    warnings.push(
      `registry unreadable at ${opts.metaDbPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const supervisor = readSupervisor(opts.scnsHome, opts.metaDbPath, opts.isProcessAlive)
  if (rows.length > 0 && !supervisor.alive) {
    warnings.push('meta-broker supervisor is not running — children are unsupervised')
  }

  const sampleOpts: SampleOptions = {
    messageLimit: opts.messageLimit,
    messageSince: opts.messageSince,
  }
  const globalClient = createBrokerClient({
    baseUrl: opts.globalBrokerUrl,
    token: opts.token,
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
  })

  const projectsDir = opts.projectsDir ?? defaultProjectsDir()
  const sampleFromDisk = opts.sampleFromDisk ?? sampleChildFromDisk
  const [globalSample, ...childSamples] = await Promise.all([
    sampleBroker(globalClient, sampleOpts),
    ...rows.map((row) =>
      // A stopped child (idle-reaped or operator-stopped) has no process to
      // answer HTTP, and waking it just to look at it would defeat the reaper —
      // its database on disk is the source of truth instead (#158).
      row.status === 'stopped'
        ? Promise.resolve(sampleFromDisk(childDbPath(projectsDir, row.projectId), sampleOpts))
        : row.boundPort === null
          ? Promise.resolve(EMPTY_SAMPLE)
          : sampleBroker(clientForPort(opts, row.boundPort), sampleOpts),
    ),
  ])

  const nowMs = now()
  const prevById = new Map<string, BrokerNode>(
    opts.previous ? [opts.previous.global, ...opts.previous.children].map((b) => [b.id, b]) : [],
  )
  const previousGeneratedAtMs = opts.previous ? Date.parse(opts.previous.generatedAt) : undefined
  // A pass in which EVERY sampled broker failed its health calls is a
  // dashboard-side blip, not a coordinated outage of independent processes.
  const sampled = [
    globalSample,
    // Disk samples are expected to carry no health — only live HTTP probes
    // can witness a "nothing answered at all" blip.
    ...childSamples.filter((smp, i) => rows[i]?.boundPort !== null && smp.source !== 'disk'),
  ]
  const assumeTransient =
    sampled.length >= 2 && sampled.every((smp) => smp.health === null && smp.authed === null)
  const carryOpts: CarryForwardOptions = {
    nowMs,
    ...(previousGeneratedAtMs !== undefined && Number.isFinite(previousGeneratedAtMs)
      ? { previousGeneratedAtMs }
      : {}),
    assumeTransient,
  }
  if (assumeTransient && opts.previous) {
    warnings.push('this poll reached no broker at all — showing the last known state')
  }
  const global = carryForward(
    buildGlobalNode({ url: opts.globalBrokerUrl, sample: globalSample, nowMs }),
    globalSample,
    prevById.get(GLOBAL_BROKER_ID) ?? null,
    carryOpts,
  )
  if (global.state === 'unreachable') warnings.push(...global.notes)
  const children = rows.map((row, i) => {
    const sample = childSamples[i] ?? EMPTY_SAMPLE
    return carryForward(
      buildChildNode({ registry: row, sample, nowMs }),
      sample,
      prevById.get(row.projectId) ?? null,
      carryOpts,
    )
  })

  return buildOverview({
    nowMs,
    collectMs: nowMs - started,
    supervisor,
    global,
    children,
    warnings,
  })
}
