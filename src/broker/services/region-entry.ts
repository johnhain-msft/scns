/**
 * State-region entry (#108 concepts earning routing keep) — the third
 * situational-recall trigger seam, DARK: nothing wires it yet. The
 * producer (the hook fold noticing the state crossing into a named
 * region) lands with activation; this module is the pure half it will
 * call, built and tested first so the semantics are pinned before any
 * producer exists (same discipline as the #114 replay ordering).
 *
 * Doctrine (docs/affect-invariants.md, invariant 1): using the state to
 * decide WHEN to recall a lesson is routing, and routing is exactly what
 * the affect layer is for. A region ARMS the trigger only on recorded
 * outcome evidence — the cluster's waste rate, a recorded property since
 * the de-gating — never on the region's sign: a named negative-calm
 * region with clean outcomes pages nobody.
 */

import type Database from 'better-sqlite3'
import type { SituationPoint } from './failure-recall.js'

/** A named region of the valence/arousal plane, with its outcome record. */
export interface NamedStateRegion {
  readonly name: string
  readonly vMin: number
  readonly vMax: number
  readonly aMin: number
  readonly aMax: number
  /** Recorded waste rate of the region's episodes; null when the concept
   *  carries no outcome record (signal-defined seeds). */
  readonly wasteRate: number | null
}

/** A region pages memory only on recorded waste evidence at least this
 *  strong. This is a ROUTING threshold (when to recall), not a memory
 *  grade — the lessons it surfaces are ranked by distance alone. */
export const REGION_TRIGGER_WASTE_EVIDENCE_FLOOR = 0.6

function inRegion(p: SituationPoint, r: NamedStateRegion): boolean {
  return p.valence >= r.vMin && p.valence <= r.vMax && p.arousal >= r.aMin && p.arousal <= r.aMax
}

/**
 * The entry edge: the state is inside `region` NOW and was not before.
 * A first reading (prev null) inside a region counts as an entry — the
 * session woke up there. Returns the first entered region in input order
 * (callers pass a stable order), or null.
 */
export function detectRegionEntry(
  prev: SituationPoint | null,
  next: SituationPoint,
  regions: readonly NamedStateRegion[],
): NamedStateRegion | null {
  for (const region of regions) {
    if (inRegion(next, region) && (prev === null || !inRegion(prev, region))) {
      return region
    }
  }
  return null
}

/** Whether an entered region arms the situational-recall trigger. */
export function regionEntryArmsRecall(region: NamedStateRegion): boolean {
  return region.wasteRate !== null && region.wasteRate >= REGION_TRIGGER_WASTE_EVIDENCE_FLOOR
}

interface ConceptRow {
  readonly name: string
  readonly status: string
  readonly region: string
  readonly context: string | null
}

/**
 * The NAMED vocabulary: seeds and human-committed concepts (proposals are
 * unnamed by definition). Waste rate comes from the cluster's recorded
 * context property when present. Tolerates a missing table or junk JSON —
 * no regions is a clean empty, never a throw.
 */
export function loadNamedStateRegions(db: Database.Database): readonly NamedStateRegion[] {
  try {
    const rows = db
      .prepare(
        `SELECT name, status, region, context FROM affect_concepts
          WHERE status IN ('seed', 'committed') ORDER BY name`,
      )
      .all() as ConceptRow[]
    const regions: NamedStateRegion[] = []
    for (const row of rows) {
      try {
        const r = JSON.parse(row.region) as Partial<Record<string, number>>
        let wasteRate: number | null = null
        if (row.context) {
          const ctx = JSON.parse(row.context) as { wasteRate?: unknown }
          if (typeof ctx.wasteRate === 'number' && Number.isFinite(ctx.wasteRate)) {
            wasteRate = ctx.wasteRate
          }
        }
        regions.push({
          name: row.name,
          vMin: typeof r['vMin'] === 'number' ? r['vMin'] : -1,
          vMax: typeof r['vMax'] === 'number' ? r['vMax'] : 1,
          aMin: typeof r['aMin'] === 'number' ? r['aMin'] : 0,
          aMax: typeof r['aMax'] === 'number' ? r['aMax'] : 1,
          wasteRate,
        })
      } catch {
        // one junk row never hides the rest
      }
    }
    return regions
  } catch {
    return []
  }
}
