import { isIPv4, isIPv6 } from 'node:net'
import type { Request, Response, NextFunction } from 'express'

/**
 * Browser-origin guard: keeps web pages the operator did not start from
 * reaching the broker through the operator's own browser.
 *
 * Binding to loopback keeps other machines out, but a browser on this machine
 * is a local client like any other: a page from any site can `fetch()`
 * `http://127.0.0.1:<port>`. The only things that stop it reading the answer or
 * sending JSON are the browser's same-origin rules, and the previous middleware
 * waived those for everyone with `Access-Control-Allow-Origin: *`. With no
 * `BROKER_TOKEN` (the zero-config default) that left every route, `/mcp` and
 * `/api/spawn` included, callable from any open tab.
 *
 * Two checks, both independent of the bearer token:
 *
 *  1. Host allowlist (DNS rebinding). On a loopback bind the `Host` header
 *     must name loopback. A page that re-points its own hostname at 127.0.0.1
 *     becomes same-origin with the broker as far as the browser is concerned,
 *     so `Origin` cannot catch it; the `Host` it sends still carries the
 *     attacker's name. Skipped on a non-loopback `BROKER_BIND`, where clients
 *     legitimately use the machine's LAN name. That bind is therefore still
 *     open to a rebound page reading data unless `BROKER_TOKEN` is set, and
 *     startup warns about exactly that combination.
 *
 *  2. Origin check. A request that carries `Origin` is answered only when the
 *     origin is loopback (the dashboards, on any port) or listed in
 *     `BROKER_ALLOWED_ORIGINS`, and the CORS grant echoes that one origin. A
 *     dashboard opened by LAN name is a non-loopback origin and must be
 *     listed. A
 *     request with no `Origin` but `Sec-Fetch-Site: cross-site` (a no-cors
 *     GET, an `<img>`, a link on another site) is refused as well.
 *
 * Clients that are not browsers (the Copilot extension, the Claude hook
 * script, the CLI, the supervisor, curl) send neither header and are
 * unaffected.
 */

const LOOPBACK_NAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/

const ALLOW_METHODS = 'GET, POST, PATCH, DELETE, OPTIONS'
const DEFAULT_ALLOW_HEADERS = 'Content-Type, mcp-session-id, Accept, Authorization'

export interface OriginGuardOptions {
  /** Interface the broker listens on (`BROKER_BIND`). Unset means loopback. */
  readonly bind?: string
  /**
   * Extra `Host` names accepted on a loopback bind, without port: the public
   * name of a reverse proxy placed in front of the broker.
   * Default: `BROKER_ALLOWED_HOSTS` (comma-separated).
   */
  readonly allowedHosts?: readonly string[]
  /**
   * Extra browser origins accepted, exact match on `scheme://host[:port]`.
   * Default: `BROKER_ALLOWED_ORIGINS` (comma-separated).
   */
  readonly allowedOrigins?: readonly string[]
  /** `Access-Control-Allow-Headers` value sent to an accepted origin. */
  readonly allowHeaders?: string
}

/** Split a comma-separated env value into trimmed, non-empty entries. */
export function parseListEnv(value: string | undefined): string[] {
  if (value === undefined) return []
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

function isLoopbackName(name: string): boolean {
  return LOOPBACK_NAMES.has(name) || LOOPBACK_V4.test(name)
}

/**
 * Does this bind address listen on loopback only? Accepts every spelling Node
 * will bind (`localhost.`, `0:0:0:0:0:0:0:1`, `::ffff:127.0.0.1`), so an
 * unusual spelling of loopback cannot switch the Host allowlist off.
 */
export function isLoopbackBind(bind: string | undefined): boolean {
  let addr = (bind ?? '127.0.0.1').trim().toLowerCase()
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1)
  if (addr.endsWith('.')) addr = addr.slice(0, -1)
  if (addr === 'localhost') return true
  if (isIPv4(addr)) return addr.startsWith('127.')
  if (!isIPv6(addr)) return false
  // Let the URL parser canonicalize: `::1`, or an IPv4-mapped 127.0.0.0/8.
  let canonical: string
  try {
    canonical = new URL(`http://[${addr}]`).hostname
  } catch {
    return false
  }
  return canonical === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(canonical)
}

/**
 * Canonical form of each configured origin. Entries that are not a web origin
 * are dropped: `null` in particular would admit every sandboxed iframe.
 */
function normalizeOrigins(entries: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const entry of entries) {
    try {
      const url = new URL(entry)
      if (url.protocol === 'http:' || url.protocol === 'https:') out.add(url.origin)
    } catch {
      // not a URL: ignore the entry
    }
  }
  return out
}

/** Hostname part of a `Host` header: lower-cased, port and trailing dot removed. */
function hostnameOf(hostHeader: string): string {
  const host = hostHeader.trim().toLowerCase()
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? host : host.slice(0, end + 1)
  }
  const colon = host.lastIndexOf(':')
  const name = colon === -1 ? host : host.slice(0, colon)
  return name.endsWith('.') ? name.slice(0, -1) : name
}

function isLoopbackOrigin(origin: string): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  // An Origin is scheme://host[:port] and nothing else. Anything that does
  // not round-trip is not a value a browser sent for a loopback page.
  if (url.origin !== origin) return false
  return isLoopbackName(url.hostname.toLowerCase())
}

export function createOriginGuard(
  options?: OriginGuardOptions,
): (req: Request, res: Response, next: NextFunction) => void {
  const enforceHost = isLoopbackBind(options?.bind)
  const allowedHosts = new Set(
    (options?.allowedHosts ?? parseListEnv(process.env['BROKER_ALLOWED_HOSTS'])).map((host) =>
      hostnameOf(host),
    ),
  )
  const allowedOrigins = normalizeOrigins(
    options?.allowedOrigins ?? parseListEnv(process.env['BROKER_ALLOWED_ORIGINS']),
  )
  const allowHeaders = options?.allowHeaders ?? DEFAULT_ALLOW_HEADERS

  return (req: Request, res: Response, next: NextFunction): void => {
    // The answer depends on Origin whether or not one was sent.
    res.setHeader('Vary', 'Origin')

    const hostHeader = req.headers.host
    if (enforceHost && typeof hostHeader === 'string' && hostHeader !== '') {
      const name = hostnameOf(hostHeader)
      if (!isLoopbackName(name) && !allowedHosts.has(name)) {
        res.status(403).json({
          error: 'host_not_allowed',
          message:
            'This broker listens on loopback and answers only to a loopback Host. ' +
            'Add the name to BROKER_ALLOWED_HOSTS if a proxy fronts it.',
        })
        return
      }
    }

    const origin = req.headers.origin
    if (typeof origin === 'string') {
      if (!isLoopbackOrigin(origin) && !allowedOrigins.has(origin)) {
        res.status(403).json({
          error: 'origin_not_allowed',
          message:
            'Cross-origin request refused. Add the origin to BROKER_ALLOWED_ORIGINS ' +
            'if this page should reach the broker.',
        })
        return
      }
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Methods', ALLOW_METHODS)
      res.setHeader('Access-Control-Allow-Headers', allowHeaders)
    } else if (req.headers['sec-fetch-site'] === 'cross-site') {
      res.status(403).json({
        error: 'origin_not_allowed',
        message: 'Cross-site request refused.',
      })
      return
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end()
      return
    }
    next()
  }
}
