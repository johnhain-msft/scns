/**
 * Vector search was switched off from process start until the first
 * scheduled `memory-reindex` run (every 30 minutes), whatever was already on
 * disk. A broker that restarts, or a child broker woken after an idle reap,
 * therefore answered every natural-language prompt keyword-only, and FTS
 * returns nothing for a question whose words are not all in the memory. The
 * #49 store-path backfill wrote the vector, and nothing read it.
 *
 * `vectorSearchReadyFromDisk` is the startup probe that closes the gap: ready
 * when the two things a vector query needs are already on disk.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  vectorSearchReadyFromDisk,
  countStoredEmbeddings,
  listModelCache,
} from '../../../src/memory/vector-readiness.js'
import { resolveModelCacheDir } from '../../../src/memory/model-cache.js'
import { openMemoryDb, closeMemoryDb } from '../../../src/memory/db.js'

describe('vectorSearchReadyFromDisk', () => {
  it('is ready when a chunk vector and the model cache are both on disk', () => {
    expect(
      vectorSearchReadyFromDisk({
        countStoredEmbeddings: () => 12,
        listModelCache: () => ['fast-bge-small-en-v1.5'],
      }),
    ).toBe(true)
  })

  it('is not ready with no stored vectors — there is nothing for a query to match', () => {
    expect(
      vectorSearchReadyFromDisk({
        countStoredEmbeddings: () => 0,
        listModelCache: () => ['fast-bge-small-en-v1.5'],
      }),
    ).toBe(false)
  })

  it('is not ready without a model cache — embedding the query would download the model on a prompt', () => {
    expect(
      vectorSearchReadyFromDisk({
        countStoredEmbeddings: () => 12,
        listModelCache: () => [],
      }),
    ).toBe(false)
  })

  it('reads a failing probe as not ready instead of throwing', () => {
    expect(
      vectorSearchReadyFromDisk({
        countStoredEmbeddings: () => {
          throw new Error('no such table: chunk_embeddings')
        },
        listModelCache: () => ['x'],
      }),
    ).toBe(false)
    expect(
      vectorSearchReadyFromDisk({
        countStoredEmbeddings: () => 1,
        listModelCache: () => {
          throw new Error('EACCES')
        },
      }),
    ).toBe(false)
  })
})

describe('countStoredEmbeddings', () => {
  it('counts rows in chunk_embeddings of a real memory db', () => {
    const db = openMemoryDb(':memory:')
    try {
      expect(countStoredEmbeddings(db)).toBe(0)
    } finally {
      closeMemoryDb(db)
    }
  })
})

describe('listModelCache / resolveModelCacheDir', () => {
  let dir: string | null = null
  afterEach(() => {
    vi.unstubAllEnvs()
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  it('honours SCNS_EMBED_CACHE_DIR, the same override the embedding worker reads', () => {
    dir = mkdtempSync(join(tmpdir(), 'scns-model-cache-'))
    vi.stubEnv('SCNS_EMBED_CACHE_DIR', dir)
    expect(resolveModelCacheDir()).toBe(dir)
    expect(listModelCache()).toEqual([])
    mkdirSync(join(dir, 'fast-bge-small-en-v1.5'))
    writeFileSync(join(dir, 'fast-bge-small-en-v1.5', 'tokenizer.json'), '{}')
    expect(listModelCache()).toEqual(['fast-bge-small-en-v1.5'])
  })

  it('defaults to <package root>/local_cache', () => {
    vi.stubEnv('SCNS_EMBED_CACHE_DIR', '')
    expect(resolveModelCacheDir().replace(/\\/g, '/')).toMatch(/\/local_cache$/)
  })

  it('lists a missing cache directory as empty', () => {
    vi.stubEnv('SCNS_EMBED_CACHE_DIR', join(tmpdir(), 'scns-model-cache-does-not-exist'))
    expect(listModelCache()).toEqual([])
  })
})
