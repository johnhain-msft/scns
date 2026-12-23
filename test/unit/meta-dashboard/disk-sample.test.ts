/**
 * #158 — sampling a parked child from its database on disk.
 *
 * The child DB here is built by the broker's own `openDatabase` (full schema +
 * migrations), so the sampler is tested against the real tables a child leaves
 * behind, not a hand-rolled imitation. The sampler itself must never run that
 * initialization — the "never writes, never creates" tests pin exactly that.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, closeDatabase } from '../../../src/broker/storage/db.js'
import {
  childDbPath,
  defaultProjectsDir,
  sampleChildFromDisk,
} from '../../../src/meta-dashboard/disk-sample.js'
import { collectOverview } from '../../../src/meta-dashboard/aggregator.js'
import type { ProjectRow } from '../../../src/meta-broker/registry.js'

const PROJECT_ID = 'demo-11111111'

let projectsDir: string
let dbPath: string

beforeAll(() => {
  projectsDir = mkdtempSync(join(tmpdir(), 'scns-disk-sample-'))
  dbPath = childDbPath(projectsDir, PROJECT_ID)
  mkdirSync(join(projectsDir, PROJECT_ID), { recursive: true })

  const db = openDatabase(dbPath)
  db.prepare(
    `INSERT INTO sessions (id, purpose, working_dir, status, project_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('sess-live', 'build the canvas', '/tmp/demo', 'active', PROJECT_ID, '2026-12-01 10:00:00')
  db.prepare(
    `INSERT INTO sessions (id, purpose, status, created_at, archived_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('sess-archived', 'long gone', 'active', '2026-11-01 10:00:00', '2026-11-02 10:00:00')

  db.prepare(`INSERT INTO teams (id, name, status, created_at) VALUES (?, ?, ?, ?)`).run(
    'team-live',
    'alpha',
    'active',
    '2026-12-01 10:00:00',
  )
  db.prepare(
    `INSERT INTO teams (id, name, status, created_at, archived_at) VALUES (?, ?, ?, ?, ?)`,
  ).run('team-archived', 'omega', 'disbanded', '2026-11-01 10:00:00', '2026-11-02 10:00:00')

  const insertMessage = db.prepare(
    `INSERT INTO messages (id, sender_id, receiver_id, content, created_at) VALUES (?, ?, ?, ?, ?)`,
  )
  insertMessage.run('m-ancient', 'sess-live', null, 'oldest', '2026-11-01 10:00:00')
  insertMessage.run('m-middle', 'sess-live', null, 'middle', '2026-12-01 10:00:00')
  // Fresh row: created_at falls back to the column default (now, UTC) so the
  // '1h' window test does not depend on the wall clock at test time.
  db.prepare(`INSERT INTO messages (id, sender_id, receiver_id, content) VALUES (?, ?, ?, ?)`).run(
    'm-fresh',
    'sess-live',
    null,
    'freshest',
  )
  closeDatabase(db)
})

afterAll(() => {
  rmSync(projectsDir, { recursive: true, force: true })
})

describe('sampleChildFromDisk', () => {
  it('reads non-archived sessions, non-archived teams, and recent messages', () => {
    const sample = sampleChildFromDisk(dbPath)
    expect(sample.source).toBe('disk')
    expect(sample.errors).toEqual([])
    expect(sample.health).toBeNull()
    expect(sample.authed).toBeNull()

    expect(sample.sessions?.map((s) => s.id)).toEqual(['sess-live'])
    expect(sample.sessions?.[0]?.purpose).toBe('build the canvas')
    expect(sample.sessions?.[0]?.project_id).toBe(PROJECT_ID)

    expect(sample.teams?.map((t) => t.name)).toEqual(['alpha'])

    expect(sample.messages?.map((m) => m.id)).toEqual(['m-fresh', 'm-middle', 'm-ancient'])
    expect(sample.messages?.[0]?.content).toBe('freshest')
    expect(sample.messages?.[0]?.sender_id).toBe('sess-live')
  })

  it('respects the message limit and the since window', () => {
    const limited = sampleChildFromDisk(dbPath, { messageLimit: 1 })
    expect(limited.messages?.map((m) => m.id)).toEqual(['m-fresh'])

    const windowed = sampleChildFromDisk(dbPath, { messageSince: '1h' })
    expect(windowed.messages?.map((m) => m.id)).toEqual(['m-fresh'])

    const everything = sampleChildFromDisk(dbPath, { messageSince: 'all' })
    expect(everything.messages).toHaveLength(3)
  })

  it('a missing database yields null lists and one disk error — and is NOT created', () => {
    const missing = childDbPath(projectsDir, 'never-ran-22222222')
    const sample = sampleChildFromDisk(missing)
    expect(sample.sessions).toBeNull()
    expect(sample.teams).toBeNull()
    expect(sample.messages).toBeNull()
    expect(sample.errors).toHaveLength(1)
    expect(sample.errors[0]).toMatch(/^disk: no database/)
    expect(existsSync(missing)).toBe(false)
  })

  it('never writes: the database bytes are identical before and after sampling', () => {
    const hash = (): string => createHash('sha256').update(readFileSync(dbPath)).digest('hex')
    const before = hash()
    sampleChildFromDisk(dbPath)
    sampleChildFromDisk(dbPath, { messageLimit: 2, messageSince: '7d' })
    expect(hash()).toBe(before)
  })

  it('defaultProjectsDir points at the supervisor convention', () => {
    expect(defaultProjectsDir().endsWith(join('.session-broker', 'projects'))).toBe(true)
  })
})

describe('collectOverview — parked children are sampled from disk', () => {
  const NOW = Date.parse('2026-12-22T20:00:00.000Z')

  function row(overrides: Partial<ProjectRow> = {}): ProjectRow {
    return {
      projectId: PROJECT_ID,
      projectRoot: '/repo/demo',
      desiredPort: 3504,
      boundPort: null,
      status: 'stopped',
      stoppedReason: 'idle',
      lastResolvedAt: null,
      instanceId: 'inst-1',
      childPid: null,
      lastSeenAt: '2026-12-22T19:59:50.000Z',
      lastError: null,
      healthFailures: 0,
      autonomyLevel: null,
      autoApproveThreshold: null,
      selfIssueRepo: null,
      upstreamRepo: null,
      writeTargetRepo: null,
      createdAt: '2026-12-01 10:00:00',
      updatedAt: '2026-12-22 19:59:50',
      ...overrides,
    }
  }

  const globalOnlyFetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/health'))
      return new Response(JSON.stringify({ status: 'ok', uptime_seconds: 1 }))
    if (url.endsWith('/api/health'))
      return new Response(JSON.stringify({ status: 'ready', pid: 1, instance_id: 'inst-g' }))
    if (url.includes('list_sessions')) return new Response(JSON.stringify({ sessions: [] }))
    if (url.includes('/api/teams')) return new Response(JSON.stringify({ teams: [] }))
    if (url.includes('recent-messages')) return new Response(JSON.stringify({ messages: [] }))
    return new Response('nope', { status: 404 })
  }) as typeof fetch

  it('a stopped child shows its sessions and messages from disk, labelled as such', async () => {
    const overview = await collectOverview({
      metaDbPath: 'unused',
      scnsHome: 'unused',
      globalBrokerUrl: 'http://127.0.0.1:1',
      token: null,
      fetchImpl: globalOnlyFetch,
      isProcessAlive: () => false,
      readRegistry: () => [row()],
      projectsDir,
      now: () => NOW,
    })
    const child = overview.children[0]
    expect(child?.state).toBe('stopped-idle')
    expect(child?.sessions.map((s) => s.id)).toEqual(['sess-live'])
    expect(child?.messages.length).toBeGreaterThan(0)
    expect(child?.notes.join(' | ')).toMatch(/read from the database on disk/)
    expect(child?.notes.join(' | ')).toMatch(/wakes on demand/)
  })

  it('a stopped child that never ran reports the disk error instead of fake emptiness', async () => {
    const overview = await collectOverview({
      metaDbPath: 'unused',
      scnsHome: 'unused',
      globalBrokerUrl: 'http://127.0.0.1:1',
      token: null,
      fetchImpl: globalOnlyFetch,
      isProcessAlive: () => false,
      readRegistry: () => [row({ projectId: 'never-ran-22222222', stoppedReason: 'operator' })],
      projectsDir,
      now: () => NOW,
    })
    const child = overview.children[0]
    expect(child?.sessions).toHaveLength(0)
    expect(child?.notes.join(' | ')).toMatch(/disk: no database/)
  })

  it('disk samples do not trip the all-brokers-blip heuristic', async () => {
    // Global reachable + one disk-sampled child: sampled set is global alone,
    // so no "reached no broker at all" warning can fire from the disk sample.
    const overview = await collectOverview({
      metaDbPath: 'unused',
      scnsHome: 'unused',
      globalBrokerUrl: 'http://127.0.0.1:1',
      token: null,
      fetchImpl: globalOnlyFetch,
      isProcessAlive: () => false,
      readRegistry: () => [row({ boundPort: 3504 })],
      projectsDir,
      now: () => NOW,
    })
    expect(overview.warnings.join(' | ')).not.toMatch(/reached no broker at all/)
    expect(overview.children[0]?.sessions.map((s) => s.id)).toEqual(['sess-live'])
  })
})
