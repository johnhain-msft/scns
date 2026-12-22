'use client'

/**
 * Ask feedback — the explicit human outcome verb, per answer (W4 verb (a)).
 *
 * Never a bare thumbs up/down: the person picks how the answer landed in situated words AND says
 * what they were doing — the outcome is stored WITH its context, because the same answer can
 * serve one situation and fail another. Feedback posts straight to the broker that owns the
 * answering brain (per-answer: a fan-out ask gets per-brain feedback, never one global verdict).
 * No feedback ⇒ the ask surface stays zero-write.
 */
import { useState } from 'react'
import { sendAskFeedback, ApiError, type AskState } from '@/lib/api'

const CHOICES = [
  { label: 'served what I was doing', value: 1.0 },
  { label: 'partly — I had to fill gaps', value: 0.6 },
  { label: "didn't serve this need", value: 0.2 },
] as const

interface AskFeedbackProps {
  readonly question: string
  /** 'global' or the owning project id. */
  readonly answeredBy: string
  /** Person-facing brain name ('shared' for the global brain). */
  readonly brainName: string
  /** The answer as the person saw it. */
  readonly answerText: string
  /** The broker that OWNS the answering brain. */
  readonly brokerUrl: string
  readonly state: AskState | null | undefined
  readonly askedAt: string
}

type Phase =
  | { step: 'closed' }
  | { step: 'open' }
  | { step: 'sending' }
  | { step: 'done' }
  | { step: 'trouble'; message: string }

const smallButton = {
  background: 'none',
  border: '1px solid var(--gray-a6)',
  borderRadius: '0.4rem',
  padding: '0.2rem 0.6rem',
  fontSize: '0.75rem',
  color: 'inherit',
  cursor: 'pointer',
} as const

export function AskFeedback(props: AskFeedbackProps) {
  const [phase, setPhase] = useState<Phase>({ step: 'closed' })
  const [choice, setChoice] = useState<number | null>(null)
  const [context, setContext] = useState('')

  if (phase.step === 'done') {
    return (
      <p style={{ margin: '0.3rem 0 0.5rem', fontSize: '0.75rem', opacity: 0.6 }}>
        noted — the {props.brainName} brain keeps outcomes together with the situation they happened
        in.
      </p>
    )
  }

  if (phase.step === 'closed') {
    return (
      <button
        type="button"
        onClick={() => setPhase({ step: 'open' })}
        style={{ ...smallButton, opacity: 0.6, marginBottom: '0.5rem' }}
      >
        how did that land?
      </button>
    )
  }

  async function submit() {
    if (choice === null || context.trim() === '' || phase.step === 'sending') return
    setPhase({ step: 'sending' })
    try {
      const affect =
        props.state && typeof props.state.foldVersion === 'number'
          ? {
              valence: props.state.mood.valence,
              arousal: props.state.mood.arousal,
              capturedAtMs: props.state.updatedAtMs,
              foldVersion: props.state.foldVersion,
            }
          : undefined
      const res = await sendAskFeedback(props.brokerUrl, {
        question: props.question,
        answer: props.answerText,
        answeredBy: props.answeredBy,
        outcome: choice,
        context: context.trim(),
        askedAt: props.askedAt,
        ...(affect ? { affect } : {}),
      })
      if (res.recorded) {
        setPhase({ step: 'done' })
      } else {
        setPhase({ step: 'trouble', message: "I couldn't keep that just now — try again shortly." })
      }
    } catch (err) {
      setPhase({
        step: 'trouble',
        message:
          err instanceof ApiError && err.status === 503
            ? 'That brain is still waking up — give it a moment and try again.'
            : "I couldn't keep that just now — try again shortly.",
      })
    }
  }

  return (
    <div style={{ margin: '0.3rem 0 0.6rem', fontSize: '0.8rem' }}>
      <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginBottom: '0.35rem' }}>
        {CHOICES.map((c) => (
          <button
            key={c.label}
            type="button"
            onClick={() => setChoice(c.value)}
            aria-pressed={choice === c.value}
            style={{
              ...smallButton,
              ...(choice === c.value
                ? { backgroundColor: 'var(--accent-a4)', borderColor: 'var(--accent-9)' }
                : {}),
            }}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', gap: '0.4rem' }}>
        <input
          type="text"
          value={context}
          onChange={(e) => setContext(e.target.value)}
          aria-label={`What you were doing when the ${props.brainName} brain answered`}
          placeholder="what were you doing? (the outcome is kept with its situation)"
          style={{
            flex: 1,
            padding: '0.35rem 0.6rem',
            borderRadius: '0.4rem',
            border: '1px solid var(--gray-a6)',
            backgroundColor: 'var(--color-surface)',
            color: 'inherit',
            fontSize: '0.78rem',
          }}
        />
        <button
          type="button"
          onClick={submit}
          disabled={choice === null || context.trim() === '' || phase.step === 'sending'}
          style={{
            ...smallButton,
            backgroundColor: 'var(--accent-9)',
            color: 'white',
            border: 'none',
            opacity: choice === null || context.trim() === '' || phase.step === 'sending' ? 0.5 : 1,
          }}
        >
          keep it
        </button>
      </div>
      {phase.step === 'trouble' && (
        <p style={{ margin: '0.3rem 0 0', fontSize: '0.75rem', opacity: 0.7 }}>{phase.message}</p>
      )}
    </div>
  )
}
