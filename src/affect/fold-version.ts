/**
 * The fold-version switch — how a retuned formula ships dark.
 *
 * Rows in affect_state / affect_repo_state are stamped with the version
 * that wrote them, and readers treat a row from any OTHER version as
 * absent (affect-state.ts). So flipping the version swaps the formula and
 * starts its state fresh; flipping back restores nothing but breaks
 * nothing either. The default stays 2 until the operator sets
 * `SCNS_AFFECT_FOLD_VERSION=3` — activation is a human act, per #132.
 */

export type AffectFoldVersion = 2 | 3

export function activeFoldVersion(
  env: Record<string, string | undefined> = process.env,
): AffectFoldVersion {
  return env['SCNS_AFFECT_FOLD_VERSION'] === '3' ? 3 : 2
}
