/**
 * Ask feedback — the explicit human outcome verb (W4 verb (a), 2026-12-07).
 *
 * Pins the verb's whole contract against a real store:
 *  - the row is created AT FEEDBACK TIME and settles in the same action (no feedback ⇒ zero
 *    rows — the proven-zero ask baseline is the negative control);
 *  - provenance is `human-feedback:<context>` written WITH the label — an outcome-in-context,
 *    never a bare verdict;
 *  - the exchange the person judged (answer, who answered, when asked) is reconstructed on the
 *    row, and the ask-time affect sample annotates it;
 *  - the standing machine-origin refusal applies to this seam like every other.
 */
import { describe, expect, it } from 'vitest'
import { recordAskFeedback } from '../../../src/memory/ask-feedback.js'
import {
  openExperienceStore,
  settleNoticeToAffectInput,
} from '../../../src/memory/experience-store.js'

const BASE = {
  question: 'what temperature does the oven actually run at',
  answer: 'the recipes brain says: the oven runs hot, use 160 instead of 180',
  answeredBy: 'recipes-ab12cd34',
  outcome: 1.0,
  context: 'baking bread today — this was exactly the note I needed',
}

function rowOf(store: ReturnType<typeof openExperienceStore>, id: number) {
  return store.db
    .prepare(
      `SELECT query_text, gen_answer, human_outcome, answer_source, affect_valence,
              affect_arousal, affect_fold_version, conversation_id, latency_ms
         FROM retrieval_experience WHERE id = ?`,
    )
    .get(id) as Record<string, unknown>
}

describe('recordAskFeedback', () => {
  it('creates AND settles the row in one explicit action, provenance carrying the context', () => {
    const store = openExperienceStore(':memory:')
    const result = recordAskFeedback(store, BASE)!
    expect(result.settled).toBe(true)
    const row = rowOf(store, result.experienceId)
    expect(row['query_text']).toBe(BASE.question)
    expect(row['human_outcome']).toBe(1.0)
    expect(row['answer_source']).toBe(
      'human-feedback:baking bread today — this was exactly the note I needed',
    )
    // The exchange the person judged is reconstructed on the row.
    const exchange = JSON.parse(row['gen_answer'] as string)
    expect(exchange.answeredBy).toBe('recipes-ab12cd34')
    expect(exchange.answer).toContain('use 160 instead of 180')
    // Delivered by construction — the person held the answer they judged.
    expect(row['latency_ms']).toBe(0)
    store.close()
  })

  it('annotates the ask-time affect sample the person saw with the exchange', () => {
    const store = openExperienceStore(':memory:')
    const result = recordAskFeedback(store, {
      ...BASE,
      affect: { valence: -0.2, arousal: 0.4, capturedAtMs: 1_700_000_000_000, foldVersion: 3 },
    })!
    const row = rowOf(store, result.experienceId)
    expect(row['affect_valence']).toBe(-0.2)
    expect(row['affect_arousal']).toBe(0.4)
    expect(row['affect_fold_version']).toBe(3)
    store.close()
  })

  it('NEGATIVE CONTROL: no feedback ⇒ zero rows (the proven-zero ask baseline survives)', () => {
    const store = openExperienceStore(':memory:')
    const count = store.db.prepare('SELECT count(*) AS n FROM retrieval_experience').get() as {
      n: number
    }
    expect(count.n).toBe(0)
    store.close()
  })

  it('notifies the settle listener so the outcome folds like any other label', () => {
    const store = openExperienceStore(':memory:')
    const settles: Array<{ value: number; answerSource: string | null }> = []
    store.onSettle = (n) => settles.push({ value: n.value, answerSource: n.answerSource })
    recordAskFeedback(store, { ...BASE, outcome: 0.2, context: 'mid-deploy — not what I needed' })
    expect(settles).toEqual([
      { value: 0.2, answerSource: 'human-feedback:mid-deploy — not what I needed' },
    ])
    store.close()
  })

  it('W5 pin: the broker bridge turns the feedback settle into a settled-outcome affect input carrying the human-feedback provenance', () => {
    // The exact wiring cli.ts installs: onSettle → settleNoticeToAffectInput
    // → eventLog.affectInput. Pinned here end to end minus the one-line
    // event write, so the feedback-carried affect path cannot silently
    // regress.
    const store = openExperienceStore(':memory:')
    const emitted: Array<{ sessionId: string | null; payload: Record<string, unknown> }> = []
    store.onSettle = (notice) => emitted.push(settleNoticeToAffectInput(notice))
    const result = recordAskFeedback(store, {
      ...BASE,
      outcome: 0.8,
      context: 'prepping the talk — close enough to use',
    })!
    expect(emitted).toHaveLength(1)
    // Feedback rows carry no hook session id — the fold moves repo mood only.
    expect(emitted[0]!.sessionId).toBeNull()
    expect(emitted[0]!.payload).toEqual({
      kind: 'settled-outcome',
      value: 0.8,
      experienceId: result.experienceId,
      source: 'human-feedback:prepping the talk — close enough to use',
    })
    store.close()
  })

  it('reports an unsettled row honestly when the question classifies machine-authored', () => {
    const store = openExperienceStore(':memory:')
    // A recognized machine marker (agent-completion-notice rule) — the standing refusal applies.
    const result = recordAskFeedback(store, {
      ...BASE,
      question: 'Agent "gate-rubberduck" has finished processing and is now idle',
    })!
    expect(result.settled).toBe(false)
    const row = rowOf(store, result.experienceId)
    expect(row['human_outcome']).toBeNull()
    store.close()
  })
})
