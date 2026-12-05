/**
 * The honest state preamble for the user-initiated ask channel (W3 of the
 * meta-graph work; the #108 concepts' first consumer).
 *
 * Reads the repository mood and the named affect concepts, and summarizes
 * them as a short, factual digest: where the mood sits, which blend corner
 * dominates, which named concepts the mood currently falls inside. This
 * digest appears ONLY on the user-initiated ask surface (`scns ask`, the
 * ask MCP tool, `GET /api/meta/graph/ask`); session injection keeps its
 * neutral-text contract untouched — a test pins that the extension context
 * route never carries any of this.
 *
 * Affect ROUTES, never grades: the digest describes state, it never ranks
 * memories, picks arms, or writes anything. Negative valence is reported as
 * a fact about recent history, not as "bad".
 */
import { existsSync } from 'node:fs'
import Database from 'better-sqlite3'

import { blendShares, type AffectShares } from './blend.js'

export interface AffectStateDigest {
  readonly mood: { readonly valence: number; readonly arousal: number }
  /** Quadrant word for the mood point, e.g. 'positive-calm', 'near-neutral'. */
  readonly region: string
  /** Dominant blend corner of the mood relative to NEUTRAL — the repo's
   *  standing disposition (relative to its own rest it would always be rest). */
  readonly dominantShare: keyof AffectShares
  readonly shares: AffectShares
  /** Named concepts (#108) whose region contains the current mood. */
  readonly activeConcepts: ReadonlyArray<string>
  readonly sessionsFolded: number
  readonly updatedAtMs: number
  readonly foldVersion: number
}

interface MoodRow {
  readonly mood_valence: number
  readonly mood_arousal: number
  readonly sessions_folded: number
  readonly updated_at_ms: number
  readonly fold_version: number
}

interface ConceptRow {
  readonly name: string
  readonly region: string
  readonly status: string
}

function regionWord(v: number, a: number): string {
  if (Math.abs(v) < 0.05 && a < 0.15) return 'near-neutral'
  const valenceWord = v >= 0 ? 'positive' : 'negative'
  const arousalWord = a >= 0.35 ? 'activated' : 'calm'
  return `${valenceWord}-${arousalWord}`
}

function dominantOf(shares: AffectShares): keyof AffectShares {
  const entries = Object.entries(shares) as Array<[keyof AffectShares, number]>
  entries.sort((x, y) => y[1] - x[1])
  return entries[0]![0]
}

function moodInsideRegion(v: number, a: number, regionJson: string): boolean {
  try {
    const r = JSON.parse(regionJson) as {
      vMin?: number
      vMax?: number
      aMin?: number
      aMax?: number
    }
    return v >= (r.vMin ?? -1) && v <= (r.vMax ?? 1) && a >= (r.aMin ?? 0) && a <= (r.aMax ?? 1)
  } catch {
    return false
  }
}

/**
 * Read the digest from the broker's own DB (mood) and the vault (concepts).
 * Null whenever the affect layer has never run here — absent tables, absent
 * row, absent vault file all degrade to null, never a throw.
 */
export function readAffectStateDigest(
  brokerDb: Database.Database,
  vaultDbPath: string,
): AffectStateDigest | null {
  let mood: MoodRow | undefined
  try {
    mood = brokerDb
      .prepare(
        `SELECT mood_valence, mood_arousal, sessions_folded, updated_at_ms, fold_version
         FROM affect_repo_state WHERE id = 1`,
      )
      .get() as MoodRow | undefined
  } catch {
    return null // table absent — affect never enabled on this broker
  }
  if (!mood) return null

  const v = mood.mood_valence
  const a = mood.mood_arousal
  const shares = blendShares(v, a, 0)

  const activeConcepts: string[] = []
  if (existsSync(vaultDbPath)) {
    let vault: InstanceType<typeof Database> | null = null
    try {
      vault = new Database(vaultDbPath, { readonly: true, fileMustExist: true })
      const rows = vault
        .prepare(
          "SELECT name, region, status FROM affect_concepts WHERE status != 'retired' ORDER BY name",
        )
        .all() as ConceptRow[]
      for (const row of rows) {
        if (moodInsideRegion(v, a, row.region)) activeConcepts.push(row.name)
      }
    } catch {
      /* concepts unavailable — digest still useful without them */
    } finally {
      vault?.close()
    }
  }

  return {
    mood: { valence: v, arousal: a },
    region: regionWord(v, a),
    dominantShare: dominantOf(shares),
    shares,
    activeConcepts,
    sessionsFolded: mood.sessions_folded,
    updatedAtMs: mood.updated_at_ms,
    foldVersion: mood.fold_version,
  }
}
