/**
 * Startup probe: may hybrid search use its vector half before this process
 * has run its first scheduled re-index?
 *
 * The broker deliberately does NOT backfill embeddings at startup (ONNX
 * inference over a whole vault saturates every core). It used to follow that
 * with "so vector search is off until the `memory-reindex` task runs" — up to
 * 30 minutes — which does not follow: the vectors written by earlier runs,
 * and by the store-path backfill (#49), are already in `chunk_embeddings`,
 * and embedding one query is cheap. Keyword-only search returns nothing for a
 * natural-language prompt whose words are not all in the memory, so for that
 * window a restarted broker, or a child broker woken after an idle reap,
 * injected no briefing at all.
 *
 * Ready means both things a vector query needs are on disk already:
 *  - at least one stored chunk vector (otherwise there is nothing to match);
 *  - a model cache (otherwise embedding the query would start a model
 *    download on a prompt; the search budget would time out and fall back to
 *    keyword anyway).
 *
 * Chunks indexed since the last backfill simply have no vector yet; hybrid
 * search already merges vector and keyword results, so they stay reachable by
 * keyword exactly as they are between two scheduled re-indexes.
 */
import { readdirSync } from 'node:fs'
import type Database from 'better-sqlite3'

import { resolveModelCacheDir } from './model-cache.js'

export interface VectorReadinessProbes {
  readonly countStoredEmbeddings: () => number
  readonly listModelCache: () => readonly string[]
}

/** Never throws: a failing probe reads as "not ready", the previous default. */
export function vectorSearchReadyFromDisk(probes: VectorReadinessProbes): boolean {
  try {
    return probes.countStoredEmbeddings() > 0 && probes.listModelCache().length > 0
  } catch {
    return false
  }
}

export function countStoredEmbeddings(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM chunk_embeddings').get() as { n: number }).n
}

/** Entries of the model cache directory; empty when it does not exist. */
export function listModelCache(): readonly string[] {
  try {
    return readdirSync(resolveModelCacheDir())
  } catch {
    return []
  }
}
