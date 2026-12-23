/**
 * The extension's `scns_memory_store` write path (#49).
 *
 * `indexVaultSync` writes chunks + FTS rows but cannot await the embedding
 * worker, and the injected briefing ranks by VECTOR similarity — so without
 * the awaited backfill a fresh memory was keyword-searchable (which masked
 * the gap) yet unbriefable until the throttled `memory-reindex` task ran,
 * up to ~20 minutes later. Awaiting the file-scoped backfill makes the
 * contract simple: if it stored, it's briefable.
 *
 * Degrades safely: an embedding failure must not turn a successful store
 * into an error. The memory is still stored and keyword-searchable, and the
 * scheduled re-index embeds it later — exactly the pre-fix behavior.
 * (One pre-existing exception to "stored ⇒ briefable": a store the indexer
 * classifies as low-signal is pruned to zero chunks and was never briefable.)
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import type Database from 'better-sqlite3'
import type { Vault } from './vault.js'
import { backfillEmbeddingsForFile } from './indexer.js'
import { logger } from '../shared/logger.js'

export interface MemoryStoreResult {
  readonly stored: boolean
  readonly key: string
}

export interface MemoryStoreDeps {
  readonly db: Database.Database
  readonly vault: Vault
  /** The broker's configured sync indexer (carries its entity-index options). */
  readonly indexVaultSync: (db: Database.Database, vault: Vault) => unknown
  /**
   * Called with the number of chunk vectors written when the store-time
   * backfill embedded something. The broker uses it as evidence that vectors
   * exist and the model works, and turns vector search on without waiting
   * for the next scheduled re-index. Observe-only: a throw is swallowed.
   */
  readonly onEmbedded?: (filled: number) => void
}

/** The store declined to replace an existing memory. Nothing was written. */
export class MemoryStoreRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MemoryStoreRefusedError'
  }
}

/** How many replaced versions of one memory are kept in `archive/replaced/`. */
export const REPLACED_COPIES_KEPT = 5

const REPLACED_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d{6}__(.*)$/
let replacedSequence = 0

/** The same test a deletion applies (memory-deletion.ts), so store protects what delete protects. */
const isPinned = (content: string): boolean => /^pinned:\s*true\s*$/m.test(content)

/**
 * Storing onto an existing key is how a tool edits a memory, so it gets the two guarantees a
 * delete already has: a pinned memory is left alone, and the text being replaced is kept.
 *
 * The copy goes to `archive/replaced/`, which the vault never lists or indexes: it is a
 * recovery record, not a memory. Only the newest {@link REPLACED_COPIES_KEPT} versions of a
 * memory are kept, so a key that is rewritten often cannot grow the archive without bound.
 *
 * Throws {@link MemoryStoreRefusedError} for a pinned memory. Call before the write.
 */
export function protectExistingMemory(vault: Vault, key: string, value: string): void {
  const existing = vault.read(key)
  if (!existing || existing.content === value) return
  if (isPinned(existing.content)) {
    throw new MemoryStoreRefusedError(
      `${key} is pinned: a pinned memory is not replaced by a store. Store under another key.`,
    )
  }
  const safeName = key.replace(/[\\/]/g, '__')
  const dir = join(vault.rootDir, 'archive', 'replaced')
  mkdirSync(dir, { recursive: true })
  const now = new Date()
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const sequence = String(replacedSequence++ % 1_000_000).padStart(6, '0')
  const header = [
    '<!-- scns-replaced',
    `originalPath: ${key}`,
    `replacedAt: ${now.toISOString()}`,
    `contentHash: ${createHash('sha256').update(existing.content, 'utf-8').digest('hex')}`,
    '-->',
    '',
  ].join('\n')
  writeFileSync(join(dir, `${stamp}-${sequence}__${safeName}`), header + existing.content, 'utf-8')

  const mine = readdirSync(dir)
    .filter((name) => REPLACED_NAME.exec(name)?.[1] === safeName)
    .sort()
  for (const name of mine.slice(0, Math.max(0, mine.length - REPLACED_COPIES_KEPT))) {
    rmSync(join(dir, name), { force: true })
  }
}

export function createMemoryStore(deps: MemoryStoreDeps): {
  store: (key: string, value: string) => Promise<MemoryStoreResult>
} {
  return {
    store: async (key: string, value: string): Promise<MemoryStoreResult> => {
      // Canonicalize BEFORE writing: the indexer records file_path as the
      // vault-relative POSIX path from listFiles(), so a non-canonical key
      // (`.\note.md`, `sub\note.md`, `a//b.md`) would write + index fine but
      // make the file-scoped backfill below match zero rows — silently
      // reopening the #49 gap. Backslash keys are a real shape on the
      // native-Windows work machine.
      const canonicalKey = posix.normalize(key.replace(/\\/g, '/'))
      protectExistingMemory(deps.vault, canonicalKey, value)
      deps.vault.write(canonicalKey, value)
      // Re-index after store so search sees new content immediately
      deps.indexVaultSync(deps.db, deps.vault)
      try {
        const filled = await backfillEmbeddingsForFile(deps.db, canonicalKey)
        if (filled > 0 && deps.onEmbedded) {
          try {
            deps.onEmbedded(filled)
          } catch {
            /* observe-only — a broken observer never fails a store */
          }
        }
      } catch (err) {
        logger.warn(
          { err, key: canonicalKey },
          'post-store embedding backfill failed — memory is stored and keyword-searchable, briefable after the next scheduled re-index',
        )
      }
      return { stored: true, key: canonicalKey }
    },
  }
}
