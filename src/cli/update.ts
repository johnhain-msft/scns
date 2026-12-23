/**
 * `scns update` — merge-down for taking an upstream update (issue #65).
 *
 * The home topology (#57, #64) splits an install into a public upstream
 * engine and a private home repository: `upstream` is the fetch-only
 * merge-down source, `origin` is the private write surface. Update is one
 * wrapped command:
 *
 *   git fetch upstream && git merge upstream/main
 *   npm ci --include=dev && npm run build
 *   restart via the installed supervision root
 *
 * `--branch <name>` switches WHICH source branch is merged down
 * (`upstream/<name>` instead of `upstream/main`) — the release-channel
 * option: a home can follow a pre-release line such as `preview`. Nothing
 * else changes: the merge still lands on the LOCAL `main`, and every
 * refusal and posture rule below applies identically.
 *
 * Posture (docs/plans/public-private-split.md, question 3):
 * - Refuses on a dirty work tree, and when HEAD is not `main`.
 * - Stops with guidance on a merge conflict — never resolves silently. After
 *   #66 moved instance artifacts out of the tree, a conflict means the
 *   install and upstream genuinely changed the same code.
 * - On a plain clone (no `upstream` remote) falls back to `origin`, so the
 *   command is one story for everyone.
 * - NEVER pushes: the merge is local to the clone. Publishing the home's
 *   `main` stays an explicit human `git push`.
 * - `npm ci` always carries `--include=dev`: the installed services run with
 *   NODE_ENV=production (see service-generators), where a bare `npm ci`
 *   silently omits dev dependencies and the tsc build then fails.
 *
 * Pure logic: every command goes through the injected runner; the CLI action
 * supplies the real execFile runner and the restart targets it finds
 * installed (launchd plists on macOS, the systemd user unit on Linux).
 */

export interface UpdateRunResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

export type UpdateCommandFile = 'git' | 'npm' | 'launchctl' | 'systemctl'

/** One recorded command invocation (exported for the test runner's benefit). */
export interface UpdateCall {
  readonly file: UpdateCommandFile
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly cwd?: string | undefined
}

export type UpdateRunner = (
  file: UpdateCommandFile,
  args: readonly string[],
  opts?: { readonly env?: Readonly<Record<string, string>>; readonly cwd?: string },
) => Promise<UpdateRunResult>

export interface UpdateDeps {
  readonly run: UpdateRunner
  /**
   * Refresh client integrations that keep a COPY of a built file (the Claude
   * Code adapter's hook script). Runs after a successful build; returns step
   * lines. A throw is reported as a step and never fails the update.
   */
  readonly refreshClients?: () => ReadonlyArray<string>
}

/** A supervision-root service the CLI layer found installed. */
export type UpdateRestartTarget =
  | { readonly kind: 'launchctl'; readonly label: string; readonly uid: number }
  | {
      readonly kind: 'systemctl'
      readonly unit: string
      /**
       * Use `try-restart`: restart the unit if it is running, leave it alone
       * if it is not. For a unit that can be installed without being enabled
       * (the Linux meta-broker unit), where `restart` would start it.
       */
      readonly onlyIfActive?: boolean
    }

export interface DiscoverRestartTargetsInput {
  readonly platform: NodeJS.Platform
  /** The current user's uid; null where the platform has none (win32). */
  readonly uid: number | null
  /** `~/.config/systemd/user/scns.service`. */
  readonly linuxBrokerUnitPath: string
  /** `~/.config/systemd/user/scns-meta-broker.service`. */
  readonly linuxMetaBrokerUnitPath: string
  /** `~/Library/LaunchAgents`. */
  readonly launchAgentsDir: string
  readonly existsSync: (path: string) => boolean
}

function unitFileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/**
 * The supervision-root services installed on this machine, in restart order
 * (broker first). Update restarts exactly what this returns.
 *
 * win32 yields nothing on purpose: the watchdog shim is the supervision root
 * there (#61) and relaunches on its own probe cycle.
 */
export function discoverRestartTargets(input: DiscoverRestartTargetsInput): UpdateRestartTarget[] {
  const targets: UpdateRestartTarget[] = []
  if (input.platform === 'darwin') {
    if (input.uid === null) return targets
    for (const label of ['com.scns.broker', 'com.scns.meta-broker']) {
      if (input.existsSync(`${input.launchAgentsDir}/${label}.plist`)) {
        targets.push({ kind: 'launchctl', label, uid: input.uid })
      }
    }
  } else if (input.platform === 'linux') {
    if (input.existsSync(input.linuxBrokerUnitPath)) {
      targets.push({ kind: 'systemctl', unit: unitFileName(input.linuxBrokerUnitPath) })
    }
    // Without this the children keep running the old build after an update:
    // the supervisor and the brokers it spawned live in their own unit.
    if (input.existsSync(input.linuxMetaBrokerUnitPath)) {
      targets.push({
        kind: 'systemctl',
        unit: unitFileName(input.linuxMetaBrokerUnitPath),
        onlyIfActive: true,
      })
    }
  }
  return targets
}

export interface UpdateOptions {
  readonly cwd: string
  /** `--no-restart` → false: leave running services on the old build. */
  readonly restart: boolean
  /**
   * `--rebuild`: run install/build/restart even with nothing to merge — the
   * rerun path after a manual conflict resolution, and the fix for a stale
   * `dist/` on a current checkout.
   */
  readonly rebuild: boolean
  readonly restartTargets: ReadonlyArray<UpdateRestartTarget>
  /**
   * `--branch <name>`: the SOURCE branch merged down (`<source>/<name>`).
   * Defaults to `main`. The local branch the merge lands on is always
   * `main` regardless — this selects a release channel, not a checkout.
   */
  readonly branch?: string
}

export interface UpdateResult {
  readonly ok: boolean
  /** Why the command refused; null on success. */
  readonly refusal: string | null
  /** Which remote supplied the update; null when refused before that point. */
  readonly source: 'upstream' | 'origin' | null
  readonly fromSha: string | null
  readonly toSha: string | null
  /** Commits taken from the source (0 when already up to date or ahead). */
  readonly mergedCount: number
  /** Human-readable account of what was done, skipped, or found done. */
  readonly steps: ReadonlyArray<string>
}

function short(sha: string): string {
  return sha.slice(0, 12)
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? ''
}

export async function runUpdate(opts: UpdateOptions, deps: UpdateDeps): Promise<UpdateResult> {
  const sourceBranch = opts.branch ?? 'main'
  const steps: string[] = []
  let source: 'upstream' | 'origin' | null = null
  let fromSha: string | null = null
  let toSha: string | null = null
  let mergedCount = 0

  const refuse = (why: string): UpdateResult => ({
    ok: false,
    refusal: why,
    source,
    fromSha,
    toSha,
    mergedCount,
    steps,
  })

  // 1. Locate the clone.
  const top = await deps.run('git', ['rev-parse', '--show-toplevel'], { cwd: opts.cwd })
  if (!top.ok) return refuse(`not inside a git repository: ${opts.cwd}`)
  const root = top.stdout.trim()
  const git = (...args: string[]) => deps.run('git', ['-C', root, ...args])

  // 2. Clean-tree gate. A dirty tree under a merge is how work gets eaten.
  const status = await git('status', '--porcelain')
  if (!status.ok) return refuse('git status failed — is this a readable clone?')
  if (status.stdout.trim() !== '') {
    return refuse(
      'the work tree is dirty — commit or stash first, then rerun. ' +
        '(If the only dirt is a legacy instructions file, docs/migrations.md covers it.)',
    )
  }

  // 3. The merge lands on main, so that is where we must be.
  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD')
  if (!branch.ok) return refuse('could not resolve the current branch')
  const branchName = branch.stdout.trim()
  if (branchName !== 'main') {
    return refuse(
      `update merges onto main, but HEAD is ${
        branchName === 'HEAD' ? 'detached' : `on ${branchName}`
      } — switch to main first: git checkout main`,
    )
  }

  // 4. Source remote: upstream on the home topology, origin on a plain clone.
  const upstream = await git('remote', 'get-url', 'upstream')
  if (upstream.ok) {
    source = 'upstream'
  } else {
    const origin = await git('remote', 'get-url', 'origin')
    if (!origin.ok) return refuse('no upstream or origin remote — nothing to update from')
    source = 'origin'
    steps.push('no upstream remote — plain clone, updating from origin')
  }

  // 5. Fetch. The ONLY remote interaction in this command.
  const fetch = await git('fetch', source)
  if (!fetch.ok) {
    return refuse(`git fetch ${source} failed: ${firstLine(fetch.stderr)} — network or auth?`)
  }

  // 6. What would the merge take?
  const head = await git('rev-parse', 'HEAD')
  if (!head.ok) return refuse('could not resolve HEAD')
  fromSha = head.stdout.trim()
  const remote = await git('rev-parse', `${source}/${sourceBranch}`)
  if (!remote.ok) return refuse(`${source} has no ${sourceBranch} branch — nothing to merge down`)
  toSha = remote.stdout.trim()

  let needsMerge = false
  if (fromSha === toSha) {
    steps.push(`already up to date with ${source}/${sourceBranch} at ${short(toSha)}`)
  } else {
    const behind = await git('rev-list', '--count', `HEAD..${source}/${sourceBranch}`)
    if (!behind.ok) return refuse('could not compute the commit range')
    mergedCount = Number.parseInt(behind.stdout.trim(), 10) || 0
    if (mergedCount === 0) {
      // Home-only commits (merged scns/auto branches and the like) sit on
      // top of the last upstream point — nothing to take is normal here.
      steps.push(`local main is ahead of ${source}/${sourceBranch} — nothing to take`)
    } else {
      needsMerge = true
    }
  }

  if (!needsMerge && !opts.rebuild) {
    steps.push('nothing merged — skipping install, build, and restart (--rebuild forces them)')
    return { ok: true, refusal: null, source, fromSha, toSha, mergedCount, steps }
  }

  // 7. Merge, surfacing the incoming range first so the operator can see
  //    what they are taking.
  if (needsMerge) {
    const incoming = await git(
      'log',
      '--oneline',
      '--max-count=10',
      `HEAD..${source}/${sourceBranch}`,
    )
    if (incoming.ok && incoming.stdout.trim() !== '') {
      steps.push(`taking ${mergedCount} commit(s) from ${source}/${sourceBranch}:`)
      for (const line of incoming.stdout.trim().split('\n')) steps.push(`  ${line}`)
      if (mergedCount > 10) steps.push(`  … and ${mergedCount - 10} more`)
    }
    const merge = await git('merge', '--no-edit', `${source}/${sourceBranch}`)
    if (!merge.ok) {
      // Leave the tree exactly as found — a half-merged tree is worse than
      // no update. The abort is best-effort; its own failure changes nothing
      // about the refusal.
      await git('merge', '--abort')
      return refuse(
        `merge conflict with ${source}/${sourceBranch} — the install and upstream changed the same code. ` +
          `Resolve by hand (git merge ${source}/${sourceBranch}, fix conflicts, commit), ` +
          `then rerun: scns update --rebuild. Detail: ${firstLine(merge.stderr || merge.stdout)}`,
      )
    }
    steps.push(`merged ${source}/${sourceBranch}: ${short(fromSha)} → ${short(toSha)}`)
  }

  // 8. Install. --include=dev is load-bearing: see the module header.
  const ci = await deps.run('npm', ['ci', '--include=dev'], { cwd: root })
  if (!ci.ok) return refuse(`npm ci failed: ${firstLine(ci.stderr)}`)
  steps.push('npm ci --include=dev: ok')

  // 9. Build.
  const build = await deps.run('npm', ['run', 'build'], { cwd: root })
  if (!build.ok) return refuse(`npm run build failed: ${firstLine(build.stderr)}`)
  steps.push('npm run build: ok')

  // 9b. Installed copies of built files. Without this the Claude Code hooks
  //     keep running the script from before the update.
  if (deps.refreshClients) {
    try {
      for (const line of deps.refreshClients()) steps.push(line)
    } catch (err) {
      steps.push(
        `client refresh failed: ${err instanceof Error ? err.message : String(err)} — ` +
          'run `scns install-claude-adapter` to repair it',
      )
    }
  }

  // 10. Restart via the installed supervision root. kickstart -k restarts in
  //     place without the bootout/bootstrap teardown race.
  if (!opts.restart) {
    steps.push('restart skipped (--no-restart) — running services stay on the old build')
  } else if (opts.restartTargets.length === 0) {
    steps.push(
      'no supervision root found — restart skipped; relaunch your broker manually ' +
        '(scns install sets one up)',
    )
  } else {
    for (const target of opts.restartTargets) {
      if (target.kind === 'launchctl') {
        const r = await deps.run('launchctl', [
          'kickstart',
          '-k',
          `gui/${target.uid}/${target.label}`,
        ])
        if (!r.ok) {
          return refuse(
            `rebuilt, but the restart failed for ${target.label}: ${firstLine(r.stderr)} — ` +
              `run it manually: launchctl kickstart -k gui/${target.uid}/${target.label}`,
          )
        }
        steps.push(`restarted ${target.label}`)
      } else {
        const verb = target.onlyIfActive ? 'try-restart' : 'restart'
        const r = await deps.run('systemctl', ['--user', verb, target.unit])
        if (!r.ok) {
          return refuse(
            `rebuilt, but the restart failed for ${target.unit}: ${firstLine(r.stderr)} — ` +
              `run it manually: systemctl --user ${verb} ${target.unit}`,
          )
        }
        steps.push(
          target.onlyIfActive
            ? `restarted ${target.unit} (if it was running)`
            : `restarted ${target.unit}`,
        )
      }
    }
  }

  return { ok: true, refusal: null, source, fromSha, toSha, mergedCount, steps }
}
