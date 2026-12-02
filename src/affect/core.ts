/**
 * Affect core (#104) — a measured per-session state folded from hook
 * outcome signals. Pure: no I/O, no clock reads, no randomness — state in,
 * signal in, timestamp in, state out. Everything observable about a session
 * here comes from signals the event stream already carries honestly
 * (tool result types, permission denials, error texture — forwarded since
 * PR #102); nothing is inferred from content.
 *
 * Two axes, both bounded by construction:
 *   - valence  ∈ [-1, 1]: is work succeeding (+) or failing (−)
 *   - arousal  ∈ [0, 1]:  how dense/intense the recent signal flow is
 *
 * Both decay exponentially toward neutral (0) with a fixed half-life, so a
 * quiet session cools off and one old failure cannot color an afternoon.
 * Impulses apply with saturating addition — each step moves the axis a
 * fraction of the REMAINING range — so no event stream, however
 * pathological, can push either axis out of bounds or produce NaN.
 *
 * This module deliberately knows nothing about brokers, tables, flags, or
 * HTTP. The broker-side service (broker/services/affect-state.ts) owns
 * persistence and subscription; consumers own what (if anything) the state
 * is allowed to influence — which is nothing, by default.
 */

/** Stamped on every persisted state so later fold revisions never silently
 *  mix incomparable numbers (#105 persists it per settlement row). */
export const AFFECT_FOLD_VERSION = 1

/** Half-life of both axes: 10 minutes of silence halves the state. */
export const AFFECT_HALF_LIFE_MS = 10 * 60 * 1000

export interface AffectCounts {
  /** Hook events seen for the session (classified or not). */
  readonly events: number
  readonly failures: number
  readonly denials: number
  readonly errors: number
}

export interface AffectState {
  readonly valence: number
  readonly arousal: number
  /** Timestamp of the last fold (ms epoch) — the decay anchor. */
  readonly updatedAtMs: number
  readonly counts: AffectCounts
}

/** Everything the fold reacts to. `activity` is "an event happened, no
 *  outcome information" — it raises arousal only. */
export type AffectSignalKind =
  | 'tool-success'
  | 'tool-failure'
  | 'tool-cancellation'
  | 'permission-denied'
  | 'error-recoverable'
  | 'error-fatal'
  | 'activity'

interface Impulse {
  readonly valence: number
  readonly arousal: number
}

/**
 * Impulse table. Magnitudes are intentionally coarse — ordering is what
 * matters (denial > failure > recoverable error > cancellation), and the
 * calibration question belongs to offline validation (#105), not to this
 * file. A fatal error is the strongest negative; plain activity is the
 * weakest arousal bump with no valence pull at all.
 */
const IMPULSES: Readonly<Record<AffectSignalKind, Impulse>> = {
  'tool-success': { valence: 0.1, arousal: 0.05 },
  'tool-failure': { valence: -0.25, arousal: 0.2 },
  'tool-cancellation': { valence: -0.1, arousal: 0.1 },
  'permission-denied': { valence: -0.3, arousal: 0.25 },
  'error-recoverable': { valence: -0.15, arousal: 0.15 },
  'error-fatal': { valence: -0.4, arousal: 0.3 },
  activity: { valence: 0, arousal: 0.1 },
}

export function initialAffectState(nowMs: number): AffectState {
  return {
    valence: 0,
    arousal: 0,
    updatedAtMs: sanitizeTime(nowMs),
    counts: { events: 0, failures: 0, denials: 0, errors: 0 },
  }
}

function sanitizeTime(ms: number): number {
  return Number.isFinite(ms) ? ms : 0
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(hi, Math.max(lo, value))
}

/** 0.5^(dt / half-life); dt is floored at 0 so a clock that steps backwards
 *  (NTP, test fixtures) can never AMPLIFY the state. */
function decayFactor(fromMs: number, toMs: number): number {
  const dt = Math.max(0, sanitizeTime(toMs) - sanitizeTime(fromMs))
  return Math.pow(0.5, dt / AFFECT_HALF_LIFE_MS)
}

/** The state as it stands at `nowMs`, with decay applied — the READ view.
 *  Counts never decay; they are history, not state. */
export function decayedAffectState(state: AffectState, nowMs: number): AffectState {
  const d = decayFactor(state.updatedAtMs, nowMs)
  return {
    valence: clamp(state.valence * d, -1, 1),
    arousal: clamp(state.arousal * d, 0, 1),
    updatedAtMs: Math.max(state.updatedAtMs, sanitizeTime(nowMs)),
    counts: state.counts,
  }
}

/**
 * Fold one signal into the state at `nowMs`: decay to now, then apply the
 * impulse with saturating addition (each step covers a fraction of the
 * remaining range, so the axes approach but never reach their bounds).
 */
export function foldAffectSignal(
  state: AffectState,
  kind: AffectSignalKind,
  nowMs: number,
): AffectState {
  const d = decayFactor(state.updatedAtMs, nowMs)
  const v = clamp(state.valence * d, -1, 1)
  const a = clamp(state.arousal * d, 0, 1)
  const impulse = IMPULSES[kind]

  const valence =
    impulse.valence >= 0
      ? clamp(v + impulse.valence * (1 - v), -1, 1)
      : clamp(v + impulse.valence * (1 + v), -1, 1)
  const arousal = clamp(a + impulse.arousal * (1 - a), 0, 1)

  return {
    valence,
    arousal,
    updatedAtMs: Math.max(state.updatedAtMs, sanitizeTime(nowMs)),
    counts: {
      events: state.counts.events + 1,
      failures: state.counts.failures + (kind === 'tool-failure' ? 1 : 0),
      denials: state.counts.denials + (kind === 'permission-denied' ? 1 : 0),
      errors:
        state.counts.errors + (kind === 'error-recoverable' || kind === 'error-fatal' ? 1 : 0),
    },
  }
}

/**
 * Map a `hook_received` payload to a signal, or null for events that carry
 * no affect information. The payload is whatever the hooks route spread into
 * the event — treated as untrusted: every read is type-checked, junk maps
 * to null (or to plain `activity` when the event kind alone is informative).
 *
 * Session lifecycle is NOT classified here: `session-start` resets state at
 * the service layer, `session-end` changes nothing (the final state IS the
 * record of how the session went).
 */
export function classifyHookPayload(payload: Record<string, unknown>): AffectSignalKind | null {
  const hookEvent = typeof payload['hookEvent'] === 'string' ? payload['hookEvent'] : null
  switch (hookEvent) {
    case 'post-tool-use': {
      const resultType = payload['resultType']
      if (resultType === 'success') return 'tool-success'
      if (resultType === 'failure' || resultType === 'error') return 'tool-failure'
      if (resultType === 'cancellation' || resultType === 'cancelled' || resultType === 'canceled')
        return 'tool-cancellation'
      // No outcome information (older extension, missing field): the event
      // itself is still a sign of motion.
      return 'activity'
    }
    case 'pre-tool-use': {
      const decision = payload['permissionDecision']
      if (decision === 'deny' || decision === 'denied') return 'permission-denied'
      return null
    }
    case 'error':
      return payload['recoverable'] === false ? 'error-fatal' : 'error-recoverable'
    case 'user-prompt':
      return 'activity'
    default:
      return null
  }
}
