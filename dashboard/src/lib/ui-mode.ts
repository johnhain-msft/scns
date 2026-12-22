/**
 * One app, two modes (non-technical-ui.md, Q2): the person-facing simple
 * surface and the operator dashboard share the app, and this preference
 * decides which one the root path lands on. Landing on /simple chooses
 * simple mode; the "Advanced dashboard" door chooses back.
 */
export const UI_MODE_KEY = 'scns-ui-mode'

export type UiMode = 'simple' | 'operator'

export function readUiMode(): UiMode {
  try {
    return window.localStorage.getItem(UI_MODE_KEY) === 'simple' ? 'simple' : 'operator'
  } catch {
    return 'operator'
  }
}

export function writeUiMode(mode: UiMode): void {
  try {
    window.localStorage.setItem(UI_MODE_KEY, mode)
  } catch {
    /* private browsing — the preference just won't persist */
  }
}
