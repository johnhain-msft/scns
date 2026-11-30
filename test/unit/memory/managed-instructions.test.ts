/**
 * managed-instructions (issue #66) — the standalone, untracked home of the
 * learned negative-memory block, and the loss-free migration away from the
 * legacy tracked `.github/copilot-instructions.md`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  BLOCK_END,
  BLOCK_START,
  MANAGED_INSTRUCTIONS_HEADER,
  MANAGED_INSTRUCTIONS_RELATIVE_PATH,
  fileHasNonEmptyBlock,
  legacyInstructionsPath,
  managedBlockInner,
  managedInstructionsPath,
  migrateLegacyManagedBlock,
  stripLegacyManagedBlock,
} from '../../../src/memory/managed-instructions.js'
import { applyNegativeMemories } from '../../../src/memory/negative-memory-applicator.js'
import { createVault } from '../../../src/memory/vault.js'

const RULE_BLOCK = `${BLOCK_START}\n## Things to AVOID (learned from experience)\n\n- never do the thing\n${BLOCK_END}`
const EMPTY_BLOCK = `${BLOCK_START}\n${BLOCK_END}`

describe('managed-instructions (issue #66)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'managed-instr-test-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function writeLegacy(content: string): string {
    const p = legacyInstructionsPath(root)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content, 'utf-8')
    return p
  }

  function writeManaged(content: string): string {
    const p = managedInstructionsPath(root)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content, 'utf-8')
    return p
  }

  describe('managedBlockInner / fileHasNonEmptyBlock', () => {
    it('reads the trimmed inner text and classifies emptiness', () => {
      expect(managedBlockInner(`pre\n${RULE_BLOCK}\npost`)).toContain('never do the thing')
      expect(managedBlockInner(EMPTY_BLOCK)).toBe('')
      expect(managedBlockInner('no block here')).toBeNull()

      const p = writeManaged(MANAGED_INSTRUCTIONS_HEADER + RULE_BLOCK + '\n')
      expect(fileHasNonEmptyBlock(p)).toBe(true)
      writeFileSync(p, MANAGED_INSTRUCTIONS_HEADER + EMPTY_BLOCK + '\n', 'utf-8')
      expect(fileHasNonEmptyBlock(p)).toBe(false)
      expect(fileHasNonEmptyBlock(join(root, 'absent.md'))).toBe(false)
    })
  })

  describe('stripLegacyManagedBlock', () => {
    it('excises the block and keeps surrounding upstream content', () => {
      const p = writeLegacy(`# Upstream heading\n\n${RULE_BLOCK}\n\nUpstream trailer.\n`)
      expect(stripLegacyManagedBlock(root)).toBe(true)
      const after = readFileSync(p, 'utf-8')
      expect(after).toContain('# Upstream heading')
      expect(after).toContain('Upstream trailer.')
      expect(after).not.toContain(BLOCK_START)
    })

    it('drops the leading blank run when the block headed the file', () => {
      const p = writeLegacy(`${RULE_BLOCK}\n\n# Upstream heading\n`)
      expect(stripLegacyManagedBlock(root)).toBe(true)
      expect(readFileSync(p, 'utf-8')).toBe('# Upstream heading\n')
    })

    it('unlinks the file when the block was its ONLY content', () => {
      const p = writeLegacy(`${RULE_BLOCK}\n`)
      expect(stripLegacyManagedBlock(root)).toBe(true)
      expect(existsSync(p)).toBe(false)
    })

    it('no-ops on absent file or absent block', () => {
      expect(stripLegacyManagedBlock(root)).toBe(false)
      writeLegacy('# Upstream only\n')
      expect(stripLegacyManagedBlock(root)).toBe(false)
      expect(readFileSync(legacyInstructionsPath(root), 'utf-8')).toBe('# Upstream only\n')
    })
  })

  describe('migrateLegacyManagedBlock — never lose the only copy of the rules', () => {
    it('REFUSES while the legacy block is the only non-empty copy', () => {
      const p = writeLegacy(`${RULE_BLOCK}\n`)
      // no managed file at all
      expect(migrateLegacyManagedBlock(root)).toBe(false)
      expect(readFileSync(p, 'utf-8')).toContain('never do the thing')
      // managed file exists but its block is empty
      writeManaged(MANAGED_INSTRUCTIONS_HEADER + EMPTY_BLOCK + '\n')
      expect(migrateLegacyManagedBlock(root)).toBe(false)
      expect(readFileSync(p, 'utf-8')).toContain('never do the thing')
    })

    it('strips once the managed file holds a non-empty block', () => {
      writeLegacy(`${RULE_BLOCK}\n`)
      writeManaged(MANAGED_INSTRUCTIONS_HEADER + RULE_BLOCK + '\n')
      expect(migrateLegacyManagedBlock(root)).toBe(true)
      expect(existsSync(legacyInstructionsPath(root))).toBe(false)
    })

    it('strips empty legacy markers without needing the managed file', () => {
      writeLegacy(`# Upstream\n\n${EMPTY_BLOCK}\n`)
      expect(migrateLegacyManagedBlock(root)).toBe(true)
      expect(readFileSync(legacyInstructionsPath(root), 'utf-8')).not.toContain(BLOCK_START)
    })
  })

  describe('applyNegativeMemories end-to-end (acceptance: git status stays clean)', () => {
    function seedVaultWithRule(vaultDir: string) {
      const vault = createVault({ rootDir: vaultDir })
      vault.write(
        'negative/mem-1.md',
        [
          '---',
          'id: mem-1',
          'dontRule: never do the thing',
          'category: frustration',
          'target: general',
          'confidence: 0.9',
          'source: heuristic',
          'targetApplied: false',
          'createdAt: 2026-01-01T00:00:00.000Z',
          '---',
          'body',
        ].join('\n'),
      )
      return vault
    }

    it('projects into the untracked file, migrates the legacy block, and leaves a real git repo clean', () => {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', root, ...args], { encoding: 'utf-8' })

      // A minimal install-shaped repo: tracked legacy file carrying the old
      // block, plus the engine .gitignore line for the managed file.
      git('init', '-q')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'test')
      writeLegacy(`${RULE_BLOCK}\n`)
      writeFileSync(join(root, '.gitignore'), `${MANAGED_INSTRUCTIONS_RELATIVE_PATH}\n`, 'utf-8')
      git('add', '.gitignore', '.github/copilot-instructions.md')
      git('commit', '-q', '-m', 'seed')

      const vaultDir = mkdtempSync(join(tmpdir(), 'managed-instr-vault-'))
      try {
        const result = applyNegativeMemories({
          vault: seedVaultWithRule(vaultDir),
          projectRoot: root,
          allowUnjudged: true,
        })
        expect(result.appliedCount).toBe(1)

        // New home: header + block, applies repo-wide.
        const managed = readFileSync(managedInstructionsPath(root), 'utf-8')
        expect(managed).toContain('applyTo: "**"')
        expect(managed).toContain('never do the thing')

        // Legacy block gone (file was only the block → unlinked).
        expect(existsSync(legacyInstructionsPath(root))).toBe(false)

        // The acceptance criterion: the work tree shows only the legacy
        // file's deletion (the instance's one-time migration commit), and
        // the NEW projection is invisible to git.
        const status = git('status', '--porcelain')
          .split('\n')
          .filter((l) => l.trim() !== '')
        expect(status).toEqual([' D .github/copilot-instructions.md'])
      } finally {
        rmSync(vaultDir, { recursive: true, force: true })
      }
    })

    it('re-apply with a populated managed file is git-invisible (steady state)', () => {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', root, ...args], { encoding: 'utf-8' })
      git('init', '-q')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'test')
      writeFileSync(join(root, '.gitignore'), `${MANAGED_INSTRUCTIONS_RELATIVE_PATH}\n`, 'utf-8')
      git('add', '.gitignore')
      git('commit', '-q', '-m', 'seed')

      const vaultDir = mkdtempSync(join(tmpdir(), 'managed-instr-vault-'))
      try {
        const cfg = { vault: seedVaultWithRule(vaultDir), projectRoot: root, allowUnjudged: true }
        applyNegativeMemories(cfg)
        applyNegativeMemories(cfg)
        expect(git('status', '--porcelain').trim()).toBe('')
      } finally {
        rmSync(vaultDir, { recursive: true, force: true })
      }
    })
  })
})
