/**
 * Affect concepts (#108) — seeds, clustering, and the governance rules:
 * idempotent, bounded, merge-or-retire, auditable provenance, and clean
 * zeros on a missing corpus.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import DatabaseCtor from 'better-sqlite3'
import { openExperienceStore } from '../../../src/memory/experience-store.js'
import {
  CONCEPT_ACTIVE_PROPOSAL_CAP,
  ensureAffectConceptsSchema,
  runAffectConcepts,
} from '../../../src/dream/affect-concepts.js'

const NOW = '2026-03-01T00:00:00Z'

describe('affect concepts (#108)', () => {
  let db: Database.Database
  let tmpDir: string
  let expPath: string

  beforeEach(() => {
    db = new DatabaseCtor(':memory:')
    tmpDir = mkdtempSync(join(tmpdir(), 'scns-concepts-'))
    expPath = join(tmpDir, 'experience.db')
  })

  afterEach(() => {
    db.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  /** Seed an experience DB with tagged + settled rows at one plane point. */
  function seedEpisodes(
    rows: Array<{ v: number; a: number; outcome: number }>,
    path = expPath,
  ): void {
    const store = openExperienceStore(path)
    const insert = store.db.prepare(
      `INSERT INTO retrieval_experience
         (query_text, retriever, retrieved_chunk_ids, affect_valence, affect_arousal, human_outcome, prompt_origin)
       VALUES ('q', 'magma', '[]', ?, ?, ?, 'human')`,
    )
    for (const r of rows) insert.run(r.v, r.a, r.outcome)
    store.close()
  }

  function concepts(status?: string): Array<Record<string, unknown>> {
    const where = status ? ` WHERE status = '${status}'` : ''
    return db.prepare(`SELECT * FROM affect_concepts${where} ORDER BY name`).all() as Array<
      Record<string, unknown>
    >
  }

  it('schema ensure and seeds are idempotent', () => {
    ensureAffectConceptsSchema(db)
    ensureAffectConceptsSchema(db)
    const first = runAffectConcepts(db, { nowIso: NOW })
    expect(first.seedsEnsured).toBe(3)
    const second = runAffectConcepts(db, { nowIso: NOW })
    expect(second.seedsEnsured).toBe(0)
    expect(concepts('seed').map((c) => c['name'])).toEqual(['drift', 'flailing', 'relief'])
  })

  it('a recurring UNCOVERED cell becomes an auditable proposal, whatever its outcomes', () => {
    // Resolved tension 2 (docs/affect-invariants.md): recurrence is the only
    // admission ticket. One cell settles as waste, one settles well — BOTH
    // recur above the support floor in regions no seed covers, so BOTH mint.
    seedEpisodes([
      ...Array.from({ length: 6 }, () => ({ v: 0.85, a: 0.1, outcome: 0.2 })),
      // a below-support cell — recurrence is still required
      { v: -0.1, a: 0.9, outcome: 0.2 },
      // a well-supported cell that settles WELL — names a flow state now
      ...Array.from({ length: 6 }, () => ({ v: 0.3, a: 0.3, outcome: 1.0 })),
    ])
    const stats = runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    expect(stats.proposed).toBe(2)
    const proposals = concepts('proposed')
    expect(proposals).toHaveLength(2)
    for (const p of proposals) {
      expect(p['source']).toBe('cluster')
      expect(p['support']).toBe(6)
      // auditable: provenance carries the contributing experience row ids
      expect(JSON.parse(String(p['provenance']))).toHaveLength(6)
    }
    // the waste rate is recorded as a PROPERTY of each cluster, not a gate
    const rates = proposals
      .map((p) => (JSON.parse(String(p['context'])) as { wasteRate: number }).wasteRate)
      .sort((a, b) => a - b)
    expect(rates).toEqual([0, 1])
    // the region brackets the episodes that produced it
    const wasteCell = proposals.find(
      (p) => (JSON.parse(String(p['context'])) as { wasteRate: number }).wasteRate === 1,
    )!
    const region = JSON.parse(String(wasteCell['region'])) as { vMin: number; vMax: number }
    expect(region.vMin).toBeLessThanOrEqual(0.85)
    expect(region.vMax).toBeGreaterThanOrEqual(0.85)
  })

  it('the recorded waste rate stays current as the cell’s outcomes shift', () => {
    seedEpisodes(Array.from({ length: 6 }, () => ({ v: 0.85, a: 0.1, outcome: 0.2 })))
    runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    const before = JSON.parse(String(concepts('proposed')[0]!['context'])) as {
      wasteRate: number
    }
    expect(before.wasteRate).toBe(1)

    // the same cell starts settling well — the property follows the corpus
    seedEpisodes(Array.from({ length: 6 }, () => ({ v: 0.85, a: 0.1, outcome: 1.0 })))
    runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    const after = JSON.parse(String(concepts('proposed')[0]!['context'])) as { wasteRate: number }
    expect(after.wasteRate).toBe(0.5)
  })

  it('a cell covered by a seed region never proposes (flailing owns it)', () => {
    seedEpisodes(Array.from({ length: 8 }, () => ({ v: -0.8, a: 0.8, outcome: 0.2 })))
    const stats = runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    expect(stats.proposed).toBe(0)
    expect(concepts('proposed')).toHaveLength(0)
  })

  it('re-running MERGES (no duplicates, version bumps only on change)', () => {
    seedEpisodes(Array.from({ length: 6 }, () => ({ v: 0.85, a: 0.1, outcome: 0.2 })))
    runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    const again = runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    expect(again.proposed).toBe(0)
    expect(again.merged).toBe(1)
    const p1 = concepts('proposed')[0]!
    expect(p1['version']).toBe(1) // same support ⇒ no version bump

    seedEpisodes([{ v: 0.85, a: 0.1, outcome: 0.2 }]) // one more episode
    runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    const p2 = concepts('proposed')[0]!
    expect(p2['support']).toBe(7)
    expect(p2['version']).toBe(2)
  })

  it('retire-on-decay: a proposal whose corpus shrinks is retired, never deleted', () => {
    seedEpisodes(Array.from({ length: 6 }, () => ({ v: 0.85, a: 0.1, outcome: 0.2 })))
    runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    expect(concepts('proposed')).toHaveLength(1)

    // the corpus vanishes (fresh experience DB at a new path)
    const freshPath = join(tmpDir, 'experience2.db')
    seedEpisodes([], freshPath)
    const stats = runAffectConcepts(db, { experienceDbPath: freshPath, nowIso: NOW })
    expect(stats.retired).toBe(1)
    expect(concepts('retired')).toHaveLength(1)
    expect(concepts('proposed')).toHaveLength(0)

    // retirement is sticky: the cell coming back does NOT auto-revive
    const revived = runAffectConcepts(db, { experienceDbPath: expPath, nowIso: NOW })
    expect(revived.proposed).toBe(0)
    expect(concepts('retired')).toHaveLength(1)
  })

  it('the ACTIVE proposal count is capped, lowest support retired first', () => {
    // one badly-ending episode per distinct cell, support floor of 1
    const rows: Array<{ v: number; a: number; outcome: number }> = []
    let weight = 0
    for (let vBin = 0; vBin < 8; vBin++) {
      for (let aBin = 0; aBin < 4; aBin++) {
        const v = -1 + 0.25 * vBin + 0.125
        const a = 0.25 * aBin + 0.125
        // skip seed-covered regions so every cell is a candidate
        if (v <= -0.3 && a >= 0.5) continue // flailing
        if (v >= -0.4 && v <= 0 && a <= 0.3) continue // drift
        if (v >= 0.3 && a >= 0.5) continue // relief
        weight += 1
        for (let i = 0; i < weight; i++) rows.push({ v, a, outcome: 0.2 })
      }
    }
    seedEpisodes(rows)
    runAffectConcepts(db, {
      experienceDbPath: expPath,
      nowIso: NOW,
      minSupport: 1,
    })
    expect(concepts('proposed').length).toBeLessThanOrEqual(CONCEPT_ACTIVE_PROPOSAL_CAP)
    // the survivors are the highest-support cells
    const supports = concepts('proposed').map((c) => Number(c['support']))
    const retiredSupports = concepts('retired').map((c) => Number(c['support']))
    if (supports.length && retiredSupports.length) {
      expect(Math.min(...supports)).toBeGreaterThanOrEqual(Math.max(...retiredSupports))
    }
  })

  it('a missing or unreadable corpus is a clean zero, and the pass never throws', () => {
    const stats = runAffectConcepts(db, {
      experienceDbPath: join(tmpDir, 'does-not-exist.db'),
      nowIso: NOW,
    })
    expect(stats.cellsExamined).toBe(0)
    expect(stats.proposed).toBe(0)
    // seeds still landed — vocabulary does not depend on the corpus
    expect(concepts('seed')).toHaveLength(3)
  })
})
