/**
 * Situational recall (#113 generalized) — the mid-turn memory path, DARK
 * behind SCNS_AFFECT_RECALL=1 (its own flag: SCNS_AFFECT=1 alone stays
 * exposure-only, so turning the state on never silently starts injecting).
 *
 * Mechanism: a SURPRISE — a tool failing while still expected to succeed,
 * or succeeding while expected to fail — looks up ONE matching learned
 * lesson. The extension returns the text from its hook via
 * additionalContext, so it lands alongside the result itself — memory
 * arriving mid-turn, at the moment it is useful (FLARE's
 * retrieve-when-confidence-drops, with the session state as the
 * confidence signal). Recall is NOT negative-only (resolved tensions,
 * docs/affect-invariants.md): what worked here before is as recallable as
 * what failed here before, and a surprising success is as real a moment
 * of surprise as a surprising failure.
 *
 * Candidates come from ALL lesson surfaces — correction lessons (the
 * negative-memory store) and general lessons (the scoped lesson store) —
 * matched by situational fit twice over:
 *  - SEMANTIC RELEVANCE: each surface returns candidates in its own
 *    relevance order for the tool at hand; that order is the base rank.
 *  - DISTANCE-IN-SITUATION: candidates carrying an affect-at-capture
 *    stamp (#114) are additionally ranked by their distance from the
 *    session's CURRENT state on the valence/arousal plane — invariant 1's
 *    own licensed form: distance, never prefer-positive. The sign of a
 *    stamp is never read; a lesson captured in sadness outranks a
 *    pleasant one when the situation matches, and only then.
 *
 * Posture, all load-bearing (inherited from #113 and kept by every
 * trigger):
 *  - FAIL-OPEN everywhere: slow lookup (bounded by a race), a throwing
 *    store, an unknown session — all degrade to "no recall", never to an
 *    error on any hook path.
 *  - NEUTRAL TEXT: the wrapper states a fact about the repository's
 *    memory and the tool, NEVER about the agent or how the session is
 *    going (pressure-makes-models-cheat: repeated failure is exactly the
 *    moment not to tell a model it is failing). The contract is tested —
 *    see BANNED_WRAPPER_PATTERN.
 *  - CAPPED per session (one shared cap across ALL triggers); reads
 *    existing memory surfaces only, writes nothing.
 */

export const RECALL_SESSION_CAP = 3
export const RECALL_LOOKUP_TIMEOUT_MS = 300
/** A failure only recalls when the tool was still EXPECTED to succeed. */
export const RECALL_SURPRISE_FLOOR = 0.5
/** Keep the injected lesson bounded; memory text can be long. */
const RECALL_MAX_RULE_CHARS = 300
/** Bound the per-session cap bookkeeping (oldest-first eviction). */
const CAP_MAP_LIMIT = 1024
/** Max distance on the plane: valence spans 2, arousal spans 1. */
const MAX_SITUATION_DISTANCE = Math.sqrt(2 * 2 + 1 * 1)
/** Distance weight for a candidate with no stamp (or no session state):
 *  the neutral midpoint, so unstamped lessons are neither preferred nor
 *  punished — relevance alone carries them. */
const UNSTAMPED_DISTANCE_NORM = 0.5

/** The session's current position on the plane, for distance matching. */
export interface SituationPoint {
  readonly valence: number
  readonly arousal: number
}

/** What the lookup surfaces return (the lesson surfaces).
 *
 * Deliberately NO confidence/severity field: candidates arrive in the
 * surface's own situational-fit order (the store's relevance ranking), and
 * capture-time sentiment severity must never grade a lesson's reach
 * (resolved tension 3, docs/affect-invariants.md). The optional
 * `capturedAffect` stamp is NOT a grade either: the service reads it only
 * as a coordinate for distance-in-situation, never its sign. */
export interface RecallLessonCandidate {
  readonly rule: string
  readonly pinned?: boolean
  /** Critic-suppressed lessons never reach a prompt. */
  readonly suppressed?: boolean
  /** #114 affect-at-capture, when the surface has one for this lesson. */
  readonly capturedAffect?: SituationPoint
}

export interface FailureRecallDeps {
  /** Correction-lesson surface, keyed by tool name. May be sync or async. */
  readonly searchLessons: (
    tool: string,
  ) => readonly RecallLessonCandidate[] | Promise<readonly RecallLessonCandidate[]>
  /** General-lesson surface (scoped lessons), same contract; optional. */
  readonly searchGeneralLessons?: (
    tool: string,
  ) => readonly RecallLessonCandidate[] | Promise<readonly RecallLessonCandidate[]>
  /** Situation-wide stamped candidates for the region-entry trigger:
   *  everything with an affect-at-capture stamp, no tool key. Optional. */
  readonly listStampedLessons?: () =>
    readonly RecallLessonCandidate[] | Promise<readonly RecallLessonCandidate[]>
  /** #112 expectation for the surprise gates; null ⇒ no history. */
  readonly getToolExpectation?: (sessionId: string, tool: string) => number | null
  /** The session's current state, for distance-in-situation. Optional. */
  readonly getSessionAffect?: (sessionId: string) => SituationPoint | null
  readonly capPerSession?: number
  readonly timeoutMs?: number
}

export interface FailureRecallService {
  /** The lesson text to inject on a surprising FAILURE, or null (capped,
   *  habituated, none found, slow, or erroring — all fail open). */
  recallForFailure(sessionId: string, tool: string): Promise<string | null>
  /** The lesson text to inject on a surprising SUCCESS — the tool was
   *  expected to fail (habituated-low) and succeeded. Null when the
   *  success was ordinary, there is no expectation history, or any
   *  fail-open condition holds. Recall is not negative-only. */
  recallForSuccess(sessionId: string, tool: string): Promise<string | null>
  /** The lesson text to inject on entering a tracked state region
   *  (#108 concepts earning routing keep): candidates are the stamped
   *  lessons, ranked purely by distance-in-situation. The CALLER decides
   *  when a region entry arms this (see detectRegionEntry); the service
   *  only matches and caps. Null without session state or stamps. */
  recallForSituation(sessionId: string): Promise<string | null>
}

/**
 * The neutral wrapper. It may name the TOOL and the repository's memory;
 * it must never describe the agent or the session. Tested against
 * {@link BANNED_WRAPPER_PATTERN}.
 */
export function formatRecallText(tool: string, rule: string): string {
  const cleanTool = tool.trim() || 'the last tool'
  const cleanRule = rule.replace(/\s+/g, ' ').trim().slice(0, RECALL_MAX_RULE_CHARS)
  return `Prior lesson from this repository's memory, relevant to ${cleanTool}: ${cleanRule}`
}

/** The situation variant: names the repository's memory and the moment,
 *  never the agent (same {@link BANNED_WRAPPER_PATTERN} contract). */
export function formatSituationRecallText(rule: string): string {
  const cleanRule = rule.replace(/\s+/g, ' ').trim().slice(0, RECALL_MAX_RULE_CHARS)
  return `Prior lesson from this repository's memory, relevant to the current situation: ${cleanRule}`
}

/** Words the WRAPPER must never contain — state descriptions of the agent.
 *  (The rule text itself is existing human-curated memory; the contract is
 *  that the LAYER adds no editorializing around it.) */
export const BANNED_WRAPPER_PATTERN =
  /\b(you are|you're|you seem|failing|struggl|desperat|frustrat|alarm|stuck|panic|stress|pressure|going badly|emergency)\b/i

/** Euclidean distance on the valence/arousal plane, normalized to [0, 1].
 *  Pure coordinate geometry: the SIGN of either point is never consulted,
 *  so prefer-positive is structurally impossible (invariant 1). */
export function situationDistanceNorm(a: SituationPoint, b: SituationPoint): number {
  const dv = a.valence - b.valence
  const da = a.arousal - b.arousal
  return Math.min(1, Math.sqrt(dv * dv + da * da) / MAX_SITUATION_DISTANCE)
}

function timeout<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}

/**
 * Rank usable candidates: pinned first, then a blend of the surface's own
 * relevance order and distance-in-situation (half weight each; a candidate
 * with no stamp — or when the session has no state — takes the neutral
 * distance midpoint, so stamps refine the ranking without ever gating it).
 * Deterministic: ties keep surface order.
 */
export function rankCandidates(
  candidates: readonly RecallLessonCandidate[],
  situation: SituationPoint | null,
): readonly RecallLessonCandidate[] {
  const usable = candidates.filter((c) => !c.suppressed && c.rule.trim() !== '')
  const relSpan = Math.max(1, usable.length - 1)
  const scored = usable.map((c, i) => {
    const distNorm =
      situation && c.capturedAffect
        ? situationDistanceNorm(situation, c.capturedAffect)
        : UNSTAMPED_DISTANCE_NORM
    return { c, i, score: (0.5 * i) / relSpan + 0.5 * distNorm }
  })
  scored.sort(
    (a, b) =>
      Number(b.c.pinned ?? false) - Number(a.c.pinned ?? false) || a.score - b.score || a.i - b.i,
  )
  return scored.map((s) => s.c)
}

export function createFailureRecallService(deps: FailureRecallDeps): FailureRecallService {
  const cap = deps.capPerSession ?? RECALL_SESSION_CAP
  const timeoutMs = deps.timeoutMs ?? RECALL_LOOKUP_TIMEOUT_MS
  const recallsBySession = new Map<string, number>()

  function bumpCap(sessionId: string): boolean {
    const used = recallsBySession.get(sessionId) ?? 0
    if (used >= cap) return false
    if (!recallsBySession.has(sessionId) && recallsBySession.size >= CAP_MAP_LIMIT) {
      const oldest = recallsBySession.keys().next()
      if (!oldest.done) recallsBySession.delete(oldest.value)
    }
    recallsBySession.set(sessionId, used + 1)
    return true
  }

  function capped(sessionId: string): boolean {
    return (recallsBySession.get(sessionId) ?? 0) >= cap
  }

  function situationOf(sessionId: string): SituationPoint | null {
    try {
      return deps.getSessionAffect?.(sessionId) ?? null
    } catch {
      return null
    }
  }

  /** Bounded multi-surface lookup; each surface fails open independently. */
  async function lookupByTool(tool: string): Promise<readonly RecallLessonCandidate[]> {
    const surfaces = [deps.searchLessons, deps.searchGeneralLessons].filter(
      (s): s is NonNullable<typeof s> => !!s,
    )
    const results = await Promise.all(
      surfaces.map((s) =>
        // the async wrapper turns a synchronous surface throw into a
        // rejection, so one broken surface fails open alone
        Promise.race([(async () => s(tool))(), timeout(timeoutMs, null)]).catch(() => null),
      ),
    )
    // Interleave the surfaces (best-of-each first) so no surface outranks
    // another structurally — each keeps its own relevance order, and the
    // blended rank in rankCandidates treats them as equals.
    const lists = results.map((r) => r ?? [])
    const merged: RecallLessonCandidate[] = []
    const longest = Math.max(0, ...lists.map((l) => l.length))
    for (let i = 0; i < longest; i++) {
      for (const list of lists) {
        const item = list[i]
        if (item) merged.push(item)
      }
    }
    return merged
  }

  async function recallByTool(sessionId: string, tool: string): Promise<string | null> {
    const candidates = await lookupByTool(tool)
    if (candidates.length === 0) return null
    const best = rankCandidates(candidates, situationOf(sessionId))[0]
    if (!best) return null
    // The cap is charged only when a recall is actually delivered.
    if (!bumpCap(sessionId)) return null
    return formatRecallText(tool, best.rule)
  }

  return {
    async recallForFailure(sessionId: string, tool: string): Promise<string | null> {
      try {
        if (!sessionId.trim() || !tool.trim()) return null
        if (capped(sessionId)) return null

        // Surprise gate: a tool the session has already habituated to
        // (low expected success) is a stuck-pattern, not an alarm — the
        // tenth identical failure should NOT page memory again. No
        // history ⇒ treat the failure as surprising.
        const expectation = deps.getToolExpectation?.(sessionId, tool) ?? null
        if (expectation !== null && expectation < RECALL_SURPRISE_FLOOR) return null

        return await recallByTool(sessionId, tool)
      } catch {
        return null
      }
    },

    async recallForSuccess(sessionId: string, tool: string): Promise<string | null> {
      try {
        if (!sessionId.trim() || !tool.trim()) return null
        if (capped(sessionId)) return null

        // Inverted surprise gate: a success only recalls when the tool
        // was EXPECTED to fail — success-in-the-wrong-context is exactly
        // as informative as failure-in-the-right-one. No history ⇒ the
        // success is ordinary (the opposite default from the failure
        // gate, deliberately: absent evidence, success is the norm).
        const expectation = deps.getToolExpectation?.(sessionId, tool) ?? null
        if (expectation === null || expectation >= RECALL_SURPRISE_FLOOR) return null

        return await recallByTool(sessionId, tool)
      } catch {
        return null
      }
    },

    async recallForSituation(sessionId: string): Promise<string | null> {
      try {
        if (!sessionId.trim()) return null
        if (capped(sessionId)) return null
        if (!deps.listStampedLessons) return null

        // Distance-only matching needs both sides of the distance: the
        // session's current state and a stamped candidate set.
        const situation = situationOf(sessionId)
        if (!situation) return null

        const list = deps.listStampedLessons
        const candidates = await Promise.race([
          (async () => list())(),
          timeout(timeoutMs, null),
        ]).catch(() => null)
        if (!candidates || candidates.length === 0) return null

        // No tool, no lexical relevance: the surface order here is arbitrary
        // store order, so the ranking is pure distance-in-situation —
        // pinned first, nearest stamp next, ties to surface order.
        const stamped = candidates
          .map((c, i) => ({ c, i }))
          .filter((s) => !s.c.suppressed && s.c.rule.trim() !== '' && s.c.capturedAffect)
          .map((s) => ({ ...s, dist: situationDistanceNorm(situation, s.c.capturedAffect!) }))
          .sort(
            (a, b) =>
              Number(b.c.pinned ?? false) - Number(a.c.pinned ?? false) ||
              a.dist - b.dist ||
              a.i - b.i,
          )
        const best = stamped[0]?.c
        if (!best) return null
        if (!bumpCap(sessionId)) return null
        return formatSituationRecallText(best.rule)
      } catch {
        return null
      }
    },
  }
}
