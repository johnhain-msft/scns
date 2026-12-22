/**
 * Names-and-paths sanitizer — detects and redacts IDENTIFYING context from
 * text: the categories the secret sanitizer (secret-sanitizer.ts) was never
 * meant to catch. Credentials identify nobody; a home directory, an email
 * address, or the name of a private repository does.
 *
 * Built for the contribute-up path (public/private split, design question 4):
 * before a diff or PR text leaves a private home for the public upstream,
 * this pass runs alongside the secret sanitizer and every hit blocks until a
 * human edits it away or waives it. The module itself is pure detection +
 * redaction — the account's repository list and the registry's project rows
 * are INJECTED by the caller; nothing here touches the network or a DB.
 *
 * Detection-report shape (`type`, `index`, `length`) matches the secret
 * sanitizer so callers compose the two passes uniformly; `mergeDetections` +
 * `redactDetections` do that composition without double-redacting spans that
 * both passes matched.
 */

export type NamesPathsType =
  | 'user-path' // /Users/<name>/…, /home/<name>/…, C:\Users\<name>\…
  | 'hostname' // mDNS / local-network hostnames and private IPv4 literals
  | 'email'
  | 'account-repo' // the authenticated account's other repositories (injected)
  | 'project-name' // registered project names from the meta registry (injected)
  | 'project-root' // registered project root paths from the meta registry (injected)

export interface NamesPathsDetection {
  readonly type: NamesPathsType
  readonly index: number
  readonly length: number
}

/** Injected identifying context. Everything optional; absent → that category is off. */
export interface NamesPathsContext {
  /**
   * Repositories owned by the authenticated account (beyond the public
   * upstream), as `owner/name` slugs or bare names — the caller decides what
   * to feed (e.g. from `gh api user/repos`). Full slugs also match by their
   * bare name when the name is 4+ characters (shorter bare names are too
   * collision-prone to match implicitly — pass them explicitly if needed).
   */
  readonly accountRepos?: readonly string[]
  /** Registered project names/ids from the local meta registry. */
  readonly projectNames?: readonly string[]
  /**
   * Registered project root paths from the local meta registry. A root
   * matches together with any subpath that follows it.
   */
  readonly projectRoots?: readonly string[]
}

export interface NamesPathsOptions {
  readonly replacement?: string
  readonly context?: NamesPathsContext
}

interface NamesPathsPattern {
  readonly type: NamesPathsType
  readonly pattern: RegExp
  /**
   * Post-match veto: return true to drop a hit this pattern cannot cleanly
   * exclude in-regex (e.g. quoted web routes). Suppression runs before the
   * merge, and `contains` is detect-backed, so a vetoed hit is invisible
   * everywhere.
   */
  readonly suppress?: (text: string, match: RegExpExecArray) => boolean
}

/**
 * Characters a Unix path continues through (stops at whitespace/quotes/
 * markup); each separator tolerates a preceding JSON escape so
 * `\/Users\/alice\/repo` from a slash-escaping serializer is followed
 * end-to-end.
 */
const UNIX_PATH_CONT = String.raw`(?:\\?/[^\s"'\`<>|)\]}:,;]*)*`
/** Windows path continuation; tolerates doubled backslashes (JSON-escaped text). */
const WIN_PATH_CONT = String.raw`(?:[\\/]+[^\s"'\`<>|)\]}:,;\\/]+)*`

/**
 * The guard that keeps repo-relative paths (`src/…`, `docs/…`,
 * `example.com/home/page`) out: a user-path match may not be preceded by a
 * word character, a dot, or another path separator. `-` and `:` are
 * deliberately NOT excluded — the input to this pass is diffs, where a
 * deletion line reads `-/Users/alice/…`, and compact YAML/mount syntax reads
 * `root:/Users/alice/…`; both must still be caught.
 */
const PATH_START_GUARD = String.raw`(?<![\w./\\])`

/** One Unix path-name segment char: any non-separator, non-markup char. */
const UNIX_NAME_SEG = String.raw`[^\s\\/"'\`<>|{}()[\]$:;,*?]`

/**
 * Where a Unix home path may begin (issue #92):
 *  - `file:` + two or three separators — file:///Users/… URLs are routine
 *    contribute input (stack traces, test output, editor links). No leading
 *    guard: an exotic `<scheme>file:///Users/…` overmatch still flags a real
 *    user path, which is the safe direction.
 *  - a doubled slash NOT preceded by a colon — sloppy path-join output
 *    (`//Users/…`); the colon exclusion keeps protocol-relative URLs and
 *    `https://home/<page>`-style intranet links out.
 *  - the ordinary separator under PATH_START_GUARD, with an optional JSON
 *    escape (`{"p":"\/Users\/…"}` — the backslash is part of the match).
 *
 * Known residual, documented deliberately: URL-encoded forms (`%2FUsers%2F…`)
 * are NOT detected — a caller whose input may be URL-encoded must decode it
 * before running the pass.
 */
const UNIX_PATH_START =
  String.raw`(?:file:(?:\\?/){2,3}|(?<![\w./\\:])//|` + PATH_START_GUARD + String.raw`\\?/)`

/** Call-site identifiers whose quoted argument is a URL route, not a path. */
const ROUTE_CALL_IDENTIFIERS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'del',
  'head',
  'options',
  'all',
  'use',
  'route',
  'redirect',
  'navigate',
  'push',
  'replace',
  'goto',
  'visit',
  'fetch',
])

/**
 * Quoted shallow web routes (issue #94): `router.get("/home/dashboard")`,
 * `href="/home/settings"`, `navigate('/users/42')`. Suppressed only under the
 * full conjunction — the hit is a one-segment `/home/<page>` or
 * `/Users/<page>`, it spans an entire quoted string, and the quote is opened
 * by a known route-taking call or a lowercase-led attribute/prop assignment.
 * Anything looser keeps flagging: deeper paths (`"/home/alice/data"`),
 * non-attribute assignments (`HOME="/home/alice"` — SCREAMING_CASE is an env
 * assignment), bare JSON values (`"HOME": "/home/alice"`), and path-taking
 * calls (`chdir("/home/alice")`). A real home dir must never ride out on this
 * exclusion; a route that slips past it is a waivable hit.
 */
function isQuotedWebRoute(text: string, match: RegExpExecArray): boolean {
  const hit = match[0]
  if (!/^\/(?:Users|home)\/[^\\/]+$/i.test(hit)) return false
  const quote = text[match.index - 1]
  if (quote !== '"' && quote !== "'" && quote !== '`') return false
  if (text[match.index + hit.length] !== quote) return false
  const before = text.slice(Math.max(0, match.index - 64), match.index - 1)
  const call = /([$\w]+)\s*\(\s*$/.exec(before)
  if (call && ROUTE_CALL_IDENTIFIERS.has(call[1]!.toLowerCase())) return true
  const attr = /([A-Za-z][\w-]*)\s*=\s*$/.exec(before)
  if (attr && /^[a-z]/.test(attr[1]!)) return true
  return false
}

const BUILTIN_PATTERNS: readonly NamesPathsPattern[] = [
  // Unix home paths: /Users/<name>/… (macOS), /home/<name>/… (Linux), plus
  // the issue-#92 forms (file:// URLs, doubled slash, JSON-escaped
  // separators). Case-insensitive: macOS filesystems are, so /users/alice
  // identifies the same person the canonical spelling does.
  {
    type: 'user-path',
    pattern: new RegExp(
      // The name segment is any non-separator run (covers unicode usernames);
      // usernames containing spaces match only up to the space — a partial hit
      // still blocks the gate, but auto-redaction leaves the remainder.
      UNIX_PATH_START +
        String.raw`(?:Users|home)\\?/` +
        // CI and container home dirs identify nobody (same reasoning as the
        // git@github.com carve-out): GitHub Actions runs as `runner`
        // (/home/runner on Linux, /Users/runner on macOS), the official Node
        // images as `node`. Only the exact segment is carved out —
        // /home/nodejs and /home/runner-prod still flag.
        String.raw`(?!(?:runner|node)(?!` +
        UNIX_NAME_SEG +
        String.raw`))` +
        UNIX_NAME_SEG +
        String.raw`+` +
        UNIX_PATH_CONT,
      'gi',
    ),
    suppress: isQuotedWebRoute,
  },
  // Windows profile paths: C:\Users\<name>\… — either separator, and
  // tolerant of doubled backslashes from JSON/log escaping.
  {
    type: 'user-path',
    pattern: new RegExp(
      String.raw`(?<!\w)[A-Za-z]:[\\/]+Users[\\/]+[^\s\\/"'\`<>|{}()[\]$:;,*?]+` + WIN_PATH_CONT,
      'gi',
    ),
  },
  // mDNS / local-network hostnames: machine.local, nas.lan, box.internal, …
  // The leading lookbehind rejects dotfile/extension forms (`.env.local`,
  // `settings.local.json`) — near-universal strings in JS/TS diffs — AND
  // kills a quadratic blowup on dash floods (`x-x-x-…`): with `(?<!\.)\b`,
  // every char after a `-` was a fresh start position whose greedy label
  // scan consumed the rest of the run before failing — measured O(n²),
  // ~23s on a 200k flood. A label may not begin mid-token. Property access
  // like `this.local` is inherently ambiguous and still matches; the gate
  // treats it as a waivable hit.
  {
    type: 'hostname',
    pattern:
      /(?<![\w.-])[A-Za-z0-9][A-Za-z0-9-]*\.(?:local|lan|internal|intranet|localdomain|home\.arpa|corp)\b(?!\.\w)/g,
  },
  // Private IPv4 literals (RFC 1918) — a home/office network address is
  // identifying. Loopback is deliberately NOT matched: 127.0.0.1 is the
  // ordinary bind address in code and docs, not an identifier. Residual:
  // 4-part version strings in the 10.x range (".NET 10.0.0.0") read as
  // addresses — a waivable hit, not worth an exception that could hide a
  // real one.
  {
    type: 'hostname',
    pattern: /\b(?:192\.168|10\.(?:\d{1,3})|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g,
  },
  // Email addresses. Two guards against the diff-common lookalikes: retina
  // asset names (`icon@2x.png`, and via the `i` flag `ICON@2X.PNG` — the
  // "TLD" is a file extension) and SSH remotes for PUBLIC forges
  // (`git@github.com` identifies nobody; a private-host remote still hits
  // via the hostname pass).
  //
  // Known residual, documented deliberately (issue #94): `.md` in the
  // extension list is also Moldova's ccTLD, so a real `user@corpmail.md` is
  // missed — accepted to keep `notes@2024.md`-style filenames quiet; it is
  // the lone real-email gap in that list.
  //
  // The leading lookbehind (not `\b`) kills the same quadratic blowup the
  // project-root pattern guards against: the local-part class contains
  // non-word chars (`.`, `-`, `+`, `%`), so with `\b` every letter in a long
  // `b.b.b…` or `x-x-x…` run is a fresh start position that scans to the end
  // of the run hunting for `@` — measured O(n²), ~50s on a 200k flood. A
  // match may not begin mid-run.
  {
    type: 'email',
    pattern:
      /(?<![A-Za-z0-9._%+-])(?!git@(?:github|gitlab|bitbucket)\.(?:com|org)\b)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.(?!(?:png|jpe?g|gif|svg|webp|ico|bmp|tiff?|ts|tsx|js|jsx|mjs|cjs|json|md|ya?ml|css|html|lock|txt|csv|pdf)\b)[A-Za-z]{2,}\b/gi,
  },
]

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whole-word literal matcher (case-insensitive). A preceding `/` is
 * deliberately allowed: the most common citation of a repository is its URL
 * (github.com/owner/name), where the literal follows a slash. A bare name
 * inside its own full slug yields an overlapping detection that
 * mergeDetections collapses.
 */
function literalPattern(literal: string, type: NamesPathsType): NamesPathsPattern | null {
  const trimmed = literal.trim()
  if (trimmed === '') return null
  return {
    type,
    pattern: new RegExp(
      String.raw`(?<![\w-])` + escapeRegExp(trimmed) + String.raw`(?![\w-])`,
      'gi',
    ),
  }
}

/** A project root matches together with any subpath continuing it. */
function rootPathPattern(root: string): NamesPathsPattern | null {
  const trimmed = root.trim().replace(/[\\/]+$/, '')
  if (trimmed === '') return null
  const sepTolerant = escapeRegExp(trimmed).replace(/\\\\|\//g, String.raw`[\\/]+`)
  return {
    type: 'project-root',
    // The leading lookbehind kills a quadratic blowup on long separator runs
    // (every position in a 10k-slash banner would otherwise start a greedy
    // attempt): a match may not begin mid-run.
    pattern: new RegExp(String.raw`(?<![\\/])` + sepTolerant + WIN_PATH_CONT, 'gi'),
  }
}

function contextPatterns(context: NamesPathsContext | undefined): NamesPathsPattern[] {
  if (!context) return []
  const patterns: NamesPathsPattern[] = []

  for (const repo of context.accountRepos ?? []) {
    const slugPattern = literalPattern(repo, 'account-repo')
    if (slugPattern) patterns.push(slugPattern)
    const slash = repo.indexOf('/')
    if (slash !== -1) {
      const bareName = repo.slice(slash + 1).trim()
      // Bare names only when long enough that an implicit match is unlikely
      // to collide with ordinary prose.
      if (bareName.length >= 4) {
        const barePattern = literalPattern(bareName, 'account-repo')
        if (barePattern) patterns.push(barePattern)
      }
    }
  }
  for (const name of context.projectNames ?? []) {
    const p = literalPattern(name, 'project-name')
    if (p) patterns.push(p)
  }
  for (const root of context.projectRoots ?? []) {
    const p = rootPathPattern(root)
    if (p) patterns.push(p)
  }
  return patterns
}

// ── Composition helpers (shared span algebra) ────────────────────────────────

/** Any detection-report entry — the secret sanitizer's included. */
export interface Span {
  readonly index: number
  readonly length: number
}

/**
 * Merge detection lists from any number of passes into one non-overlapping,
 * position-sorted list (earliest wins; at a tie, longest wins). This is how a
 * caller composes this pass with the secret sanitizer without double-redacting
 * a span both matched. Zero- and negative-length spans are dropped (issue
 * #94): they redact nothing yet would make `redactDetections` INSERT markers
 * into clean text.
 */
export function mergeDetections<T extends Span>(...lists: ReadonlyArray<readonly T[]>): T[] {
  const raw = lists.flat().filter((d) => d.length > 0)
  raw.sort((a, b) => a.index - b.index || b.length - a.length)
  const result: T[] = []
  let end = 0
  for (const d of raw) {
    if (d.index >= end) {
      result.push(d)
      end = d.index + d.length
    } else if (d.index + d.length > end) {
      // Partial overlap: keep the tail that extends past the previous span —
      // dropping it wholesale would leave that tail unredacted.
      result.push({ ...d, index: end, length: d.index + d.length - end })
      end = d.index + d.length
    }
  }
  return result
}

/**
 * Redact an already-merged (non-overlapping, sorted) detection list in one
 * pass. The list is validated first (issue #94): unsorted or overlapping
 * spans would silently garble the output, and in a sanitizer a garbled
 * redaction is a silent leak — this helper is the public seam arbitrary
 * passes compose on, so malformed input throws instead. `mergeDetections`
 * always produces a valid list.
 */
export function redactDetections(
  text: string,
  detections: readonly Span[],
  replacement = '[REDACTED]',
): string {
  let cursor = 0
  for (const d of detections) {
    if (d.length <= 0 || d.index < cursor || d.index + d.length > text.length) {
      throw new RangeError(
        'redactDetections: spans must be sorted, non-overlapping, non-empty, and in-bounds ' +
          `(offending span index=${d.index} length=${d.length}, text length ${text.length}) — ` +
          'pass detections through mergeDetections first',
      )
    }
    cursor = d.index + d.length
  }
  let result = text
  for (let i = detections.length - 1; i >= 0; i--) {
    const d = detections[i]!
    result = result.slice(0, d.index) + replacement + result.slice(d.index + d.length)
  }
  return result
}

function findAllMatches(
  text: string,
  patterns: readonly NamesPathsPattern[],
): NamesPathsDetection[] {
  const raw: NamesPathsDetection[] = []
  for (const { type, pattern, suppress } of patterns) {
    const re = new RegExp(pattern.source, pattern.flags)
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      // Zero-length safety (none of the builtin patterns can produce one).
      if (m[0].length === 0) {
        re.lastIndex++
        continue
      }
      if (suppress?.(text, m)) continue
      raw.push({ type, index: m.index, length: m[0].length })
    }
  }
  return mergeDetections(raw)
}

/** Create a names-and-paths sanitizer over the injected context. */
export function createNamesPathsSanitizer(options?: NamesPathsOptions) {
  const replacement = options?.replacement ?? '[REDACTED]'
  const allPatterns: readonly NamesPathsPattern[] = [
    ...BUILTIN_PATTERNS,
    ...contextPatterns(options?.context),
  ]

  function detect(text: string): NamesPathsDetection[] {
    if (!text) return []
    return findAllMatches(text, allPatterns)
  }

  function sanitize(text: string): string {
    if (!text) return text
    return redactDetections(text, detect(text), replacement)
  }

  function contains(text: string): boolean {
    if (!text) return false
    // detect()-backed so post-match suppressions (quoted web routes) apply
    // here too — a contains() hit that detect() cannot see would wedge a
    // gate that blocks on contains() but renders detections for review.
    return detect(text).length > 0
  }

  return { detect, sanitize, contains }
}
