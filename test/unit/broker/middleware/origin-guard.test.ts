import { describe, it, expect, vi, afterEach } from 'vitest'
import type { Request, Response, NextFunction } from 'express'
import {
  createOriginGuard,
  isLoopbackBind,
  parseListEnv,
  type OriginGuardOptions,
} from '../../../../src/broker/middleware/origin-guard.js'

interface Outcome {
  readonly passed: boolean
  readonly status: number | null
  readonly body: unknown
  readonly headers: Record<string, string>
}

function run(
  headers: Record<string, string>,
  options?: OriginGuardOptions,
  method = 'GET',
): Outcome {
  const sent: Record<string, string> = {}
  let status: number | null = null
  let body: unknown = undefined
  const req = { method, path: '/api/sessions', headers } as unknown as Request
  const res = {
    setHeader: vi.fn((name: string, value: string) => {
      sent[name.toLowerCase()] = value
    }),
    status: vi.fn(function (this: Response, code: number) {
      status = code
      return this
    }),
    json: vi.fn(function (this: Response, payload: unknown) {
      body = payload
      return this
    }),
    end: vi.fn(),
  } as unknown as Response
  const next = vi.fn() as NextFunction
  createOriginGuard(options)(req, res, next)
  return {
    passed: (next as unknown as ReturnType<typeof vi.fn>).mock.calls.length === 1,
    status,
    body,
    headers: sent,
  }
}

const LOCAL = { host: 'localhost:3456' }

describe('createOriginGuard — requests without an Origin (CLI, hooks, extension)', () => {
  it('passes a plain local request and sets no CORS headers', () => {
    const out = run({ ...LOCAL })
    expect(out.passed).toBe(true)
    expect(out.status).toBeNull()
    expect(out.headers['access-control-allow-origin']).toBeUndefined()
    expect(out.headers['vary']).toBe('Origin')
  })

  it('passes a request that carries no Host at all', () => {
    expect(run({}).passed).toBe(true)
  })

  it('answers a bare OPTIONS with 204', () => {
    const out = run({ ...LOCAL }, undefined, 'OPTIONS')
    expect(out.status).toBe(204)
    expect(out.passed).toBe(false)
  })
})

describe('createOriginGuard — browser origins', () => {
  it.each([
    'https://evil.example',
    'http://evil.example:3456',
    'http://localhost.evil.example',
    'http://127.0.0.1.evil.example:3001',
    'http://evil.example#@localhost',
    'file://',
    'null',
    'chrome-extension://abcdefghijklmnop',
    'not a url',
  ])('refuses a cross-site origin: %s', (origin) => {
    const out = run({ ...LOCAL, origin })
    expect(out.passed).toBe(false)
    expect(out.status).toBe(403)
    expect(out.body).toMatchObject({ error: 'origin_not_allowed' })
    expect(out.headers['access-control-allow-origin']).toBeUndefined()
  })

  it.each([
    'http://localhost:3001',
    'http://127.0.0.1:3460',
    'http://[::1]:3001',
    'http://localhost',
    'https://localhost:8443',
  ])('allows a loopback origin and echoes it: %s', (origin) => {
    const out = run({ ...LOCAL, origin })
    expect(out.passed).toBe(true)
    expect(out.headers['access-control-allow-origin']).toBe(origin)
    expect(out.headers['vary']).toBe('Origin')
  })

  it('never answers with a wildcard', () => {
    const out = run({ ...LOCAL, origin: 'http://localhost:3001' })
    expect(out.headers['access-control-allow-origin']).not.toBe('*')
  })

  it('approves a preflight from a loopback origin with the configured headers', () => {
    const out = run(
      { ...LOCAL, origin: 'http://localhost:3001', 'access-control-request-method': 'POST' },
      { allowHeaders: 'Content-Type, Authorization' },
      'OPTIONS',
    )
    expect(out.status).toBe(204)
    expect(out.headers['access-control-allow-origin']).toBe('http://localhost:3001')
    expect(out.headers['access-control-allow-methods']).toContain('POST')
    expect(out.headers['access-control-allow-headers']).toBe('Content-Type, Authorization')
  })

  it('refuses a preflight from a cross-site origin', () => {
    const out = run(
      { ...LOCAL, origin: 'https://evil.example', 'access-control-request-method': 'POST' },
      undefined,
      'OPTIONS',
    )
    expect(out.status).toBe(403)
    expect(out.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('allows an extra origin only on an exact match', () => {
    const options = { allowedOrigins: ['https://dash.example.ts.net'] }
    expect(run({ ...LOCAL, origin: 'https://dash.example.ts.net' }, options).passed).toBe(true)
    expect(run({ ...LOCAL, origin: 'https://dash.example.ts.net:8443' }, options).passed).toBe(
      false,
    )
    expect(run({ ...LOCAL, origin: 'http://dash.example.ts.net' }, options).passed).toBe(false)
  })

  it('matches a configured origin written with a trailing slash', () => {
    const options = { allowedOrigins: ['https://dash.example.ts.net/'] }
    expect(run({ ...LOCAL, origin: 'https://dash.example.ts.net' }, options).passed).toBe(true)
  })

  it.each(['null', 'file:///tmp/page.html', 'not a url', ''])(
    'ignores a configured entry that is not a web origin: %j',
    (entry) => {
      const options = { allowedOrigins: [entry] }
      expect(run({ ...LOCAL, origin: 'null' }, options).passed).toBe(false)
      expect(run({ ...LOCAL, origin: 'https://evil.example' }, options).passed).toBe(false)
    },
  )

  it('marks a refusal as varying by Origin so a cache cannot replay it', () => {
    expect(run({ ...LOCAL, origin: 'https://evil.example' }).headers['vary']).toBe('Origin')
  })
})

describe('createOriginGuard — Sec-Fetch-Site without an Origin (no-cors GET, <img>, links)', () => {
  it('refuses a cross-site fetch', () => {
    const out = run({ ...LOCAL, 'sec-fetch-site': 'cross-site' })
    expect(out.passed).toBe(false)
    expect(out.status).toBe(403)
    expect(out.body).toMatchObject({ error: 'origin_not_allowed' })
  })

  it.each(['same-origin', 'same-site', 'none'])('passes %s', (site) => {
    expect(run({ ...LOCAL, 'sec-fetch-site': site }).passed).toBe(true)
  })

  it('lets an allowed Origin win over a cross-site marker (127.0.0.1 page, localhost broker)', () => {
    const out = run({ ...LOCAL, origin: 'http://127.0.0.1:3001', 'sec-fetch-site': 'cross-site' })
    expect(out.passed).toBe(true)
  })
})

describe('createOriginGuard — Host allowlist (DNS rebinding)', () => {
  it.each(['localhost:3456', 'LOCALHOST:3456', 'localhost', 'localhost.:3456'])(
    'accepts the local name %s',
    (host) => {
      expect(run({ host }).passed).toBe(true)
    },
  )

  it.each(['127.0.0.1:3456', '127.0.0.1', '127.8.9.10:3501', '[::1]:3456', '[::1]'])(
    'accepts the loopback address %s',
    (host) => {
      expect(run({ host }).passed).toBe(true)
    },
  )

  it.each([
    'evil.example:3456',
    'evil.example',
    'localhost.evil.example:3456',
    '0.0.0.0:3456',
    '192.168.1.20:3456',
    '127.0.0.1.evil.example',
  ])('refuses the foreign Host %s on a loopback bind', (host) => {
    const out = run({ host })
    expect(out.passed).toBe(false)
    expect(out.status).toBe(403)
    expect(out.body).toMatchObject({ error: 'host_not_allowed' })
  })

  it('treats an unset bind as loopback', () => {
    expect(run({ host: 'evil.example:3456' }, {}).passed).toBe(false)
  })

  it.each([
    '127.0.0.1',
    '127.0.0.53',
    'localhost',
    'LOCALHOST.',
    '::1',
    '[::1]',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::FFFF:7F00:1',
  ])('keeps the allowlist on for the loopback bind spelling %s', (bind) => {
    expect(isLoopbackBind(bind)).toBe(true)
    expect(run({ host: 'evil.example:3456' }, { bind }).passed).toBe(false)
  })

  it.each(['0.0.0.0', '::', '192.168.1.20', '10.0.0.5', 'box.lan', '::ffff:10.0.0.5', '1.127.0.0'])(
    'recognizes %s as a non-loopback bind',
    (bind) => {
      expect(isLoopbackBind(bind)).toBe(false)
    },
  )

  it('accepts an extra Host named by the operator (reverse proxy in front of loopback)', () => {
    const options = { allowedHosts: ['Box.Example.ts.net'] }
    expect(run({ host: 'box.example.ts.net' }, options).passed).toBe(true)
    expect(run({ host: 'box.example.ts.net:443' }, options).passed).toBe(true)
    expect(run({ host: 'other.example.ts.net' }, options).passed).toBe(false)
  })

  it('skips the Host allowlist on a deliberate LAN bind but still checks Origin', () => {
    const lan = { bind: '0.0.0.0' }
    expect(run({ host: 'box.lan:3456' }, lan).passed).toBe(true)
    const out = run({ host: 'box.lan:3456', origin: 'https://evil.example' }, lan)
    expect(out.passed).toBe(false)
    expect(out.status).toBe(403)
  })
})

describe('createOriginGuard — allowlists from the environment', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('reads BROKER_ALLOWED_ORIGINS when no option is passed', () => {
    vi.stubEnv('BROKER_ALLOWED_ORIGINS', 'https://dash.example.ts.net, http://box.lan:3001')
    expect(run({ ...LOCAL, origin: 'http://box.lan:3001' }).passed).toBe(true)
    expect(run({ ...LOCAL, origin: 'https://dash.example.ts.net' }).passed).toBe(true)
    expect(run({ ...LOCAL, origin: 'https://evil.example' }).passed).toBe(false)
  })

  it('reads BROKER_ALLOWED_HOSTS when no option is passed', () => {
    vi.stubEnv('BROKER_ALLOWED_HOSTS', 'box.example.ts.net')
    expect(run({ host: 'box.example.ts.net:443' }).passed).toBe(true)
    expect(run({ host: 'evil.example:443' }).passed).toBe(false)
  })

  it('lets an explicit option override the environment', () => {
    vi.stubEnv('BROKER_ALLOWED_ORIGINS', 'http://box.lan:3001')
    expect(run({ ...LOCAL, origin: 'http://box.lan:3001' }, { allowedOrigins: [] }).passed).toBe(
      false,
    )
  })
})

describe('parseListEnv', () => {
  it('splits on commas, trims and drops empties', () => {
    expect(parseListEnv(' https://a.example , ,https://b.example,')).toEqual([
      'https://a.example',
      'https://b.example',
    ])
  })

  it('returns an empty list for unset or blank input', () => {
    expect(parseListEnv(undefined)).toEqual([])
    expect(parseListEnv('   ')).toEqual([])
  })
})
