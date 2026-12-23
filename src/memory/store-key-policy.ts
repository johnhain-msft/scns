/**
 * Which vault keys a TOOL may write through `POST /api/memory/store`.
 *
 * The key on that route is chosen by a model, and a model can be steered by
 * text it read. Most of the vault is plain notes, where the worst a bad key
 * does is make a bad note. A few places are different, because a file there
 * is taken at its word by where it sits:
 *
 *  - `negative/`  the "do not" rules. An eligible rule is put in front of the
 *                 model on every prompt, and frontmatter can mark one pinned
 *                 and already reviewed. A stored file here is a forged rule.
 *  - `archive/`   recovery copies. They are what makes a retire reversible.
 *  - `remember/`  notes in the person's own words (`/api/memory/remember`
 *                 derives these keys itself). Path is provenance.
 *  - `SOUL.md`, `USER.md`, `MEMORY.md`  the brain's core files.
 *
 * None of these may be the target of a tool-chosen key. Internal writers do
 * not go through this route and are not affected.
 *
 * The check runs on the canonical form of the key, so separators, `./`, `..`
 * and letter case cannot dodge it. Case is folded because the vault may sit
 * on a case-insensitive filesystem, where `Negative/` IS `negative/`.
 */
import { posix } from 'node:path'

const RESERVED_DIRS: ReadonlySet<string> = new Set(['archive', 'negative', 'remember'])
const RESERVED_ROOT_FILES: ReadonlySet<string> = new Set(['soul.md', 'user.md', 'memory.md'])

export type StoreKeyVerdict =
  { readonly ok: true; readonly key: string } | { readonly ok: false; readonly reason: string }

/** Vault-relative POSIX form of a caller-supplied path, or null when it is not inside the vault. */
export function canonicalVaultPath(raw: string): string | null {
  const normalized = posix.normalize(raw.trim().replace(/\\/g, '/')).replace(/^(\.\/)+/, '')
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.endsWith('/')
  ) {
    return null
  }
  return normalized
}

/** First path segment as the filesystem would see it: case folded, trailing dots and spaces dropped. */
function topSegment(path: string): { readonly top: string; readonly nested: boolean } {
  const segments = path.toLowerCase().split('/')
  return { top: segments[0]!.replace(/[. ]+$/, ''), nested: segments.length > 1 }
}

/** True when a canonical vault path lies under the given top-level directory. */
export function isUnderVaultDir(path: string, dir: string): boolean {
  const { top, nested } = topSegment(path)
  return nested && top === dir
}

export function checkToolStoreKey(rawKey: string): StoreKeyVerdict {
  const canonical = canonicalVaultPath(rawKey)
  if (canonical === null) {
    return { ok: false, reason: `"${rawKey}" is not a path inside the memory vault` }
  }
  // The vault indexes only *.md; a bare key would be stored and never found.
  const key = /\.md$/i.test(canonical) ? canonical : `${canonical}.md`
  const { top, nested } = topSegment(key)
  if (nested && RESERVED_DIRS.has(top)) {
    return {
      ok: false,
      reason: `"${top}/" is reserved: it is written by SCNS itself, not through store. Choose a key outside it.`,
    }
  }
  if (!nested && RESERVED_ROOT_FILES.has(key.toLowerCase())) {
    return {
      ok: false,
      reason: `"${key}" is reserved: it is one of the vault's core files. Choose another key.`,
    }
  }
  return { ok: true, key }
}
