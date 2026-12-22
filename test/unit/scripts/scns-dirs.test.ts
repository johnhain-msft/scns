/**
 * scripts/lib/scns-dirs.mjs — evidence paths for plain-ESM scripts resolve
 * under ~/.scns (issue #66), mirroring src/shared/scns-home.ts semantics.
 */

import { describe, it, expect } from 'vitest'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore — plain .mjs module without type declarations
import { resolveScnsHome, scnsEvidenceDir } from '../../../scripts/lib/scns-dirs.mjs'

describe('scns-dirs (issue #66)', () => {
  it('defaults to os.homedir() when SCNS_HOME is unset or blank', () => {
    expect(resolveScnsHome({})).toBe(homedir())
    expect(resolveScnsHome({ SCNS_HOME: '' })).toBe(homedir())
    expect(resolveScnsHome({ SCNS_HOME: '   ' })).toBe(homedir())
  })

  it('honors SCNS_HOME, matching the TS helper contract', () => {
    const fake = join(sep, 'tmp', 'scns-home-test')
    expect(resolveScnsHome({ SCNS_HOME: fake })).toBe(fake)
  })

  it('composes the evidence dir under <home>/.scns/evidence/<family>', () => {
    const fake = join(sep, 'tmp', 'scns-home-test')
    expect(scnsEvidenceDir('soak', { SCNS_HOME: fake })).toBe(
      join(fake, '.scns', 'evidence', 'soak'),
    )
    expect(scnsEvidenceDir('e2e', {})).toBe(join(homedir(), '.scns', 'evidence', 'e2e'))
  })
})
