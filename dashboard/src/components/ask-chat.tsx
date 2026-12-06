'use client'

/**
 * Chat-first surface over GET /api/meta/graph/ask (non-technical-ui.md,
 * Phase 0). Thin by construction: the fan-out, merging, provenance and the
 * honest state line are all server-side — this component renders what the
 * server says and translates degradation into person sentences.
 */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { askBrains, getMetaGraphOverview, ApiError, type AskResponse, type AskHit } from '@/lib/api'
import { brainsFromOverview, brainNames, personUnavailable, renderStateLine } from '@/lib/brains'

interface Exchange {
  readonly id: number
  readonly question: string
  readonly response: AskResponse | null
  readonly errorText: string | null
  readonly pending: boolean
}

const questionStyle = {
  alignSelf: 'flex-end',
  maxWidth: '85%',
  padding: '0.5rem 0.9rem',
  borderRadius: '1rem 1rem 0.25rem 1rem',
  backgroundColor: 'var(--accent-a4)',
  fontSize: '0.95rem',
} as const

const answerStyle = {
  alignSelf: 'flex-start',
  maxWidth: '92%',
  padding: '0.75rem 1rem',
  borderRadius: '1rem 1rem 1rem 0.25rem',
  backgroundColor: 'var(--gray-a3)',
  border: '1px solid var(--gray-a5)',
  fontSize: '0.9rem',
} as const

function Hits({ hits }: { hits: readonly AskHit[] }) {
  return (
    <ul role="list" style={{ listStyle: 'none', padding: 0, margin: '0.25rem 0 0.5rem' }}>
      {hits.map((hit, i) => (
        <li key={i} style={{ margin: '0.35rem 0' }}>
          <span>{hit.snippet.replace(/\s+/g, ' ').trim().slice(0, 240)}</span>
          {hit.filePath && (
            <span
              style={{
                display: 'block',
                fontSize: '0.75rem',
                opacity: 0.55,
                fontFamily: 'monospace',
              }}
            >
              from your notes in {hit.filePath}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

function Answer({ exchange, names }: { exchange: Exchange; names: Map<string, string> }) {
  if (exchange.pending) {
    return <div style={answerStyle}>Thinking…</div>
  }
  if (exchange.errorText !== null) {
    return (
      <div style={answerStyle}>
        <p style={{ margin: 0 }}>I can&apos;t answer right now.</p>
        <details style={{ marginTop: '0.4rem', fontSize: '0.75rem', opacity: 0.6 }}>
          <summary>details</summary>
          <code>{exchange.errorText}</code>
        </details>
      </div>
    )
  }
  const res = exchange.response!
  if (res.available === false) {
    return <div style={answerStyle}>{personUnavailable(res.reason)}</div>
  }

  const stateLine = renderStateLine(res.state)
  const answering = (res.answers ?? []).filter((a) => a.hits.length > 0)
  const globalHits = res.global?.queried ? (res.global.hits ?? []) : []
  const nothing = answering.length === 0 && globalHits.length === 0
  const nameOf = (projectId: string): string => names.get(projectId) ?? projectId

  return (
    <div style={answerStyle}>
      {stateLine && (
        <p style={{ margin: '0 0 0.6rem', fontStyle: 'italic', opacity: 0.65, fontSize: '0.8rem' }}>
          {stateLine}
        </p>
      )}
      {answering.map((answer) => (
        <div key={answer.projectId}>
          <strong style={{ fontSize: '0.85rem' }}>
            the {nameOf(answer.projectId)} brain says:
          </strong>
          <Hits hits={answer.hits} />
        </div>
      ))}
      {globalHits.length > 0 && (
        <div>
          <strong style={{ fontSize: '0.85rem' }}>the shared brain says:</strong>
          <Hits hits={globalHits} />
        </div>
      )}
      {nothing && <p style={{ margin: 0 }}>No brain had anything for that question.</p>}
      {(res.skipped?.length ?? 0) > 0 && (
        <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', opacity: 0.5 }}>
          didn&apos;t answer:{' '}
          {res.skipped!.map((s) => `${nameOf(s.projectId)} (asleep)`).join(', ')}
        </p>
      )}
    </div>
  )
}

export function AskChat() {
  const [exchanges, setExchanges] = useState<Exchange[]>([])
  const [question, setQuestion] = useState('')

  // Names for provenance come from the graph overview; when it is dark or
  // unavailable the raw project ids still work as names.
  const overview = useQuery({ queryKey: ['meta-overview'], queryFn: getMetaGraphOverview })
  const names = overview.data
    ? brainNames(brainsFromOverview(overview.data))
    : new Map<string, string>()

  const pending = exchanges.some((e) => e.pending)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const q = question.trim()
    if (q === '' || pending) return
    setQuestion('')
    const id = exchanges.length
    setExchanges((prev) => [
      ...prev,
      { id, question: q, response: null, errorText: null, pending: true },
    ])
    let response: AskResponse | null = null
    let errorText: string | null = null
    try {
      response = await askBrains(q)
    } catch (err) {
      errorText = err instanceof ApiError ? `${err.status}: ${err.body}` : String(err)
    }
    setExchanges((prev) =>
      prev.map((ex) => (ex.id === id ? { ...ex, response, errorText, pending: false } : ex)),
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
      <div
        style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
        aria-live="polite"
        aria-label="Conversation"
      >
        {exchanges.map((ex) => (
          <div key={ex.id} style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <div style={questionStyle}>{ex.question}</div>
            <Answer exchange={ex} names={names} />
          </div>
        ))}
      </div>
      <form onSubmit={submit} style={{ display: 'flex', gap: '0.5rem' }}>
        <input
          type="text"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          aria-label="Ask your brains a question"
          placeholder="Ask anything — I'll tell you where the answer came from"
          style={{
            flex: 1,
            padding: '0.6rem 0.9rem',
            borderRadius: '0.5rem',
            border: '1px solid var(--gray-a6)',
            backgroundColor: 'var(--color-surface)',
            color: 'inherit',
            fontSize: '0.95rem',
          }}
        />
        <button
          type="submit"
          disabled={pending || question.trim() === ''}
          style={{
            padding: '0.6rem 1.1rem',
            borderRadius: '0.5rem',
            border: 'none',
            backgroundColor: 'var(--accent-9)',
            color: 'white',
            fontWeight: 600,
            cursor: pending ? 'wait' : 'pointer',
            opacity: pending || question.trim() === '' ? 0.6 : 1,
          }}
        >
          Ask
        </button>
      </form>
    </div>
  )
}
