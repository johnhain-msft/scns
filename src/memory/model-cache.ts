/**
 * Where the fastembed model cache lives on disk.
 *
 * One definition, shared by the embedding worker (which hands it to
 * fastembed) and by the broker's startup readiness probe (which only looks
 * at it), so the two can never disagree about which directory counts.
 */
import { fileURLToPath } from 'node:url'

/**
 * Absolute on-disk location of the fastembed model cache.
 *
 * fastembed defaults `cacheDir` to the relative path `local_cache`, which
 * resolves against `process.cwd()`. That silently breaks any process started
 * from a different directory: the meta-broker runs children from `dist/`, so
 * they looked for `dist/local_cache`, missed the package-root cache, and
 * re-downloaded the model — a truncated download then left the cache without
 * `tokenizer.json`, permanently failing every embed with a non-zero exit.
 *
 * Resolving from `import.meta.url` instead makes the lookup CWD-independent
 * and lands on the same `<package-root>/local_cache` from both `src/memory`
 * (tests) and `dist/memory` (production). `SCNS_EMBED_CACHE_DIR` overrides it
 * for deployments with a non-standard layout.
 */
export function resolveModelCacheDir(): string {
  const override = process.env.SCNS_EMBED_CACHE_DIR
  if (override) return override
  return fileURLToPath(new URL('../../local_cache', import.meta.url))
}
