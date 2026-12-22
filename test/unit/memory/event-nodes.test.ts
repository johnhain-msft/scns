/**
 * WS-1 event/outcome substrate — STORAGE (writer + readers) unit tests.
 *
 * Proves the writer persists {@link EventNodeRecord}s as first-class, RETRIEVABLE nodes the proven
 * pipeline consumes (facts-as-chunks at chunk_index >= EVENT_CHUNK_INDEX_BASE under synthetic
 * event-nodes/* paths, + FTS row + embedding row), records the first-class τ / D→A→O sidecar,
 * is IDEMPOTENT (re-writing the same event_keys inserts 0), CASCADEs the sidecar when its chunk is
 * deleted, and that the WS-2b candidate build yields NARRATABLE (not low-signal) candidates.
 *
 * A deterministic STUB embedder is injected so the test never forks the fastembed worker.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type Database from 'better-sqlite3'
import {
  openMemoryDb,
  closeMemoryDb,
  EVENT_CHUNK_INDEX_BASE,
  EVENT_NODE_PATH_PREFIX,
} from '../../../src/memory/db.js'
import { EMBEDDING_DIMENSIONS } from '../../../src/memory/db.js'
import { isLowSignalContent } from '../../../src/memory/causal-edges.js'
import {
  writeEventNodes,
  countEventNodes,
  listEventNodes,
  buildEventCausalCandidates,
  annotateEventNodeAffect,
  ensureEventNodesSchema,
  markEventNodeResolved,
  readEventNodeAffect,
  type EventNodeRecord,
  type EmbedBatchFn,
} from '../../../src/memory/event-nodes.js'
import DatabaseCtor from 'better-sqlite3'

/** Deterministic stub embedder — one zero-vector per text; never touches the fastembed worker. */
const stubEmbed: EmbedBatchFn = async (texts) =>
  texts.map(() => ({
    embedding: new Float32Array(EMBEDDING_DIMENSIONS),
    dimensions: EMBEDDING_DIMENSIONS,
  }))

/** Two auto-merger broker decisions (τ-consecutive) + one dream-daemon outcome — all narratable. */
const RECORDS: EventNodeRecord[] = [
  {
    eventKey: 'ek-qg-1',
    tau: '2026-02-01T00:00:00Z',
    entity: 'auto-merger',
    kind: 'broker-decision',
    decision: 'quality-gate review',
    action: 'branch feat-x',
    outcome: 'failed (build-failed), score 0',
    content:
      'On 2026-02-01T00:00:00Z, the broker quality-gate review — branch feat-x: failed (build-failed), score 0.',
    sourceRef: 'events#1',
  },
  {
    eventKey: 'ek-merge-2',
    tau: '2026-02-01T00:00:10Z',
    entity: 'auto-merger',
    kind: 'broker-decision',
    decision: 'auto-merge',
    action: 'branch feat-x',
    outcome: 'merged (abcdef12)',
    content: 'On 2026-02-01T00:00:10Z, the broker auto-merge — branch feat-x: merged (abcdef12).',
    sourceRef: 'events#2',
  },
  {
    eventKey: 'ek-out-3',
    tau: '2026-03-01T09:00:00Z',
    entity: 'dream-daemon',
    kind: 'proposal-outcome',
    decision: 'self-improvement proposal "Consolidate sessions tier" [seed-a]',
    action: null,
    outcome: 'verdict: merged',
    content:
      'On 2026-03-01T09:00:00Z, self-improvement proposal "Consolidate sessions tier" [seed-a] targeting dream-daemon — verdict: merged.',
    sourceRef: 'proposal_outcomes#1',
  },
]

describe('event-nodes :: writeEventNodes', () => {
  let db: Database.Database
  beforeEach(() => {
    db = openMemoryDb(':memory:')
  })
  afterEach(() => closeMemoryDb(db))

  it('stores event nodes AS chunks (>= EVENT_CHUNK_INDEX_BASE, under event-nodes/*) + sidecar rows', async () => {
    const stats = await writeEventNodes(db, RECORDS, { embed: stubEmbed, rebuildEdges: false })
    expect(stats).toEqual({ considered: 3, written: 3, skippedExisting: 0, embeddingsWritten: 3 })

    const chunkRows = db
      .prepare(
        `SELECT file_path AS filePath, chunk_index AS chunkIndex FROM chunks
          WHERE chunk_index >= ? ORDER BY file_path, chunk_index`,
      )
      .all(EVENT_CHUNK_INDEX_BASE) as Array<{ filePath: string; chunkIndex: number }>
    expect(chunkRows).toHaveLength(3)
    for (const r of chunkRows) {
      expect(r.filePath.startsWith(EVENT_NODE_PATH_PREFIX)).toBe(true)
      expect(r.chunkIndex).toBeGreaterThanOrEqual(EVENT_CHUNK_INDEX_BASE)
    }
    // The two broker decisions share one synthetic file with disjoint indices 2e6, 2e6+1.
    const brokerIdx = chunkRows
      .filter((r) => r.filePath === `${EVENT_NODE_PATH_PREFIX}broker.md`)
      .map((r) => r.chunkIndex)
      .sort((a, b) => a - b)
    expect(brokerIdx).toEqual([EVENT_CHUNK_INDEX_BASE, EVENT_CHUNK_INDEX_BASE + 1])

    // Sidecar rows exist for every event node, with the first-class τ preserved.
    const counts = countEventNodes(db)
    expect(counts.total).toBe(3)
    expect(counts.byKind).toEqual({ 'broker-decision': 2, 'proposal-outcome': 1 })
  })

  it('makes each event node RETRIEVABLE (FTS MATCH hit + embedding row)', async () => {
    await writeEventNodes(db, RECORDS, { embed: stubEmbed, rebuildEdges: false })

    // FTS: a distinctive token ('quality', only in the QG node) resolves to that event-node chunk.
    const ftsHits = db
      .prepare(`SELECT rowid AS chunkId FROM chunks_fts WHERE chunks_fts MATCH 'quality'`)
      .all() as Array<{ chunkId: number }>
    expect(ftsHits).toHaveLength(1)
    const hitIdx = db
      .prepare('SELECT chunk_index AS ci FROM chunks WHERE id = ?')
      .get(ftsHits[0]!.chunkId) as { ci: number }
    expect(hitIdx.ci).toBeGreaterThanOrEqual(EVENT_CHUNK_INDEX_BASE)

    // Every event-node chunk has a vector row (only event nodes exist here ⇒ exactly 3).
    const embRows = db.prepare('SELECT COUNT(*) AS n FROM chunk_embeddings').get() as { n: number }
    expect(embRows.n).toBe(3)
  })

  it('is IDEMPOTENT: re-writing the same event_keys inserts 0 new nodes (convergence)', async () => {
    const first = await writeEventNodes(db, RECORDS, { embed: stubEmbed, rebuildEdges: false })
    expect(first.written).toBe(3)

    const chunksBefore = (db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n
    const second = await writeEventNodes(db, RECORDS, { embed: stubEmbed, rebuildEdges: false })
    expect(second).toEqual({ considered: 3, written: 0, skippedExisting: 3, embeddingsWritten: 0 })
    const chunksAfter = (db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n
    expect(chunksAfter).toBe(chunksBefore) // no duplicate chunks on the 2nd pass
    expect(countEventNodes(db).total).toBe(3)
  })

  it('CASCADEs the sidecar row when the underlying chunk is deleted', async () => {
    await writeEventNodes(db, RECORDS, { embed: stubEmbed, rebuildEdges: false })
    const target = db
      .prepare('SELECT chunk_id AS chunkId FROM event_nodes ORDER BY chunk_id ASC LIMIT 1')
      .get() as { chunkId: number }

    db.prepare('DELETE FROM chunks WHERE id = ?').run(target.chunkId)

    const remaining = db
      .prepare('SELECT COUNT(*) AS n FROM event_nodes WHERE chunk_id = ?')
      .get(target.chunkId) as { n: number }
    expect(remaining.n).toBe(0) // ON DELETE CASCADE dropped the sidecar
    expect(countEventNodes(db).total).toBe(2)
  })

  it('listEventNodes returns nodes joined to content, sorted ascending by τ', async () => {
    await writeEventNodes(db, RECORDS, { embed: stubEmbed, rebuildEdges: false })
    const listed = listEventNodes(db)
    expect(listed).toHaveLength(3)
    expect(listed[0]!.tau).toBe('2026-02-01T00:00:00Z')
    expect(listed[listed.length - 1]!.tau).toBe('2026-03-01T09:00:00Z')
    expect(listed[0]!.content).toContain('quality-gate review')
  })

  it('buildEventCausalCandidates yields NARRATABLE (not low-signal) candidates over the substrate', async () => {
    await writeEventNodes(db, RECORDS, { embed: stubEmbed, rebuildEdges: false })
    const candidates = buildEventCausalCandidates(db)
    // Only auto-merger has ≥2 τ-consecutive nodes ⇒ exactly one (cause→effect) candidate.
    expect(candidates).toHaveLength(1)
    const c = candidates[0]!
    expect(c.entity).toBe('auto-merger')
    expect(c.causeContent).toContain('quality-gate review')
    expect(c.effectContent).toContain('auto-merge')
    // The whole point of WS-1: candidates are narratable events, NOT mid-word telemetry fragments.
    expect(isLowSignalContent(c.causeContent)).toBe(false)
    expect(isLowSignalContent(c.effectContent)).toBe(false)
  })

  it('does not write when given no records (do-no-harm)', async () => {
    const stats = await writeEventNodes(db, [], { embed: stubEmbed, rebuildEdges: false })
    expect(stats).toEqual({ considered: 0, written: 0, skippedExisting: 0, embeddingsWritten: 0 })
    expect(countEventNodes(db).total).toBe(0)
  })
})

// ── #114 — affect tagging + re-appraisal marks ──────────────────────

describe('event-nodes :: #114 affect tagging and resolution', () => {
  let db: Database.Database
  beforeEach(() => {
    db = openMemoryDb(':memory:')
  })
  afterEach(() => closeMemoryDb(db))

  const SAMPLE = { valence: -0.6, arousal: 0.7, capturedAtMs: 1_700_000_000_000, foldVersion: 2 }

  async function writeOne(affect?: EventNodeRecord['affect']): Promise<void> {
    const record: EventNodeRecord = { ...RECORDS[0]!, ...(affect ? { affect } : {}) }
    await writeEventNodes(db, [record], { embed: stubEmbed, rebuildEdges: false })
  }

  it('the writer stamps state-at-capture when the producer has one', async () => {
    await writeOne(SAMPLE)
    const read = readEventNodeAffect(db, 'ek-qg-1')
    expect(read).toEqual({
      valence: -0.6,
      arousal: 0.7,
      capturedAtMs: 1_700_000_000_000,
      foldVersion: 2,
      resolvedAt: null,
    })
  })

  it('a record without a sample stays untagged (never recorded ≠ neutral)', async () => {
    await writeOne()
    expect(readEventNodeAffect(db, 'ek-qg-1')).toBeNull()
  })

  it('annotateEventNodeAffect is first-write-wins', async () => {
    await writeOne()
    expect(annotateEventNodeAffect(db, 'ek-qg-1', SAMPLE)).toBe(true)
    expect(annotateEventNodeAffect(db, 'ek-qg-1', { ...SAMPLE, valence: 0.9, arousal: 0.1 })).toBe(
      false,
    )
    expect(readEventNodeAffect(db, 'ek-qg-1')!.valence).toBe(-0.6)
    // junk samples and unknown nodes are refused, never thrown
    expect(annotateEventNodeAffect(db, 'ek-qg-1', { ...SAMPLE, valence: NaN })).toBe(false)
    expect(annotateEventNodeAffect(db, 'no-such-node', SAMPLE)).toBe(false)
  })

  it('resolution keeps valence, releases arousal on read, and is idempotent', async () => {
    await writeOne(SAMPLE)
    expect(markEventNodeResolved(db, 'ek-qg-1', '2026-03-01T00:00:00Z')).toBe(true)
    const resolved = readEventNodeAffect(db, 'ek-qg-1')!
    expect(resolved.valence).toBe(-0.6) // the memory stays unpleasant
    expect(resolved.arousal).toBe(0) // ...but calm: a lesson learned
    expect(resolved.resolvedAt).toBe('2026-03-01T00:00:00Z')
    // a second re-appraisal pass changes nothing
    expect(markEventNodeResolved(db, 'ek-qg-1', '2026-04-01T00:00:00Z')).toBe(false)
    expect(readEventNodeAffect(db, 'ek-qg-1')!.resolvedAt).toBe('2026-03-01T00:00:00Z')
    // the stored capture sample itself was never rewritten
    const raw = db
      .prepare('SELECT affect_arousal FROM event_nodes WHERE event_key = ?')
      .get('ek-qg-1') as { affect_arousal: number }
    expect(raw.affect_arousal).toBe(0.7)
  })

  it('ensureEventNodesSchema upgrades a pre-#114 table additively and idempotently', () => {
    const bare = new DatabaseCtor(':memory:')
    bare.exec(`
      CREATE TABLE event_nodes (
        chunk_id    INTEGER PRIMARY KEY,
        event_key   TEXT NOT NULL UNIQUE,
        tau         TEXT NOT NULL,
        entity      TEXT,
        kind        TEXT NOT NULL,
        decision    TEXT,
        action      TEXT,
        outcome     TEXT,
        source_ref  TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `)
    bare
      .prepare(
        `INSERT INTO event_nodes (chunk_id, event_key, tau, kind, source_ref)
         VALUES (1, 'old-node', '2026-01-01T00:00:00Z', 'broker-decision', 'events#1')`,
      )
      .run()
    ensureEventNodesSchema(bare)
    ensureEventNodesSchema(bare)
    const cols = (bare.prepare("PRAGMA table_info('event_nodes')").all() as { name: string }[]).map(
      (c) => c.name,
    )
    for (const col of [
      'entities',
      'affect_valence',
      'affect_arousal',
      'affect_captured_at',
      'affect_fold_version',
      'resolved_at',
    ]) {
      expect(cols).toContain(col)
    }
    // the pre-upgrade row survived, untagged
    expect(readEventNodeAffect(bare, 'old-node')).toBeNull()
    bare.close()
  })
})
