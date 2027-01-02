import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { readAffectStateDigest } from '../../../src/affect/state-digest.js'
import { renderStateLine, renderAskResponse } from '../../../src/meta-broker/ask-render.js'

function seedMood(db: Database.Database, valence: number, arousal: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS affect_repo_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    mood_valence REAL NOT NULL,
    mood_arousal REAL NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    sessions_folded INTEGER NOT NULL DEFAULT 0,
    tool_rates TEXT,
    fold_version INTEGER NOT NULL
  )`)
  db.prepare(
    `INSERT OR REPLACE INTO affect_repo_state
     (id, mood_valence, mood_arousal, updated_at_ms, sessions_folded, fold_version)
     VALUES (1, ?, ?, 1700000000000, 40, 2)`,
  ).run(valence, arousal)
}

function seedConceptVault(path: string): void {
  const vault = new Database(path)
  vault.exec(`CREATE TABLE affect_concepts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'seed',
    region TEXT NOT NULL,
    context TEXT, response TEXT,
    support INTEGER NOT NULL DEFAULT 0,
    provenance TEXT, source TEXT NOT NULL DEFAULT 'seed',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`)
  const insert = vault.prepare(
    "INSERT INTO affect_concepts (name, status, region, source) VALUES (?, ?, ?, 'seed')",
  )
  insert.run('flailing', 'seed', '{"vMax":-0.3,"aMin":0.5}')
  insert.run('drift', 'seed', '{"vMin":-0.4,"vMax":0,"aMax":0.3}')
  insert.run('retired-one', 'retired', '{"vMin":-1,"vMax":1,"aMin":0,"aMax":1}')
  vault.close()
}

describe('readAffectStateDigest', () => {
  let db: Database.Database
  let tempDir: string
  let vaultPath: string

  beforeEach(() => {
    db = new Database(':memory:')
    tempDir = mkdtempSync(join(tmpdir(), 'scns-state-digest-'))
    vaultPath = join(tempDir, 'vault.db')
  })

  afterEach(() => {
    db.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('is null when the affect tables never existed (affect dark)', () => {
    expect(readAffectStateDigest(db, vaultPath)).toBeNull()
  })

  it('is null when the table exists but no mood was ever folded', () => {
    seedMood(db, 0, 0)
    db.prepare('DELETE FROM affect_repo_state').run()
    expect(readAffectStateDigest(db, vaultPath)).toBeNull()
  })

  it('reports the mood, region word, and dominant share', () => {
    seedMood(db, 0.16, 0.02)
    const digest = readAffectStateDigest(db, vaultPath)
    expect(digest).not.toBeNull()
    expect(digest!.mood.valence).toBeCloseTo(0.16)
    expect(digest!.region).toBe('positive-calm')
    expect(digest!.sessionsFolded).toBe(40)
    expect(digest!.foldVersion).toBe(2)
    // No vault file → concepts degrade to empty, digest still answers.
    expect(digest!.activeConcepts).toEqual([])
  })

  it('names the quadrants honestly, including near-neutral', () => {
    seedMood(db, 0.0, 0.0)
    expect(readAffectStateDigest(db, vaultPath)!.region).toBe('near-neutral')
    seedMood(db, -0.4, 0.6)
    expect(readAffectStateDigest(db, vaultPath)!.region).toBe('negative-activated')
    seedMood(db, -0.2, 0.1)
    expect(readAffectStateDigest(db, vaultPath)!.region).toBe('negative-calm')
  })

  it('lists non-retired concepts whose region contains the mood', () => {
    seedConceptVault(vaultPath)
    seedMood(db, -0.2, 0.1) // inside drift's box, outside flailing's
    const digest = readAffectStateDigest(db, vaultPath)
    expect(digest!.activeConcepts).toEqual(['drift'])

    seedMood(db, -0.5, 0.7) // inside flailing's box
    expect(readAffectStateDigest(db, vaultPath)!.activeConcepts).toEqual(['flailing'])
  })
})

describe('ask rendering (shared by scns ask and the MCP tool)', () => {
  it('renders the dark flag as a plain sentence', () => {
    const text = renderAskResponse({ error: 'meta graph not enabled (SCNS_META_GRAPH=1)' })
    expect(text).toContain('dark')
    expect(text).toContain('SCNS_META_GRAPH=1')
  })

  it('renders degraded reasons explicitly', () => {
    const text = renderAskResponse({ available: false, reason: 'no-meta-registry' })
    expect(text).toContain('no-meta-registry')
  })

  it('renders answers with per-project provenance and skipped children', () => {
    const text = renderAskResponse({
      available: true,
      question: 'q',
      answers: [
        {
          projectId: 'atlas',
          hits: [{ filePath: 'lessons/a.md', snippet: 'the atlas lesson', score: null }],
        },
      ],
      global: {
        queried: true,
        hits: [{ filePath: 'monthly/x.md', snippet: 'global note', score: null }],
      },
      skipped: [{ projectId: 'parked', status: 'registered', reason: 'not-running' }],
    })
    expect(text).toContain("atlas's broker says:")
    expect(text).toContain('the atlas lesson')
    expect(text).toContain('the global brain says:')
    expect(text).toContain('parked (not-running)')
  })

  it('says which brains had nothing relevant instead of dropping them silently', () => {
    const text = renderAskResponse({
      available: true,
      question: 'q',
      answers: [
        {
          projectId: 'atlas',
          hits: [{ filePath: 'lessons/a.md', snippet: 'the atlas lesson', score: null }],
        },
        { projectId: 'quiet-project', hits: [] },
      ],
      global: { queried: true, hits: [] },
    })
    expect(text).toContain("atlas's broker says:")
    expect(text).toContain('nothing relevant from: quiet-project, the global brain')
  })

  it('renders recurrence on collapsed duplicate hits', () => {
    const text = renderAskResponse({
      available: true,
      question: 'q',
      answers: [
        {
          projectId: 'atlas',
          hits: [
            {
              filePath: 'monthly/2026-05.md',
              snippet: 'a recurring lesson',
              score: null,
              recurrence: 5,
            },
          ],
        },
      ],
    })
    expect(text).toContain('(seen 5x)')
  })

  it('renders per-brain mesh state lines under the global line (#184)', () => {
    const text = renderAskResponse({
      available: true,
      question: 'q',
      answers: [
        {
          projectId: 'atlas',
          hits: [{ filePath: 'lessons/a.md', snippet: 'the atlas lesson', score: null }],
        },
      ],
      state: {
        mood: { valence: 0.08, arousal: 0.09 },
        region: 'positive-calm',
        dominantShare: 'rest',
        activeConcepts: [],
        sessionsFolded: 7,
        updatedAtMs: Date.now(),
      },
      meshState: {
        brains: [
          {
            projectId: 'atlas',
            sampledFrom: 'live',
            state: {
              mood: { valence: 0.12, arousal: 0.05 },
              region: 'positive-calm',
              dominantShare: 'rest',
              activeConcepts: [],
              sessionsFolded: 4,
              updatedAtMs: Date.now(),
            },
          },
          {
            projectId: 'quiet-project',
            sampledFrom: 'disk',
            state: {
              mood: { valence: -0.05, arousal: 0.02 },
              region: 'near-neutral',
              dominantShare: 'rest',
              activeConcepts: [],
              sessionsFolded: 11,
              updatedAtMs: Date.now(),
            },
          },
        ],
      },
    })
    expect(text).toContain('state: mood positive-calm')
    expect(text).toContain(
      'the atlas brain: mood positive-calm (v +0.12, a 0.05) — 4 sessions folded',
    )
    expect(text).toContain(
      'the quiet-project brain: mood near-neutral (v -0.05, a 0.02) — 11 sessions folded (sampled from disk)',
    )
  })

  it('renders the voice first when present, receipts after (#185)', () => {
    const text = renderAskResponse({
      available: true,
      question: 'q',
      voice: {
        text: 'A disposition is accumulating.',
        backend: 'claude',
        model: 'claude-haiku-4-5',
      },
      answers: [
        {
          projectId: 'atlas',
          hits: [{ filePath: 'lessons/a.md', snippet: 'the atlas lesson', score: null }],
        },
      ],
    })
    expect(text.startsWith('A disposition is accumulating.')).toBe(true)
    expect(text).toContain("atlas's broker says:")
    const voiceOnly = renderAskResponse({
      available: true,
      question: 'q',
      voice: { text: 'Answering from state alone.', backend: 'claude', model: 'claude-haiku-4-5' },
      answers: [],
    })
    expect(voiceOnly).toContain('Answering from state alone.')
    expect(voiceOnly).not.toContain('No broker had anything')
  })

  it('keeps the state line modest and factual', () => {
    const line = renderStateLine({
      mood: { valence: -0.21, arousal: 0.08 },
      region: 'negative-calm',
      dominantShare: 'stuck',
      activeConcepts: ['drift'],
      sessionsFolded: 41,
      updatedAtMs: Date.now() - 3_600_000,
    })
    expect(line).toContain('mood negative-calm')
    expect(line).toContain('leaning stuck')
    expect(line).toContain('drift')
    expect(line).toContain('41 sessions folded')
    // No performance: the line never editorializes beyond the state words.
    expect(line!.toLowerCase()).not.toMatch(/sorry|sad|happy|feel bad|unfortunately/)
  })

  it('renders no state line when there is no state', () => {
    expect(renderStateLine(null)).toBeNull()
    expect(renderStateLine(undefined)).toBeNull()
  })
})
