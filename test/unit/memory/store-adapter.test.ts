/**
 * Regression for #49 — a newly stored memory is invisible to the injected
 * briefing until the next scheduled re-index (up to ~20 min).
 *
 * `scns_memory_store` ran `indexVaultSync`, which writes chunks + FTS rows
 * but cannot await the embedding worker — so the new chunk had NO vector
 * embedding. Keyword search found it immediately (masking the gap), but the
 * injected briefing ranks by vector similarity, so a chunk with no embedding
 * can never be briefed until the throttled `memory-reindex` task runs.
 *
 * The fix: the store path awaits a FILE-SCOPED embedding backfill. File-
 * scoped, not the vault-wide `backfillEmbeddings`, so a pre-existing
 * unembedded backlog can never turn a store into the 60–90s ONNX sweep the
 * re-index cooldown exists to prevent. Contract: if it stored, it's
 * briefable — and an embedding failure degrades to today's behavior
 * (stored + keyword-searchable, embedded on the next scheduled re-index)
 * instead of failing the store.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type Database from 'better-sqlite3'

vi.mock('../../../src/memory/embeddings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/memory/embeddings.js')>()
  return {
    ...actual,
    generateEmbeddingsBatch: vi.fn(async (texts: readonly string[]) =>
      texts.map(() => ({ embedding: new Float32Array(384).fill(0.1), dimensions: 384 })),
    ),
  }
})

import { generateEmbeddingsBatch } from '../../../src/memory/embeddings.js'
import { openMemoryDb, closeMemoryDb } from '../../../src/memory/db.js'
import { createVault } from '../../../src/memory/vault.js'
import { indexVaultSync } from '../../../src/memory/indexer.js'
import {
  createMemoryStore,
  MemoryStoreRefusedError,
  REPLACED_COPIES_KEPT,
} from '../../../src/memory/store-adapter.js'

const mockBatch = vi.mocked(generateEmbeddingsBatch)

function embeddedChunkCounts(
  db: Database.Database,
  filePath: string,
): { chunks: number; embedded: number } {
  const chunks = (
    db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE file_path = ?').get(filePath) as {
      n: number
    }
  ).n
  const embedded = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM chunks c
         JOIN chunk_embeddings e ON e.chunk_id = c.id
         WHERE c.file_path = ?`,
      )
      .get(filePath) as { n: number }
  ).n
  return { chunks, embedded }
}

describe('memory store adapter — store → briefable contract (#49)', () => {
  let rootDir: string
  let db: Database.Database
  let vault: ReturnType<typeof createVault>
  let store: ReturnType<typeof createMemoryStore>['store']

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'scns-store-adapter-'))
    vault = createVault({ rootDir })
    db = openMemoryDb(':memory:')
    mockBatch.mockClear()
    ;({ store } = createMemoryStore({ db, vault, indexVaultSync }))
  })

  afterEach(() => {
    closeMemoryDb(db)
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('a stored memory has its vector embedding immediately — briefable, not just searchable', async () => {
    const result = await store('gap-canary.md', 'type: finding\nThe verification code is Zarquon.')

    expect(result).toEqual({ stored: true, key: 'gap-canary.md' })
    const { chunks, embedded } = embeddedChunkCounts(db, 'gap-canary.md')
    expect(chunks).toBeGreaterThan(0)
    expect(embedded).toBe(chunks)
  })

  it('scopes the awaited backfill to the stored file — a pre-existing backlog is left to the scheduled re-index', async () => {
    // A file indexed without embeddings (exactly what indexVaultSync produces).
    vault.write('backlog.md', 'An older memory that never got its embedding.')
    indexVaultSync(db, vault)
    mockBatch.mockClear()

    await store('fresh.md', 'A brand new memory.')

    const fresh = embeddedChunkCounts(db, 'fresh.md')
    expect(fresh.embedded).toBe(fresh.chunks)
    const backlog = embeddedChunkCounts(db, 'backlog.md')
    expect(backlog.chunks).toBeGreaterThan(0)
    expect(backlog.embedded).toBe(0)
    // And the embedding worker only ever saw the fresh file's chunks.
    for (const call of mockBatch.mock.calls) {
      for (const text of call[0]) {
        expect(text).not.toContain('older memory')
      }
    }
  })

  it('an embedding failure degrades to stored-but-not-yet-briefable, never a failed store', async () => {
    mockBatch.mockRejectedValueOnce(new Error('embedding worker unavailable'))

    const result = await store('degraded.md', 'Stored while the worker is down.')

    expect(result).toEqual({ stored: true, key: 'degraded.md' })
    const { chunks, embedded } = embeddedChunkCounts(db, 'degraded.md')
    expect(chunks).toBeGreaterThan(0)
    expect(embedded).toBe(0)
  })

  // The broker keeps vector search off until it has evidence that vectors
  // exist and the model works. A store that just embedded a chunk IS that
  // evidence; without this signal a fresh install stayed keyword-only until
  // the next scheduled re-index even though the vector was already written.
  it('reports a successful embed through onEmbedded', async () => {
    const onEmbedded = vi.fn()
    const signalling = createMemoryStore({ db, vault, indexVaultSync, onEmbedded })

    await signalling.store('signal.md', 'A memory whose vector is written at store time.')

    expect(onEmbedded).toHaveBeenCalledTimes(1)
    expect(onEmbedded.mock.calls[0]![0]).toBeGreaterThan(0)
  })

  it('does not report onEmbedded when the embedding failed', async () => {
    const onEmbedded = vi.fn()
    const signalling = createMemoryStore({ db, vault, indexVaultSync, onEmbedded })
    mockBatch.mockRejectedValueOnce(new Error('embedding worker unavailable'))

    const result = await signalling.store('quiet.md', 'Stored while the worker is down.')

    expect(result).toEqual({ stored: true, key: 'quiet.md' })
    expect(onEmbedded).not.toHaveBeenCalled()
  })

  it('a throwing onEmbedded never fails the store', async () => {
    const signalling = createMemoryStore({
      db,
      vault,
      indexVaultSync,
      onEmbedded: () => {
        throw new Error('observer bug')
      },
    })

    await expect(signalling.store('robust.md', 'Still stored.')).resolves.toEqual({
      stored: true,
      key: 'robust.md',
    })
  })

  it('canonicalizes a non-canonical key so the backfill still finds the indexed file', async () => {
    // The indexer records file_path as the canonical POSIX relative path, so
    // a verbatim `.\x.md` / `sub\x.md` / `a//b.md` key would index fine but
    // backfill nothing. Backslash keys are a real shape on native Windows.
    const dotted = await store('./dotted.md', 'Stored under a dotted relative key.')
    expect(dotted).toEqual({ stored: true, key: 'dotted.md' })
    const dottedCounts = embeddedChunkCounts(db, 'dotted.md')
    expect(dottedCounts.chunks).toBeGreaterThan(0)
    expect(dottedCounts.embedded).toBe(dottedCounts.chunks)

    const backslashed = await store('nested\\win.md', 'Stored under a backslashed key.')
    expect(backslashed).toEqual({ stored: true, key: 'nested/win.md' })
    const nestedCounts = embeddedChunkCounts(db, 'nested/win.md')
    expect(nestedCounts.chunks).toBeGreaterThan(0)
    expect(nestedCounts.embedded).toBe(nestedCounts.chunks)
  })

  it('a store to an index-excluded prefix (daily/) succeeds with nothing to embed', async () => {
    const result = await store('daily/2026-09-11.md', '**[telemetry]** excluded from the index.')

    expect(result).toEqual({ stored: true, key: 'daily/2026-09-11.md' })
    const { chunks, embedded } = embeddedChunkCounts(db, 'daily/2026-09-11.md')
    expect(chunks).toBe(0)
    expect(embedded).toBe(0)
  })

  it('is idempotent — re-storing the same key does not duplicate embedding rows', async () => {
    await store('twice.md', 'First version.')
    await store('twice.md', 'Second version, slightly longer than the first.')

    const { chunks, embedded } = embeddedChunkCounts(db, 'twice.md')
    expect(embedded).toBe(chunks)
  })
})

// A delete through the tools is a retire: the old text is kept and can be restored, and a
// pinned memory is left alone. A STORE onto an existing key had neither property — it replaced
// the file outright, pinned or not. Storing is how a tool edits memory, so it gets the same two
// guarantees.
describe('memory store adapter — replacing an existing memory', () => {
  let rootDir: string
  let db: Database.Database
  let vault: ReturnType<typeof createVault>
  let store: ReturnType<typeof createMemoryStore>['store']

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'scns-store-replace-'))
    vault = createVault({ rootDir })
    db = openMemoryDb(':memory:')
    ;({ store } = createMemoryStore({ db, vault, indexVaultSync }))
  })

  afterEach(() => {
    closeMemoryDb(db)
    rmSync(rootDir, { recursive: true, force: true })
  })

  const replacedDir = () => join(rootDir, 'archive', 'replaced')
  const copies = () => (existsSync(replacedDir()) ? readdirSync(replacedDir()).sort() : [])

  it('refuses to replace a pinned memory and leaves it byte for byte', async () => {
    const pinned = '---\nid: keep-1\npinned: true\n---\nNever deploy on a Friday.\n'
    vault.write('rules/deploy.md', pinned)
    await expect(store('rules/deploy.md', 'Deploy whenever.')).rejects.toBeInstanceOf(
      MemoryStoreRefusedError,
    )
    expect(vault.read('rules/deploy.md')!.content).toBe(pinned)
    expect(copies()).toEqual([])
  })

  it('keeps the previous text in archive/replaced/ before replacing an unpinned memory', async () => {
    await store('notes/port.md', 'The broker listens on 3456.')
    expect(copies()).toEqual([]) // a first store replaces nothing
    await store('notes/port.md', 'The broker listens on 4000.')

    expect(vault.read('notes/port.md')!.content).toBe('The broker listens on 4000.')
    const kept = copies()
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatch(/__notes__port\.md$/)
    const copy = readFileSync(join(replacedDir(), kept[0]!), 'utf-8')
    expect(copy).toContain('originalPath: notes/port.md')
    expect(copy.endsWith('The broker listens on 3456.')).toBe(true)
    // The copy is a recovery record, not a memory: it must not be indexed.
    expect(vault.listFiles().map((f) => f.path)).toEqual(['notes/port.md'])
  })

  it('writes no copy when the new text is identical', async () => {
    await store('notes/same.md', 'unchanged')
    await store('notes/same.md', 'unchanged')
    expect(copies()).toEqual([])
  })

  it('keeps only the newest copies of one memory, and never touches another memory’s copies', async () => {
    await store('notes/other.md', 'other v0')
    await store('notes/other.md', 'other v1')
    for (let i = 0; i <= REPLACED_COPIES_KEPT + 3; i++) await store('notes/busy.md', `version ${i}`)

    const busy = copies().filter((f) => f.endsWith('__notes__busy.md'))
    expect(busy).toHaveLength(REPLACED_COPIES_KEPT)
    const newest = readFileSync(join(replacedDir(), busy[busy.length - 1]!), 'utf-8')
    expect(newest.endsWith(`version ${REPLACED_COPIES_KEPT + 2}`)).toBe(true)
    expect(copies().filter((f) => f.endsWith('__notes__other.md'))).toHaveLength(1)
  })
})
