'use client'

/**
 * Chat-first surface over GET /api/meta/graph/ask (non-technical-ui.md,
 * Phase 0). Thin by construction: the fan-out, merging, provenance and the
 * honest state line are all server-side — this component renders what the
 * server says and translates degradation into person sentences.
 */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  askBrains,
  brainBrokerUrl,
  listBrainProjects,
  ApiError,
  type AskResponse,
  type AskHit,
} from '@/lib/api'
import {
  brainsFromProjects,
  brainNames,
  personUnavailable,
  renderBrainStateLine,
  renderStateLine,
  truncateSnippetAtWord,
} from '@/lib/brains'
import { AskFeedback } from '@/components/ask-feedback'

interface Exchange {
  readonly id: number
  readonly question: string
  readonly response: AskResponse | null
  readonly errorText: string | null
  readonly pending: boolean
  /** When the answer arrived — the exchange moment the feedback verb reconstructs. */
  readonly receivedAt: string | null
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
          <span>{truncateSnippetAtWord(hit.snippet.replace(/\s+/g, ' ').trim(), 240)}</span>
          {(hit.filePath || (hit.recurrence ?? 0) > 1) && (
            <span
              style={{
                display: 'block',
                fontSize: '0.75rem',
                opacity: 0.55,
                fontFamily: 'monospace',
              }}
            >
              {hit.filePath ? `from your notes in ${hit.filePath}` : ''}
              {(hit.recurrence ?? 0) > 1 ? ` (seen ${hit.recurrence}x)` : ''}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

/** The answer as the person saw it — mirrors the Hits rendering. */
function renderedAnswer(hits: readonly AskHit[]): string {
  return hits
    .map((h) => truncateSnippetAtWord(h.snippet.replace(/\s+/g, ' ').trim(), 240))
    .join('\n')
}

function Answer({
  exchange,
  names,
  ports,
}: {
  exchange: Exchange
  names: Map<string, string>
  ports: Map<string, number | null>
}) {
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
  // A voice answer IS an answer: the no-memory line only renders voiceless.
  const nothing = !res.voice && answering.length === 0 && globalHits.length === 0
  const nameOf = (projectId: string): string => names.get(projectId) ?? projectId
  const askedAt = exchange.receivedAt ?? ''
  // Brains that answered and had nothing relevant — said so, not hidden.
  const quiet = (res.answers ?? [])
    .filter((a) => a.hits.length === 0)
    .map((a) => `the ${nameOf(a.projectId)} brain`)
  if (res.global?.queried && globalHits.length === 0) quiet.push('the shared brain')

  return (
    <div style={answerStyle}>
      {res.voice && (
        <p style={{ margin: '0 0 0.75rem', fontSize: '0.95rem', whiteSpace: 'pre-wrap' }}>
          {res.voice.text}
        </p>
      )}
      {stateLine && (
        <p style={{ margin: '0 0 0.6rem', fontStyle: 'italic', opacity: 0.65, fontSize: '0.8rem' }}>
          {stateLine}
        </p>
      )}
      {(res.meshState?.brains ?? []).map((brain) => (
        <p
          key={brain.projectId}
          style={{
            margin: '-0.35rem 0 0.6rem 0.75rem',
            fontStyle: 'italic',
            opacity: 0.5,
            fontSize: '0.75rem',
          }}
        >
          {renderBrainStateLine(nameOf(brain.projectId), brain.state, brain.sampledFrom)}
        </p>
      ))}
      {answering.map((answer) => (
        <div key={answer.projectId}>
          <strong style={{ fontSize: '0.85rem' }}>
            the {nameOf(answer.projectId)} brain says:
          </strong>
          <Hits hits={answer.hits} />
          <AskFeedback
            question={exchange.question}
            answeredBy={answer.projectId}
            brainName={nameOf(answer.projectId)}
            answerText={renderedAnswer(answer.hits)}
            brokerUrl={brainBrokerUrl(ports.get(answer.projectId) ?? null)}
            state={res.state}
            askedAt={askedAt}
          />
        </div>
      ))}
      {globalHits.length > 0 && (
        <div>
          <strong style={{ fontSize: '0.85rem' }}>the shared brain says:</strong>
          <Hits hits={globalHits} />
          <AskFeedback
            question={exchange.question}
            answeredBy="global"
            brainName="shared"
            answerText={renderedAnswer(globalHits)}
            brokerUrl={brainBrokerUrl(null)}
            state={res.state}
            askedAt={askedAt}
          />
        </div>
      )}
      {nothing && <p style={{ margin: 0 }}>No brain had anything for that question.</p>}
      {!nothing && quiet.length > 0 && (
        <p style={{ margin: '0.5rem 0 0', fontSize: '0.75rem', opacity: 0.5 }}>
          nothing relevant from: {quiet.join(', ')}
        </p>
      )}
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

  // Names for provenance come from the live registry list; when it is dark or
  // unavailable the raw project ids still work as names.
  const projects = useQuery({ queryKey: ['meta-projects'], queryFn: listBrainProjects })
  const names = projects.data
    ? brainNames(brainsFromProjects(projects.data))
    : new Map<string, string>()
  // The owning broker per brain — feedback posts straight to the owner, never through the meta
  // layer (it coordinates reads and never forwards a write).
  const ports = new Map<string, number | null>(
    (projects.data?.projects ?? []).map((p) => [p.projectId, p.boundPort]),
  )

  const pending = exchanges.some((e) => e.pending)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const q = question.trim()
    if (q === '' || pending) return
    setQuestion('')
    const id = exchanges.length
    setExchanges((prev) => [
      ...prev,
      { id, question: q, response: null, errorText: null, pending: true, receivedAt: null },
    ])
    let response: AskResponse | null = null
    let errorText: string | null = null
    try {
      response = await askBrains(q)
    } catch (err) {
      errorText = err instanceof ApiError ? `${err.status}: ${err.body}` : String(err)
    }
    const receivedAt = new Date().toISOString()
    setExchanges((prev) =>
      prev.map((ex) =>
        ex.id === id ? { ...ex, response, errorText, pending: false, receivedAt } : ex,
      ),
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
            <Answer exchange={ex} names={names} ports={ports} />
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
