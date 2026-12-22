/**
 * Meta-dashboard — minimal HTTP client for one broker (global or child).
 *
 * Every broker — the singleton on :3456 and each per-project child — exposes
 * the same REST surface, so one client shape covers them all. Two things this
 * client gets right that a naive `fetch` would not:
 *
 *  - **Read-only polling is marked as monitoring.** The dashboard polls every
 *    live child every few seconds. A child counts any non-monitoring request as
 *    demand (`broker/request-activity.ts`), so unmarked polling would hold
 *    every child permanently "busy" and silently disable idle reaping — the
 *    exact failure that file warns about. Reads therefore carry the
 *    `x-scns-meta-probe` header the supervisor itself uses. Operator ACTIONS
 *    (register, send, shutdown) are real demand and deliberately do not.
 *
 *  - **Bounded.** Every request has a timeout; a hung child must cost one slow
 *    cell in the dashboard, not a hung dashboard.
 *
 * `fetchImpl` is injectable so the aggregator and server can be unit-tested
 * against a scripted broker without binding a port.
 */
import { META_PROBE_HEADER } from '../broker/request-activity.js'

export interface BrokerClientOptions {
  readonly baseUrl: string
  readonly token?: string | null
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export class BrokerHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly url: string,
  ) {
    super(`HTTP ${status} from ${url}: ${body.slice(0, 200)}`)
    this.name = 'BrokerHttpError'
  }
}

/** `/health` — unauthenticated liveness payload every broker serves. */
export interface PublicHealth {
  readonly status: string
  readonly version?: string
  readonly uptime_seconds?: number
  readonly memory_mb?: number
  readonly sessions?: Readonly<Record<string, number>>
  readonly teams?: number
  readonly tasks?: { readonly pending?: number; readonly in_progress?: number }
  readonly [key: string]: unknown
}

/** `/api/health` — authenticated progressive-health payload (identity + demand). */
export interface AuthedHealth {
  readonly status: string
  readonly pid?: number
  readonly instance_id?: string
  readonly project_id?: string
  readonly last_request_age_seconds?: number
  readonly [key: string]: unknown
}

export interface RawSession {
  readonly id: string
  readonly purpose?: string | null
  readonly working_dir?: string | null
  readonly status?: string | null
  readonly project_id?: string | null
  readonly last_heartbeat?: string | null
  readonly created_at?: string | null
  readonly team?: { readonly name: string; readonly role: string } | null
  readonly [key: string]: unknown
}

export interface RawTeam {
  readonly id: string
  readonly name: string
  readonly status?: string | null
  readonly created_at?: string | null
  readonly [key: string]: unknown
}

export interface RawMessage {
  readonly id: string
  readonly sender_id: string | null
  readonly receiver_id: string | null
  readonly content: string
  readonly team_id?: string | null
  readonly seq?: number | null
  readonly to_role?: string | null
  readonly reply_to?: string | null
  readonly created_at?: string | null
  readonly delivered_at?: string | null
  readonly read_at?: string | null
  readonly disposition?: string | null
  readonly [key: string]: unknown
}

export interface SendMessageInput {
  readonly senderId: string
  readonly receiverId: string | null
  readonly content: string
  readonly clientMessageId?: string
}

export interface SendTeamMessageInput {
  readonly senderId: string
  readonly content: string
  readonly toAgentId?: string | null
  readonly toRole?: string | null
}

export interface MetaResolveResult {
  readonly resolved: boolean
  readonly reason?: string
  readonly projectId?: string
  readonly status?: string
  readonly waking?: boolean
  readonly brokerUrl?: string
  readonly boundPort?: number
}

export interface BrokerClient {
  readonly baseUrl: string
  publicHealth(): Promise<PublicHealth>
  authedHealth(): Promise<AuthedHealth>
  listSessions(opts?: { readonly includeArchived?: boolean }): Promise<ReadonlyArray<RawSession>>
  listTeams(): Promise<ReadonlyArray<RawTeam>>
  recentMessages(opts?: {
    readonly limit?: number
    readonly since?: string
  }): Promise<ReadonlyArray<RawMessage>>
  registerSession(input: {
    readonly id: string
    readonly purpose: string
    readonly workingDir?: string
  }): Promise<RawSession>
  sendMessage(input: SendMessageInput): Promise<RawMessage>
  sendTeamMessage(teamId: string, input: SendTeamMessageInput): Promise<RawMessage>
  /** Global broker only: which child owns `path`? Wakes an idle child as a side effect. */
  resolve(path: string): Promise<MetaResolveResult>
  shutdown(): Promise<void>
}

/**
 * Generous on purpose. The dashboard samples every broker in parallel, so wall
 * time is bounded by the slowest broker, not the sum — and on a loaded machine
 * (test runs, builds) a 4s deadline fired on healthy brokers and painted them
 * "unreachable" for one poll. Slow is not gone.
 */
const DEFAULT_TIMEOUT_MS = 10_000

export function createBrokerClient(opts: BrokerClientOptions): BrokerClient {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')
  const token = opts.token?.trim() || null
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchImpl = opts.fetchImpl ?? fetch

  async function request<T>(
    path: string,
    init: { readonly method?: string; readonly body?: unknown; readonly monitoring?: boolean } = {},
  ): Promise<T> {
    const url = `${baseUrl}${path}`
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (token) headers['Authorization'] = `Bearer ${token}`
    if (init.monitoring) headers[META_PROBE_HEADER] = '1'
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetchImpl(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    if (!res.ok) throw new BrokerHttpError(res.status, text, url)
    if (text.trim() === '') return undefined as T
    return JSON.parse(text) as T
  }

  return {
    baseUrl,
    publicHealth: () => request<PublicHealth>('/health', { monitoring: true }),
    authedHealth: () => request<AuthedHealth>('/api/health', { monitoring: true }),
    async listSessions(o) {
      const qs = o?.includeArchived ? '?include_archived=true' : ''
      const body = await request<{ sessions?: RawSession[] }>(`/api/list_sessions${qs}`, {
        monitoring: true,
      })
      return body?.sessions ?? []
    },
    async listTeams() {
      const body = await request<{ teams?: RawTeam[] }>('/api/teams', { monitoring: true })
      return body?.teams ?? []
    },
    async recentMessages(o) {
      const params = new URLSearchParams()
      params.set('limit', String(o?.limit ?? 100))
      params.set('since', o?.since ?? 'all')
      const body = await request<{ messages?: RawMessage[] }>(
        `/api/orchestrator/recent-messages?${params.toString()}`,
        { monitoring: true },
      )
      return body?.messages ?? []
    },
    registerSession(input) {
      return request<RawSession>('/api/register', {
        method: 'POST',
        body: {
          id: input.id,
          purpose: input.purpose,
          ...(input.workingDir ? { working_dir: input.workingDir } : {}),
        },
      })
    },
    sendMessage(input) {
      return request<RawMessage>('/api/messages', {
        method: 'POST',
        body: {
          sender_id: input.senderId,
          receiver_id: input.receiverId,
          content: input.content,
          ...(input.clientMessageId ? { client_message_id: input.clientMessageId } : {}),
        },
      })
    },
    sendTeamMessage(teamId, input) {
      return request<RawMessage>(`/api/teams/${encodeURIComponent(teamId)}/messages`, {
        method: 'POST',
        body: {
          sender_id: input.senderId,
          content: input.content,
          to_agent_id: input.toAgentId ?? null,
          to_role: input.toRole ?? null,
        },
      })
    },
    resolve(path) {
      return request<MetaResolveResult>(`/api/meta/resolve?path=${encodeURIComponent(path)}`, {
        monitoring: true,
      })
    },
    async shutdown() {
      await request<unknown>('/api/shutdown', { method: 'POST', body: {} })
    },
  }
}
