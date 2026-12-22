/**
 * Affect re-appraisal (#114, dream slow path) — prioritized replay order
 * against a fixture with known gaps, and the resolution sweep: lesson-
 * linked unpleasant episodes resolve (idempotently), everything else is
 * untouched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type Database from 'better-sqlite3'
import DatabaseCtor from 'better-sqlite3'
import { openMemoryDb, closeMemoryDb, EMBEDDING_DIMENSIONS } from '../../../src/memory/db.js'
import {
  writeEventNodes,
  readEventNodeAffect,
  type EventNodeRecord,
  type EmbedBatchFn,
} from '../../../src/memory/event-nodes.js'
import {
  orderEpisodesBySurprise,
  runAffectReappraisal,
  type GapEpisode,
} from '../../../src/dream/affect-reappraisal.js'

const stubEmbed: EmbedBatchFn = async (texts) =>
  texts.map(() => ({
    embedding: new Float32Array(EMBEDDING_DIMENSIONS),
    dimensions: EMBEDDING_DIMENSIONS,
  }))

describe('orderEpisodesBySurprise — prioritized replay (fixture with known gaps)', () => {
  it('gap<0 first, then surprise, deterministic tie-break, junk dropped', () => {
    const episodes: GapEpisode[] = [
      // felt fine, settled waste: gap (-0.6) - 0.5 = -1.1 — overconfident
      { id: 1, duringValence: 0.5, settledOutcome: 0.2 },
      // felt bad, settled accepted: gap 1.0 - (-0.7) = +1.7 — the biggest
      // SURPRISE, but pessimistic: calibration info, replays after gap<0
      { id: 2, duringValence: -0.7, settledOutcome: 1.0 },
      // reading matched outcome: gap 0
      { id: 3, duringValence: -0.6, settledOutcome: 0.2 },
      // same surprise as id 1 — older id wins the tie
      { id: 4, duringValence: 0.5, settledOutcome: 0.2 },
      // junk outcome: no gap, dropped
      { id: 5, duringValence: 0.5, settledOutcome: NaN },
    ]
    const ordered = orderEpisodesBySurprise(episodes)
    // Resolved tension 1 (docs/affect-invariants.md): "felt fine, was waste"
    // is the more valuable replay — the gap SIGN leads, |gap| orders within.
    expect(ordered.map((e) => e.id)).toEqual([1, 4, 2, 3])
    expect(ordered[0]!.gap).toBeLessThan(0)
    expect(ordered[0]!.surprise).toBeCloseTo(1.1, 10)
    expect(ordered[2]!.surprise).toBeCloseTo(1.7, 10)
    expect(ordered[3]!.surprise).toBeCloseTo(0, 10)
  })

  it('a smaller overconfident gap still replays before a larger pessimistic one', () => {
    const ordered = orderEpisodesBySurprise([
      // pessimistic, huge surprise (gap +1.7)
      { id: 1, duringValence: -0.7, settledOutcome: 1.0 },
      // overconfident, modest surprise (gap -0.5)
      { id: 2, duringValence: 0.3, settledOutcome: 0.4 },
    ])
    expect(ordered.map((e) => e.id)).toEqual([2, 1])
  })

  it('an empty or all-junk corpus orders to nothing', () => {
    expect(orderEpisodesBySurprise([])).toEqual([])
    expect(orderEpisodesBySurprise([{ id: 1, duringValence: NaN, settledOutcome: 0.5 }])).toEqual(
      [],
    )
  })
})

describe('runAffectReappraisal — the resolution sweep', () => {
  let db: Database.Database
  beforeEach(() => {
    db = openMemoryDb(':memory:')
  })
  afterEach(() => closeMemoryDb(db))

  function node(key: string, affect?: EventNodeRecord['affect']): EventNodeRecord {
    return {
      eventKey: key,
      tau: '2026-02-01T00:00:00Z',
      entity: 'auto-merger',
      kind: 'broker-decision',
      decision: 'quality-gate review',
      action: `branch ${key}`,
      outcome: 'failed (build-failed), score 0',
      content: `On 2026-02-01, the broker quality-gate review — branch ${key}: failed.`,
      sourceRef: `events#${key}`,
      ...(affect ? { affect } : {}),
    }
  }

  function chunkIdOf(eventKey: string): number {
    return (
      db.prepare('SELECT chunk_id AS id FROM event_nodes WHERE event_key = ?').get(eventKey) as {
        id: number
      }
    ).id
  }

  /** A lesson chunk under a lesson tier, edge-linked to the given chunk. */
  function linkLesson(chunkId: number, filePath: string): void {
    db.prepare(
      'INSERT OR IGNORE INTO vault_files (path, mtime_ms, size_bytes) VALUES (?, 0, 0)',
    ).run(filePath)
    const res = db
      .prepare(
        `INSERT INTO chunks (file_path, chunk_index, content, start_offset, end_offset, token_count)
         VALUES (?, 0, 'Don''t rerun a failed gate without reading the log.', 0, 10, 5)`,
      )
      .run(filePath)
    db.prepare(
      `INSERT INTO memory_edges (src_chunk, edge_type, dst_chunk, weight, source)
       VALUES (?, 'causal', ?, 1.0, 'llm')`,
    ).run(chunkId, Number(res.lastInsertRowid))
  }

  const UNPLEASANT = {
    valence: -0.7,
    arousal: 0.8,
    capturedAtMs: 1_700_000_000_000,
    foldVersion: 2,
  }

  it('resolves lesson-linked unpleasant episodes; leaves everything else untouched', async () => {
    await writeEventNodes(
      db,
      [
        node('linked', UNPLEASANT),
        node('unlinked', { ...UNPLEASANT, arousal: 0.5 }),
        node('pleasant', { ...UNPLEASANT, valence: 0.5 }),
        node('untagged'),
      ],
      { embed: stubEmbed, rebuildEdges: false },
    )
    linkLesson(chunkIdOf('linked'), 'negative/lesson-a.md')

    const stats = runAffectReappraisal(db, '2026-03-01T00:00:00Z')
    // pleasant + untagged are not candidates at all
    expect(stats).toEqual({ considered: 2, resolved: 1 })
    expect(readEventNodeAffect(db, 'linked')).toMatchObject({
      valence: -0.7,
      arousal: 0, // released on read
      resolvedAt: '2026-03-01T00:00:00Z',
    })
    expect(readEventNodeAffect(db, 'unlinked')!.resolvedAt).toBeNull()
    expect(readEventNodeAffect(db, 'pleasant')!.resolvedAt).toBeNull()
  })

  it('is idempotent: a second pass over resolved episodes changes nothing', async () => {
    await writeEventNodes(db, [node('linked', UNPLEASANT)], {
      embed: stubEmbed,
      rebuildEdges: false,
    })
    linkLesson(chunkIdOf('linked'), 'lessons/gate.md')

    expect(runAffectReappraisal(db, '2026-03-01T00:00:00Z').resolved).toBe(1)
    const second = runAffectReappraisal(db, '2026-04-01T00:00:00Z')
    expect(second).toEqual({ considered: 0, resolved: 0 })
    expect(readEventNodeAffect(db, 'linked')!.resolvedAt).toBe('2026-03-01T00:00:00Z')
  })

  it('works the still-open problems first: highest arousal within the cap', async () => {
    await writeEventNodes(
      db,
      [node('calm', { ...UNPLEASANT, arousal: 0.2 }), node('activated', UNPLEASANT)],
      { embed: stubEmbed, rebuildEdges: false },
    )
    linkLesson(chunkIdOf('calm'), 'negative/a.md')
    linkLesson(chunkIdOf('activated'), 'negative/b.md')

    const stats = runAffectReappraisal(db, '2026-03-01T00:00:00Z', { maxNodes: 1 })
    expect(stats).toEqual({ considered: 1, resolved: 1 })
    expect(readEventNodeAffect(db, 'activated')!.resolvedAt).not.toBeNull()
    expect(readEventNodeAffect(db, 'calm')!.resolvedAt).toBeNull()
  })

  it('an edge to a non-lesson tier does not resolve', async () => {
    await writeEventNodes(db, [node('linked', UNPLEASANT)], {
      embed: stubEmbed,
      rebuildEdges: false,
    })
    linkLesson(chunkIdOf('linked'), 'daily/2026-02-01.md')
    expect(runAffectReappraisal(db, '2026-03-01T00:00:00Z')).toEqual({
      considered: 1,
      resolved: 0,
    })
  })

  it('a partial schema is a clean zero, never a throw', () => {
    const bare = new DatabaseCtor(':memory:')
    expect(runAffectReappraisal(bare, '2026-03-01T00:00:00Z')).toEqual({
      considered: 0,
      resolved: 0,
    })
    bare.close()
  })
})
