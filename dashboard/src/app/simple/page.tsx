'use client'

/**
 * Simple mode (non-technical-ui.md, Phase 1) — the landing surface in person
 * terms: a conversation box front and center, the brains and how they're
 * doing in plain words, a door to point the system at a folder, and the
 * operator dashboard behind an "advanced" door. Internal vocabulary never
 * reaches this page (src/lib/brains.ts is the glossary of record).
 */
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { listBrainProjects, registerBrainFolder, resolveBrainPath, ApiError } from '@/lib/api'
import { brainsFromProjects, personStatus, personUnavailable } from '@/lib/brains'
import { AskChat } from '@/components/ask-chat'
import { RememberBox } from '@/components/remember-box'
import { writeUiMode } from '@/lib/ui-mode'

const sectionStyle = {
  marginTop: '2rem',
} as const

const cardStyle = {
  padding: '0.75rem 1rem',
  borderRadius: '0.5rem',
  backgroundColor: 'var(--gray-a3)',
  border: '1px solid var(--gray-a5)',
  marginBottom: '0.5rem',
} as const

type DoorPhase =
  | { step: 'idle' }
  | { step: 'registering' }
  | { step: 'waking'; root: string; name: string }
  | { step: 'awake'; name: string }
  | { step: 'trouble'; message: string }

function BrainList() {
  // The LIVE registry list — the graph overview is a cron-built snapshot up
  // to 30 minutes stale, which left a freshly registered brain off this list
  // for up to half an hour.
  const projects = useQuery({
    queryKey: ['meta-projects'],
    queryFn: listBrainProjects,
    refetchInterval: 30_000,
  })

  if (projects.isLoading) {
    return <p style={{ opacity: 0.6 }}>Looking around…</p>
  }
  if (projects.isError) {
    return <p style={{ opacity: 0.6 }}>{personUnavailable(undefined)}</p>
  }
  if (projects.data!.available === false) {
    return <p style={{ opacity: 0.6 }}>{personUnavailable(projects.data!.reason)}</p>
  }
  const brains = brainsFromProjects(projects.data!)
  if (brains.length === 0) {
    return (
      <p style={{ opacity: 0.6 }}>
        No brains yet — point me at a folder below and I&apos;ll start one.
      </p>
    )
  }
  return (
    <ul role="list" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {brains.map((brain) => (
        <li key={brain.projectId} style={cardStyle}>
          <strong>the {brain.name} brain</strong>
          <span style={{ display: 'block', fontSize: '0.85rem', opacity: 0.7 }}>
            {personStatus(brain.status)}
          </span>
          {brain.root && (
            <span
              style={{
                display: 'block',
                fontSize: '0.75rem',
                opacity: 0.45,
                fontFamily: 'monospace',
              }}
            >
              its folder: {brain.root}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

function FolderDoor() {
  const [folder, setFolder] = useState('')
  const [phase, setPhase] = useState<DoorPhase>({ step: 'idle' })
  const queryClient = useQueryClient()

  // While a freshly registered brain wakes, poll the live registry until the
  // path resolves to a running child — progress in person terms, no status
  // machine words. "Awake" is derived from the poll, never stored, and the
  // poll stops itself once the brain answers.
  const waking = phase.step === 'waking'
  const wakingRoot = phase.step === 'waking' ? phase.root : ''
  const resolvePoll = useQuery({
    queryKey: ['resolve-waking', wakingRoot],
    queryFn: async () => {
      const res = await resolveBrainPath(wakingRoot)
      if (res.resolved) {
        void queryClient.invalidateQueries({ queryKey: ['meta-projects'] })
      }
      return res
    },
    enabled: waking,
    refetchInterval: (query) => (query.state.data?.resolved === true ? false : 2_000),
  })
  const wokeUp = waking && resolvePoll.data?.resolved === true

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const root = folder.trim()
    if (root === '' || phase.step === 'registering') return
    setPhase({ step: 'registering' })
    try {
      const res = await registerBrainFolder(root)
      const name = res.project.projectRoot.split(/[/\\]/).filter(Boolean).pop() ?? root
      void queryClient.invalidateQueries({ queryKey: ['meta-projects'] })
      if (res.project.status === 'running') {
        setPhase({ step: 'awake', name })
      } else {
        setPhase({ step: 'waking', root: res.project.projectRoot, name })
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        setPhase({
          step: 'trouble',
          message:
            "I couldn't find a folder at that address. It should be the folder's full address, like /Users/you/Documents/recipes.",
        })
      } else {
        setPhase({
          step: 'trouble',
          message: 'Something went wrong on my side. Trying again in a minute usually helps.',
        })
      }
    }
  }

  return (
    <div>
      <form onSubmit={submit} style={{ display: 'flex', gap: '0.5rem' }}>
        <input
          type="text"
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
          aria-label="The folder to start a brain from"
          placeholder="/Users/you/Documents/recipes"
          style={{
            flex: 1,
            padding: '0.6rem 0.9rem',
            borderRadius: '0.5rem',
            border: '1px solid var(--gray-a6)',
            backgroundColor: 'var(--color-surface)',
            color: 'inherit',
            fontSize: '0.9rem',
            fontFamily: 'monospace',
          }}
        />
        <button
          type="submit"
          disabled={folder.trim() === '' || phase.step === 'registering'}
          style={{
            padding: '0.6rem 1.1rem',
            borderRadius: '0.5rem',
            border: 'none',
            backgroundColor: 'var(--accent-9)',
            color: 'white',
            fontWeight: 600,
            cursor: 'pointer',
            opacity: folder.trim() === '' || phase.step === 'registering' ? 0.6 : 1,
          }}
        >
          Start
        </button>
      </form>
      <p style={{ fontSize: '0.85rem', minHeight: '1.2rem', opacity: 0.75 }} aria-live="polite">
        {phase.step === 'registering' && 'Looking for that folder…'}
        {phase.step === 'waking' &&
          (wokeUp
            ? `The ${phase.name} brain is awake. Ask it something.`
            : `Found it. Waking the ${phase.name} brain…`)}
        {phase.step === 'awake' && `The ${phase.name} brain is awake. Ask it something.`}
        {phase.step === 'trouble' && phase.message}
      </p>
    </div>
  )
}

export default function SimplePage() {
  const router = useRouter()

  // Landing here chooses simple mode; the advanced door below chooses back.
  useEffect(() => {
    writeUiMode('simple')
  }, [])

  function openAdvanced() {
    writeUiMode('operator')
    router.push('/')
  }

  return (
    <div style={{ maxWidth: '720px', margin: '0 auto', padding: '2.5rem 1.5rem' }}>
      <h1 style={{ marginTop: 0, fontSize: '1.6rem' }}>Ask your brains</h1>
      <p style={{ opacity: 0.65, fontSize: '0.95rem', marginBottom: '1.25rem' }}>
        Ask a question — every awake brain answers, and I&apos;ll tell you where each answer came
        from.
      </p>
      <AskChat />

      <section style={sectionStyle} aria-labelledby="remember-heading">
        <h2 id="remember-heading" style={{ fontSize: '1.1rem' }}>
          Tell a brain to remember something
        </h2>
        <p style={{ opacity: 0.65, fontSize: '0.85rem' }}>
          Your words, kept exactly as you wrote them — and I&apos;ll tell you where they went.
        </p>
        <RememberBox />
      </section>

      <section style={sectionStyle} aria-labelledby="brains-heading">
        <h2 id="brains-heading" style={{ fontSize: '1.1rem' }}>
          Your brains
        </h2>
        <BrainList />
      </section>

      <section style={sectionStyle} aria-labelledby="folder-heading">
        <h2 id="folder-heading" style={{ fontSize: '1.1rem' }}>
          Point it at a folder you already have
        </h2>
        <p style={{ opacity: 0.65, fontSize: '0.85rem' }}>
          A brain belongs to a folder. It remembers what happens there, and you can always ask it
          what it knows.
        </p>
        <FolderDoor />
      </section>

      <footer style={{ marginTop: '3rem', textAlign: 'right' }}>
        <button
          onClick={openAdvanced}
          style={{
            background: 'none',
            border: 'none',
            color: 'var(--gray-10)',
            fontSize: '0.8rem',
            cursor: 'pointer',
            textDecoration: 'underline',
          }}
        >
          Advanced dashboard
        </button>
      </footer>
    </div>
  )
}
