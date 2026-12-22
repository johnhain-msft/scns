import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import DatabaseCtor from 'better-sqlite3'
import type Database from 'better-sqlite3'
import {
  ensureAffectConceptsSchema,
  refreshSeedRegionsForV3,
  runAffectConcepts,
} from '../../../src/dream/affect-concepts.js'

describe('refreshSeedRegionsForV3 (#132 finding 1 — relief box relocation)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new DatabaseCtor(':memory:')
    ensureAffectConceptsSchema(db)
    runAffectConcepts(db, {}) // plants the v2 seeds
  })

  afterEach(() => {
    db.close()
  })

  function region(name: string): Record<string, number> {
    const row = db.prepare('SELECT region FROM affect_concepts WHERE name = ?').get(name) as {
      region: string
    }
    return JSON.parse(row.region) as Record<string, number>
  }

  it('relocates the relief and flailing seed regions, bumping version', () => {
    expect(region('relief')).toEqual({ vMin: 0.3, aMin: 0.5 })
    const updated = refreshSeedRegionsForV3(db)
    expect(updated).toBe(2)
    expect(region('relief')).toEqual({ vMin: -0.3, aMin: 0.3 })
    expect(region('flailing')).toEqual({ vMax: -0.3, aMin: 0.45 })
    const version = (
      db.prepare("SELECT version FROM affect_concepts WHERE name = 'relief'").get() as {
        version: number
      }
    ).version
    expect(version).toBe(2)
    // Untouched seed keeps its region.
    expect(region('drift')).toEqual({ vMin: -0.4, vMax: 0, aMax: 0.3 })
  })

  it('is idempotent and never touches committed or proposed concepts', () => {
    db.prepare(
      `INSERT INTO affect_concepts (name, status, region, source)
       VALUES ('relief-committed-test', 'committed', '{"vMin":0.9}', 'cluster')`,
    ).run()
    // A human-committed row named like a seed must also survive.
    db.prepare("UPDATE affect_concepts SET status = 'committed' WHERE name = 'flailing'").run()

    const first = refreshSeedRegionsForV3(db)
    expect(first).toBe(1) // relief only — flailing is committed now
    const second = refreshSeedRegionsForV3(db)
    expect(second).toBe(0) // idempotent
    expect(region('flailing')).toEqual({ vMax: -0.3, aMin: 0.5 }) // untouched
    expect(region('relief-committed-test')).toEqual({ vMin: 0.9 })
  })
})
