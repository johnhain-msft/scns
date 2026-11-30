/**
 * scns-dirs.mjs — ~/.scns path resolution for plain-ESM scripts.
 *
 * Instance-generated artifacts (soak evidence, e2e evidence) live under
 * `~/.scns/evidence/`, NEVER inside the git work tree (issue #66): every
 * in-tree artifact turns an install's clone into a divergent fork over time.
 *
 * Mirrors `src/shared/scns-home.ts` (the TS build is not importable from
 * these scripts): `SCNS_HOME` overrides the base dir, else `os.homedir()`.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** Base home directory for SCNS data; honors SCNS_HOME like the TS helper. */
export function resolveScnsHome(env = process.env) {
  const override = env.SCNS_HOME
  return override && override.trim() !== '' ? override : homedir()
}

/** Evidence directory for a given artifact family, e.g. 'soak' or 'e2e'. */
export function scnsEvidenceDir(family, env = process.env) {
  return join(resolveScnsHome(env), '.scns', 'evidence', family)
}
