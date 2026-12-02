/**
 * `scns contribute` (issue #68) — the human-only sanitize-and-propose path,
 * driven entirely through the injected runner and prompt: select (branch or
 * home PR), rebase in a scratch worktree, sanitize diff + PR text with
 * per-hit waives, path-allowlist refusals, and propose to the fork.
 */

import { describe, it, expect } from 'vitest'
import {
  runContribute,
  parseRepoSlug,
  pathRefusalReason,
  type ContributeOptions,
  type ContributeRunResult,
} from '../../../src/cli/contribute.js'

interface Call {
  readonly file: string
  readonly args: readonly string[]
}

/** True when `tokens` appear in `args` in order (not necessarily adjacent). */
function hasTokens(args: readonly string[], ...tokens: string[]): boolean {
  let i = 0
  for (const a of args) if (a === tokens[i]) i++
  return i === tokens.length
}

interface FakeWorld {
  upstreamUrl?: string | null
  forkUrl?: string | null
  prView?: { headRefName: string; title: string; body: string } | null
  branchExists?: boolean
  rebaseOk?: boolean
  diffNames?: readonly string[]
  diffText?: string
  pushOk?: boolean
  prCreateUrl?: string
  /** Scripted waive answers, consumed in order; exhausted → null. */
  answers?: readonly string[]
}

function makeWorld(world: FakeWorld = {}) {
  const calls: Call[] = []
  const prompts: string[] = []
  const answers = [...(world.answers ?? [])]

  const ok = (stdout = ''): ContributeRunResult => ({ ok: true, stdout, stderr: '' })
  const fail = (stderr = 'boom'): ContributeRunResult => ({ ok: false, stdout: '', stderr })

  const run = async (file: string, args: readonly string[]): Promise<ContributeRunResult> => {
    calls.push({ file, args })
    if (file === 'gh') {
      if (hasTokens(args, 'pr', 'view')) {
        return world.prView === null
          ? fail('no pull request found')
          : ok(
              JSON.stringify(
                world.prView ?? { headRefName: 'feat/x', title: 'From PR', body: 'pr body' },
              ),
            )
      }
      if (hasTokens(args, 'pr', 'create')) {
        return ok(`${world.prCreateUrl ?? 'https://github.com/acme/engine/pull/7'}\n`)
      }
      return fail(`unexpected gh call: ${args.join(' ')}`)
    }
    if (hasTokens(args, 'rev-parse', '--show-toplevel')) return ok('/repo\n')
    if (hasTokens(args, 'remote', 'get-url', 'upstream')) {
      return world.upstreamUrl === null
        ? fail('no such remote')
        : ok(`${world.upstreamUrl ?? 'https://github.com/acme/engine.git'}\n`)
    }
    if (hasTokens(args, 'remote', 'get-url')) {
      // any non-upstream remote lookup is the fork remote
      return world.forkUrl === null
        ? fail('no such remote')
        : ok(`${world.forkUrl ?? 'git@github.com:dev/engine.git'}\n`)
    }
    if (hasTokens(args, 'rev-parse', '--verify'))
      return world.branchExists === false ? fail('unknown ref') : ok('abc123\n')
    if (hasTokens(args, 'fetch', 'upstream')) return ok()
    if (hasTokens(args, 'worktree', 'add')) return ok()
    if (hasTokens(args, 'rebase', '--abort')) return ok()
    if (hasTokens(args, 'rebase', 'upstream/main'))
      return world.rebaseOk === false ? fail('CONFLICT (content): src/a.ts') : ok()
    if (hasTokens(args, 'diff', '--name-only'))
      return ok((world.diffNames ?? ['src/a.ts']).join('\n') + '\n')
    if (hasTokens(args, 'diff')) return ok(world.diffText ?? '+const x = 1\n')
    if (hasTokens(args, 'push')) return world.pushOk === false ? fail('denied') : ok()
    if (hasTokens(args, 'worktree', 'remove')) return ok()
    return fail(`unexpected git call: ${args.join(' ')}`)
  }

  const ask = async (prompt: string): Promise<string | null> => {
    prompts.push(prompt)
    return answers.shift() ?? null
  }

  return { calls, prompts, run, ask }
}

function opts(partial: Partial<ContributeOptions> = {}): ContributeOptions {
  return {
    cwd: '/repo',
    ref: 'feat/x',
    dryRun: false,
    title: 'A change',
    body: 'Body.',
    forkRemote: 'fork',
    scratchDir: '/tmp/scratch',
    namesPathsContext: {},
    ...partial,
  }
}

describe('parseRepoSlug', () => {
  it('parses https, ssh, and ssh:// forms, with and without .git', () => {
    expect(parseRepoSlug('https://github.com/acme/engine.git')).toBe('acme/engine')
    expect(parseRepoSlug('https://github.com/acme/engine')).toBe('acme/engine')
    expect(parseRepoSlug('git@github.com:dev/engine.git')).toBe('dev/engine')
    expect(parseRepoSlug('ssh://git@github.com/dev/engine')).toBe('dev/engine')
    expect(parseRepoSlug('not a url')).toBeNull()
  })
})

describe('path allowlist (structural exclusions)', () => {
  it('refuses evidence, instance, and unknown paths regardless of content', () => {
    expect(pathRefusalReason('docs/evidence/auto-restart-soak-1.json')).not.toBeNull()
    expect(pathRefusalReason('.scns/probes/task-80.txt')).not.toBeNull()
    expect(pathRefusalReason('.github/hooks/wiring.json')).not.toBeNull()
    expect(pathRefusalReason('.github/instructions/scns-learned.instructions.md')).not.toBeNull()
    expect(pathRefusalReason('references/paper.pdf')).not.toBeNull()
    expect(pathRefusalReason('random-root-file.txt')).not.toBeNull()
  })

  it('allows the engine surfaces and named root manifests', () => {
    for (const p of [
      'src/observe/names-paths-sanitizer.ts',
      'test/unit/cli/contribute.test.ts',
      'docs/plans/public-private-split.md',
      'scripts/lib/scns-dirs.mjs',
      '.github/workflows/ci.yml',
      'config/default.json',
      'native/launch.c',
      'dashboard/index.html',
      'package.json',
      'README.md',
      '.gitignore',
    ]) {
      expect(pathRefusalReason(p), p).toBeNull()
    }
  })
})

describe('runContribute — select and preflight', () => {
  it('refuses outside the home topology (no upstream remote)', async () => {
    const w = makeWorld({ upstreamUrl: null })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('no upstream remote')
  })

  it('refuses without the fork remote, with add-remote guidance', async () => {
    const w = makeWorld({ forkUrl: null })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain("no 'fork' remote")
    expect(res.refusal).toContain('git remote add fork')
  })

  it('a dry run needs no fork remote — it never pushes', async () => {
    const w = makeWorld({ forkUrl: null })
    const res = await runContribute(opts({ dryRun: true }), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(true)
    expect(res.steps.join('\n')).toContain('nothing left this machine')
  })

  it('resolves a home PR number to its branch, title, and body', async () => {
    const w = makeWorld({ prView: { headRefName: 'fix/y', title: 'PR title', body: 'PR body' } })
    const res = await runContribute(opts({ ref: '42', title: undefined, body: undefined }), {
      run: w.run,
      ask: w.ask,
    })
    expect(res.ok).toBe(true)
    expect(res.steps.join('\n')).toContain('home PR #42 → branch fix/y')
    const create = w.calls.find((c) => c.file === 'gh' && hasTokens(c.args, 'pr', 'create'))!
    expect(create.args).toContain('PR title')
    expect(create.args.join(' ')).toContain('dev:fix/y')
  })

  it('refuses a branch ref without a title (upstream PRs need one)', async () => {
    const w = makeWorld()
    const res = await runContribute(opts({ title: undefined }), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('--title')
  })

  it('refuses an unknown branch', async () => {
    const w = makeWorld({ branchExists: false })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('no local branch')
  })
})

describe('runContribute — rebase stage', () => {
  it('aborts and refuses on a rebase conflict, cleaning up the scratch worktree', async () => {
    const w = makeWorld({ rebaseOk: false })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('rebase onto upstream/main hit conflicts')
    expect(w.calls.some((c) => hasTokens(c.args, 'rebase', '--abort'))).toBe(true)
    expect(w.calls.some((c) => hasTokens(c.args, 'worktree', 'remove'))).toBe(true)
    expect(w.calls.some((c) => hasTokens(c.args, 'push'))).toBe(false)
  })

  it('refuses an empty contribution', async () => {
    const w = makeWorld({ diffNames: [] })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('nothing to contribute')
  })
})

describe('runContribute — structural exclusions', () => {
  it('refuses disallowed paths BY PATH, listing every one, before any diff or push', async () => {
    const w = makeWorld({
      diffNames: ['src/ok.ts', 'docs/evidence/soak-1.json', '.scns/probes/p.txt'],
    })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('2 path(s) may not go upstream')
    const steps = res.steps.join('\n')
    expect(steps).toContain('docs/evidence/soak-1.json')
    expect(steps).toContain('.scns/probes/p.txt')
    expect(w.calls.some((c) => hasTokens(c.args, 'push'))).toBe(false)
    // refused before the content was even diffed
    expect(res.sanitizedDiff).toBeNull()
  })
})

describe('runContribute — sanitize and the per-hit waive flow', () => {
  const leakyDiff = '+log at /Users/alice/engine/src/a.ts\n+contact alice@example-corp.com\n'

  it('every hit blocks: an un-waived hit refuses and nothing is pushed', async () => {
    const w = makeWorld({ diffText: leakyDiff, answers: ['n'] })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('hit not waived')
    expect(res.hits.length).toBe(2)
    expect(w.calls.some((c) => hasTokens(c.args, 'push'))).toBe(false)
  })

  it('no bulk override: the second hit still blocks after the first is waived', async () => {
    const w = makeWorld({ diffText: leakyDiff, answers: ['y', 'n'] })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.waivedCount).toBe(1)
    expect(w.prompts.length).toBe(2)
    expect(w.calls.some((c) => hasTokens(c.args, 'push'))).toBe(false)
  })

  it('waiving every hit, one by one, lets the propose stage run and records each waive', async () => {
    const w = makeWorld({ diffText: leakyDiff, answers: ['y', 'yes'] })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(true)
    expect(res.waivedCount).toBe(2)
    const steps = res.steps.join('\n')
    expect(steps).toContain('waived by human: user-path')
    expect(steps).toContain('waived by human: email')
    expect(res.proposedUrl).toContain('/pull/')
  })

  it('PR text is sanitized too', async () => {
    const w = makeWorld({ answers: [] })
    const res = await runContribute(
      opts({ title: 'Fix paths', body: 'seen at /Users/alice/engine' }),
      { run: w.run, ask: w.ask },
    )
    expect(res.ok).toBe(false)
    expect(res.hits.some((h) => h.source === 'pr-text' && h.type === 'user-path')).toBe(true)
  })

  it('injected context flows into detection (account repos)', async () => {
    const w = makeWorld({ diffText: '+see github.com/acme-owner/private-widget for details\n' })
    const res = await runContribute(
      opts({
        dryRun: true,
        namesPathsContext: { accountRepos: ['acme-owner/private-widget'] },
      }),
      { run: w.run, ask: w.ask },
    )
    expect(res.hits.some((h) => h.type === 'account-repo')).toBe(true)
  })
})

describe('runContribute — dry run', () => {
  it('shows hits and the sanitized diff, asks nothing, pushes nothing', async () => {
    const w = makeWorld({
      diffText: '+key at /Users/alice/x\n',
      answers: ['y'],
    })
    const res = await runContribute(opts({ dryRun: true }), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(true)
    expect(res.hits.length).toBe(1)
    expect(res.sanitizedDiff).toContain('[REDACTED]')
    expect(res.sanitizedDiff).not.toContain('/Users/alice')
    expect(w.prompts).toEqual([])
    expect(w.calls.some((c) => hasTokens(c.args, 'push'))).toBe(false)
    expect(w.calls.some((c) => c.file === 'gh' && hasTokens(c.args, 'pr', 'create'))).toBe(false)
    expect(res.steps.join('\n')).toContain('nothing left this machine')
  })
})

describe('runContribute — propose stage', () => {
  it('pushes ONLY to the fork remote and opens the upstream PR from it', async () => {
    const w = makeWorld()
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(true)
    const pushes = w.calls.filter((c) => hasTokens(c.args, 'push'))
    expect(pushes.length).toBe(1)
    expect(pushes[0]!.args).toContain('fork')
    expect(pushes[0]!.args.join(' ')).not.toContain(' origin')
    const create = w.calls.find((c) => c.file === 'gh' && hasTokens(c.args, 'pr', 'create'))!
    expect(create.args).toContain('acme/engine')
    expect(create.args).toContain('dev:feat/x')
    expect(res.proposedUrl).toBe('https://github.com/acme/engine/pull/7')
    // scratch worktree cleaned up on success too
    expect(w.calls.some((c) => hasTokens(c.args, 'worktree', 'remove'))).toBe(true)
  })

  it('a failed push refuses with the fork named', async () => {
    const w = makeWorld({ pushOk: false })
    const res = await runContribute(opts(), { run: w.run, ask: w.ask })
    expect(res.ok).toBe(false)
    expect(res.refusal).toContain('push to fork')
  })
})
