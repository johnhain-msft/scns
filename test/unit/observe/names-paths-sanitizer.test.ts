/**
 * Names-and-paths sanitizer (issue #67) — identifying-context detection for
 * the contribute-up path: user paths (Unix + Windows), local hostnames,
 * emails, and injected account/registry names. Composes with the secret
 * sanitizer without double-redacting overlapping spans.
 */

import { describe, it, expect } from 'vitest'
import {
  createNamesPathsSanitizer,
  mergeDetections,
  redactDetections,
  type NamesPathsDetection,
} from '../../../src/observe/names-paths-sanitizer.js'
import { createSecretSanitizer } from '../../../src/observe/secret-sanitizer.js'

function types(detections: readonly NamesPathsDetection[]): string[] {
  return detections.map((d) => d.type)
}

function matched(text: string, detections: readonly NamesPathsDetection[]): string[] {
  return detections.map((d) => text.slice(d.index, d.index + d.length))
}

describe('names-paths-sanitizer (issue #67)', () => {
  describe('user paths', () => {
    it('detects macOS home paths with their full subpath', () => {
      const s = createNamesPathsSanitizer()
      const text = 'log at /Users/alice/Coding_Projects/widget/src/index.ts said hi'
      const d = s.detect(text)
      expect(types(d)).toEqual(['user-path'])
      expect(matched(text, d)).toEqual(['/Users/alice/Coding_Projects/widget/src/index.ts'])
    })

    it('detects Linux home paths', () => {
      const s = createNamesPathsSanitizer()
      const d = s.detect('built in /home/builder/work/repo')
      expect(types(d)).toEqual(['user-path'])
    })

    it('detects Windows profile paths with backslashes, forward slashes, and JSON-escaped doubles', () => {
      const s = createNamesPathsSanitizer()
      for (const text of [
        String.raw`saved to C:\Users\alice\Documents\notes.txt done`,
        'saved to C:/Users/alice/Documents/notes.txt done',
        String.raw`{"path":"C:\\Users\\alice\\repo"}`,
        String.raw`on D:\Users\bob desk`,
      ]) {
        const d = s.detect(text)
        expect(types(d), text).toEqual(['user-path'])
      }
    })

    it('does NOT flag repo-relative paths — the common content of a legitimate diff', () => {
      const s = createNamesPathsSanitizer()
      const diff = [
        'diff --git a/src/memory/lessons.ts b/src/memory/lessons.ts',
        '+import { join } from "node:path"',
        '+const p = join("docs", "plans", "split.md")',
        'see docs/plans/public-private-split.md and scripts/lib/scns-dirs.mjs',
        'the Users table and the home screen',
      ].join('\n')
      expect(s.detect(diff)).toEqual([])
    })

    it('detects paths on unified-diff deletion lines and after a glued colon', () => {
      const s = createNamesPathsSanitizer()
      expect(types(s.detect('-/Users/alice/secret/notes.txt'))).toEqual(['user-path'])
      expect(types(s.detect('root:/Users/alice/proj'))).toEqual(['user-path'])
      expect(types(s.detect('volumes:\n  - /home/alice/data:/data'))).toContain('user-path')
    })

    it('detects unicode usernames', () => {
      const s = createNamesPathsSanitizer()
      const text = 'files in /Users/josé/docs and /home/日本/work here'
      expect(types(s.detect(text))).toEqual(['user-path', 'user-path'])
    })

    it('does NOT flag /home/ inside URLs or relative paths', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('https://example.com/home/page')).toEqual([])
      expect(s.detect('see app/home/view.tsx and ./home/x')).toEqual([])
    })
  })

  describe('missed user-path forms (issue #92)', () => {
    it('detects file:// URLs of home paths — the stack-trace form', () => {
      const s = createNamesPathsSanitizer()
      const text = 'at file:///Users/alice/project/src/index.ts:10:5'
      const d = s.detect(text)
      expect(types(d)).toEqual(['user-path'])
      expect(matched(text, d)).toEqual(['file:///Users/alice/project/src/index.ts'])
      expect(types(s.detect('open file:///home/builder/work/log.txt now'))).toEqual(['user-path'])
    })

    it('detects doubled-slash path-join output', () => {
      const s = createNamesPathsSanitizer()
      const text = 'wrote //Users/alice/secret.txt today'
      const d = s.detect(text)
      expect(types(d)).toEqual(['user-path'])
      expect(matched(text, d)).toEqual(['//Users/alice/secret.txt'])
    })

    it('detects JSON-escaped forward-slash paths through their full span', () => {
      const s = createNamesPathsSanitizer()
      const text = String.raw`{"p":"\/Users\/alice\/repo"}`
      const d = s.detect(text)
      expect(types(d)).toEqual(['user-path'])
      expect(matched(text, d)).toEqual([String.raw`\/Users\/alice\/repo`])
    })

    it('matches case-insensitively — macOS filesystems are case-insensitive', () => {
      const s = createNamesPathsSanitizer()
      expect(types(s.detect('ls /users/alice/documents'))).toEqual(['user-path'])
      expect(types(s.detect('see /USERS/ALICE/REPO notes'))).toEqual(['user-path'])
    })

    it('still ignores protocol-relative and non-file scheme URLs', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('script at //cdn.example.com/lib.js')).toEqual([])
      expect(s.detect('intranet https://home/dashboard link')).toEqual([])
    })

    it('documented residual: URL-encoded paths are NOT detected — decode before the pass', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('q=%2FUsers%2Falice%2Frepo')).toEqual([])
    })

    it('the #92 pattern changes stay linear on adversarial floods', () => {
      // PR #89 lesson: every new/changed sanitizer regex gets a flood test —
      // the second ReDoS (hostname dash flood) was only found AFTER review.
      const s = createNamesPathsSanitizer()
      expect(s.detect(String.raw`\/`.repeat(100_000) + ' end')).toEqual([])
      expect(s.detect('\\'.repeat(200_000) + ' end')).toEqual([])
      expect(s.detect('file:'.repeat(50_000) + ' end')).toEqual([])
      expect(s.detect('file:///'.repeat(40_000) + ' end')).toEqual([])
      expect(s.detect('/'.repeat(200_000) + ' end')).toEqual([])
      expect(s.detect('//'.repeat(100_000) + 'Users end')).toEqual([])
      // pathological continuations after a real match stay linear too
      expect(types(s.detect('/Users/alice' + '/'.repeat(200_000)))).toEqual(['user-path'])
      expect(types(s.detect('/Users/alice' + String.raw`\/`.repeat(100_000)))).toEqual([
        'user-path',
      ])
      // and the new starts do not cost real matches mid-text
      const tail = ' then file:///Users/dave/app.ts and ' + String.raw`{"p":"\/Users\/erin\/x"}`
      expect(types(s.detect('file:'.repeat(50_000) + tail))).toEqual(['user-path', 'user-path'])
    })
  })

  describe('waiver-tax exclusions (issue #94)', () => {
    it('does NOT flag CI and container home dirs — they identify nobody', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('/home/runner/work/engine/engine/src/cli.ts failed')).toEqual([])
      expect(s.detect('WORKDIR /home/node')).toEqual([])
      expect(s.detect('macOS runner at /Users/runner/work/repo/file.ts')).toEqual([])
    })

    it('still flags usernames that merely start with a carve-out name', () => {
      const s = createNamesPathsSanitizer()
      expect(types(s.detect('data in /home/nodejs/app'))).toEqual(['user-path'])
      expect(types(s.detect('deploy user /home/runner-prod/x'))).toEqual(['user-path'])
    })

    it('does NOT flag quoted shallow web routes', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('router.get("/home/dashboard")')).toEqual([])
      expect(s.detect('<a href="/home/settings">Settings</a>')).toEqual([])
      expect(s.detect('navigate(`/users/42`)')).toEqual([])
      expect(s.detect("app.post('/users/sync')")).toEqual([])
    })

    it('still flags quoted real home paths — depth, env assignment, or a path-taking call', () => {
      const s = createNamesPathsSanitizer()
      expect(types(s.detect('fs.readFile("/home/alice/data.json")'))).toEqual(['user-path'])
      expect(types(s.detect('HOME="/home/alice" in the env dump'))).toEqual(['user-path'])
      expect(types(s.detect('"HOME": "/home/alice"'))).toEqual(['user-path'])
      expect(types(s.detect('os.chdir("/home/alice")'))).toEqual(['user-path'])
      expect(types(s.detect('cwd was /home/alice at the time'))).toEqual(['user-path'])
    })

    it('does NOT flag uppercase retina asset names', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('added ICON@2X.PNG and Logo@3x.Png')).toEqual([])
    })

    it('documented residual: a ccTLD .md email is NOT detected (extension-list gap)', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('mail user@corpmail.md for access')).toEqual([])
    })
  })

  describe('span-helper hardening (issue #94)', () => {
    it('mergeDetections drops zero- and negative-length spans', () => {
      expect(mergeDetections([{ index: 3, length: 0 }], [{ index: 5, length: 2 }])).toEqual([
        { index: 5, length: 2 },
      ])
      expect(mergeDetections([{ index: 3, length: -2 }])).toEqual([])
    })

    it('redactDetections throws on unsorted, overlapping, empty, or out-of-bounds spans', () => {
      const text = '0123456789'
      expect(() =>
        redactDetections(text, [
          { index: 4, length: 2 },
          { index: 0, length: 2 },
        ]),
      ).toThrow(RangeError)
      expect(() =>
        redactDetections(text, [
          { index: 0, length: 4 },
          { index: 2, length: 4 },
        ]),
      ).toThrow(RangeError)
      expect(() => redactDetections(text, [{ index: 3, length: 0 }])).toThrow(RangeError)
      expect(() => redactDetections(text, [{ index: 8, length: 5 }])).toThrow(RangeError)
      // a valid list still redacts
      expect(
        redactDetections(
          text,
          [
            { index: 0, length: 2 },
            { index: 4, length: 2 },
          ],
          '[X]',
        ),
      ).toBe('[X]23[X]6789')
    })

    it('sanitize is idempotent — a second pass changes nothing', () => {
      const s = createNamesPathsSanitizer()
      const text = [
        'mail bob@example.com from /Users/bob/notes on nas.local',
        'file:///home/carol/app.ts and ' + String.raw`{"p":"\/Users\/dave\/x"}` + ' at 192.168.1.4',
        'router.get("/home/dashboard") stays, HOME="/home/erin" goes',
      ].join('\n')
      const once = s.sanitize(text)
      expect(s.sanitize(once)).toBe(once)
    })
  })

  describe('hostnames and local network names', () => {
    it('detects mDNS and local-domain hostnames', () => {
      const s = createNamesPathsSanitizer()
      const text = 'reach Johns-MacBook-Pro.local or nas.lan or build01.internal'
      expect(types(s.detect(text))).toEqual(['hostname', 'hostname', 'hostname'])
    })

    it('detects private IPv4 literals but never loopback', () => {
      const s = createNamesPathsSanitizer()
      expect(types(s.detect('router at 192.168.1.1, lab at 10.0.4.17, vpn 172.16.0.2'))).toEqual([
        'hostname',
        'hostname',
        'hostname',
      ])
      expect(s.detect('bind to 127.0.0.1:3456 as usual')).toEqual([])
      // 172.32.x.x is NOT in the private range
      expect(s.detect('public 172.32.1.1 host')).toEqual([])
    })

    it('does NOT flag dotfile and extension forms of .local', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('loaded .env.local and .env.development.local')).toEqual([])
      expect(s.detect('wrote .claude/settings.local.json today')).toEqual([])
    })

    it('does NOT flag ordinary public domains', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('push to github.com and read example.org docs')).toEqual([])
    })
  })

  describe('emails', () => {
    it('detects email addresses', () => {
      const s = createNamesPathsSanitizer()
      const text = 'Signed-off-by: Alice <alice.doe+git@example-corp.com>'
      const d = s.detect(text)
      expect(types(d)).toEqual(['email'])
      expect(matched(text, d)).toEqual(['alice.doe+git@example-corp.com'])
    })

    it('does NOT flag retina asset names or public-forge SSH remotes', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('added icon@2x.png and logo@3x.png')).toEqual([])
      expect(s.detect('remote is git@github.com:owner/repo.git')).toEqual([])
      // a NON-public-forge SSH remote still hits (the whole git@host reads as
      // an email, which wins the merge over the inner hostname span)
      expect(s.detect('remote is git@nas.lan:backup.git').length).toBeGreaterThan(0)
    })

    it('does NOT flag npm scope syntax', () => {
      const s = createNamesPathsSanitizer()
      expect(s.detect('install @types/node and @scope/pkg')).toEqual([])
    })

    it('full detection stays linear on adversarial dot and dash floods', () => {
      // Runs ALL builtin patterns, so this pins two separate fixes: the email
      // local-part class contains non-word chars (`.`, `-`, `+`, `%`), so a
      // `\b` anchor made every letter in the dot flood a fresh start position
      // scanning ahead for `@` (measured O(n²), ~50s at this size); the
      // hostname pattern had the same blowup on the dash flood (every char
      // after a `-` was a fresh `\b` start, ~23s). The lookbehind-guarded
      // patterns finish instantly.
      const s = createNamesPathsSanitizer()
      const dotFlood = 'b.'.repeat(100_000) + ' end'
      expect(s.detect(dotFlood)).toEqual([])
      const dashFlood = 'x-'.repeat(100_000) + ' end'
      expect(s.detect(dashFlood)).toEqual([])
      // and the guards do not cost real matches mid-text
      const d = s.detect(dotFlood + ' mail carol@example-corp.com on nas-box.local now')
      expect(types(d)).toEqual(['email', 'hostname'])
    })
  })

  describe('injected context', () => {
    it('detects account repo slugs and their bare names (case-insensitive, whole word)', () => {
      const s = createNamesPathsSanitizer({
        context: { accountRepos: ['acme-owner/private-widget'] },
      })
      const text = 'branch pushed to ACME-Owner/Private-Widget; see also private-widget notes'
      const d = s.detect(text)
      expect(types(d)).toEqual(['account-repo', 'account-repo'])
      // whole-word: no match inside a longer identifier
      expect(s.detect('private-widgetify is unrelated')).toEqual([])
    })

    it('detects a repo cited by its GitHub URL — the most common leak form', () => {
      const s = createNamesPathsSanitizer({
        context: { accountRepos: ['acme-owner/private-widget'] },
      })
      const url = 'see https://github.com/acme-owner/private-widget/pull/3 for details'
      const d = s.detect(url)
      expect(types(d)).toContain('account-repo')
      expect(matched(url, d).join(' ')).toContain('acme-owner/private-widget')
      // bare name after a path slash is identifying too
      expect(types(s.detect('cloned into repos/private-widget/src'))).toEqual(['account-repo'])
    })

    it('project-root detection stays linear on adversarial separator floods', () => {
      const s = createNamesPathsSanitizer({
        context: { projectRoots: ['/Volumes/work/widget-game'] },
      })
      // 200k-slash banner: a quadratic pattern would hang far past the test
      // timeout; the guarded pattern finishes instantly.
      const flood = '/'.repeat(200_000) + ' end'
      expect(s.detect(flood)).toEqual([])
    })

    it('skips implicit bare-name matching for short repo names', () => {
      const s = createNamesPathsSanitizer({ context: { accountRepos: ['acme-owner/rpg'] } })
      expect(types(s.detect('played an rpg last night'))).toEqual([])
      expect(types(s.detect('cloned acme-owner/rpg today'))).toEqual(['account-repo'])
    })

    it('detects registered project names', () => {
      const s = createNamesPathsSanitizer({ context: { projectNames: ['Widget_Game'] } })
      expect(types(s.detect('the widget_game broker failed'))).toEqual(['project-name'])
    })

    it('detects registered project roots with any subpath, either separator', () => {
      const s = createNamesPathsSanitizer({
        context: { projectRoots: ['/Volumes/work/widget-game'] },
      })
      const text = 'wrote /Volumes/work/widget-game/data/save.db'
      const d = s.detect(text)
      expect(types(d)).toEqual(['project-root'])
      expect(matched(text, d)).toEqual(['/Volumes/work/widget-game/data/save.db'])
    })

    it('ignores empty / whitespace-only context entries', () => {
      const s = createNamesPathsSanitizer({
        context: { accountRepos: ['', '  '], projectNames: [''], projectRoots: ['  '] },
      })
      expect(s.detect('nothing identifying here')).toEqual([])
    })
  })

  describe('sanitize / contains', () => {
    it('redacts every detection with the replacement', () => {
      const s = createNamesPathsSanitizer({ replacement: '[IDENT]' })
      const out = s.sanitize('mail bob@example.com from /Users/bob/notes on nas.local')
      expect(out).toBe('mail [IDENT] from [IDENT] on [IDENT]')
    })

    it('contains() mirrors detect()', () => {
      const s = createNamesPathsSanitizer()
      expect(s.contains('/Users/carol/x')).toBe(true)
      expect(s.contains('src/cli.ts only')).toBe(false)
      expect(s.contains('')).toBe(false)
      // suppressions apply to contains() too — a contains() hit detect()
      // cannot see would wedge a gate that renders detections for review
      expect(s.contains('router.get("/home/dashboard")')).toBe(false)
    })
  })

  describe('composition with the secret sanitizer', () => {
    it('merges overlapping spans from both passes without double-redacting', () => {
      // The connection string is one secret-sanitizer span; the credential
      // part also looks like an email to THIS pass. Merged: one span only.
      const text = 'db at postgres://alice@example.com:hunter2@db.internal/prod ok'
      const names = createNamesPathsSanitizer()
      const secrets = createSecretSanitizer()

      const merged = mergeDetections<{ index: number; length: number }>(
        secrets.detectSecrets(text),
        names.detect(text),
      )
      // No overlaps survive the merge…
      for (let i = 1; i < merged.length; i++) {
        expect(merged[i]!.index).toBeGreaterThanOrEqual(
          merged[i - 1]!.index + merged[i - 1]!.length,
        )
      }
      // …and a single redaction pass cleans the text exactly once per span.
      const out = redactDetections(text, merged, '[X]')
      expect(out).not.toContain('alice@example.com')
      expect(out).not.toContain('hunter2')
      expect(out).not.toContain('[X]]')
      expect((out.match(/\[X\]/g) ?? []).length).toBe(merged.length)
    })

    it('trims a partially-overlapping later span instead of dropping it', () => {
      // [8,12) then [10,34): the tail [12,34) must survive as its own span,
      // or redaction would leak everything past index 12.
      const merged = mergeDetections([{ index: 8, length: 4 }], [{ index: 10, length: 24 }])
      expect(merged).toEqual([
        { index: 8, length: 4 },
        { index: 12, length: 22 },
      ])
      const text = '0123456789/Users/alice/private.txt tail'
      const out = redactDetections(text, merged, '[X]')
      expect(out).not.toContain('alice')
      expect(out).not.toContain('private.txt')
    })

    it('keeps the earliest-longest span at a tie and trims the straggler tail', () => {
      const a = [{ index: 5, length: 10 }]
      const b = [
        { index: 5, length: 4 },
        { index: 12, length: 6 },
      ]
      // [5,15) wins its tie; [12,18) overlaps it, so only its tail [15,18) survives.
      expect(mergeDetections(a, b)).toEqual([
        { index: 5, length: 10 },
        { index: 15, length: 3 },
      ])
    })
  })
})
