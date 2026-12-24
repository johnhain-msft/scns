/**
 * WI-5 — `scns doctor`: cross-platform self-diagnosis.
 *
 * The command converts "something's wrong on the work machine" into
 * "layer N failed because X". Every probe is injected (DI) so each check's
 * pass/fail/warn branch is exercised here regardless of host platform.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  runDoctor,
  formatReport,
  SUPPORTED_NODE_MAJORS,
  SUPPORTED_NODE_RANGE,
  type DoctorDeps,
  type DoctorReport,
} from '../../../src/cli/doctor.js'

/** Fully-healthy fake deps; individual tests break one layer at a time. */
function healthyDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    platform: 'darwin',
    nodeVersion: 'v22.20.0',
    env: {},
    cwd: '/Users/j/Coding_Projects/repo',
    scnsHome: '/Users/j',
    packageRoot: '/opt/scns',
    homedir: '/Users/j',
    existsSync: () => true,
    listDir: () => ['models--Xenova--bge-small-en-v1.5'],
    probeWritable: () => true,
    readFileSync: () => 'const BROKER_TOKEN = null;',
    loadNativeModules: () => ({ ok: true, detail: 'better-sqlite3 + sqlite-vec + fastembed' }),
    countRegisteredProjects: () => 1,
    readLivePid: () => 7788,
    readRegistryTargets: () => null,
    httpGet: async (url: string) => {
      if (url.endsWith('/health')) return { status: 200, body: { status: 'ok' } }
      if (url.includes('/api/meta/resolve')) {
        return {
          status: 200,
          body: { resolved: true, projectId: 'repo-abc123', boundPort: 3501 },
        }
      }
      return { status: 200, body: {} }
    },
    ...overrides,
  }
}

async function run(overrides: Partial<DoctorDeps> = {}): Promise<DoctorReport> {
  return runDoctor(healthyDeps(overrides))
}

function check(report: DoctorReport, id: string) {
  const c = report.checks.find((c) => c.id === id)
  if (!c) throw new Error(`missing check ${id} in report`)
  return c
}

describe('runDoctor — healthy machine', () => {
  it('passes every check and reports ok', async () => {
    const report = await run()
    expect(report.ok).toBe(true)
    for (const c of report.checks) {
      expect(['pass', 'info', 'warn']).toContain(c.status)
    }
    // The full ladder is present, in failure-localization order.
    const ids = report.checks.map((c) => c.id)
    expect(ids).toEqual([
      'node-version',
      'dist-build',
      'native-modules',
      'embedding-cache',
      'scns-home-writable',
      'broker-reachable',
      'broker-auth',
      'meta-registry',
      'meta-resolve-cwd',
      'extension-installed',
      'claude-adapter-installed',
      'worker-backend',
      'strict-mode',
      'unattended-actions',
      'unattended-target-repo',
      'supervision-root',
      'meta-broker-supervision',
      'self-heal-arming',
    ])
  })
})

describe('runDoctor — worker backend', () => {
  it('says copilot by default', async () => {
    const c = check(await run(), 'worker-backend')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/^copilot/)
  })

  it('names the model and the daily cap for claude', async () => {
    const env = { SCNS_WORKER_BACKEND: 'claude', SCNS_CLAUDE_WORKER_DAILY_CAP: '20' }
    const c = check(await run({ env }), 'worker-backend')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/^claude \(model opus, at most 20 calls per UTC day/)
  })

  it('warns that an invalid cap allows no calls', async () => {
    const env = { SCNS_WORKER_BACKEND: 'claude', SCNS_CLAUDE_WORKER_DAILY_CAP: '10/day' }
    const c = check(await run({ env }), 'worker-backend')
    expect(c.status).toBe('warn')
    expect(c.detail).toMatch(/SCNS_CLAUDE_WORKER_DAILY_CAP="10\/day" is invalid.*no calls/)
    expect(c.hint).toMatch(/whole number/)
  })

  it('says when an unknown value fell back to copilot', async () => {
    const c = check(await run({ env: { SCNS_WORKER_BACKEND: 'cluade' } }), 'worker-backend')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/^copilot.*"cluade"/)
  })
})

describe('runDoctor — per-layer failures carry actionable hints', () => {
  it('fails node-version below 22', async () => {
    const report = await run({ nodeVersion: 'v18.19.0' })
    const c = check(report, 'node-version')
    expect(c.status).toBe('fail')
    expect(c.hint).toMatch(/22/)
    expect(report.ok).toBe(false)
  })

  it('passes on every supported Node major', async () => {
    for (const major of SUPPORTED_NODE_MAJORS) {
      const c = check(await run({ nodeVersion: `v${major}.4.1` }), 'node-version')
      expect(c.status, `Node ${major} should be supported`).toBe('pass')
    }
  })

  // The regression that motivated the ceiling: `major >= 20` green-lit the very
  // Node that breaks the native modules, then the next check failed with an ABI
  // mismatch. better-sqlite3 13 (N-API) removed the ABI hazard, but an untested
  // major is still an unchecked claim — doctor must not bless a Node CI never ran.
  it('fails above the supported ceiling instead of green-lighting it', async () => {
    const report = await run({ nodeVersion: 'v28.0.0' })
    const c = check(report, 'node-version')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('v28.0.0')
    expect(report.ok).toBe(false)
  })

  // Majors earlier releases accepted but this one does not: Node 20 (EOL
  // 2026-04, below better-sqlite3 13's `>=22` floor) and Node 21 (never
  // supported). Dropping a major must actually drop it.
  it('fails on majors below the floor that older releases accepted (20, 21)', async () => {
    for (const version of ['v20.11.1', 'v21.7.3']) {
      const c = check(await run({ nodeVersion: version }), 'node-version')
      expect(c.status, `${version} must fail`).toBe('fail')
    }
  })

  it('names a Node the user can actually switch to when it fails', async () => {
    const c = check(await run({ nodeVersion: 'v28.0.0' }), 'node-version')
    expect(c.hint).toBeTruthy()
    const suggested = SUPPORTED_NODE_MAJORS.some((m) => c.hint?.includes(String(m)))
    expect(suggested, `hint should name a supported major: ${c.hint}`).toBe(true)
  })

  it('native-modules hint does not prescribe a remedy that cannot work', async () => {
    const c = check(
      await run({
        loadNativeModules: () => ({
          ok: false,
          detail: 'better-sqlite3: NODE_MODULE_VERSION 115. This version of Node.js requires 137',
        }),
      }),
      'native-modules',
    )
    // `warn`, not `fail`: this fixture is an ABI mismatch, which describes the
    // interpreter running doctor rather than the install (see the ABI test below).
    // The point of THIS test is the hint's content, which is unchanged.
    expect(c.status).toBe('warn')
    // A bare `npm ci` re-resolves `node` from PATH, so it can reinstall the SAME
    // wrong ABI — and without a C++ toolchain the node-gyp fallback cannot
    // succeed at all. The hint must point at the prebuild for the running Node.
    expect(c.hint).toMatch(/prebuild-install/)
    expect(c.hint).toMatch(/process\.version|running Node|--target/)
  })

  it('fails dist-build when a build artifact is missing, hinting npm run build', async () => {
    const report = await run({
      existsSync: (p: string) => !p.includes('schema.sql'),
    })
    const c = check(report, 'dist-build')
    expect(c.status).toBe('fail')
    expect(c.hint).toMatch(/npm run build/)
  })

  it('fails native-modules with the loader error surfaced', async () => {
    const report = await run({
      loadNativeModules: () => ({ ok: false, detail: 'better-sqlite3: invalid ELF header' }),
    })
    const c = check(report, 'native-modules')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('invalid ELF header')
    expect(c.hint).toMatch(/npm ci/)
  })

  // An ABI mismatch describes the interpreter running `scns doctor`, NOT the
  // install. Historically SCNS pinned one Node major for better-sqlite3 while
  // the Copilot CLI required another, so on Windows `scns doctor` ran under the
  // global Node and reported `1 check(s) failed` on a perfectly healthy machine
  // — the same "looks broken to an alpha tester" trap as #54/#56. N-API (13.x)
  // makes mismatches rare (a leftover v12-era binary is the remaining case),
  // but the downgrade-to-WARN stays: a genuinely broken binary still fails, and
  // a stack that truly cannot load it fails `broker-reachable`.
  it('WARNS rather than fails when the native error is an ABI mismatch', async () => {
    const report = await run({
      nodeVersion: 'v24.15.0',
      loadNativeModules: () => ({
        ok: false,
        detail:
          "better-sqlite3: The module 'better_sqlite3.node' was compiled against a " +
          'different Node.js version using NODE_MODULE_VERSION 115. This version of ' +
          'Node.js requires NODE_MODULE_VERSION 137.',
      }),
    })
    const c = check(report, 'native-modules')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('NODE_MODULE_VERSION')
    expect(c.hint).toMatch(/broker-reachable/)
    expect(report.ok).toBe(true)
  })

  it('warns (not fails) on a missing embedding cache, mentioning download + proxy', async () => {
    const report = await run({ listDir: () => [] })
    const c = check(report, 'embedding-cache')
    expect(c.status).toBe('warn')
    expect(c.detail + (c.hint ?? '')).toMatch(/128\s?MB/i)
    expect(c.hint).toMatch(/proxy|SCNS_EMBED_CACHE_DIR/i)
    expect(report.ok).toBe(true)
  })

  it('honors SCNS_EMBED_CACHE_DIR when locating the cache', async () => {
    const seen: string[] = []
    await run({
      env: { SCNS_EMBED_CACHE_DIR: '/relocated/cache' },
      listDir: (p: string) => {
        seen.push(p)
        return ['models--x']
      },
    })
    expect(seen).toContain('/relocated/cache')
  })

  it('fails scns-home-writable with the probed path in the detail', async () => {
    const report = await run({ probeWritable: () => false, scnsHome: '/locked/home' })
    const c = check(report, 'scns-home-writable')
    expect(c.status).toBe('fail')
    // join() normalizes to the native separator the probe path is built with.
    expect(c.detail).toContain(join('/locked/home'))
  })

  it('fails broker-reachable when /health does not answer, hinting scns start', async () => {
    const report = await run({
      httpGet: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    const c = check(report, 'broker-reachable')
    expect(c.status).toBe('fail')
    expect(c.hint).toMatch(/scns start/)
    // Downstream checks that need the broker degrade explicitly, not silently.
    expect(check(report, 'broker-auth').status).toBe('fail')
    expect(check(report, 'meta-resolve-cwd').status).toBe('fail')
  })

  it('respects BROKER_PORT when probing', async () => {
    const urls: string[] = []
    await run({
      env: { BROKER_PORT: '9999' },
      httpGet: async (url: string) => {
        urls.push(url)
        return { status: 200, body: { status: 'ok', resolved: true } }
      },
    })
    expect(urls.some((u) => u.includes(':9999/health'))).toBe(true)
  })

  it('fails broker-auth on 401 with a token-mismatch hint', async () => {
    const report = await run({
      env: { BROKER_TOKEN: 'tok' },
      httpGet: async (url: string) => {
        if (url.endsWith('/health')) return { status: 200, body: { status: 'ok' } }
        if (url.includes('/api/sessions')) return { status: 401, body: {} }
        return { status: 200, body: { resolved: true } }
      },
    })
    const c = check(report, 'broker-auth')
    expect(c.status).toBe('fail')
    expect(c.hint).toMatch(/BROKER_TOKEN|install-extension/)
  })

  it('fails meta-registry when the registry DB is absent, hinting register + supervisor', async () => {
    const report = await run({ existsSync: (p: string) => !p.includes('meta-broker.db') })
    const c = check(report, 'meta-registry')
    expect(c.status).toBe('fail')
    expect(c.hint).toMatch(/meta-broker register/)
  })

  it('warns on meta-resolve-cwd when cwd is unregistered (global-fallback hazard)', async () => {
    const report = await run({
      httpGet: async (url: string) => {
        if (url.endsWith('/health')) return { status: 200, body: { status: 'ok' } }
        if (url.includes('/api/meta/resolve')) {
          return { status: 200, body: { resolved: false, reason: 'no-project-for-path' } }
        }
        return { status: 200, body: {} }
      },
    })
    const c = check(report, 'meta-resolve-cwd')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('no-project-for-path')
    expect(c.hint).toMatch(/meta-broker register/)
  })

  it('fails extension-installed when extension.mjs is absent', async () => {
    const report = await run({ existsSync: (p: string) => !p.includes('extension.mjs') })
    const c = check(report, 'extension-installed')
    expect(c.status).toBe('fail')
    expect(c.hint).toMatch(/scns install-extension/)
  })

  it('reports whether the installed extension embeds a token', async () => {
    const withToken = await run({ readFileSync: () => 'const BROKER_TOKEN = "abc";' })
    expect(check(withToken, 'extension-installed').detail).toMatch(/token embedded/)
    const without = await run({ readFileSync: () => 'const BROKER_TOKEN = null;' })
    expect(check(without, 'extension-installed').detail).toMatch(/no token/)
  })

  it('names both clients in the hint when neither is installed', async () => {
    const report = await run(clientFs({}))
    const c = check(report, 'extension-installed')
    expect(c.status).toBe('fail')
    expect(c.hint).toMatch(/scns install-extension/)
    expect(c.hint).toMatch(/scns install-claude-adapter/)
    expect(check(report, 'claude-adapter-installed').status).toBe('info')
    expect(report.ok).toBe(false)
  })

  it('reports strict-mode ON by default and warns on the =0 opt-out', async () => {
    const dflt = await run()
    expect(check(dflt, 'strict-mode').status).toBe('info')
    expect(check(dflt, 'strict-mode').detail).toMatch(/ON by default/)
    const optOut = await run({ env: { SCNS_REQUIRE_PROJECT_BROKER: '0' } })
    expect(check(optOut, 'strict-mode').status).toBe('warn')
    expect(check(optOut, 'strict-mode').detail).toMatch(/OPTED OUT/)
  })

  // #53 AC4 — a tester must be able to SEE, from doctor alone, that
  // nothing is authorised to push branches, open PRs, file issues, or
  // spend credits on their behalf.
  it('reports all unattended actions OFF on a default install', async () => {
    const report = await run()
    const c = check(report, 'unattended-actions')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/all OFF/i)
    expect(c.detail).toMatch(/opt-in/i)
  })

  it('names each unattended action that is enabled, and warns', async () => {
    const report = await run({
      env: { BROKER_PUBLISH_GATE_PASS: '1', SCNS_DRIFT_WATCHDOG: '1' },
      getOriginRepoSlug: async () => 'j/repo',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-actions')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('gate-pass-publisher')
    expect(c.detail).toContain('drift-watchdog')
    expect(c.detail).not.toContain('north-star-nudge')
    // Still not a failure — it is the operator's choice, loudly surfaced.
    expect(report.ok).toBe(true)
  })

  it('surfaces the family switch turning the whole set on', async () => {
    const report = await run({
      env: { SCNS_UNATTENDED: '1' },
      getOriginRepoSlug: async () => 'j/repo',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-actions')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('gate-pass-publisher')
    expect(c.detail).toContain('team-task-autospawner')
  })
})

// #58 — an enabled unattended writer must act on a repository the
// authenticated account owns. The check FAILS (not warns) on a missing or
// foreign target: a misdirected daemon would push branches or file issues
// on somebody else's repo — most likely the public upstream this install
// was cloned from.
describe('runDoctor — unattended target repo (#58)', () => {
  it('has nothing to verify when no GitHub writer is enabled and no self-issue target is set', async () => {
    const report = await run()
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/nothing to verify/i)
    expect(report.ok).toBe(true)
  })

  it('passes when an enabled writer targets a repo the authenticated account owns', async () => {
    const report = await run({
      env: { BROKER_PUBLISH_GATE_PASS: '1' },
      getOriginRepoSlug: async () => 'me/my-fork',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('pass')
    expect(c.detail).toContain('me/my-fork')
  })

  it('FAILS when an enabled writer has no resolvable GitHub target', async () => {
    const report = await run({
      env: { BROKER_NORTH_STAR_NUDGE: '1' },
      getOriginRepoSlug: async () => null,
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('north-star-nudge')
    expect(report.ok).toBe(false)
  })

  it('FAILS when the target repo is not owned by the authenticated account', async () => {
    const report = await run({
      env: { BROKER_PUBLISH_GATE_PASS: '1' },
      getOriginRepoSlug: async () => 'someone-else/scns',
      probeRepoOwnership: async () => 'not-owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('someone-else/scns')
    expect(report.ok).toBe(false)
  })

  it('FAILS closed when ownership cannot be verified', async () => {
    const report = await run({
      env: { SCNS_DRIFT_WATCHDOG: '1' },
      getOriginRepoSlug: async () => 'me/my-fork',
      probeRepoOwnership: async () => 'unverifiable',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('fail')
    expect(c.detail).toMatch(/gh/i)
    expect(report.ok).toBe(false)
  })

  it('verifies a set SCNS_SELF_ISSUE_REPO even when the unattended family is OFF', async () => {
    const report = await run({
      env: { SCNS_SELF_ISSUE_REPO: 'someone-else/scns' },
      probeRepoOwnership: async () => 'not-owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('someone-else/scns')
  })

  it('uses BROKER_PROJECT_ROOT, when set, as the directory whose origin the writers act on', async () => {
    const seen: string[] = []
    await run({
      env: { BROKER_PUBLISH_GATE_PASS: '1', BROKER_PROJECT_ROOT: '/srv/work-repo' },
      getOriginRepoSlug: async (dir) => {
        seen.push(dir)
        return 'me/my-fork'
      },
      probeRepoOwnership: async () => 'owned',
    })
    expect(seen).toEqual(['/srv/work-repo'])
  })
})

// #63 — the target graph in the meta registry extends the check with two
// graph rules. FAIL on write target = upstream (ownership alone would bless
// the maintainer's daemons writing to the public upstream they own); WARN
// when the clone's origin drifts from the declared write target.
describe('runDoctor — registry target graph (#63)', () => {
  const globalRow = (upstream: string | null, writeTarget: string | null) => ({
    projectId: 'global',
    projectRoot: '',
    upstreamRepo: upstream,
    writeTargetRepo: writeTarget,
  })

  it('verifies a registry-declared singleton target even when env is unset', async () => {
    const report = await run({
      readRegistryTargets: () => [globalRow('owner/public', 'me/home')],
      getOriginRepoSlug: async () => 'me/home',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('pass')
    expect(c.detail).toContain('me/home')
  })

  it('FAILS a registry-declared target the authenticated account does not own', async () => {
    const report = await run({
      readRegistryTargets: () => [globalRow('owner/public', 'someone-else/home')],
      getOriginRepoSlug: async () => 'someone-else/home',
      probeRepoOwnership: async () => 'not-owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('someone-else/home')
  })

  it('FAILS when the declared write target equals the declared upstream, even if owned', async () => {
    // The maintainer owns the public repo, so the ownership rule alone would
    // bless daemons writing to upstream. Identity with upstream is a
    // misdirection regardless of who owns it.
    const report = await run({
      readRegistryTargets: () => [globalRow('owner/public', 'owner/public')],
      getOriginRepoSlug: async () => 'owner/public',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('fail')
    expect(c.detail).toMatch(/upstream/i)
    expect(report.ok).toBe(false)
  })

  it('FAILS when the env override points at the declared upstream', async () => {
    const report = await run({
      env: { SCNS_SELF_ISSUE_REPO: 'owner/public' },
      readRegistryTargets: () => [globalRow('owner/public', null)],
      getOriginRepoSlug: async () => 'owner/public',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('fail')
    expect(c.detail).toMatch(/upstream/i)
  })

  it('WARNS when the clone origin disagrees with the declared write target', async () => {
    const report = await run({
      env: { BROKER_PUBLISH_GATE_PASS: '1' },
      readRegistryTargets: () => [globalRow('owner/public', 'me/new-home')],
      getOriginRepoSlug: async () => 'me/old-home',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('warn')
    expect(c.detail).toMatch(/drift/i)
    expect(c.detail).toContain('me/old-home')
    expect(c.detail).toContain('me/new-home')
    // Drift is a warning, not a failure — the write still lands somewhere owned.
    expect(report.ok).toBe(true)
  })

  it('lets a registered child row govern a writer root inside that project', async () => {
    const report = await run({
      env: { BROKER_PUBLISH_GATE_PASS: '1', BROKER_PROJECT_ROOT: '/srv/child-repo' },
      readRegistryTargets: () => [
        globalRow('owner/public', 'me/home'),
        {
          projectId: 'child-a',
          projectRoot: '/srv/child-repo',
          upstreamRepo: null,
          writeTargetRepo: 'me/child-repo',
        },
      ],
      getOriginRepoSlug: async () => 'me/child-repo',
      probeRepoOwnership: async () => 'owned',
    })
    const c = check(report, 'unattended-target-repo')
    // Matching the child's declared target: no drift against the GLOBAL row.
    expect(c.status).toBe('pass')
  })

  it('still has nothing to verify when the graph declares no write target and nothing is enabled', async () => {
    const report = await run({
      readRegistryTargets: () => [globalRow('owner/public', null)],
    })
    const c = check(report, 'unattended-target-repo')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/nothing to verify/i)
  })
})

describe('formatReport — cross-platform console output', () => {
  it('uses ASCII status tags (cmd.exe-safe) and one line per check plus hints', async () => {
    const report = await run({ nodeVersion: 'v18.0.0' })
    const text = formatReport(report)
    expect(text).toContain('[FAIL] node-version')
    expect(text).toContain('[OK]')
    expect(text).toMatch(/hint:/)
    expect(text).not.toMatch(/[✓✗✔✘]/u)
  })

  it('ends with an overall verdict line', async () => {
    const healthy = formatReport(await run())
    expect(healthy).toMatch(/all checks passed/i)
    const broken = formatReport(await run({ nodeVersion: 'v18.0.0' }))
    expect(broken).toMatch(/1 check\(s\) failed/i)
  })
})

// =====================================================================
// The supported-Node range must be stated identically everywhere.
//
// `engines` claimed `>=20.0.0` while the native modules only loaded on a
// subset of that range. Deriving the range from one exported constant and
// asserting package.json against it makes that class of drift a test failure
// rather than an ENOENT on someone else's machine.
// =====================================================================

describe('supported Node range is declared consistently', () => {
  const pkg = JSON.parse(
    readFileSync(resolve(__dirname, '..', '..', '..', 'package.json'), 'utf-8'),
  ) as { engines?: { node?: string } }

  it('package.json engines.node matches the doctor ceiling exactly', () => {
    expect(pkg.engines?.node).toBe(SUPPORTED_NODE_RANGE)
  })

  it('the declared range is derived from the supported majors', () => {
    expect(SUPPORTED_NODE_RANGE).toBe(SUPPORTED_NODE_MAJORS.map((m) => `^${m}.0.0`).join(' || '))
  })

  it('excludes EOL majors and majors CI does not exercise', () => {
    for (const unsupported of [18, 19, 20, 21, 27]) {
      expect(
        SUPPORTED_NODE_MAJORS as readonly number[],
        `Node ${unsupported} is EOL or untested by CI and must not be declared supported`,
      ).not.toContain(unsupported)
    }
  })
})

// ── #61 — durability checks ──────────────────────────────────────────
// `scns doctor` reported "all checks passed" minutes before an 11h47m
// outage, because every check asked "is it up NOW?" and none asked "will
// anything bring it back?".
describe('runDoctor — supervision durability (#61)', () => {
  it('passes on darwin when the launchd plist is installed', async () => {
    const r = await run({ platform: 'darwin' })
    const c = check(r, 'supervision-root')
    expect(c.status).toBe('pass')
    expect(c.detail).toContain('launchd')
  })

  it('FAILS on darwin when no plist is installed — nothing would relaunch the broker', async () => {
    const r = await run({ platform: 'darwin', existsSync: () => false })
    expect(check(r, 'supervision-root').status).toBe('fail')
    expect(r.ok).toBe(false)
  })

  it('FAILS on win32 when neither the Startup shim nor a watchdog exists', async () => {
    const r = await run({ platform: 'win32', existsSync: () => false })
    const c = check(r, 'supervision-root')
    expect(c.status).toBe('fail')
    expect(c.hint).toContain('scns install')
  })

  it('WARNS on win32 when the shim is installed but no watchdog is running', async () => {
    const r = await run({
      platform: 'win32',
      existsSync: (p: string) => p.includes('Startup'),
    })
    const c = check(r, 'supervision-root')
    expect(c.status).toBe('warn')
    expect(c.detail).toMatch(/not running|no watchdog/i)
  })

  it('passes on win32 when a live watchdog holds its pidfile', async () => {
    const r = await run({
      platform: 'win32',
      existsSync: () => true,
      readFileSync: (p: string) =>
        p.includes('watchdog')
          ? JSON.stringify({ pid: process.pid, port: 0 })
          : 'const BROKER_TOKEN = null;',
      isProcessAlive: () => true,
    })
    const c = check(r, 'supervision-root')
    expect(c.status).toBe('pass')
    expect(c.detail).toContain('watchdog')
  })

  it('treats a STALE watchdog pidfile as not running', async () => {
    const r = await run({
      platform: 'win32',
      existsSync: () => true,
      readFileSync: (p: string) =>
        p.includes('watchdog')
          ? JSON.stringify({ pid: 999999, port: 0 })
          : 'const BROKER_TOKEN = null;',
      isProcessAlive: () => false,
    })
    expect(check(r, 'supervision-root').status).toBe('warn')
  })

  it('reports self-heal as DISARMED on an unsupervised win32 host', async () => {
    const r = await run({ platform: 'win32', existsSync: () => false })
    const c = check(r, 'self-heal-arming')
    expect(c.detail).toMatch(/disarmed/i)
    expect(c.status).toBe('warn')
  })

  // `decideSelfHealArming` reads the DOCTOR's env, so on a supervised win32 host
  // it said "disarmed — no relaunch substrate … install a supervision root" in the
  // same report where `supervision-root` said the watchdog was running, and while
  // the live broker logged "Self-heal armed — supervision=external-watchdog".
  // The arming report must describe the supervised broker, not the operator shell.
  it('does not tell a SUPERVISED win32 host to install a supervision root', async () => {
    const r = await run({
      platform: 'win32',
      existsSync: () => true,
      readFileSync: (p: string) =>
        p.includes('watchdog')
          ? JSON.stringify({ pid: process.pid, port: 0 })
          : 'const BROKER_TOKEN = null;',
      isProcessAlive: () => true,
    })
    expect(check(r, 'supervision-root').status).toBe('pass')
    const c = check(r, 'self-heal-arming')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/supervis/i)
    expect(c.hint ?? '').not.toMatch(/install a supervision root/)
  })

  it('reports self-heal as armed on darwin', async () => {
    const c = check(await run({ platform: 'darwin' }), 'self-heal-arming')
    expect(c.status).toBe('info')
    expect(c.detail).toMatch(/armed/i)
  })

  it('flags a FORCED self-heal on an unsupervised host as the footgun it is', async () => {
    const r = await run({ platform: 'win32', env: { SCNS_BROKER_SELF_HEAL: '1' } })
    const c = check(r, 'self-heal-arming')
    expect(c.status).toBe('warn')
    expect(c.detail).toMatch(/will NOT be relaunched|not be relaunched/i)
  })

  it('a healthy broker does not make the durability check pass', async () => {
    // The exact shape of the outage: broker up, nothing supervising it.
    const r = await run({ platform: 'win32', existsSync: () => false })
    expect(check(r, 'broker-reachable').status).toBe('pass')
    expect(check(r, 'supervision-root').status).toBe('fail')
    expect(formatReport(r)).toContain('check(s) failed')
  })
})

describe('runDoctor — meta-broker supervision (#61)', () => {
  it('fails when projects are registered but no meta-broker is running', async () => {
    // The outage this names: the GLOBAL broker stays perfectly healthy, so every
    // other check passes while every session in every registered repo quietly
    // writes to the shared brain instead of its own project.
    const r = await run({ countRegisteredProjects: () => 3, readLivePid: () => null })
    const c = check(r, 'meta-broker-supervision')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('global:fallback')
    expect(c.hint).toContain('--supervise-meta')
    expect(r.ok).toBe(false)
  })

  it('on linux, points at the systemd unit `scns install` writes', async () => {
    const r = await run({
      platform: 'linux',
      countRegisteredProjects: () => 1,
      readLivePid: () => null,
    })
    const c = check(r, 'meta-broker-supervision')
    expect(c.status).toBe('fail')
    expect(c.hint).toContain('systemctl --user enable --now scns-meta-broker')
    expect(c.hint).toContain('scns install')
  })

  it('passes when a meta-broker is running for the registered projects', async () => {
    const c = check(
      await run({ countRegisteredProjects: () => 2, readLivePid: () => 4242 }),
      'meta-broker-supervision',
    )
    expect(c.status).toBe('pass')
    expect(c.detail).toContain('4242')
    expect(c.detail).toContain('2 registered project(s)')
  })

  it('stays quiet when nothing is registered — supervising it would be opt-in for nobody', async () => {
    const c = check(
      await run({ countRegisteredProjects: () => 0, readLivePid: () => null }),
      'meta-broker-supervision',
    )
    expect(c.status).toBe('info')
    expect(c.detail).toContain('nothing to supervise')
  })

  it('says so, rather than guessing, when the registry cannot be read', async () => {
    const c = check(
      await run({ countRegisteredProjects: () => null, readLivePid: () => null }),
      'meta-broker-supervision',
    )
    expect(c.status).toBe('info')
    expect(c.detail).toContain('not readable')
  })
})

// ── Client integrations: Copilot extension and Claude Code adapter ────────
// doctor used to know one client. On a machine that runs Claude Code only it
// reported `[FAIL] extension-installed` forever, and said nothing about the
// adapter that was actually carrying the sessions.

const C_HOME = '/Users/j'
const C_EXT = `${C_HOME}/.copilot/extensions/scns/extension.mjs`
const C_SETTINGS = `${C_HOME}/.claude/settings.json`
const C_SCRIPT = `${C_HOME}/.scns/claude-adapter/scns-claude-hook.mjs`
const C_BUILT = '/opt/scns/dist/claude-adapter/scns-claude-hook.mjs'
const C_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PostToolUse',
  'PostToolUseFailure',
  'SessionEnd',
]
const C_PATHS = [C_EXT, C_SETTINGS, C_SCRIPT, C_BUILT]

function adapterSettings(events: readonly string[] = C_EVENTS, script: string = C_SCRIPT): string {
  const hooks: Record<string, unknown> = {}
  for (const e of events) {
    hooks[e] = [{ hooks: [{ type: 'command', command: `"/usr/bin/node" "${script}" ${e}` }] }]
  }
  return JSON.stringify({ model: 'x', hooks })
}

/**
 * Fake fs for the four client-integration paths only; every other path stays
 * "present" so the rest of the ladder is healthy. Paths are compared with
 * forward slashes so the fake holds on win32, where `join` emits backslashes.
 */
function clientFs(files: Record<string, string>): Partial<DoctorDeps> {
  const norm = (p: string) => p.replace(/\\/g, '/')
  return {
    existsSync: (p: string) => (C_PATHS.includes(norm(p)) ? norm(p) in files : true),
    readFileSync: (p: string) => {
      const content = files[norm(p)]
      if (content === undefined) {
        if (C_PATHS.includes(norm(p))) throw new Error(`ENOENT: ${p}`)
        return 'const BROKER_TOKEN = null;'
      }
      return content
    },
  }
}

describe('runDoctor — client integrations', () => {
  it('a Claude-only machine is healthy: adapter passes, the missing extension is info', async () => {
    const report = await run(
      clientFs({
        [C_SETTINGS]: adapterSettings(),
        [C_SCRIPT]: '// hook build 7',
        [C_BUILT]: '// hook build 7',
      }),
    )
    const adapter = check(report, 'claude-adapter-installed')
    expect(adapter.status).toBe('pass')
    expect(adapter.detail).toContain(C_SCRIPT)
    expect(adapter.detail).toContain('5 hook events')
    const ext = check(report, 'extension-installed')
    expect(ext.status).toBe('info')
    expect(ext.detail).toMatch(/Claude Code adapter/)
    expect(report.ok).toBe(true)
  })

  it('both clients installed: both pass', async () => {
    const report = await run(
      clientFs({
        [C_EXT]: 'const BROKER_TOKEN = null;',
        [C_SETTINGS]: adapterSettings(),
        [C_SCRIPT]: '// hook',
        [C_BUILT]: '// hook',
      }),
    )
    expect(check(report, 'extension-installed').status).toBe('pass')
    expect(check(report, 'claude-adapter-installed').status).toBe('pass')
  })

  it('a Copilot-only machine is unchanged: extension passes, the adapter is info', async () => {
    const report = await run(clientFs({ [C_EXT]: 'const BROKER_TOKEN = null;' }))
    expect(check(report, 'extension-installed').status).toBe('pass')
    const adapter = check(report, 'claude-adapter-installed')
    expect(adapter.status).toBe('info')
    expect(adapter.detail).toMatch(/not installed/)
    expect(report.ok).toBe(true)
  })

  it('fails when the hooks point at a script that is not there', async () => {
    // Every hook invocation errors in this state; the sessions feed nothing.
    const report = await run(clientFs({ [C_SETTINGS]: adapterSettings() }))
    const adapter = check(report, 'claude-adapter-installed')
    expect(adapter.status).toBe('fail')
    expect(adapter.detail).toContain(C_SCRIPT)
    expect(adapter.hint).toMatch(/scns install-claude-adapter/)
    // One failure, not two: the adapter check carries it.
    expect(check(report, 'extension-installed').status).toBe('info')
    expect(report.ok).toBe(false)
  })

  it('warns when some hook events are missing', async () => {
    const report = await run(
      clientFs({
        [C_SETTINGS]: adapterSettings(['SessionStart', 'UserPromptSubmit', 'PostToolUse']),
        [C_SCRIPT]: '// hook',
        [C_BUILT]: '// hook',
      }),
    )
    const adapter = check(report, 'claude-adapter-installed')
    expect(adapter.status).toBe('warn')
    expect(adapter.detail).toContain('PostToolUseFailure')
    expect(adapter.detail).toContain('SessionEnd')
    expect(adapter.hint).toMatch(/scns install-claude-adapter/)
  })

  it('warns when the installed script differs from this build', async () => {
    const report = await run(
      clientFs({
        [C_SETTINGS]: adapterSettings(),
        [C_SCRIPT]: '// hook build 6',
        [C_BUILT]: '// hook build 7',
      }),
    )
    const adapter = check(report, 'claude-adapter-installed')
    expect(adapter.status).toBe('warn')
    expect(adapter.detail).toMatch(/differs from this build/)
    expect(adapter.hint).toMatch(/scns install-claude-adapter/)
  })

  it('makes no staleness claim when this checkout has no built script to compare', async () => {
    const report = await run(
      clientFs({ [C_SETTINGS]: adapterSettings(), [C_SCRIPT]: '// hook build 6' }),
    )
    expect(check(report, 'claude-adapter-installed').status).toBe('pass')
  })

  it('warns, rather than guessing, when the Claude settings file is not JSON', async () => {
    const report = await run(clientFs({ [C_SETTINGS]: '{ not json' }))
    const adapter = check(report, 'claude-adapter-installed')
    expect(adapter.status).toBe('warn')
    expect(adapter.detail).toContain('settings.json')
  })
})
