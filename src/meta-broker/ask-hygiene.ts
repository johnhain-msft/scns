/**
 * Ask-channel hit hygiene — the merge-side cleaning pass for
 * GET /api/meta/graph/ask (issues #179, #180, #181).
 *
 * This operates on the meta ask path ONLY. A child's /api/memory/search keeps
 * returning raw chunk content for its other consumers (recall injection,
 * dashboard search); the ask channel is where a human reads snippets, so the
 * ask channel cleans them:
 *
 *  1. Frontmatter strip + word-boundary truncation (#181) — chunk 0 of a note
 *     carries its YAML header verbatim, and hard slices cut mid-word.
 *  2. Lexical relevance floor (#179) — search scores are normalized PER QUERY
 *     (the top hit is always ≈1.0, and keyword-only matches sit near 0), so no
 *     absolute score threshold can separate signal from noise. The floor
 *     instead reuses the injection-relevance word machinery (#75): a hit must
 *     share MIN_SHARED_QUESTION_WORDS content words with the question, relaxed
 *     to the question's own content-word count for very short questions, and
 *     failing OPEN when the question has no content words at all (identity
 *     questions like "how are you" are a routing problem, not a floor
 *     problem). Flip-back lever: SCNS_ASK_RELEVANCE=0 disables the floor.
 *  3. Near-duplicate collapse + rollup downweighting (#180) — tiered
 *     consolidation re-surfaces a recurring lesson in every monthly rollup,
 *     so one memory can fill every hit slot. Duplicates collapse into the
 *     best-scoring copy (recurrence counted), and rollup files get an
 *     ORDERING penalty (reported scores are untouched — the wire never lies
 *     about what the search returned).
 */

import { contentWords } from '../memory/injection-relevance.js'

/** Flip-back lever: set to '0' to restore the raw, unfloored ask merge. */
export const ASK_RELEVANCE_ENV = 'SCNS_ASK_RELEVANCE'

/** A hit must share this many content words with the question (see header). */
const MIN_SHARED_QUESTION_WORDS = 2

/** Consolidation artifacts — pattern mining output, not primary memory. */
const ROLLUP_PATH_RE = /^(monthly|weekly)[\\/]/

/** Ordering penalty for rollup hits; applied to ranking only, never the wire score. */
const ROLLUP_ORDER_WEIGHT = 0.5

/** Server-side snippet budget (mirrors the pre-existing 700-char slice). */
const SNIPPET_MAX_LENGTH = 700

export interface RawAskHit {
  readonly filePath: string | null
  readonly snippet: string
  readonly score: number | null
}

export interface CleanAskHit extends RawAskHit {
  /** Total copies of this content seen across hits, when more than one. */
  readonly recurrence?: number
}

/** Default-on; only the literal string '0' disables (mirrors #75's lever). */
export function askRelevanceEnabled(env: Record<string, string | undefined>): boolean {
  return env[ASK_RELEVANCE_ENV] !== '0'
}

/**
 * Remove a LEADING YAML frontmatter block (`---` on the first line, closed by
 * the next `---` line). A `---` appearing after any content is a horizontal
 * rule and is left alone.
 */
export function stripFrontmatter(text: string): string {
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') return text
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') {
      return lines
        .slice(i + 1)
        .join('\n')
        .trimStart()
    }
  }
  // Unclosed frontmatter: an open header with no body — nothing readable.
  return ''
}

/** A line shaped like YAML metadata: `key: value` with a bare-word key. */
const YAML_LINE_RE = /^[\w-]+:(\s|$)/

/**
 * Remove ALL YAML metadata blocks from a chunk, not just a leading one.
 * Multi-entry stores (MEMORY.md) separate entries with `---`-fenced metadata
 * blocks, so a chunk can carry them mid-text — and their KEYS ("name:",
 * "type:") otherwise leak into both the rendered snippet and the relevance
 * floor's word matching (the live "name:" bug). A fenced block is treated as
 * metadata only when it has at least two non-empty lines and every one is
 * `key: value`-shaped — a lone horizontal rule, or prose between two rules,
 * stays. An UNCLOSED trailing block (the chunk was truncated mid-entry) is
 * dropped under the same shape test.
 */
export function stripYamlMetadata(text: string): string {
  const lines = stripFrontmatter(text).split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    if (lines[i]!.trim() === '---') {
      let j = i + 1
      while (j < lines.length && lines[j]!.trim() !== '---') j++
      const interior = lines
        .slice(i + 1, j)
        .map((l) => l.trim())
        .filter((l) => l !== '')
      if (interior.length >= 2 && interior.every((l) => YAML_LINE_RE.test(l))) {
        i = j < lines.length ? j + 1 : j
        continue
      }
    }
    out.push(lines[i]!)
    i++
  }
  return out.join('\n').trim()
}

/** Truncate at the last word boundary within maxLen, appending an ellipsis. */
export function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  const slice = text.slice(0, maxLen)
  const lastSpace = slice.lastIndexOf(' ')
  const body = lastSpace > 0 ? slice.slice(0, lastSpace) : slice
  return `${body.trimEnd()}…`
}

/**
 * Lowercased alphanumeric words only — the near-duplicate identity basis.
 * The FULL normalized text is the key: templated preambles (suggestion
 * records, "User request:" rollup lines) share long prefixes, so a prefix
 * key would collapse distinct memories and misreport them as recurrence.
 * Non-ASCII text normalizes to '' — the caller must never collapse on an
 * empty key (N distinct notes are not N copies of one).
 */
function normalizeForDuplicateKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Clean one brain's hit list for the ask surface: strip frontmatter, apply
 * the lexical relevance floor, rank with the rollup penalty, collapse
 * near-duplicates, cap at topK, and truncate snippets at word boundaries.
 */
export function cleanAskHits(
  question: string,
  hits: ReadonlyArray<RawAskHit>,
  topK: number,
  env: Record<string, string | undefined>,
): CleanAskHit[] {
  const questionWords = contentWords(question)
  const required = Math.min(MIN_SHARED_QUESTION_WORDS, questionWords.size)
  const floorOn = askRelevanceEnabled(env)

  interface WorkingHit extends RawAskHit {
    readonly cleaned: string
    readonly orderScore: number
  }

  const working: WorkingHit[] = []
  for (const hit of hits) {
    const cleaned = stripYamlMetadata(hit.snippet)
    if (cleaned === '') continue
    if (floorOn && required > 0) {
      let shared = 0
      for (const w of contentWords(cleaned)) {
        if (questionWords.has(w)) shared++
        if (shared >= required) break
      }
      if (shared < required) continue
    }
    const base = hit.score ?? 0
    const orderScore = ROLLUP_PATH_RE.test(hit.filePath ?? '') ? base * ROLLUP_ORDER_WEIGHT : base
    working.push({ ...hit, cleaned, orderScore })
  }

  working.sort((a, b) => b.orderScore - a.orderScore)

  const byKey = new Map<string, { hit: WorkingHit; count: number }>()
  let unkeyed = 0
  for (const hit of working) {
    const key = normalizeForDuplicateKey(hit.cleaned)
    // An empty key carries no identity (non-ASCII content normalizes to
    // nothing) — keep every such hit rather than collapsing strangers.
    const mapKey = key === '' ? `\u0000unkeyed-${unkeyed++}` : key
    const existing = byKey.get(mapKey)
    if (existing) {
      existing.count++
    } else {
      byKey.set(mapKey, { hit, count: 1 })
    }
  }

  return [...byKey.values()].slice(0, topK).map(({ hit, count }) => ({
    filePath: hit.filePath,
    snippet: truncateAtWord(hit.cleaned.replace(/\s+/g, ' ').trim(), SNIPPET_MAX_LENGTH),
    score: hit.score,
    ...(count > 1 ? { recurrence: count } : {}),
  }))
}
