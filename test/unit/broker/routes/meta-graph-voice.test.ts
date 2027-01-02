import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import express from 'express'
import Database from 'better-sqlite3'

import { openDatabase, closeDatabase } from '../../../../src/broker/storage/db.js'
import { registerMetaGraphRoutes } from '../../../../src/broker/routes/meta-graph-routes.js'
import { applyMetaSchema, registerProject } from '../../../../src/meta-broker/registry.js'
import { writeVoiceConfig } from '../../../../src/voice/voice-config.js'
import type { AskVoiceContext } from '../../../../src/voice/ask-voice.js'

function request(
  server: Server,
  path: string,
): Promise<{ status: number; body: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: 'localhost',
        port: (server.address() as { port: number }).port,
        path,
        method: 'GET',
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
    req.end()
  })
}

describe('ask voice seam (issue #185): the brain answers in its own words', () => {
  let db: ReturnType<typeof openDatabase>
  let server: Server
  let tempDir: string
  let voiceCalls: AskVoiceContext[]

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'scns-ask-voice-route-'))
    db = openDatabase(':memory:')
    voiceCalls = []

    const metaDbPath = join(tempDir, 'meta-broker.db')
    const meta = new Database(metaDbPath)
    applyMetaSchema(meta)
    registerProject(meta, { projectId: 'atlas', projectRoot: join(tempDir, 'atlas') })
    meta.close()

    const app = express()
    registerMetaGraphRoutes(app, {
      metaRegistryDbPath: metaDbPath,
      enabled: () => true,
      brokerDb: db,
      vaultDbPath: join(tempDir, 'no-such-vault.db'),
      getMemorySearch: () => ({
        search: async () => ({
          results: [
            { chunkId: 1, filePath: 'daily/a.md', content: 'we discussed brain isolation' },
          ],
        }),
      }),
      readPersonaFn: () => 'I am becoming steadier.',
      synthesizeVoiceFn: async (context, config) => {
        voiceCalls.push(context)
        if (config.backend === 'off') return null
        return {
          text: 'A disposition is accumulating.',
          backend: 'claude',
          model: 'claude-haiku-4-5',
        }
      },
    })
    server = createServer(app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    closeDatabase(db)
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('voice OFF (default): the response carries voice null and nothing else changes', async () => {
    const res = await request(server, '/api/meta/graph/ask?q=brain%20isolation%20discussion')
    expect(res.status).toBe(200)
    expect(res.body.voice).toBeNull()
    expect(res.body.global.hits).toHaveLength(1)
  })

  it('voice ON: the synthesized answer rides the response with attribution', async () => {
    writeVoiceConfig(db, { backend: 'claude', askModel: '', reflectionModel: '' })
    const res = await request(server, '/api/meta/graph/ask?q=brain%20isolation%20discussion')
    expect(res.status).toBe(200)
    expect(res.body.voice).toEqual({
      text: 'A disposition is accumulating.',
      backend: 'claude',
      model: 'claude-haiku-4-5',
    })
    // The voice saw the CLEANED merge: question + global hits + state shape.
    const ctx = voiceCalls.at(-1)!
    expect(ctx.question).toBe('brain isolation discussion')
    expect(ctx.globalHits).toHaveLength(1)
    expect(ctx.globalHits[0]!.snippet).toContain('brain isolation')
    // The persona written by past reflections rides into the voice context.
    expect(ctx.persona).toBe('I am becoming steadier.')
  })

  it('a voice failure degrades to a voiceless answer, never an error', async () => {
    writeVoiceConfig(db, { backend: 'claude', askModel: '', reflectionModel: '' })
    const app = express()
    registerMetaGraphRoutes(app, {
      metaRegistryDbPath: join(tempDir, 'meta-broker.db'),
      enabled: () => true,
      brokerDb: db,
      vaultDbPath: join(tempDir, 'no-such-vault.db'),
      synthesizeVoiceFn: async () => {
        throw new Error('backend exploded')
      },
    })
    const failServer = createServer(app)
    await new Promise<void>((resolve) => failServer.listen(0, resolve))
    try {
      const res = await request(failServer, '/api/meta/graph/ask?q=anything')
      expect(res.status).toBe(200)
      expect(res.body.voice).toBeNull()
    } finally {
      await new Promise<void>((resolve) => failServer.close(() => resolve()))
    }
  })
})
