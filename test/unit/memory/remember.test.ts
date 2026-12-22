/**
 * "Remember this" key derivation — path-as-provenance for the explicit human memory verb.
 * Everything under `remember/` was placed there by a person on purpose; the content itself is
 * stored verbatim, so the key is the one place provenance lives.
 */
import { describe, expect, it } from 'vitest'
import { deriveRememberKey, REMEMBER_KEY_PREFIX } from '../../../src/memory/remember.js'

const NOW = new Date('2026-12-07T01:30:00.000Z')

describe('deriveRememberKey', () => {
  it('builds remember/<date>-<slug>-<entropy>.md from the person words', () => {
    expect(deriveRememberKey('The oven runs hot, use 160 not 180', NOW, 'ab12')).toBe(
      'remember/2026-12-07-the-oven-runs-hot-use-160-not-180-ab12.md',
    )
  })

  it('always lands under the remember/ prefix with an .md extension', () => {
    const key = deriveRememberKey('anything at all', NOW)
    expect(key.startsWith(REMEMBER_KEY_PREFIX)).toBe(true)
    expect(key.endsWith('.md')).toBe(true)
  })

  it('caps the slug and survives text with no usable characters', () => {
    const long = deriveRememberKey('x'.repeat(500), NOW, 'ab12')
    // prefix + date- + 40-char slug cap + -entropy + .md
    expect(long.length).toBeLessThanOrEqual(REMEMBER_KEY_PREFIX.length + 11 + 40 + 5 + 3 + 1)
    expect(deriveRememberKey('???!!!', NOW, 'ab12')).toBe('remember/2026-12-07-note-ab12.md')
  })

  it('never emits path-walking characters, whatever the person typed', () => {
    const key = deriveRememberKey('../../etc/passwd and\\windows\\too', NOW, 'ab12')
    expect(key).toBe('remember/2026-12-07-etc-passwd-and-windows-too-ab12.md')
  })

  it('distinct entropy keeps same-day same-words notes from colliding', () => {
    const a = deriveRememberKey('same words', NOW, 'aaaa')
    const b = deriveRememberKey('same words', NOW, 'bbbb')
    expect(a).not.toBe(b)
  })
})
