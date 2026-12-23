/**
 * `scns update` (issue #65) — merge-down for taking an upstream update on the
 * home topology (#57, docs/plans/public-private-split.md question 3).
 *
 * Pure tests: every git/npm/launchctl invocation goes through an injected
 * runner scripted per-command (same style as home-setup.test.ts). The runner
 * throws on any unscripted command, so each test pins the EXACT conversation
 * — a regression that adds, drops, or reorders a call fails loudly.
 */
import { describe, it, expect } from 'vitest'

import {
  runUpdate,
  discoverRestartTargets,
  type UpdateCall,
  type UpdateDeps,
  type UpdateOptions,
  type UpdateRunResult,
} from '../../../src/cli/update.js'

const ROOT = '/repo'

function ok(stdout = ''): UpdateRunResult {
  return { ok: true, stdout, stderr: '' }
}

function fail(stderr = 'boom'): UpdateRunResult {
  return { ok: false, stdout: '', stderr }
}

/**
 * Script = map from `"<file> <args...>"` to a QUEUE of results, so the same
 * command can answer differently across calls. Unscripted commands throw.
 */
function makeRunner(
  script: Record<string, UpdateRunResult[]>,
  calls: UpdateCall[],
): UpdateDeps['run'] {
  return async (file, args, opts) => {
    calls.push({ file, args, env: opts?.env, cwd: opts?.cwd })
    const key = `${file} ${args.join(' ')}`
    const queue = script[key]
    if (!queue || queue.length === 0) {
      throw new Error(`unscripted command: ${key}`)
    }
    return queue.shift()!
  }
}

const OLD = 'a'.repeat(40)
const NEW = 'b'.repeat(40)

/** The canonical conversation: home clone, clean, on main, 2 behind upstream. */
function happyScript(): Record<string, UpdateRunResult[]> {
  return {
    'git rev-parse --show-toplevel': [ok(`${ROOT}\n`)],
    [`git -C ${ROOT} status --porcelain`]: [ok('')],
    [`git -C ${ROOT} rev-parse --abbrev-ref HEAD`]: [ok('main\n')],
    [`git -C ${ROOT} remote get-url upstream`]: [ok('https://github.com/acme/tool.git\n')],
    [`git -C ${ROOT} fetch upstream`]: [ok()],
    [`git -C ${ROOT} rev-parse HEAD`]: [ok(`${OLD}\n`)],
    [`git -C ${ROOT} rev-parse upstream/main`]: [ok(`${NEW}\n`)],
    [`git -C ${ROOT} rev-list --count HEAD..upstream/main`]: [ok('2\n')],
    [`git -C ${ROOT} log --oneline --max-count=10 HEAD..upstream/main`]: [
      ok('bbbbbbb fix: two\naaaaaaa feat: one\n'),
    ],
    [`git -C ${ROOT} merge --no-edit upstream/main`]: [ok('Merge made.\n')],
    'npm ci --include=dev': [ok()],
    'npm run build': [ok()],
    'launchctl kickstart -k gui/501/com.scns.broker': [ok()],
    'launchctl kickstart -k gui/501/com.scns.meta-broker': [ok()],
  }
}

const BOTH_SERVICES: UpdateOptions['restartTargets'] = [
  { kind: 'launchctl', label: 'com.scns.broker', uid: 501 },
  { kind: 'launchctl', label: 'com.scns.meta-broker', uid: 501 },
]

function opts(partial: Partial<UpdateOptions> = {}): UpdateOptions {
  return {
    cwd: ROOT,
    restart: true,
    rebuild: false,
    restartTargets: BOTH_SERVICES,
    ...partial,
  }
}

async function runWithCalls(
  script: Record<string, UpdateRunResult[]>,
  options: UpdateOptions = opts(),
) {
  const calls: UpdateCall[] = []
  const result = await runUpdate(options, { run: makeRunner(script, calls) })
  return { result, calls }
}

describe('scns update (issue #65)', () => {
  it('merges, rebuilds, and restarts on a clean home clone behind upstream', async () => {
    const { result, calls } = await runWithCalls(happyScript())
    expect(result.refusal).toBeNull()
    expect(result.ok).toBe(true)
    expect(result.source).toBe('upstream')
    expect(result.fromSha).toBe(OLD)
    expect(result.toSha).toBe(NEW)
    expect(result.mergedCount).toBe(2)
    // the merged range and both restarts are reported
    const text = result.steps.join('\n')
    expect(text).toContain(OLD.slice(0, 12))
    expect(text).toContain(NEW.slice(0, 12))
    expect(text).toContain('com.scns.broker')
    expect(text).toContain('com.scns.meta-broker')
    // npm ci must carry --include=dev: installed services run
    // NODE_ENV=production, where a bare `npm ci` silently omits dev deps and
    // the tsc build then fails
    const npmCi = calls.find((c) => c.file === 'npm' && c.args[0] === 'ci')
    expect(npmCi?.args).toContain('--include=dev')
    expect(npmCi?.cwd).toBe(ROOT)
    // never touches any remote beyond fetch: no push anywhere
    expect(calls.some((c) => c.file === 'git' && c.args.includes('push'))).toBe(false)
    // no env overrides are smuggled into any call (no SCNS_ALLOW_MAIN_PUSH)
    expect(calls.every((c) => c.env === undefined)).toBe(true)
  })

  it('falls back to origin on a plain clone with no upstream remote', async () => {
    const script = happyScript()
    script[`git -C ${ROOT} remote get-url upstream`] = [fail('no such remote')]
    script[`git -C ${ROOT} remote get-url origin`] = [ok('https://github.com/acme/tool.git\n')]
    script[`git -C ${ROOT} fetch origin`] = [ok()]
    script[`git -C ${ROOT} rev-parse origin/main`] = [ok(`${NEW}\n`)]
    script[`git -C ${ROOT} rev-list --count HEAD..origin/main`] = [ok('2\n')]
    script[`git -C ${ROOT} log --oneline --max-count=10 HEAD..origin/main`] = [ok('x one\n')]
    script[`git -C ${ROOT} merge --no-edit origin/main`] = [ok()]
    const { result } = await runWithCalls(script)
    expect(result.refusal).toBeNull()
    expect(result.source).toBe('origin')
  })

  it('refuses on a dirty work tree before fetching anything', async () => {
    const { result, calls } = await runWithCalls({
      'git rev-parse --show-toplevel': [ok(`${ROOT}\n`)],
      [`git -C ${ROOT} status --porcelain`]: [ok(' M src/cli.ts\n')],
    })
    expect(result.ok).toBe(false)
    expect(result.refusal).toMatch(/dirty|commit or stash/i)
    expect(calls.some((c) => c.args.includes('fetch'))).toBe(false)
  })

  it('refuses when not on main (including detached HEAD)', async () => {
    const base = {
      'git rev-parse --show-toplevel': [ok(`${ROOT}\n`)],
      [`git -C ${ROOT} status --porcelain`]: [ok('')],
    }
    const onBranch = await runWithCalls({
      ...base,
      [`git -C ${ROOT} rev-parse --abbrev-ref HEAD`]: [ok('feat/thing\n')],
    })
    expect(onBranch.result.refusal).toMatch(/main/)
    const detached = await runWithCalls({
      'git rev-parse --show-toplevel': [ok(`${ROOT}\n`)],
      [`git -C ${ROOT} status --porcelain`]: [ok('')],
      [`git -C ${ROOT} rev-parse --abbrev-ref HEAD`]: [ok('HEAD\n')],
    })
    expect(detached.result.refusal).toMatch(/main/)
  })

  it('refuses outside a git repository', async () => {
    const { result } = await runWithCalls({
      'git rev-parse --show-toplevel': [fail('not a git repository')],
    })
    expect(result.refusal).toMatch(/git repository/i)
  })

  it('refuses when neither upstream nor origin exists', async () => {
    const { result } = await runWithCalls({
      'git rev-parse --show-toplevel': [ok(`${ROOT}\n`)],
      [`git -C ${ROOT} status --porcelain`]: [ok('')],
      [`git -C ${ROOT} rev-parse --abbrev-ref HEAD`]: [ok('main\n')],
      [`git -C ${ROOT} remote get-url upstream`]: [fail()],
      [`git -C ${ROOT} remote get-url origin`]: [fail()],
    })
    expect(result.refusal).toMatch(/remote/)
  })

  it('refuses with network guidance when the fetch fails', async () => {
    const script = happyScript()
    script[`git -C ${ROOT} fetch upstream`] = [fail('could not resolve host')]
    const { result } = await runWithCalls(script)
    expect(result.refusal).toMatch(/fetch/)
  })

  it('stops early when already up to date — no install, build, or restart', async () => {
    const script = happyScript()
    script[`git -C ${ROOT} rev-parse upstream/main`] = [ok(`${OLD}\n`)]
    const { result, calls } = await runWithCalls(script)
    expect(result.ok).toBe(true)
    expect(result.mergedCount).toBe(0)
    expect(result.steps.join('\n')).toMatch(/up to date/)
    // mentions the escape hatch for rerunning after a manual conflict fix
    expect(result.steps.join('\n')).toContain('--rebuild')
    expect(calls.some((c) => c.file === 'npm')).toBe(false)
    expect(calls.some((c) => c.file === 'launchctl')).toBe(false)
  })

  it('--rebuild forces install/build/restart even when up to date (post-conflict rerun)', async () => {
    const script = happyScript()
    script[`git -C ${ROOT} rev-parse upstream/main`] = [ok(`${OLD}\n`)]
    const { result, calls } = await runWithCalls(script, opts({ rebuild: true }))
    expect(result.ok).toBe(true)
    expect(calls.some((c) => c.file === 'npm' && c.args[0] === 'ci')).toBe(true)
    expect(calls.some((c) => c.file === 'npm' && c.args[1] === 'build')).toBe(true)
    expect(calls.filter((c) => c.file === 'launchctl')).toHaveLength(2)
    // but still no merge
    expect(calls.some((c) => c.args.includes('merge'))).toBe(false)
  })

  it('treats a local main ahead of upstream as nothing-to-take, not a merge', async () => {
    const script = happyScript()
    // shas differ but behind-count is 0: home-only commits (e.g. merged
    // scns/auto branches) sit on top of the last upstream point
    script[`git -C ${ROOT} rev-list --count HEAD..upstream/main`] = [ok('0\n')]
    const { result, calls } = await runWithCalls(script)
    expect(result.ok).toBe(true)
    expect(result.mergedCount).toBe(0)
    expect(calls.some((c) => c.args.includes('merge'))).toBe(false)
    expect(calls.some((c) => c.file === 'npm')).toBe(false)
  })

  it('aborts and refuses with guidance on a merge conflict — never resolves silently', async () => {
    const script = happyScript()
    script[`git -C ${ROOT} merge --no-edit upstream/main`] = [
      fail('CONFLICT (content): Merge conflict in src/x.ts'),
    ]
    script[`git -C ${ROOT} merge --abort`] = [ok()]
    const { result, calls } = await runWithCalls(script)
    expect(result.ok).toBe(false)
    expect(result.refusal).toMatch(/conflict/i)
    expect(result.refusal).toContain('--rebuild')
    expect(calls.some((c) => c.args.join(' ') === 'merge --abort')).toBe(false) // abort is -C prefixed
    expect(
      calls.some((c) => c.file === 'git' && c.args.join(' ') === `-C ${ROOT} merge --abort`),
    ).toBe(true)
    expect(calls.some((c) => c.file === 'npm')).toBe(false)
  })

  it('refuses when npm ci fails, before building or restarting', async () => {
    const script = happyScript()
    script['npm ci --include=dev'] = [fail('ERESOLVE unable to resolve')]
    const { result, calls } = await runWithCalls(script)
    expect(result.refusal).toMatch(/npm ci/)
    expect(calls.some((c) => c.file === 'npm' && c.args[1] === 'build')).toBe(false)
    expect(calls.some((c) => c.file === 'launchctl')).toBe(false)
  })

  it('refuses when the build fails, before restarting', async () => {
    const script = happyScript()
    script['npm run build'] = [fail("error TS2304: Cannot find name 'x'")]
    const { result, calls } = await runWithCalls(script)
    expect(result.refusal).toMatch(/build/)
    expect(calls.some((c) => c.file === 'launchctl')).toBe(false)
  })

  it('surfaces a restart failure as a refusal that names the manual recovery', async () => {
    const script = happyScript()
    script['launchctl kickstart -k gui/501/com.scns.broker'] = [fail('no such service')]
    const { result } = await runWithCalls(script)
    expect(result.ok).toBe(false)
    expect(result.refusal).toContain('com.scns.broker')
    expect(result.refusal).toMatch(/kickstart|restart/i)
    // the merge and build still happened and are on record
    expect(result.steps.join('\n')).toMatch(/build/i)
  })

  it('--no-restart skips the restart step', async () => {
    const { result, calls } = await runWithCalls(happyScript(), opts({ restart: false }))
    expect(result.ok).toBe(true)
    expect(calls.some((c) => c.file === 'launchctl')).toBe(false)
    expect(result.steps.join('\n')).toMatch(/restart skipped/i)
  })

  it('reports when no supervision root is installed instead of failing', async () => {
    const { result, calls } = await runWithCalls(happyScript(), opts({ restartTargets: [] }))
    expect(result.ok).toBe(true)
    expect(calls.some((c) => c.file === 'launchctl')).toBe(false)
    expect(result.steps.join('\n')).toMatch(/no supervision root/i)
  })

  it('restarts a systemd target via systemctl --user', async () => {
    const script = happyScript()
    script['systemctl --user restart scns-broker.service'] = [ok()]
    const { result, calls } = await runWithCalls(
      script,
      opts({ restartTargets: [{ kind: 'systemctl', unit: 'scns-broker.service' }] }),
    )
    expect(result.ok).toBe(true)
    expect(calls.some((c) => c.file === 'systemctl')).toBe(true)
    expect(calls.some((c) => c.file === 'launchctl')).toBe(false)
  })

  // A unit file can be installed without being enabled: `scns install` writes
  // the meta-broker unit on every Linux machine, but only a machine with
  // registered projects enables it. `restart` would START it there;
  // `try-restart` restarts a running unit and leaves a stopped one alone.
  it('uses try-restart for a systemd target marked onlyIfActive', async () => {
    const script = happyScript()
    script['systemctl --user restart scns.service'] = [ok()]
    script['systemctl --user try-restart scns-meta-broker.service'] = [ok()]
    const { result, calls } = await runWithCalls(
      script,
      opts({
        restartTargets: [
          { kind: 'systemctl', unit: 'scns.service' },
          { kind: 'systemctl', unit: 'scns-meta-broker.service', onlyIfActive: true },
        ],
      }),
    )
    expect(result.ok).toBe(true)
    const systemctl = calls.filter((c) => c.file === 'systemctl').map((c) => c.args.join(' '))
    expect(systemctl).toEqual([
      '--user restart scns.service',
      '--user try-restart scns-meta-broker.service',
    ])
    expect(result.steps.join('\n')).toMatch(/scns-meta-broker\.service/)
  })

  it('names try-restart in the manual command when that restart fails', async () => {
    const script = happyScript()
    script['systemctl --user try-restart scns-meta-broker.service'] = [fail('Job failed')]
    const { result } = await runWithCalls(
      script,
      opts({
        restartTargets: [
          { kind: 'systemctl', unit: 'scns-meta-broker.service', onlyIfActive: true },
        ],
      }),
    )
    expect(result.ok).toBe(false)
    expect(result.refusal).toMatch(/systemctl --user try-restart scns-meta-broker\.service/)
  })

  // ── client integrations that keep a COPY of a built file ───────────────
  // The Claude Code adapter's hook script is copied to a stable path at
  // install time. Without a refresh, an update rebuilds dist/ and the hooks
  // keep running the old script.
  it('refreshes installed client copies after the build and before the restart', async () => {
    const order: string[] = []
    const calls: UpdateCall[] = []
    const base = makeRunner(happyScript(), calls)
    const result = await runUpdate(opts(), {
      run: async (file, args, o) => {
        order.push(`${file} ${args.join(' ')}`)
        return base(file, args, o)
      },
      refreshClients: () => {
        order.push('refreshClients')
        return ['refreshed the Claude Code hook script: /h/.scns/claude-adapter/x.mjs']
      },
    })
    expect(result.ok).toBe(true)
    const at = order.indexOf('refreshClients')
    expect(at).toBeGreaterThan(order.indexOf('npm run build'))
    expect(at).toBeLessThan(order.indexOf('launchctl kickstart -k gui/501/com.scns.broker'))
    expect(result.steps.join('\n')).toContain('refreshed the Claude Code hook script')
  })

  it('a failing client refresh is reported and does not fail the update', async () => {
    const calls: UpdateCall[] = []
    const result = await runUpdate(opts(), {
      run: makeRunner(happyScript(), calls),
      refreshClients: () => {
        throw new Error('EACCES: permission denied')
      },
    })
    expect(result.ok).toBe(true)
    expect(result.steps.join('\n')).toMatch(/client refresh failed.*EACCES/)
    expect(calls.some((c) => c.file === 'launchctl')).toBe(true)
  })

  it('skips the client refresh when nothing was rebuilt', async () => {
    const script = happyScript()
    script[`git -C ${ROOT} rev-parse upstream/main`] = [ok(`${OLD}\n`)]
    script[`git -C ${ROOT} rev-list --count HEAD..upstream/main`] = [ok('0\n')]
    let refreshed = 0
    const calls: UpdateCall[] = []
    const result = await runUpdate(opts(), {
      run: makeRunner(script, calls),
      refreshClients: () => {
        refreshed++
        return []
      },
    })
    expect(result.ok).toBe(true)
    expect(refreshed).toBe(0)
    expect(calls.some((c) => c.file === 'npm')).toBe(false)
  })

  // ── --branch <name>: the release-channel option ────────────────────────
  // The merge SOURCE becomes <source>/<name>; the local branch the merge
  // lands on is still main, and every posture rule applies unchanged.

  /** happyScript with every source-branch reference rekeyed to a channel. */
  function channelScript(channel: string): Record<string, UpdateRunResult[]> {
    return {
      'git rev-parse --show-toplevel': [ok(`${ROOT}\n`)],
      [`git -C ${ROOT} status --porcelain`]: [ok('')],
      [`git -C ${ROOT} rev-parse --abbrev-ref HEAD`]: [ok('main\n')],
      [`git -C ${ROOT} remote get-url upstream`]: [ok('https://github.com/acme/tool.git\n')],
      [`git -C ${ROOT} fetch upstream`]: [ok()],
      [`git -C ${ROOT} rev-parse HEAD`]: [ok(`${OLD}\n`)],
      [`git -C ${ROOT} rev-parse upstream/${channel}`]: [ok(`${NEW}\n`)],
      [`git -C ${ROOT} rev-list --count HEAD..upstream/${channel}`]: [ok('2\n')],
      [`git -C ${ROOT} log --oneline --max-count=10 HEAD..upstream/${channel}`]: [
        ok('bbbbbbb fix: two\naaaaaaa feat: one\n'),
      ],
      [`git -C ${ROOT} merge --no-edit upstream/${channel}`]: [ok('Merge made.\n')],
      'npm ci --include=dev': [ok()],
      'npm run build': [ok()],
      'launchctl kickstart -k gui/501/com.scns.broker': [ok()],
      'launchctl kickstart -k gui/501/com.scns.meta-broker': [ok()],
    }
  }

  it('--branch preview merges upstream/preview while everything else stays identical', async () => {
    const { result, calls } = await runWithCalls(
      channelScript('preview'),
      opts({ branch: 'preview' }),
    )
    expect(result.refusal).toBeNull()
    expect(result.ok).toBe(true)
    expect(result.mergedCount).toBe(2)
    expect(result.steps.join('\n')).toContain('upstream/preview')
    // not a single git call references upstream/main
    expect(
      calls.some((c) => c.file === 'git' && c.args.some((a) => a.includes('upstream/main'))),
    ).toBe(false)
    // the never-push posture is channel-independent
    expect(calls.some((c) => c.file === 'git' && c.args.includes('push'))).toBe(false)
  })

  it('refuses when the source has no such channel branch', async () => {
    const script = channelScript('preview')
    script[`git -C ${ROOT} rev-parse upstream/preview`] = [fail('unknown revision')]
    const { result, calls } = await runWithCalls(script, opts({ branch: 'preview' }))
    expect(result.ok).toBe(false)
    expect(result.refusal).toContain('preview')
    expect(calls.some((c) => c.args.includes('merge'))).toBe(false)
  })

  it('still requires HEAD to be on local main even with --branch', async () => {
    const { result } = await runWithCalls(
      {
        'git rev-parse --show-toplevel': [ok(`${ROOT}\n`)],
        [`git -C ${ROOT} status --porcelain`]: [ok('')],
        [`git -C ${ROOT} rev-parse --abbrev-ref HEAD`]: [ok('preview\n')],
      },
      opts({ branch: 'preview' }),
    )
    expect(result.ok).toBe(false)
    expect(result.refusal).toMatch(/main/)
  })
})

describe('discoverRestartTargets', () => {
  const HOME = '/home/u'
  const present =
    (...paths: string[]) =>
    (p: string) =>
      paths.includes(p)
  const BROKER_UNIT = `${HOME}/.config/systemd/user/scns.service`
  const META_UNIT = `${HOME}/.config/systemd/user/scns-meta-broker.service`

  it('linux: the broker unit, then the meta-broker unit restarted only if active', () => {
    const targets = discoverRestartTargets({
      platform: 'linux',
      uid: 1000,
      linuxBrokerUnitPath: BROKER_UNIT,
      linuxMetaBrokerUnitPath: META_UNIT,
      launchAgentsDir: '/unused',
      existsSync: present(BROKER_UNIT, META_UNIT),
    })
    expect(targets).toEqual([
      { kind: 'systemctl', unit: 'scns.service' },
      { kind: 'systemctl', unit: 'scns-meta-broker.service', onlyIfActive: true },
    ])
  })

  it('linux: only the broker when no meta-broker unit is installed', () => {
    const targets = discoverRestartTargets({
      platform: 'linux',
      uid: 1000,
      linuxBrokerUnitPath: BROKER_UNIT,
      linuxMetaBrokerUnitPath: META_UNIT,
      launchAgentsDir: '/unused',
      existsSync: present(BROKER_UNIT),
    })
    expect(targets).toEqual([{ kind: 'systemctl', unit: 'scns.service' }])
  })

  it('linux: a hand-installed meta-broker unit is restarted even without the broker unit', () => {
    const targets = discoverRestartTargets({
      platform: 'linux',
      uid: 1000,
      linuxBrokerUnitPath: BROKER_UNIT,
      linuxMetaBrokerUnitPath: META_UNIT,
      launchAgentsDir: '/unused',
      existsSync: present(META_UNIT),
    })
    expect(targets).toEqual([
      { kind: 'systemctl', unit: 'scns-meta-broker.service', onlyIfActive: true },
    ])
  })

  it('darwin: the installed launchd jobs, broker first (unchanged behaviour)', () => {
    const agents = '/Users/u/Library/LaunchAgents'
    const targets = discoverRestartTargets({
      platform: 'darwin',
      uid: 501,
      linuxBrokerUnitPath: BROKER_UNIT,
      linuxMetaBrokerUnitPath: META_UNIT,
      launchAgentsDir: agents,
      existsSync: present(
        `${agents}/com.scns.broker.plist`,
        `${agents}/com.scns.meta-broker.plist`,
      ),
    })
    expect(targets).toEqual([
      { kind: 'launchctl', label: 'com.scns.broker', uid: 501 },
      { kind: 'launchctl', label: 'com.scns.meta-broker', uid: 501 },
    ])
  })

  it('darwin without a uid, and win32, yield nothing', () => {
    const base = {
      linuxBrokerUnitPath: BROKER_UNIT,
      linuxMetaBrokerUnitPath: META_UNIT,
      launchAgentsDir: '/Users/u/Library/LaunchAgents',
      existsSync: () => true,
    }
    expect(discoverRestartTargets({ ...base, platform: 'darwin', uid: null })).toEqual([])
    expect(discoverRestartTargets({ ...base, platform: 'win32', uid: null })).toEqual([])
  })
})
