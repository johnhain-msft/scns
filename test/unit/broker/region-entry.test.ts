/**
 * State-region entry (#108 concepts earning routing keep) — the pure
 * trigger seam: entry-edge detection, the waste-evidence arming rule
 * (routing, not grading), and tolerant region loading from the concepts
 * table.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type Database from 'better-sqlite3'
import DatabaseCtor from 'better-sqlite3'
import { ensureAffectConceptsSchema } from '../../../src/dream/affect-concepts.js'
import {
  REGION_TRIGGER_WASTE_EVIDENCE_FLOOR,
  detectRegionEntry,
  loadNamedStateRegions,
  regionEntryArmsRecall,
  type NamedStateRegion,
} from '../../../src/broker/services/region-entry.js'

const REGION: NamedStateRegion = {
  name: 'named-cell',
  vMin: -1,
  vMax: -0.5,
  aMin: 0.5,
  aMax: 1,
  wasteRate: 0.8,
}

describe('detectRegionEntry — the entry edge', () => {
  it('fires on crossing in, not while staying, and again on re-entry', () => {
    const outside = { valence: 0, arousal: 0.2 }
    const inside = { valence: -0.7, arousal: 0.8 }
    expect(detectRegionEntry(outside, inside, [REGION])?.name).toBe('named-cell')
    expect(detectRegionEntry(inside, inside, [REGION])).toBeNull() // staying
    expect(detectRegionEntry(inside, outside, [REGION])).toBeNull() // exiting
    expect(detectRegionEntry(outside, inside, [REGION])?.name).toBe('named-cell') // re-entry
  })

  it('a first reading inside a region counts as an entry (the session woke up there)', () => {
    expect(detectRegionEntry(null, { valence: -0.7, arousal: 0.8 }, [REGION])?.name).toBe(
      'named-cell',
    )
    expect(detectRegionEntry(null, { valence: 0.5, arousal: 0.1 }, [REGION])).toBeNull()
  })
})

describe('regionEntryArmsRecall — waste evidence is a ROUTING threshold', () => {
  it('arms only on recorded waste evidence at or above the floor', () => {
    expect(regionEntryArmsRecall({ ...REGION, wasteRate: 0.8 })).toBe(true)
    expect(
      regionEntryArmsRecall({ ...REGION, wasteRate: REGION_TRIGGER_WASTE_EVIDENCE_FLOOR }),
    ).toBe(true)
    expect(regionEntryArmsRecall({ ...REGION, wasteRate: 0.3 })).toBe(false)
    // A signal-defined seed carries no outcome record: it never pages
    // memory by itself — however negative its region reads. The sign of a
    // region is not evidence (docs/affect-invariants.md).
    expect(regionEntryArmsRecall({ ...REGION, wasteRate: null })).toBe(false)
  })
})

describe('loadNamedStateRegions — the named vocabulary, tolerantly read', () => {
  let db: Database.Database
  beforeEach(() => {
    db = new DatabaseCtor(':memory:')
    ensureAffectConceptsSchema(db)
  })
  afterEach(() => db.close())

  function insert(
    name: string,
    status: string,
    region: string,
    context: string | null = null,
  ): void {
    db.prepare(
      `INSERT INTO affect_concepts (name, status, region, context, source)
       VALUES (?, ?, ?, ?, 'cluster')`,
    ).run(name, status, region, context)
  }

  it('reads seeds and committed concepts with their recorded waste rates; proposals stay unnamed', () => {
    insert('flailing', 'seed', '{"vMax":-0.3,"aMin":0.45}')
    insert('committed-cell', 'committed', '{"vMin":0.5,"aMax":0.25}', '{"wasteRate":0.7}')
    insert('unnamed-v1-a2', 'proposed', '{"vMin":-0.75,"vMax":-0.5}', '{"wasteRate":0.9}')
    insert('retired-cell', 'retired', '{"vMin":0}', '{"wasteRate":0.9}')

    const regions = loadNamedStateRegions(db)
    expect(regions.map((r) => r.name)).toEqual(['committed-cell', 'flailing'])
    const committed = regions[0]!
    // partial region JSON fills with the whole-plane defaults
    expect(committed).toMatchObject({ vMin: 0.5, vMax: 1, aMin: 0, aMax: 0.25, wasteRate: 0.7 })
    expect(regions[1]!.wasteRate).toBeNull() // seeds carry no outcome record
  })

  it('one junk row never hides the rest, and a missing table is a clean empty', () => {
    insert('good', 'committed', '{"vMin":0.5}', '{"wasteRate":0.5}')
    insert('junk', 'committed', 'not json at all', '{{{')
    const regions = loadNamedStateRegions(db)
    expect(regions.map((r) => r.name)).toEqual(['good'])

    const bare = new DatabaseCtor(':memory:')
    expect(loadNamedStateRegions(bare)).toEqual([])
    bare.close()
  })
})
