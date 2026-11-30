/**
 * Issue #66 backstops — instance-generated artifacts must be impossible to
 * commit even if something writes to the old in-tree paths again.
 *
 * Two levels, per the issue's acceptance criteria:
 *   1. gitignore level: the REAL repo's .gitignore ignores the old evidence /
 *      probe paths and the new instance-owned files.
 *   2. gate level: a real `git add -A` (the agent-sweep shape that committed
 *      evidence twice in the pre-public history) stages none of them.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** Paths an instance writer or a crashed run could drop into the tree. */
const MUST_BE_IGNORED = [
  'docs/evidence/auto-restart-soak-2099-01-01T00-00-00-000Z.json',
  'docs/evidence/v1-copilot-e2e-2099-01-01.md',
  'docs/evidence/acp-probes/probe-1.json',
  '.scns/probes/probe-1.json',
  '.github/hooks/scns-hooks.json',
  '.github/instructions/scns-learned.instructions.md',
] as const

describe('instance-artifact backstops (issue #66)', () => {
  it('gitignore level: the repo ignores every old evidence/probe path and the new instance files', () => {
    for (const path of MUST_BE_IGNORED) {
      // exit 0 = ignored; exit 1 (throws) = NOT ignored.
      expect(
        () => execFileSync('git', ['-C', REPO_ROOT, 'check-ignore', '-q', path]),
        `${path} must be gitignored`,
      ).not.toThrow()
    }
  })

  it('gitignore level: source trees stay committable (the backstop is narrow)', () => {
    for (const path of ['src/memory/vault.ts', 'docs/NORTH_STAR.md', '.github/workflows/ci.yml']) {
      expect(
        () => execFileSync('git', ['-C', REPO_ROOT, 'check-ignore', '-q', path]),
        `${path} must NOT be gitignored`,
      ).toThrow()
    }
  })

  describe('gate level: git add -A cannot sweep instance artifacts into a commit', () => {
    let repo: string
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { encoding: 'utf-8' })

    beforeEach(() => {
      repo = mkdtempSync(join(tmpdir(), 'backstop-gate-test-'))
      git('init', '-q')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'test')
      // The REAL .gitignore under test, verbatim.
      copyFileSync(join(REPO_ROOT, '.gitignore'), join(repo, '.gitignore'))
      writeFileSync(join(repo, 'README.md'), 'seed\n', 'utf-8')
      git('add', '.gitignore', 'README.md')
      git('commit', '-q', '-m', 'seed')
    })

    afterEach(() => {
      rmSync(repo, { recursive: true, force: true })
    })

    it('stages a legitimate change but none of the artifact paths', () => {
      for (const path of MUST_BE_IGNORED) {
        const abs = join(repo, path)
        mkdirSync(dirname(abs), { recursive: true })
        writeFileSync(abs, 'instance artifact\n', 'utf-8')
      }
      writeFileSync(join(repo, 'legit.ts'), 'export const ok = 1\n', 'utf-8')

      git('add', '-A')
      const staged = git('diff', '--cached', '--name-only')
        .split('\n')
        .filter((l) => l.trim() !== '')
      expect(staged).toEqual(['legit.ts'])
    })
  })
})
