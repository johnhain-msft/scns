/**
 * `scns contribute <branch|pr>` — the human-only sanitize-and-propose path
 * from a private home to the public upstream (issue #68; design:
 * docs/plans/public-private-split.md, question 4).
 *
 * A change born on a private home reaches upstream only through a person:
 *
 *   1. Select   — the human names a home branch or home PR number.
 *   2. Rebase   — onto upstream/main, in a detached scratch worktree; the
 *                 home's own checkout is never touched.
 *   3. Sanitize — the secret sanitizer and the names-and-paths pass run over
 *                 the full diff AND the proposed PR text. Every hit blocks;
 *                 each must be edited away or explicitly waived by the human,
 *                 per hit — there is no bulk override.
 *   4. Exclude  — a path ALLOWLIST, not a denylist: evidence artifacts, probe
 *                 output, instance files are refused by path regardless of
 *                 content. The pre-public history shows `git add -A` sweeping
 *                 artifacts nobody chose; an allowlist is the filter shape
 *                 that survives the next surprise.
 *   5. Propose  — push the rebased branch to the human's public fork of
 *                 upstream and open an ordinary upstream PR under the
 *                 human's own account (via their `gh` auth).
 *
 * Structural guarantee, not policy: nothing here is schedulable. The CLI
 * wiring refuses to run the waive/propose stages without an interactive
 * terminal (only `--dry-run` works piped), this module never appears in the
 * unattended family, and the only pushes target the human's declared fork
 * remote — never `origin`, never `upstream`.
 *
 * Pure logic: every git/gh command goes through the injected runner, every
 * waive answer through the injected prompt. The CLI action supplies the real
 * execFile runner, a LinePrompt on stdin, and the injected names-and-paths
 * context (account repos from `gh api`, registry projects from the meta DB).
 */

import { createSecretSanitizer } from '../observe/secret-sanitizer.js'
import {
  createNamesPathsSanitizer,
  mergeDetections,
  redactDetections,
  type NamesPathsContext,
} from '../observe/names-paths-sanitizer.js'
import { MANAGED_INSTRUCTIONS_RELATIVE_PATH } from '../memory/managed-instructions.js'

export interface ContributeRunResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

export type ContributeCommandFile = 'git' | 'gh'

export type ContributeRunner = (
  file: ContributeCommandFile,
  args: readonly string[],
  opts?: { readonly cwd?: string },
) => Promise<ContributeRunResult>

export interface ContributeDeps {
  readonly run: ContributeRunner
  /**
   * The per-hit waive prompt. Resolves the human's raw answer line, or null
   * when input is exhausted (which counts as "not waived").
   */
  readonly ask: (prompt: string) => Promise<string | null>
}

export interface ContributeOptions {
  readonly cwd: string
  /** A home branch name, or a home PR number. */
  readonly ref: string
  /** Show the hits and the sanitized diff, then stop — nothing leaves the machine. */
  readonly dryRun: boolean
  /** Upstream PR title; defaults to the home PR's title when `ref` is a PR number. */
  readonly title?: string | undefined
  /** Upstream PR body; defaults to the home PR's body when `ref` is a PR number. */
  readonly body?: string | undefined
  /** Remote pointing at the human's public fork of upstream. */
  readonly forkRemote: string
  /** Empty scratch directory for the temporary worktree (a mkdtemp from the CLI). */
  readonly scratchDir: string
  /** Injected identifying context for the names-and-paths pass. */
  readonly namesPathsContext: NamesPathsContext
}

/** One blocking sanitizer hit, localized for the human to judge. */
export interface ContributeHit {
  readonly source: 'diff' | 'pr-text'
  /** Detection type from whichever pass produced it (e.g. `user-path`, `aws-key`). */
  readonly type: string
  /** 1-based line within the source text. */
  readonly line: number
  /** The matched text (truncated for display). */
  readonly excerpt: string
}

export interface ContributeResult {
  readonly ok: boolean
  /** Why the command refused; null on success. */
  readonly refusal: string | null
  /** Human-readable account of every stage, waives included. */
  readonly steps: ReadonlyArray<string>
  /** Every blocking hit found (waived ones included). */
  readonly hits: ReadonlyArray<ContributeHit>
  readonly waivedCount: number
  /** Files the contribution touches, relative to the repo root. */
  readonly changedFiles: ReadonlyArray<string>
  /** The diff with every detection redacted — the dry-run preview. */
  readonly sanitizedDiff: string | null
  /** URL of the opened upstream PR; null before/without propose. */
  readonly proposedUrl: string | null
}

// ── Path allowlist (stage 4) ─────────────────────────────────────────────────
//
// The spike's list (src/, test/, docs/ minus evidence, scripts/, .github/)
// plus the unambiguous engine surfaces a real contribution may touch:
// config/, native/, dashboard/, and the named root manifests. Everything
// else — references/, stray root files, anything new — is refused until a
// human widens the list in code. Refusals override allows.

const ALLOWED_DIR_PREFIXES: readonly string[] = [
  'src/',
  'test/',
  'scripts/',
  'docs/',
  '.github/',
  'config/',
  'native/',
  'dashboard/',
]

const ALLOWED_ROOT_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vitest.config.ts',
  'vitest.config.e2e.ts',
  'vitest.config.stress.ts',
  'eslint.config.js',
  '.prettierrc',
  '.prettierignore',
  '.gitignore',
  '.gitattributes',
  '.env.example',
  'README.md',
  'LICENSE',
])

/** Instance/evidence paths refused even when they would pass the allowlist. */
const REFUSED_PREFIXES: readonly string[] = ['docs/evidence/', '.scns/', '.github/hooks/']

const REFUSED_FILES: ReadonlySet<string> = new Set([MANAGED_INSTRUCTIONS_RELATIVE_PATH])

/** Null when the path may go upstream; otherwise the reason it may not. */
export function pathRefusalReason(path: string): string | null {
  if (REFUSED_FILES.has(path)) return 'instance-owned file'
  for (const prefix of REFUSED_PREFIXES) {
    if (path.startsWith(prefix)) return `instance artifact path (${prefix})`
  }
  if (ALLOWED_ROOT_FILES.has(path)) return null
  for (const prefix of ALLOWED_DIR_PREFIXES) {
    if (path.startsWith(prefix)) return null
  }
  return 'not on the contribute allowlist'
}

// ── Small helpers ────────────────────────────────────────────────────────────

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? ''
}

/** Parse `owner/name` out of an https or ssh GitHub remote URL. */
export function parseRepoSlug(url: string): string | null {
  const trimmed = url.trim().replace(/\.git$/, '')
  const https = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)$/.exec(trimmed)
  if (https) return https[1]!
  const ssh = /^(?:ssh:\/\/)?git@[^:/]+[:/]([^/]+\/[^/]+)$/.exec(trimmed)
  if (ssh) return ssh[1]!
  return null
}

function lineOfIndex(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++
  }
  return line
}

function truncate(text: string, max = 80): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

interface LabeledDetection {
  readonly type: string
  readonly index: number
  readonly length: number
}

/** Both sanitizer passes over one text, merged into non-overlapping hits. */
function detectAll(text: string, context: NamesPathsContext): LabeledDetection[] {
  const secrets = createSecretSanitizer()
  const names = createNamesPathsSanitizer({ context })
  return mergeDetections<LabeledDetection>(secrets.detectSecrets(text), names.detect(text))
}

function toHits(
  source: 'diff' | 'pr-text',
  text: string,
  detections: readonly LabeledDetection[],
): ContributeHit[] {
  return detections.map((d) => ({
    source,
    type: d.type,
    line: lineOfIndex(text, d.index),
    excerpt: truncate(text.slice(d.index, d.index + d.length)),
  }))
}

// ── The command ──────────────────────────────────────────────────────────────

export async function runContribute(
  opts: ContributeOptions,
  deps: ContributeDeps,
): Promise<ContributeResult> {
  const steps: string[] = []
  const hits: ContributeHit[] = []
  let waivedCount = 0
  let changedFiles: readonly string[] = []
  let sanitizedDiff: string | null = null

  const refuse = (why: string): ContributeResult => ({
    ok: false,
    refusal: why,
    steps,
    hits,
    waivedCount,
    changedFiles,
    sanitizedDiff,
    proposedUrl: null,
  })

  // 1. Locate the home clone.
  const top = await deps.run('git', ['rev-parse', '--show-toplevel'], { cwd: opts.cwd })
  if (!top.ok) return refuse(`not inside a git repository: ${opts.cwd}`)
  const root = top.stdout.trim()
  const git = (...args: string[]) => deps.run('git', ['-C', root, ...args])

  // 2. Contribute requires the home topology: `upstream` is where the PR
  //    goes, and a plain clone (origin = upstream) has nowhere private for a
  //    change to be born in the first place.
  const upstreamUrl = await git('remote', 'get-url', 'upstream')
  if (!upstreamUrl.ok) {
    return refuse(
      'no upstream remote — contribute runs on a home install (scns home setup). ' +
        'On a plain clone of the public repo, contribute upstream the ordinary way: ' +
        'fork, branch, open a PR.',
    )
  }
  const upstreamSlug = parseRepoSlug(upstreamUrl.stdout)
  if (!upstreamSlug) {
    return refuse(`could not parse owner/name from the upstream URL: ${upstreamUrl.stdout.trim()}`)
  }

  // 3. The fork remote is where the branch gets pushed — the ONLY push target
  //    this command has. origin (the private home) and upstream (push-disabled
  //    by home setup) are structurally out of reach. Checked up front so a
  //    real run fails before any waive prompt; a dry run never pushes and
  //    works without a fork.
  let forkSlug = ''
  let forkOwner = ''
  if (!opts.dryRun) {
    const forkUrl = await git('remote', 'get-url', opts.forkRemote)
    if (!forkUrl.ok) {
      return refuse(
        `no '${opts.forkRemote}' remote — contribute pushes to YOUR public fork of ${upstreamSlug}. ` +
          `Fork it under your account, then: git remote add ${opts.forkRemote} <fork-url>`,
      )
    }
    const slug = parseRepoSlug(forkUrl.stdout)
    if (!slug) {
      return refuse(`could not parse owner/name from the fork URL: ${forkUrl.stdout.trim()}`)
    }
    forkSlug = slug
    forkOwner = slug.split('/', 1)[0]!
  }

  // 4. Resolve the ref: a number is a home PR, anything else is a branch.
  let branch = opts.ref
  let title = opts.title ?? null
  let body = opts.body ?? null
  if (/^\d+$/.test(opts.ref)) {
    const pr = await deps.run('gh', ['pr', 'view', opts.ref, '--json', 'headRefName,title,body'], {
      cwd: root,
    })
    if (!pr.ok) {
      return refuse(`could not read home PR #${opts.ref}: ${firstLine(pr.stderr)}`)
    }
    try {
      const parsed = JSON.parse(pr.stdout) as { headRefName: string; title: string; body: string }
      branch = parsed.headRefName
      title = title ?? parsed.title
      body = body ?? parsed.body
      steps.push(`home PR #${opts.ref} → branch ${branch}`)
    } catch {
      return refuse(`unexpected gh output for home PR #${opts.ref}`)
    }
  }
  const verify = await git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)
  if (!verify.ok) return refuse(`no local branch named ${branch}`)

  if (!opts.dryRun && (title === null || title.trim() === '')) {
    return refuse('an upstream PR needs a title — pass --title (a home PR number brings its own)')
  }

  // 5. Fetch upstream — the only read of the outside world before propose.
  const fetch = await git('fetch', 'upstream')
  if (!fetch.ok) {
    return refuse(`git fetch upstream failed: ${firstLine(fetch.stderr)} — network or auth?`)
  }

  // 6. Detached scratch worktree: the home checkout (and the branch itself,
  //    which may be checked out somewhere) is never touched.
  const wt = `${opts.scratchDir}/wt`
  const add = await git('worktree', 'add', '--detach', wt, branch)
  if (!add.ok) return refuse(`could not create a scratch worktree: ${firstLine(add.stderr)}`)
  const wgit = (...args: string[]) => deps.run('git', ['-C', wt, ...args])

  try {
    // 7. Rebase onto upstream/main — conflicts go to the human, never resolved
    //    silently.
    const rebase = await wgit('rebase', 'upstream/main')
    if (!rebase.ok) {
      await wgit('rebase', '--abort')
      return refuse(
        `rebase onto upstream/main hit conflicts — resolve them on the branch by hand ` +
          `(git rebase upstream/main), then rerun. Detail: ${firstLine(
            rebase.stderr || rebase.stdout,
          )}`,
      )
    }
    steps.push(`rebased ${branch} onto upstream/main`)

    // 8. What does the contribution touch?
    const names = await wgit('diff', '--name-only', 'upstream/main..HEAD')
    if (!names.ok) return refuse('could not list the changed files')
    changedFiles = names.stdout.split('\n').filter((l) => l.trim() !== '')
    if (changedFiles.length === 0) {
      return refuse(`nothing to contribute — ${branch} adds nothing on top of upstream/main`)
    }
    steps.push(`${changedFiles.length} file(s) changed`)

    // 9. Structural exclusions — refused by path, regardless of content, and
    //    listed in full so one rerun can fix the branch.
    const refusedPaths = changedFiles
      .map((p) => ({ p, reason: pathRefusalReason(p) }))
      .filter((r) => r.reason !== null)
    if (refusedPaths.length > 0) {
      for (const r of refusedPaths) steps.push(`refused path: ${r.p} — ${r.reason}`)
      return refuse(
        `${refusedPaths.length} path(s) may not go upstream — remove them from the branch and rerun`,
      )
    }
    steps.push('path allowlist: ok')

    // 10. Sanitize the full diff and the proposed PR text.
    const diffRes = await wgit('diff', 'upstream/main..HEAD')
    if (!diffRes.ok) return refuse('could not compute the diff')
    const diffText = diffRes.stdout
    const prText = [title ?? '', body ?? ''].filter((t) => t.trim() !== '').join('\n\n')

    const diffDetections = detectAll(diffText, opts.namesPathsContext)
    const prDetections = detectAll(prText, opts.namesPathsContext)
    hits.push(
      ...toHits('diff', diffText, diffDetections),
      ...toHits('pr-text', prText, prDetections),
    )
    sanitizedDiff = redactDetections(diffText, diffDetections)

    if (hits.length === 0) {
      steps.push('sanitizers: clean (secret pass + names-and-paths pass)')
    } else {
      steps.push(`sanitizers: ${hits.length} blocking hit(s)`)
    }

    // 11. Dry run stops here — nothing has left the machine.
    if (opts.dryRun) {
      steps.push('dry run — stopping before push; nothing left this machine')
      return {
        ok: true,
        refusal: null,
        steps,
        hits,
        waivedCount,
        changedFiles,
        sanitizedDiff,
        proposedUrl: null,
      }
    }

    // 12. Per-hit waive flow. Every hit blocks; the only ways forward are the
    //     human editing it out of the branch, or the human waiving THIS hit.
    //     Anything but an explicit yes refuses — there is no bulk override.
    for (const hit of hits) {
      const where = hit.source === 'diff' ? `diff line ${hit.line}` : `PR text line ${hit.line}`
      const answer = await deps.ask(`${hit.type} at ${where}: "${hit.excerpt}" — waive? [y/N] `)
      const yes = answer !== null && /^y(es)?$/i.test(answer.trim())
      if (!yes) {
        return refuse(
          `hit not waived (${hit.type} at ${where}) — edit it out of the branch or PR text, then rerun`,
        )
      }
      waivedCount++
      steps.push(`waived by human: ${hit.type} at ${where}: "${hit.excerpt}"`)
    }

    // 13. Propose: push the rebased branch to the human's fork, open the
    //     upstream PR under their account.
    const push = await wgit('push', opts.forkRemote, `HEAD:refs/heads/${branch}`)
    if (!push.ok) {
      return refuse(`push to ${opts.forkRemote} (${forkSlug}) failed: ${firstLine(push.stderr)}`)
    }
    steps.push(`pushed ${branch} to ${forkSlug}`)

    const create = await deps.run(
      'gh',
      [
        'pr',
        'create',
        '--repo',
        upstreamSlug,
        '--head',
        `${forkOwner}:${branch}`,
        '--title',
        title ?? branch,
        '--body',
        body ?? '',
      ],
      { cwd: wt },
    )
    if (!create.ok) {
      return refuse(
        `the branch is pushed, but opening the upstream PR failed: ${firstLine(create.stderr)} — ` +
          `open it by hand: gh pr create --repo ${upstreamSlug} --head ${forkOwner}:${branch}`,
      )
    }
    const proposedUrl = create.stdout.trim().split('\n').pop() ?? ''
    steps.push(`opened upstream PR: ${proposedUrl}`)

    return {
      ok: true,
      refusal: null,
      steps,
      hits,
      waivedCount,
      changedFiles,
      sanitizedDiff,
      proposedUrl,
    }
  } finally {
    // Best-effort scratch cleanup; a leftover worktree is debris, not danger.
    await git('worktree', 'remove', '--force', wt)
  }
}
