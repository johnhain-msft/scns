/**
 * Meta-dashboard module barrel — the broker-mesh dashboard served by
 * `scns meta-dashboard serve` and embedded as a Copilot app canvas by
 * `.github/extensions/scns-broker-canvas`.
 */
export type {
  ActivityEntry,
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

export {
  createBrokerClient,
  BrokerHttpError,
  type BrokerClient,
  type BrokerClientOptions,
} from './broker-client.js'

export {
  GLOBAL_BROKER_ID,
  MAX_STALE_MS,
  OPERATOR_SESSION_ID,
  RECENT_MESSAGE_WINDOW_MS,
  buildChildNode,
  buildGlobalNode,
  buildOverview,
  buildTotals,
  carryForward,
  collectOverview,
  isTimeoutError,
  deriveChildState,
  deriveGlobalState,
  heartbeatHealth,
  parseBrokerTime,
  readRegistryRows,
  readSupervisor,
  sampleBroker,
  type BrokerSample,
  type CarryForwardOptions,
  type CollectorOptions,
} from './aggregator.js'

export {
  registerProjectAction,
  resetProjectAction,
  stopProjectAction,
  unregisterProjectAction,
  wakeProject,
  type ActionCode,
  type ActionResult,
  type RegistryActionDeps,
} from './registry-actions.js'

export { OPERATOR_PURPOSE, ensureOperatorSession, sendOperatorMessage } from './operator.js'

export { createActivityLog, diffOverviews, type ActivityLog } from './activity.js'

export { internalTokenPath, resolveBrokerToken, type ResolveTokenOptions } from './token.js'

export {
  DEFAULT_META_DASHBOARD_PORT,
  DEFAULT_POLL_MS,
  META_DASHBOARD_VERSION,
  startMetaDashboardServer,
  type MetaDashboardServer,
  type MetaDashboardServerOptions,
} from './server.js'

export { childDbPath, defaultProjectsDir, sampleChildFromDisk } from './disk-sample.js'
