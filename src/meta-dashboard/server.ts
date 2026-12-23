/**
 * Meta-dashboard — loopback HTTP server.
 *
 * Serves the dashboard UI (three static files) and a small JSON API over it,
 * and pushes fresh snapshots to open pages over Server-Sent Events. The same
 * server is what the browser tab and the Copilot app canvas both render — the
 * canvas extension merely starts (or finds) one and returns its URL.
 *
 * Security posture, deliberately the same as the Copilot app's first-party
 * loopback canvases:
 *   - binds loopback only; a non-loopback host must be asked for explicitly;
 *   - every response carries a strict CSP (`script-src 'self'`, no inline
 *     script) — the UI is three files, not a template with `<script>` tags;
 *   - requests whose `Host` is not this server's own are refused, so a page
 *     on another local port cannot address this one by DNS-rebinding tricks;
 *   - state-changing POSTs must be JSON, same-origin (`Origin` /
 *     `Sec-Fetch-Site` when a browser sends them), and bounded in size.
 *
 * The broker token never reaches the browser. The server holds it and makes
 * every broker call itself.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isProcessAlive } from '../broker/services/broker-pidfile.js'
import { logger } from '../shared/logger.js'
import { createActivityLog, type ActivityLog } from './activity.js'
import {
  GLOBAL_BROKER_ID,
  buildMessages,
  collectOverview,
  type CollectorOptions,
} from './aggregator.js'
import { createBrokerClient, BrokerHttpError, type BrokerClient } from './broker-client.js'
import { sendOperatorMessage } from './operator.js'
import {
  registerProjectAction,
  resetProjectAction,
  stopProjectAction,
  unregisterProjectAction,
  wakeProject,
  type ActionResult,
  type RegistryActionDeps,
} from './registry-actions.js'
import type { BrokerNode, MetaOverview } from './types.js'

export const META_DASHBOARD_VERSION = '0.1.0'
export const DEFAULT_META_DASHBOARD_PORT = 3460
export const DEFAULT_POLL_MS = 5_000

const MAX_BODY_BYTES = 64 * 1024
const SSE_HEARTBEAT_MS = 15_000
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const log = logger.child({ module: 'meta-dashboard' })

export interface MetaDashboardServerOptions {
  /** Bind address. Default `127.0.0.1` — never widen without a reason. */
  readonly host?: string
  /** `0` asks the OS for a free port (the canvas extension does this). */
  readonly port?: number
  readonly metaDbPath: string
  readonly scnsHome: string
  readonly globalBrokerUrl: string
  readonly token: string | null
  readonly pollMs?: number
  readonly messageLimit?: number
  readonly messageSince?: string
  /** Per-project child DB directory for parked-child disk sampling (#158). */
  readonly projectsDir?: string
  /** Directory holding `index.html`, `app.js`, `app.css`. Default: `./ui` beside this module. */
  readonly uiDir?: string
  /** When set, `{ url, port, pid, startedAt }` is written here on listen and removed on close. */
  readonly announcePath?: string | null
  /**
   * Exit when this pid is gone. The canvas extension spawns the server as a
   * child and passes its own pid: an extension the CLI SIGKILLs cannot clean up
   * after itself, and on Windows a child outlives its parent by default, so
   * the server watches for its parent instead of trusting it to say goodbye.
   */
  readonly exitWhenPidGone?: number | null
  /** Seams for tests. */
  readonly collector?: (opts: CollectorOptions) => Promise<MetaOverview>
  readonly actionDeps?: Partial<RegistryActionDeps>
  readonly clientFactory?: (baseUrl: string) => BrokerClient
  readonly fetchImpl?: typeof fetch
  readonly isProcessAlive?: (pid: number) => boolean
  readonly readRegistry?: CollectorOptions['readRegistry']
  readonly now?: () => number
}

export interface MetaDashboardServer {
  readonly url: string
  readonly port: number
  readonly host: string
  snapshot(opts?: { readonly fresh?: boolean }): Promise<MetaOverview>
  readonly activity: ActivityLog
  close(): Promise<void>
}

interface JsonResponse {
  readonly status: number
  readonly body: unknown
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string = 'error',
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

function defaultUiDir(): string {
  return fileURLToPath(new URL('./ui/', import.meta.url))
}

function actionStatus(result: ActionResult): number {
  if (result.ok) return 200
  switch (result.code) {
    case 'not-found':
      return 404
    case 'invalid-state':
      return 409
    case 'invalid-input':
      return 400
    case 'no-registry':
      return 503
    default:
      return 500
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = String(req.headers['content-type'] ?? '')
  if (!type.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json', 'unsupported-media-type')
  }
  const declared = Number(req.headers['content-length'] ?? '0')
  if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) {
    throw new HttpError(413, `body exceeds ${MAX_BODY_BYTES} bytes`, 'payload-too-large')
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    bytes += buf.length
    if (bytes > MAX_BODY_BYTES) {
      throw new HttpError(413, `body exceeds ${MAX_BODY_BYTES} bytes`, 'payload-too-large')
    }
    chunks.push(buf)
  }
  if (bytes === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'body is not valid JSON', 'invalid-json')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'body must be a JSON object', 'invalid-json')
  }
  return parsed as Record<string, unknown>
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

export async function startMetaDashboardServer(
  opts: MetaDashboardServerOptions,
): Promise<MetaDashboardServer> {
  const host = opts.host ?? '127.0.0.1'
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const now = opts.now ?? Date.now
  const uiDir = opts.uiDir ?? defaultUiDir()
  const collector = opts.collector ?? collectOverview
  const activity = createActivityLog({ now })

  const assets = new Map<string, { readonly body: Buffer; readonly type: string }>()
  const loadAsset = (file: string, type: string): void => {
    assets.set(`/${file}`, { body: readFileSync(join(uiDir, file)), type })
  }
  loadAsset('index.html', 'text/html; charset=utf-8')
  loadAsset('app.js', 'text/javascript; charset=utf-8')
  loadAsset('app.css', 'text/css; charset=utf-8')

  const collectorOpts = (): CollectorOptions => ({
    metaDbPath: opts.metaDbPath,
    scnsHome: opts.scnsHome,
    globalBrokerUrl: opts.globalBrokerUrl,
    token: opts.token,
    messageLimit: opts.messageLimit,
    messageSince: opts.messageSince,
    now,
    previous: last,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.isProcessAlive ? { isProcessAlive: opts.isProcessAlive } : {}),
    ...(opts.readRegistry ? { readRegistry: opts.readRegistry } : {}),
    ...(opts.projectsDir ? { projectsDir: opts.projectsDir } : {}),
  })
  const actionDeps: RegistryActionDeps = { metaDbPath: opts.metaDbPath, ...opts.actionDeps }
  const clientFor =
    opts.clientFactory ??
    ((baseUrl: string): BrokerClient =>
      createBrokerClient({
        baseUrl,
        token: opts.token,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      }))

  // ── Snapshot cache + SSE fan-out ─────────────────────────────────────────
  let last: MetaOverview | null = null
  let lastAt = 0
  let inflight: Promise<MetaOverview> | null = null
  const sseClients = new Set<ServerResponse>()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null

  const sseSend = (res: ServerResponse, event: string, data: unknown): void => {
    if (res.writableEnded) return
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch {
      /* closed between check and write */
    }
  }

  const broadcast = (snapshot: MetaOverview, fresh: ReadonlyArray<unknown>): void => {
    for (const res of sseClients) {
      sseSend(res, 'overview', snapshot)
      if (fresh.length > 0) sseSend(res, 'activity', fresh)
    }
  }

  const collect = (): Promise<MetaOverview> => {
    if (inflight) return inflight
    inflight = collector(collectorOpts())
      .then((snapshot) => {
        last = snapshot
        lastAt = now()
        const fresh = activity.observe(snapshot)
        broadcast(snapshot, fresh)
        return snapshot
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  const snapshot = async (o: { readonly fresh?: boolean } = {}): Promise<MetaOverview> => {
    if (!o.fresh && last && now() - lastAt < pollMs) return last
    return collect()
  }

  const ensurePolling = (): void => {
    if (pollTimer || sseClients.size === 0) return
    pollTimer = setInterval(() => {
      collect().catch((err) => log.warn({ err }, 'meta-dashboard: poll failed'))
    }, pollMs)
    heartbeatTimer = setInterval(() => {
      for (const res of sseClients) {
        if (!res.writableEnded) {
          try {
            res.write(':heartbeat\n\n')
          } catch {
            /* ignore */
          }
        }
      }
    }, SSE_HEARTBEAT_MS)
  }
  const maybeStopPolling = (): void => {
    if (sseClients.size > 0) return
    if (pollTimer) clearInterval(pollTimer)
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    pollTimer = null
    heartbeatTimer = null
  }

  const brokerById = async (id: string): Promise<BrokerNode> => {
    const snap = await snapshot()
    if (id === GLOBAL_BROKER_ID) return snap.global
    const child = snap.children.find((c) => c.id === id)
    if (!child) throw new HttpError(404, `unknown broker '${id}'`, 'not-found')
    return child
  }

  const recordAction = (brokerId: string | null, text: string, ok: boolean): void => {
    activity.record({
      kind: 'operator-action',
      brokerId,
      sessionId: null,
      severity: ok ? 'good' : 'serious',
      text,
    })
  }

  // ── Routing ──────────────────────────────────────────────────────────────
  let origin = ''
  let allowedHosts = new Set<string>()

  const sameOrigin = (req: IncomingMessage): void => {
    const reqOrigin = req.headers.origin
    if (typeof reqOrigin === 'string' && reqOrigin !== origin) {
      throw new HttpError(403, 'cross-origin request refused', 'forbidden')
    }
    const site = req.headers['sec-fetch-site']
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
      throw new HttpError(403, 'cross-site request refused', 'forbidden')
    }
  }

  async function handleApi(req: IncomingMessage, url: URL, method: string): Promise<JsonResponse> {
    const path = url.pathname
    const parts = path.split('/').filter(Boolean) // ['api', ...]

    if (method === 'GET' && path === '/api/ping') {
      return {
        status: 200,
        body: {
          ok: true,
          name: 'scns-meta-dashboard',
          version: META_DASHBOARD_VERSION,
          pid: process.pid,
          sseClients: sseClients.size,
          url: origin,
          globalBrokerUrl: opts.globalBrokerUrl,
          metaDbPath: opts.metaDbPath,
        },
      }
    }
    if (method === 'GET' && path === '/api/overview') {
      return { status: 200, body: await snapshot({ fresh: url.searchParams.get('fresh') === '1' }) }
    }
    if (method === 'GET' && path === '/api/activity') {
      const limit = Math.min(500, Math.max(1, num(url.searchParams.get('limit')) ?? 100))
      return { status: 200, body: { entries: activity.list(limit) } }
    }
    if (method === 'POST' && path === '/api/refresh') {
      sameOrigin(req)
      return { status: 200, body: await collect() }
    }
    if (method === 'POST' && path === '/api/projects') {
      sameOrigin(req)
      const body = await readJsonBody(req)
      const result = await registerProjectAction(actionDeps, {
        path: str(body['path']) ?? '',
        port: num(body['port']),
        autonomyLevel: num(body['autonomyLevel']),
      })
      recordAction(result.project?.projectId ?? null, result.detail, result.ok)
      if (result.ok) collect().catch(() => undefined)
      return { status: actionStatus(result), body: result }
    }

    // /api/brokers/:id/...
    if (parts[0] === 'api' && parts[1] === 'brokers' && parts[2]) {
      const brokerId = decodeURIComponent(parts[2])
      const verb = parts[3] ?? ''

      if (method === 'GET' && verb === 'messages') {
        const broker = await brokerById(brokerId)
        if (!broker.url) {
          throw new HttpError(409, `broker '${brokerId}' has no live port`, 'invalid-state')
        }
        const limit = Math.min(500, Math.max(1, num(url.searchParams.get('limit')) ?? 200))
        const since = str(url.searchParams.get('since')) ?? 'all'
        const rows = await clientFor(broker.url).recentMessages({ limit, since })
        return { status: 200, body: { messages: buildMessages(brokerId, rows, now()) } }
      }

      if (method !== 'POST') throw new HttpError(405, 'method not allowed', 'method-not-allowed')
      sameOrigin(req)

      if (verb === 'messages') {
        const body = await readJsonBody(req)
        const content = str(body['content'])
        if (!content) throw new HttpError(400, 'content is required', 'invalid-input')
        const broker = await brokerById(brokerId)
        if (!broker.url) {
          throw new HttpError(409, `broker '${brokerId}' is not running`, 'invalid-state')
        }
        const receiverId = str(body['receiverId'])
        const teamId = str(body['teamId'])
        const sent = await sendOperatorMessage(clientFor(broker.url), {
          receiverId,
          teamId,
          content,
          ...(broker.projectRoot ? { workingDir: broker.projectRoot } : {}),
        })
        const to = receiverId ?? (teamId ? `team ${teamId}` : 'everyone')
        recordAction(
          brokerId,
          `operator → ${to} on ${broker.label}: ${content.slice(0, 120)}`,
          true,
        )
        collect().catch(() => undefined)
        return { status: 201, body: { ok: true, message: sent.message, senderId: sent.senderId } }
      }

      if (brokerId === GLOBAL_BROKER_ID) {
        throw new HttpError(409, 'the global broker is not a registry project', 'invalid-state')
      }
      let result: ActionResult
      switch (verb) {
        case 'wake':
          result = wakeProject(actionDeps, brokerId)
          break
        case 'reset':
          result = resetProjectAction(actionDeps, brokerId)
          break
        case 'stop':
          result = stopProjectAction(actionDeps, brokerId)
          break
        case 'remove':
          result = unregisterProjectAction(actionDeps, brokerId)
          break
        default:
          throw new HttpError(404, `unknown action '${verb}'`, 'not-found')
      }
      recordAction(brokerId, result.detail, result.ok)
      if (result.ok) collect().catch(() => undefined)
      return { status: actionStatus(result), body: result }
    }

    throw new HttpError(404, `no route for ${method} ${path}`, 'not-found')
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', CSP)

    const method = req.method ?? 'GET'
    const hostHeader = String(req.headers.host ?? '')
    if (!allowedHosts.has(hostHeader.toLowerCase())) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Dashboard is unavailable on this host')
      return
    }
    const url = new URL(req.url ?? '/', origin)

    try {
      if (method === 'GET' && url.pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          Connection: 'keep-alive',
        })
        res.write('retry: 3000\n\n')
        sseClients.add(res)
        ensurePolling()
        req.on('close', () => {
          sseClients.delete(res)
          maybeStopPolling()
        })
        try {
          const snap = await snapshot()
          sseSend(res, 'overview', snap)
          sseSend(res, 'activity', activity.list(100).slice().reverse())
        } catch (err) {
          sseSend(res, 'error', { message: err instanceof Error ? err.message : String(err) })
        }
        return
      }

      if (url.pathname.startsWith('/api/')) {
        const out = await handleApi(req, url, method)
        res.writeHead(out.status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(out.body))
        return
      }

      if (method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(405, 'method not allowed', 'method-not-allowed')
      }
      const assetPath = url.pathname === '/' ? '/index.html' : url.pathname
      const asset = assets.get(assetPath)
      if (!asset) throw new HttpError(404, 'not found', 'not-found')
      res.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': asset.body.length })
      res.end(method === 'HEAD' ? undefined : asset.body)
    } catch (err) {
      if (res.headersSent) {
        res.end()
        return
      }
      const status =
        err instanceof HttpError ? err.status : err instanceof BrokerHttpError ? 502 : 500
      const code = err instanceof HttpError ? err.code : 'error'
      const message = err instanceof Error ? err.message : String(err)
      if (status >= 500) log.warn({ err, path: url.pathname }, 'meta-dashboard: request failed')
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: message, code }))
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? DEFAULT_META_DASHBOARD_PORT, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  const port = address.port
  const hostForUrl = host.includes(':') ? `[${host}]` : host
  origin = `http://${hostForUrl}:${port}`
  allowedHosts = new Set(
    [`${hostForUrl}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].map((h) =>
      h.toLowerCase(),
    ),
  )

  if (opts.announcePath) {
    try {
      mkdirSync(dirname(opts.announcePath), { recursive: true })
      writeFileSync(
        opts.announcePath,
        JSON.stringify({ url: origin, port, pid: process.pid, startedAt: now() }),
      )
    } catch (err) {
      log.warn({ err, path: opts.announcePath }, 'meta-dashboard: could not write announce file')
    }
  }
  log.info({ url: origin, metaDbPath: opts.metaDbPath }, 'meta-dashboard: listening')

  let parentWatch: ReturnType<typeof setInterval> | null = null
  const alive = opts.isProcessAlive ?? isProcessAlive
  if (opts.exitWhenPidGone) {
    const parentPid = opts.exitWhenPidGone
    parentWatch = setInterval(() => {
      if (alive(parentPid)) return
      log.info({ parentPid }, 'meta-dashboard: parent process gone — exiting')
      void close().finally(() => process.exit(0))
    }, 5_000)
    parentWatch.unref()
  }

  async function close(): Promise<void> {
    if (parentWatch) clearInterval(parentWatch)
    parentWatch = null
    if (pollTimer) clearInterval(pollTimer)
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    pollTimer = null
    heartbeatTimer = null
    for (const res of sseClients) {
      try {
        res.end()
      } catch {
        /* ignore */
      }
    }
    sseClients.clear()
    if (opts.announcePath) {
      try {
        rmSync(opts.announcePath, { force: true })
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  return {
    url: origin,
    port,
    host,
    snapshot,
    activity,
    close,
  }
}
