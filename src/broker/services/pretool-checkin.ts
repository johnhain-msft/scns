/**
 * Pre-tool check-in (#107) — STRICTLY OPT-IN (SCNS_AFFECT_ASK=1, its own
 * flag, independent of the base affect flag and of #113's recall flag).
 *
 * When the session state's alarm share crosses a threshold, the broker
 * arms ONE check-in; the extension turns it into a single
 * permissionDecision "ask" on the next CONSEQUENTIAL tool use, so the
 * human confirms before a write/push/delete at exactly the moment a
 * course-correction is cheapest.
 *
 * Structure of the guards (all in code, not config):
 *  - HYSTERESIS: arms at {@link ASK_ALARM_ON}, and can only re-arm after
 *    alarm has dropped below {@link ASK_ALARM_OFF} — a noisy boundary
 *    cannot flap asks, and "never twice for the same episode" holds by
 *    construction: one ask per armed episode, ever. A declined or
 *    ignored check-in is an episode whose ask is spent.
 *  - CAPPED at {@link ASK_SESSION_CAP} per session, charged when armed.
 *  - The decision rides the existing bounded failure-consult call (#113's
 *    endpoint): no new latency on any path; the common path never meets
 *    this code.
 *  - INTERACTIVE ONLY is enforced extension-side (team mode never asks)
 *    AND the ask text the extension uses is neutral — a confirmation
 *    request, never a status report about the agent.
 */

export const ASK_ALARM_ON = 0.5
export const ASK_ALARM_OFF = 0.35
export const ASK_SESSION_CAP = 2
/** Bound the per-session bookkeeping (oldest-first eviction). */
const SESSION_MAP_LIMIT = 1024

export interface PretoolCheckinDeps {
  /** The alarm share for a session right now, or null when no state. */
  readonly getAlarmShare: (sessionId: string) => number | null
  readonly capPerSession?: number
}

export interface PretoolCheckinService {
  /**
   * Called on the failure-consult path: returns true when a check-in
   * should be armed for this session's next consequential tool. One
   * true per armed episode; hysteresis and cap enforced here.
   */
  shouldCheckIn(sessionId: string): boolean
}

interface SessionAskState {
  asked: number
  /** True while alarm has not yet dropped below ASK_ALARM_OFF since the
   *  last ask — the "same episode" window. */
  episodeSpent: boolean
}

export function createPretoolCheckinService(deps: PretoolCheckinDeps): PretoolCheckinService {
  const cap = deps.capPerSession ?? ASK_SESSION_CAP
  const sessions = new Map<string, SessionAskState>()

  function stateFor(sessionId: string): SessionAskState {
    let s = sessions.get(sessionId)
    if (!s) {
      if (sessions.size >= SESSION_MAP_LIMIT) {
        const oldest = sessions.keys().next()
        if (!oldest.done) sessions.delete(oldest.value)
      }
      s = { asked: 0, episodeSpent: false }
      sessions.set(sessionId, s)
    }
    return s
  }

  return {
    shouldCheckIn(sessionId: string): boolean {
      try {
        if (!sessionId.trim()) return false
        const alarm = deps.getAlarmShare(sessionId)
        if (alarm === null || !Number.isFinite(alarm)) return false
        const s = stateFor(sessionId)

        // Hysteresis re-arm: the episode ends only when alarm has cooled
        // below the OFF threshold.
        if (s.episodeSpent && alarm < ASK_ALARM_OFF) s.episodeSpent = false

        if (s.episodeSpent) return false
        if (alarm < ASK_ALARM_ON) return false
        if (s.asked >= cap) return false

        s.asked += 1
        s.episodeSpent = true
        return true
      } catch {
        return false
      }
    },
  }
}
