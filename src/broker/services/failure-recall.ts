/**
 * Recall on failure (#113) — the mid-turn memory path, DARK behind
 * SCNS_AFFECT_RECALL=1 (its own flag: SCNS_AFFECT=1 alone stays
 * exposure-only, so turning the state on never silently starts injecting).
 *
 * Mechanism: a SURPRISING tool failure (the tool's expected success rate
 * was still high — a tool that has been failing all session is habituated,
 * and "stuck" is not an emergency) looks up ONE matching learned lesson.
 * The extension returns the text from its failure hook via
 * additionalContext, so it lands alongside the failed result itself —
 * memory arriving mid-turn, at the moment it is useful (FLARE's
 * retrieve-when-confidence-drops, with the session state as the
 * confidence signal).
 *
 * Posture, all load-bearing:
 *  - FAIL-OPEN everywhere: slow lookup (bounded by a race), a throwing
 *    store, an unknown session — all degrade to "no recall", never to an
 *    error on any hook path.
 *  - NEUTRAL TEXT: the wrapper states a fact about the repository's
 *    memory and the tool, NEVER about the agent or how the session is
 *    going (pressure-makes-models-cheat: repeated failure is exactly the
 *    moment not to tell a model it is failing). The contract is tested —
 *    see BANNED_WRAPPER_PATTERN.
 *  - CAPPED per session; reads existing memory surfaces only, writes
 *    nothing.
 */

export const RECALL_SESSION_CAP = 3
export const RECALL_LOOKUP_TIMEOUT_MS = 300
/** A failure only recalls when the tool was still EXPECTED to succeed. */
export const RECALL_SURPRISE_FLOOR = 0.5
/** Keep the injected lesson bounded; memory text can be long. */
const RECALL_MAX_RULE_CHARS = 300
/** Bound the per-session cap bookkeeping (oldest-first eviction). */
const CAP_MAP_LIMIT = 1024

/** What the lookup surface returns (the correction-lesson surface).
 *
 * Deliberately NO confidence/severity field: candidates arrive in the
 * surface's own situational-fit order (the store's relevance ranking), and
 * that order — pinned first — is the whole ranking. Capture-time sentiment
 * severity must never grade a lesson's reach (resolved tension 3,
 * docs/affect-invariants.md). */
export interface RecallLessonCandidate {
  readonly rule: string
  readonly pinned?: boolean
  /** Critic-suppressed lessons never reach a prompt. */
  readonly suppressed?: boolean
}

export interface FailureRecallDeps {
  /** Existing memory surface, keyed by tool name. May be sync or async. */
  readonly searchLessons: (
    tool: string,
  ) => readonly RecallLessonCandidate[] | Promise<readonly RecallLessonCandidate[]>
  /** #112 expectation for the surprise gate; null ⇒ treat as surprising. */
  readonly getToolExpectation?: (sessionId: string, tool: string) => number | null
  readonly capPerSession?: number
  readonly timeoutMs?: number
}

export interface FailureRecallService {
  /** The lesson text to inject, or null (capped, habituated, none found,
   *  slow, or erroring — all fail open). */
  recallForFailure(sessionId: string, tool: string): Promise<string | null>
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

/** Words the WRAPPER must never contain — state descriptions of the agent.
 *  (The rule text itself is existing human-curated memory; the contract is
 *  that the LAYER adds no editorializing around it.) */
export const BANNED_WRAPPER_PATTERN =
  /\b(you are|you're|you seem|failing|struggl|desperat|frustrat|alarm|stuck|panic|stress|pressure|going badly|emergency)\b/i

function timeout<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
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

  return {
    async recallForFailure(sessionId: string, tool: string): Promise<string | null> {
      try {
        if (!sessionId.trim() || !tool.trim()) return null
        if ((recallsBySession.get(sessionId) ?? 0) >= cap) return null

        // Surprise gate: a tool the session has already habituated to
        // (low expected success) is a stuck-pattern, not an alarm — the
        // tenth identical failure should NOT page memory again.
        const expectation = deps.getToolExpectation?.(sessionId, tool) ?? null
        if (expectation !== null && expectation < RECALL_SURPRISE_FLOOR) return null

        // Bounded lookup: a slow store loses the race and fails open.
        const candidates = await Promise.race([
          Promise.resolve(deps.searchLessons(tool)),
          timeout(timeoutMs, null),
        ])
        if (!candidates || candidates.length === 0) return null

        // Pinned lessons lead; otherwise the surface's situational-fit
        // order stands (stable sort — ties keep their relevance order).
        const usable = candidates
          .filter((c) => !c.suppressed && c.rule.trim() !== '')
          .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false))
        const best = usable[0]
        if (!best) return null

        // The cap is charged only when a recall is actually delivered.
        if (!bumpCap(sessionId)) return null
        return formatRecallText(tool, best.rule)
      } catch {
        return null
      }
    },
  }
}
