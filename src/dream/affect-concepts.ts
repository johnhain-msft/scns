/**
 * Affect concepts (#108) — recurring regions of the state plane, named.
 * Last of the affect series; DARK behind SCNS_AFFECT=1 like the rest, and
 * OFFLINE-FIRST: the pass runs in the dream cycle, writes additively to
 * its own table, and NOTHING consumes the concepts until a follow-up
 * decides how (the issue's own scoping).
 *
 * Two producers:
 *
 *  - SEEDS: three patterns that matter for coding, defined by SIGNALS and
 *    not by feelings (report §8) — *flailing* (repeated failures of one
 *    tool with arousal still high), *drift* (no failures, no progress,
 *    valence sliding), *relief* (a surprising success after a streak).
 *    Seeded idempotently; they are vocabulary, not conclusions.
 *
 *  - CLUSTERING: episode signatures from settled, affect-tagged retrieval
 *    rows (#105's columns joined to their outcomes) are bucketed into a
 *    coarse grid of the plane. A cell that keeps recurring (support ≥
 *    MIN_SUPPORT) and is not inside an existing concept's region becomes
 *    an UNNAMED proposal — a state the system keeps visiting and has no
 *    word for. RECURRENCE is the only admission ticket (resolved tension
 *    2, docs/affect-invariants.md): a recurring flow state deserves a
 *    name as much as a recurring failure state, so the cell's waste rate
 *    is recorded as a PROPERTY of the cluster (in `context`), never used
 *    to gate it. Naming a cell, choosing a response, and committing it
 *    stay human acts.
 *
 * Governance, per the paper's ontology posture and the issue acceptance:
 *  - MERGE-OR-RETIRE from the start: re-finding a cell updates its row
 *    (support, provenance, version); a proposal whose support decays
 *    below the retire floor is marked retired, never deleted; the ACTIVE
 *    proposal count is capped (lowest support retired first). Growth is
 *    bounded by the grid (≤ VALENCE_BINS × AROUSAL_BINS rows) and the cap.
 *  - PROVENANCE: every concept carries the contributing experience-row
 *    ids (bounded sample) so it can be audited and retired.
 *  - Committing (status 'committed', a response attached) is never done
 *    here — human-only, through whatever surface the follow-up adds.
 */

import DatabaseCtor from 'better-sqlite3'
import type Database from 'better-sqlite3'

export const CONCEPT_MIN_SUPPORT = 5
export const CONCEPT_RETIRE_FLOOR = 2
export const CONCEPT_ACTIVE_PROPOSAL_CAP = 16
export const CONCEPT_PROVENANCE_CAP = 32
const VALENCE_BINS = 8 // [-1,1] in 0.25 steps
const AROUSAL_BINS = 4 // [0,1] in 0.25 steps

export interface ConceptStats {
  readonly seedsEnsured: number
  readonly cellsExamined: number
  readonly proposed: number
  readonly merged: number
  readonly retired: number
}

export function ensureAffectConceptsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS affect_concepts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL UNIQUE,
      status      TEXT NOT NULL DEFAULT 'seed',    -- 'seed'|'proposed'|'committed'|'retired'
      region      TEXT NOT NULL,                   -- JSON {vMin,vMax,aMin,aMax}
      context     TEXT,                            -- JSON signal definition / cell key
      response    TEXT,                            -- human-set recommended response
      support     INTEGER NOT NULL DEFAULT 0,
      provenance  TEXT,                            -- JSON array of contributing refs (bounded)
      source      TEXT NOT NULL,                   -- 'seed'|'cluster'
      version     INTEGER NOT NULL DEFAULT 1,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_affect_concepts_status ON affect_concepts(status);
  `)
}

interface SeedConcept {
  readonly name: string
  readonly region: Record<string, number>
  readonly context: Record<string, unknown>
}

/** Signal-defined, not feeling-defined (report §8). */
const SEEDS: readonly SeedConcept[] = [
  {
    name: 'flailing',
    region: { vMax: -0.3, aMin: 0.5 },
    context: { signal: 'repeated failures of one tool with arousal still high' },
  },
  {
    name: 'drift',
    region: { vMin: -0.4, vMax: 0, aMax: 0.3 },
    context: { signal: 'no failures, no progress, valence sliding' },
  },
  {
    name: 'relief',
    region: { vMin: 0.3, aMin: 0.5 },
    context: { signal: 'a surprising success after a failure streak' },
  },
]

/**
 * Fold-v3 seed regions (#132 finding 1). The v2 relief box (v ≥ 0.3 ∧
 * a ≥ 0.5) is unreachable by the real dynamics — relief is a delta, and
 * after a streak one recovery step lands near the rest point, still
 * activated. Under fold v3 the seed relocates to where organic relief
 * actually lands (validated against the scene corpus): valence recovered
 * to the mood's neighborhood or above, arousal still elevated. Disjoint
 * from flailing (which requires v ≤ −0.3).
 *
 * Applied only when fold v3 is ACTIVE, by `refreshSeedRegionsForV3`:
 * system-owned seed rows (source='seed', status='seed') are updated in
 * place with a version bump; proposals and human-committed concepts are
 * never touched. Flipping back to v2 leaves the v3 regions in place —
 * concept regions are vocabulary, and the old relief box matched nothing
 * anyway.
 */
const SEED_REGIONS_V3: Readonly<Record<string, Record<string, number>>> = {
  // Organic relief under v3 lands just below the rest point, still
  // activated; organic flailing habituates to just under a=0.5.
  relief: { vMin: -0.3, aMin: 0.3 },
  flailing: { vMax: -0.3, aMin: 0.45 },
}

/** Idempotent, additive-only region refresh for fold v3 (see above). */
export function refreshSeedRegionsForV3(db: Database.Database): number {
  let updated = 0
  const stmt = db.prepare(
    `UPDATE affect_concepts
        SET region = ?, version = version + 1, updated_at = datetime('now')
      WHERE name = ? AND source = 'seed' AND status = 'seed' AND region != ?`,
  )
  for (const [name, region] of Object.entries(SEED_REGIONS_V3)) {
    const json = JSON.stringify(region)
    updated += stmt.run(json, name, json).changes
  }
  return updated
}

interface ConceptRow {
  readonly id: number
  readonly name: string
  readonly status: string
  readonly region: string
  readonly support: number
  readonly provenance: string | null
  readonly source: string
  readonly version: number
}

interface Region {
  readonly vMin: number
  readonly vMax: number
  readonly aMin: number
  readonly aMax: number
}

function parseRegion(json: string): Region {
  try {
    const r = JSON.parse(json) as Partial<Region>
    return {
      vMin: typeof r.vMin === 'number' ? r.vMin : -1,
      vMax: typeof r.vMax === 'number' ? r.vMax : 1,
      aMin: typeof r.aMin === 'number' ? r.aMin : 0,
      aMax: typeof r.aMax === 'number' ? r.aMax : 1,
    }
  } catch {
    return { vMin: -1, vMax: 1, aMin: 0, aMax: 1 }
  }
}

function inRegion(v: number, a: number, r: Region): boolean {
  return v >= r.vMin && v <= r.vMax && a >= r.aMin && a <= r.aMax
}

export interface ConceptPassOptions {
  /** Path to the experience DB; missing/unreadable ⇒ clustering is a clean zero. */
  readonly experienceDbPath?: string
  readonly minSupport?: number
  readonly nowIso?: string
}

interface EpisodeSignature {
  readonly id: number
  readonly valence: number
  readonly arousal: number
  readonly wasted: boolean
}

function loadSignatures(experienceDbPath: string): EpisodeSignature[] {
  let db: Database.Database | null = null
  try {
    db = new DatabaseCtor(experienceDbPath, { readonly: true, fileMustExist: true })
    const rows = db
      .prepare(
        `SELECT id, affect_valence AS v, affect_arousal AS a, human_outcome AS outcome
           FROM retrieval_experience
          WHERE affect_valence IS NOT NULL AND affect_arousal IS NOT NULL
            AND human_outcome IS NOT NULL`,
      )
      .all() as Array<{ id: number; v: number; a: number; outcome: number }>
    return rows
      .filter((r) => Number.isFinite(r.v) && Number.isFinite(r.a) && Number.isFinite(r.outcome))
      .map((r) => ({ id: r.id, valence: r.v, arousal: r.a, wasted: r.outcome <= 0.4 }))
  } catch {
    return []
  } finally {
    db?.close()
  }
}

function cellOf(sig: EpisodeSignature): { key: string; region: Region } {
  const vBin = Math.min(
    VALENCE_BINS - 1,
    Math.max(0, Math.floor(((sig.valence + 1) / 2) * VALENCE_BINS)),
  )
  const aBin = Math.min(AROUSAL_BINS - 1, Math.max(0, Math.floor(sig.arousal * AROUSAL_BINS)))
  return {
    key: `v${vBin}-a${aBin}`,
    region: {
      vMin: -1 + (2 / VALENCE_BINS) * vBin,
      vMax: -1 + (2 / VALENCE_BINS) * (vBin + 1),
      aMin: (1 / AROUSAL_BINS) * aBin,
      aMax: (1 / AROUSAL_BINS) * (aBin + 1),
    },
  }
}

/**
 * One concept pass over the vault memory DB: ensure schema, ensure seeds,
 * cluster, merge-or-retire. Idempotent: the same corpus produces the same
 * rows, and re-running updates in place (version bumps only on change).
 * Never throws into the dream cycle.
 */
export function runAffectConcepts(
  db: Database.Database,
  options: ConceptPassOptions = {},
): ConceptStats {
  const minSupport = options.minSupport ?? CONCEPT_MIN_SUPPORT
  const nowIso = options.nowIso ?? new Date().toISOString()
  try {
    ensureAffectConceptsSchema(db)

    // 1. Seeds (INSERT OR IGNORE on the unique name ⇒ idempotent).
    const seedStmt = db.prepare(
      `INSERT OR IGNORE INTO affect_concepts
         (name, status, region, context, source, created_at, updated_at)
       VALUES (?, 'seed', ?, ?, 'seed', ?, ?)`,
    )
    let seedsEnsured = 0
    for (const seed of SEEDS) {
      const info = seedStmt.run(
        seed.name,
        JSON.stringify(seed.region),
        JSON.stringify(seed.context),
        nowIso,
        nowIso,
      )
      seedsEnsured += info.changes
    }

    // 2. Cluster settled, tagged episodes into grid cells.
    const signatures = options.experienceDbPath ? loadSignatures(options.experienceDbPath) : []
    const cells = new Map<string, { region: Region; n: number; waste: number; ids: number[] }>()
    for (const sig of signatures) {
      const { key, region } = cellOf(sig)
      const cell = cells.get(key) ?? { region, n: 0, waste: 0, ids: [] }
      cell.n += 1
      if (sig.wasted) cell.waste += 1
      if (cell.ids.length < CONCEPT_PROVENANCE_CAP) cell.ids.push(sig.id)
      cells.set(key, cell)
    }

    const existing = db.prepare('SELECT * FROM affect_concepts').all() as ConceptRow[]
    const namedRegions = existing
      .filter((c) => c.status === 'seed' || c.status === 'committed')
      .map((c) => parseRegion(c.region))
    const byName = new Map(existing.map((c) => [c.name, c]))

    const upsert = db.prepare(
      `INSERT INTO affect_concepts
         (name, status, region, context, support, provenance, source, created_at, updated_at)
       VALUES (@name, 'proposed', @region, @context, @support, @provenance, 'cluster', @now, @now)
       ON CONFLICT(name) DO UPDATE SET
         support = excluded.support,
         provenance = excluded.provenance,
         context = excluded.context,
         updated_at = excluded.updated_at,
         version = version + CASE WHEN support != excluded.support THEN 1 ELSE 0 END`,
    )
    const retire = db.prepare(
      `UPDATE affect_concepts SET status = 'retired', updated_at = ?
        WHERE name = ? AND status = 'proposed'`,
    )

    let proposed = 0
    let merged = 0
    let retired = 0

    for (const [key, cell] of cells) {
      const name = `unnamed-${key}`
      const prior = byName.get(name)
      const wasteRate = cell.n > 0 ? cell.waste / cell.n : 0
      const center = {
        v: (cell.region.vMin + cell.region.vMax) / 2,
        a: (cell.region.aMin + cell.region.aMax) / 2,
      }
      const covered = namedRegions.some((r) => inRegion(center.v, center.a, r))

      // Recurrence alone admits a cell (resolved tension 2): the waste rate
      // is recorded on the proposal as a property, never read as a gate.
      if (cell.n >= minSupport && !covered) {
        if (prior && prior.status === 'retired') continue // retirement is sticky; a human revives
        if (prior && prior.status === 'committed') continue // humans own committed rows
        upsert.run({
          name,
          region: JSON.stringify(cell.region),
          context: JSON.stringify({ cell: key, wasteRate: Number(wasteRate.toFixed(3)) }),
          support: cell.n,
          provenance: JSON.stringify(cell.ids),
          now: nowIso,
        })
        if (prior) merged += 1
        else proposed += 1
      } else if (prior && prior.status === 'proposed' && cell.n <= CONCEPT_RETIRE_FLOOR) {
        retired += retire.run(nowIso, name).changes
      }
    }

    // A proposal whose cell vanished entirely from the corpus decays too.
    for (const row of existing) {
      if (row.status !== 'proposed' || row.source !== 'cluster') continue
      const key = row.name.replace(/^unnamed-/, '')
      if (!cells.has(key)) retired += retire.run(nowIso, row.name).changes
    }

    // 3. Cap ACTIVE proposals: lowest support retired first.
    const active = db
      .prepare(
        `SELECT name FROM affect_concepts
          WHERE status = 'proposed' ORDER BY support DESC, name ASC`,
      )
      .all() as Array<{ name: string }>
    for (const overflow of active.slice(CONCEPT_ACTIVE_PROPOSAL_CAP)) {
      retired += retire.run(nowIso, overflow.name).changes
    }

    return { seedsEnsured, cellsExamined: cells.size, proposed, merged, retired }
  } catch {
    return { seedsEnsured: 0, cellsExamined: 0, proposed: 0, merged: 0, retired: 0 }
  }
}
