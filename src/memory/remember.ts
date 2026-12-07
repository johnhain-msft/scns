/**
 * "Remember this" — the explicit human memory verb (W4 verb (b), decided 2026-12-07).
 *
 * A person tells ONE brain to keep something, through a visible action — never a side effect
 * (docs/affect-invariants.md: memory writes happen only through an explicit, visible verb). The
 * kept memory is an ordinary vault note so search and briefings pick it up like any other note;
 * what marks it human-explicit is its home: everything under `remember/` was placed there by a
 * person, on purpose. Path-as-provenance keeps the note's CONTENT verbatim — no header line to
 * pollute retrieval snippets — and the surfaces that show "where it was kept" show a path the
 * person can recognize as their own words.
 */

export const REMEMBER_KEY_PREFIX = 'remember/'

/** How much of the person's text survives into the filename (readability, not identification —
 *  the entropy suffix handles uniqueness). */
const SLUG_MAX_CHARS = 40

/** Build the slug from the person's own words: lowercase, alnum runs joined by dashes. */
function slugOf(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_CHARS)
    .replace(/-+$/, '')
  return slug === '' ? 'note' : slug
}

/**
 * The vault key for a remembered note: `remember/<yyyy-mm-dd>-<slug>-<entropy>.md`.
 * `entropy` is injectable so tests are exact; callers default it to a short random suffix.
 */
export function deriveRememberKey(text: string, now: Date, entropy?: string): string {
  const day = now.toISOString().slice(0, 10)
  const suffix = (entropy ?? Math.random().toString(36).slice(2, 6)).toLowerCase()
  return `${REMEMBER_KEY_PREFIX}${day}-${slugOf(text)}-${suffix}.md`
}
