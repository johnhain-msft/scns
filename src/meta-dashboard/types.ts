/**
 * Meta-dashboard — snapshot types.
 *
 * One `MetaOverview` is the whole truth the dashboard renders: the supervisor's
 * liveness, the global broker, every registered child broker with the sessions
 * / teams / messages it currently holds, and the derived roll-ups. It is built
 * by `aggregator.ts` from the meta registry plus one HTTP fan-out per live
 * broker, and shipped to the UI (browser tab or Copilot canvas) as JSON.
 *
 * Everything here is plain data — no Dates, no class instances — so the same
 * shape crosses the wire, lands in a test fixture, and is fed to the agent as a
 * canvas action result without translation.
 */
import type { ProjectRow } from '../meta-broker/registry.js'

/** What one child broker is doing, folded from the registry row + live probe. */
export type BrokerState =
  | 'running'
  | 'starting'
  | 'failing'
  | 'failed'
  | 'stopped-idle'
  | 'stopped-operator'
  | 'stop-requested'
  | 'registered'
  | 'unreachable'

/** Status palette role — fixed meaning, never reused for identity. */
export type Severity = 'good' | 'warning' | 'serious' | 'critical' | 'neutral'

export type HeartbeatHealth = 'healthy' | 'warning' | 'stale' | 'unknown'

export interface BrokerHealth {
  readonly reachable: boolean
  readonly status: string | null
  readonly version: string | null
  readonly uptimeSeconds: number | null
  readonly memoryMb: number | null
  /** Session counts by status as the broker itself reports them. */
  readonly sessionCounts: Readonly<Record<string, number>> | null
  readonly teams: number | null
  readonly pendingTasks: number | null
  readonly inProgressTasks: number | null
  /** From the authenticated `/api/health`: the child's own pid. */
  readonly pid: number | null
  /** From the authenticated `/api/health`: the instance id it was spawned with. */
  readonly instanceId: string | null
  /** Seconds since the last non-monitoring request (idle-reap demand signal). */
  readonly lastRequestAgeSeconds: number | null
  readonly error: string | null
}

export interface SessionNode {
  readonly id: string
  readonly brokerId: string
  readonly purpose: string
  readonly workingDir: string | null
  readonly status: string
  readonly projectId: string | null
  readonly createdAt: string | null
  readonly lastHeartbeat: string | null
  readonly heartbeatAgeMs: number | null
  readonly heartbeatHealth: HeartbeatHealth
  readonly team: { readonly name: string; readonly role: string } | null
  /** True for the dashboard's own operator identity on this broker. */
  readonly isOperator: boolean
}

export interface TeamNode {
  readonly id: string
  readonly brokerId: string
  readonly name: string
  readonly status: string | null
  readonly createdAt: string | null
}

export interface MessageNode {
  readonly id: string
  readonly brokerId: string
  readonly senderId: string | null
  readonly receiverId: string | null
  readonly teamId: string | null
  readonly toRole: string | null
  readonly replyTo: string | null
  readonly seq: number | null
  readonly content: string
  readonly createdAt: string | null
  readonly deliveredAt: string | null
  readonly readAt: string | null
  readonly disposition: string | null
  /** Milliseconds since `createdAt`, measured at snapshot time. */
  readonly ageMs: number | null
}

export interface BrokerNode {
  /** `global` for the singleton, otherwise the registry `project_id`. */
  readonly id: string
  readonly kind: 'global' | 'child'
  readonly label: string
  readonly projectRoot: string | null
  readonly port: number | null
  readonly url: string | null
  readonly state: BrokerState
  readonly severity: Severity
  /** Registry row for a child; null for the global broker. */
  readonly registry: ProjectRow | null
  readonly health: BrokerHealth
  readonly sessions: ReadonlyArray<SessionNode>
  readonly teams: ReadonlyArray<TeamNode>
  readonly messages: ReadonlyArray<MessageNode>
  /** Human-readable notes: identity mismatch, stop pending, probe errors. */
  readonly notes: ReadonlyArray<string>
  /**
   * When this node's data was last OBSERVED, as ISO, if any of it is carried
   * forward from an earlier snapshot (see carryForward). Null when fresh.
   */
  readonly staleSince: string | null
}

export interface SupervisorNode {
  readonly pidfilePath: string
  readonly pid: number | null
  readonly alive: boolean
  readonly startedAt: string | null
  readonly registryPath: string
  readonly registryExists: boolean
}

export interface OverviewTotals {
  readonly brokersByState: Readonly<Record<BrokerState, number>>
  readonly sessions: number
  readonly sessionsByStatus: Readonly<Record<string, number>>
  readonly teams: number
  readonly messages: number
  /** Messages whose `ageMs` is under the "recent" window (see aggregator). */
  readonly recentMessages: number
}

export interface MetaOverview {
  readonly generatedAt: string
  readonly collectMs: number
  readonly supervisor: SupervisorNode
  readonly global: BrokerNode
  readonly children: ReadonlyArray<BrokerNode>
  readonly totals: OverviewTotals
  /** Snapshot-level warnings (registry unreadable, global broker down, …). */
  readonly warnings: ReadonlyArray<string>
}

/** One line in the activity feed, derived by diffing consecutive snapshots. */
export interface ActivityEntry {
  readonly id: number
  readonly at: string
  readonly kind:
    | 'broker-state'
    | 'session-joined'
    | 'session-left'
    | 'session-status'
    | 'message'
    | 'team-created'
    | 'team-gone'
    | 'supervisor'
    | 'operator-action'
  readonly brokerId: string | null
  readonly sessionId: string | null
  readonly severity: Severity
  readonly text: string
}
