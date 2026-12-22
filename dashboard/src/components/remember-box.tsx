'use client'

/**
 * "Remember this" — the explicit human memory verb (non-technical-ui, W4 verb (b)).
 *
 * The person picks a brain, types what to keep, and presses Remember — a visible action, never a
 * side effect. The write goes STRAIGHT to the broker that owns that brain (child port, or the
 * main broker for the shared brain); the meta layer coordinates reads and never forwards a
 * write. Confirmation says where the note was kept, in person words — internal vocabulary stays
 * in src/lib/brains.ts.
 */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { brainBrokerUrl, listBrainProjects, rememberOnBrain, ApiError } from '@/lib/api'
import { brainsFromProjects } from '@/lib/brains'

const SHARED = '__shared__'

type Phase =
  | { step: 'idle' }
  | { step: 'saving' }
  | { step: 'kept'; brainName: string; where: string | null }
  | { step: 'trouble'; message: string }

export function RememberBox() {
  const [text, setText] = useState('')
  const [target, setTarget] = useState<string>(SHARED)
  const [phase, setPhase] = useState<Phase>({ step: 'idle' })

  const projects = useQuery({ queryKey: ['meta-projects'], queryFn: listBrainProjects })
  const brains = projects.data?.available ? brainsFromProjects(projects.data) : []
  const awake = brains.filter((b) => b.status === 'running')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const words = text.trim()
    if (words === '' || phase.step === 'saving') return
    const brain = awake.find((b) => b.projectId === target) ?? null
    const port =
      brain === null
        ? null
        : (projects.data?.projects?.find((p) => p.projectId === brain.projectId)?.boundPort ?? null)
    if (brain !== null && port === null) {
      setPhase({
        step: 'trouble',
        message: `The ${brain.name} brain is asleep right now — try again once it wakes up.`,
      })
      return
    }
    setPhase({ step: 'saving' })
    try {
      const res = await rememberOnBrain(brainBrokerUrl(port), words)
      if (res.stored) {
        setText('')
        setPhase({
          step: 'kept',
          brainName: brain?.name ?? 'shared',
          where: res.rememberedAs ?? null,
        })
      } else {
        setPhase({
          step: 'trouble',
          message: "I couldn't keep that just now. Trying again in a minute usually helps.",
        })
      }
    } catch (err) {
      setPhase({
        step: 'trouble',
        message:
          err instanceof ApiError && err.status === 503
            ? 'That brain is still waking up its memory — give it a moment and try again.'
            : "I couldn't keep that just now. Trying again in a minute usually helps.",
      })
    }
  }

  return (
    <div>
      <form onSubmit={submit} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
        <input
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="What should be remembered"
          placeholder="Something worth keeping — your words, kept as you wrote them"
          style={{
            flex: '1 1 16rem',
            padding: '0.6rem 0.9rem',
            borderRadius: '0.5rem',
            border: '1px solid var(--gray-a6)',
            backgroundColor: 'var(--color-surface)',
            color: 'inherit',
            fontSize: '0.9rem',
          }}
        />
        <select
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          aria-label="Which brain should remember it"
          style={{
            padding: '0.6rem 0.7rem',
            borderRadius: '0.5rem',
            border: '1px solid var(--gray-a6)',
            backgroundColor: 'var(--color-surface)',
            color: 'inherit',
            fontSize: '0.9rem',
          }}
        >
          <option value={SHARED}>the shared brain</option>
          {awake.map((b) => (
            <option key={b.projectId} value={b.projectId}>
              the {b.name} brain
            </option>
          ))}
        </select>
        <button
          type="submit"
          disabled={text.trim() === '' || phase.step === 'saving'}
          style={{
            padding: '0.6rem 1.1rem',
            borderRadius: '0.5rem',
            border: 'none',
            backgroundColor: 'var(--accent-9)',
            color: 'white',
            fontWeight: 600,
            cursor: phase.step === 'saving' ? 'wait' : 'pointer',
            opacity: text.trim() === '' || phase.step === 'saving' ? 0.6 : 1,
          }}
        >
          Remember
        </button>
      </form>
      <p style={{ fontSize: '0.85rem', minHeight: '1.2rem', opacity: 0.75 }} aria-live="polite">
        {phase.step === 'saving' && 'Keeping that…'}
        {phase.step === 'kept' && (
          <>
            The {phase.brainName} brain will remember that.
            {phase.where && (
              <span
                style={{
                  display: 'block',
                  fontSize: '0.75rem',
                  opacity: 0.6,
                  fontFamily: 'monospace',
                }}
              >
                kept in {phase.where}
              </span>
            )}
          </>
        )}
        {phase.step === 'trouble' && phase.message}
      </p>
    </div>
  )
}
