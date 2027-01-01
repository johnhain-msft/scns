import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'

import { readStoppedChildState } from '../../../src/meta-broker/meta-graph-client.js'

describe('readStoppedChildState — a stopped brain sampled from disk (#184)', () => {
  let projectsDir: string

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), 'scns-stopped-state-'))
  })

  afterEach(() => {
    rmSync(projectsDir, { recursive: true, force: true })
  })

  function seedChild(projectId: string): string {
    const dir = join(projectsDir, projectId)
    mkdirSync(dir, { recursive: true })
    const dbPath = join(dir, 'data.db')
    const db = new Database(dbPath)
    db.exec(`
      CREATE TABLE affect_repo_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mood_valence REAL NOT NULL,
        mood_arousal REAL NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        sessions_folded INTEGER NOT NULL DEFAULT 0,
        tool_rates TEXT,
        fold_version INTEGER NOT NULL
      )
    `)
    db.prepare(
      `INSERT INTO affect_repo_state
         (id, mood_valence, mood_arousal, updated_at_ms, sessions_folded, fold_version)
       VALUES (1, -0.05, 0.02, ?, 11, 3)`,
    ).run(Date.now())
    db.close()
    return dbPath
  }

  it('reads the digest from the child database on disk', () => {
    seedChild('quiet-project')
    const state = readStoppedChildState('quiet-project', projectsDir)
    expect(state).not.toBeNull()
    expect(state!.mood).toEqual({ valence: -0.05, arousal: 0.02 })
    expect(state!.sessionsFolded).toBe(11)
    expect(typeof state!.region).toBe('string')
  })

  it('returns null for a child with no database, and never creates one', () => {
    expect(readStoppedChildState('never-registered', projectsDir)).toBeNull()
    expect(existsSync(join(projectsDir, 'never-registered', 'data.db'))).toBe(false)
  })

  it('returns null for a child that exists but never folded', () => {
    const dir = join(projectsDir, 'unfolded')
    mkdirSync(dir, { recursive: true })
    new Database(join(dir, 'data.db')).close()
    expect(readStoppedChildState('unfolded', projectsDir)).toBeNull()
  })

  it('never writes: the child database bytes are identical before and after', () => {
    const dbPath = seedChild('quiet-project')
    const before = readFileSync(dbPath)
    readStoppedChildState('quiet-project', projectsDir)
    const after = readFileSync(dbPath)
    expect(after.equals(before)).toBe(true)
  })
})
