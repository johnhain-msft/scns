import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import express from 'express'

import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { registerVoiceRoutes } from '../../../../src/broker/routes/voice-routes.js'
import { readVoiceConfig } from '../../../../src/voice/voice-config.js'

function request(
  server: Server,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<{ status: number; body: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = httpRequest(
      {
        hostname: 'localhost',
        port: (server.address() as { port: number }).port,
        path,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let responseBody = ''
        res.on('data', (chunk: Buffer) => {
          responseBody += chunk.toString()
        })
        res.on('end', () => {
          resolve({ status: res.statusCode!, body: JSON.parse(responseBody) })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

describe('voice config routes (GET/PATCH /api/voice/config)', () => {
  let db: ReturnType<typeof openDatabase>
  let server: Server

  beforeEach(async () => {
    db = openDatabase(':memory:')
    const app = express()
    app.use(express.json())
    registerVoiceRoutes(app, {
      brokerDb: db,
      probeBinary: (bin) => bin === 'claude', // claude installed, copilot not
    })
    server = createServer(app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
  })

  it('GET returns the default OFF config plus real backend availability', async () => {
    const res = await request(server, '/api/voice/config')
    expect(res.status).toBe(200)
    expect(res.body.config).toEqual({ backend: 'off', askModel: '', reflectionModel: '' })
    expect(res.body.available).toEqual({ claude: true, copilot: false })
    expect(res.body.defaults.claude.askModel).toBe('claude-haiku-4-5')
  })

  it('PATCH stores a valid config and GET returns it', async () => {
    const cfg = { backend: 'claude', askModel: '', reflectionModel: 'claude-sonnet-5' }
    const put = await request(server, '/api/voice/config', 'PATCH', cfg)
    expect(put.status).toBe(200)
    expect(put.body.stored).toBe(true)
    expect(readVoiceConfig(db)).toEqual(cfg)
    const get = await request(server, '/api/voice/config')
    expect(get.body.config).toEqual(cfg)
  })

  it('PATCH rejects an invalid backend without storing', async () => {
    const res = await request(server, '/api/voice/config', 'PATCH', {
      backend: 'gpt',
      askModel: '',
      reflectionModel: '',
    })
    expect(res.status).toBe(400)
    expect(readVoiceConfig(db).backend).toBe('off')
  })
})
