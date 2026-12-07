/**
 * Ask feedback — the explicit human outcome verb for the ask surface (W4 verb (a), 2026-12-07).
 *
 * An ask writes NOTHING (proven zero, 2026-12-06). This verb reverses that ON PURPOSE, and only
 * when the person acts: the experience row is created AT FEEDBACK TIME, from the exchange the
 * person actually judged — question, the answer as they saw it, the state line shown beside it —
 * and the human outcome settles in the same explicit action. No feedback ⇒ still zero writes;
 * the explicit-verb pin survives intact.
 *
 * The label is an outcome-IN-CONTEXT, never a context-free verdict (John, 2026-12-06: "something
 * that may have been not useful in one context may be useful in another"): `context` is required,
 * stored in the same statement as the label (`answer_source = human-feedback:<context>`), so no
 * consumer can read the number without the words. Affect ROUTES, never grades — the settle seam's
 * existing listener folds this outcome exactly like every other settled label.
 */

import {
  annotateAffectState,
  logRetrievalExperience,
  settleHumanOutcome,
  settleRetrievalExperience,
  type ExperienceStore,
} from './experience-store.js'

export interface AskFeedbackInput {
  /** The person's question, as asked. */
  readonly question: string
  /** The answer as the person saw it (the rendered hits they judged). */
  readonly answer: string
  /** Who answered — 'global' or the owning project id; recorded for readability
   *  (the row already lives in the owning brain's store). */
  readonly answeredBy: string
  /** [0,1] on the existing 6-pt gradient (1.0 served … 0.0 wasted). */
  readonly outcome: number
  /** The person's words on how it landed IN THIS SITUATION — required, never a bare verdict. */
  readonly context: string
  /** When the exchange happened (client-stamped ISO; feedback follows the ask). */
  readonly askedAt?: string | undefined
  /** The affect sample shown WITH the exchange (the ask response's state digest) — the honest
   *  retrieval-moment sample for a feedback-created row. */
  readonly affect?:
    | {
        readonly valence: number
        readonly arousal: number
        readonly capturedAtMs: number
        readonly foldVersion: number
      }
    | undefined
}

export interface AskFeedbackResult {
  readonly experienceId: number
  /** False when the label was refused (e.g. the question text classifies as machine-authored —
   *  the standing machine-origin refusal applies to this seam like every other). */
  readonly settled: boolean
}

/**
 * Create and settle the feedback row in one explicit action. Returns null only when the store
 * refused the row outright (logRetrievalExperience's fail-safe -1) — the route reports that
 * honestly instead of pretending the verb landed.
 */
export function recordAskFeedback(
  store: ExperienceStore,
  input: AskFeedbackInput,
): AskFeedbackResult | null {
  const experienceId = logRetrievalExperience(store, {
    queryText: input.question,
    levers: {},
    retrievedChunkIds: [],
    // Delivered by construction: the person is holding the answer they are judging.
    latencyMs: 0,
  })
  if (experienceId < 0) return null
  // The exchange reconstruction lives in gen_answer — it IS the answer the person judged.
  settleRetrievalExperience(store, experienceId, {
    genAnswer: JSON.stringify({
      answeredBy: input.answeredBy,
      ...(input.askedAt ? { askedAt: input.askedAt } : {}),
      answer: input.answer,
    }),
  })
  if (input.affect) annotateAffectState(store, experienceId, input.affect)
  const settled = settleHumanOutcome(
    store,
    experienceId,
    input.outcome,
    `human-feedback:${input.context}`,
  )
  return { experienceId, settled }
}
