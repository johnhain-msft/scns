import { describe, it, expect, beforeAll, afterEach, afterAll, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '../../mocks/server'
import { renderWithProviders } from '../../helpers/render'
import AskPage from '@/app/ask/page'

const BROKER_URL = 'http://localhost:3456'

// Provenance names come from the LIVE registry list (GET /api/meta/projects),
// not the cron-built graph overview.
const mockProjects = {
  available: true,
  projects: [
    {
      projectId: 'recipes-ab12cd34',
      projectRoot: '/Users/someone/recipes',
      status: 'running',
      boundPort: 3460,
      lastSeenAt: '2026-12-06 12:00:00',
    },
    {
      projectId: 'trips-99aabbcc',
      projectRoot: '/Users/someone/trips',
      status: 'stopped',
      boundPort: null,
      lastSeenAt: null,
    },
  ],
}

const mockAsk = {
  available: true,
  question: 'what pie did we like',
  answers: [
    {
      projectId: 'recipes-ab12cd34',
      hits: [
        {
          filePath: 'notes/pie.md',
          snippet: 'The cherry pie from March was the winner',
          score: 0.91,
        },
      ],
    },
  ],
  global: { queried: true, hits: [] },
  skipped: [{ projectId: 'trips-99aabbcc', status: 'stopped', reason: 'not-running' }],
  state: {
    mood: { valence: 0.12, arousal: 0.3 },
    region: 'positive-calm',
    dominantShare: 'rest',
    activeConcepts: [],
    sessionsFolded: 42,
    updatedAtMs: Date.now(),
  },
}

beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

async function ask(question: string) {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText(/ask your brains/i), question)
  await user.click(screen.getByRole('button', { name: /^ask$/i }))
  return user
}

describe('AskPage', () => {
  beforeEach(() => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/projects`, () => HttpResponse.json(mockProjects)),
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () => HttpResponse.json(mockAsk)),
    )
  })

  it('renders the Ask heading and the question box', () => {
    renderWithProviders(<AskPage />)
    expect(screen.getByRole('heading', { name: /ask/i, level: 1 })).toBeInTheDocument()
    expect(screen.getByLabelText(/ask your brains/i)).toBeInTheDocument()
  })

  it('answers with per-brain provenance in person names', async () => {
    renderWithProviders(<AskPage />)
    await ask('what pie did we like')
    await waitFor(() => {
      expect(screen.getByText(/the recipes brain says:/i)).toBeInTheDocument()
    })
    expect(screen.getByText(/cherry pie from March/i)).toBeInTheDocument()
    expect(screen.getByText(/from your notes in notes\/pie\.md/i)).toBeInTheDocument()
  })

  it('shows the honest state line verbatim', async () => {
    renderWithProviders(<AskPage />)
    await ask('what pie did we like')
    await waitFor(() => {
      expect(screen.getByText(/state: mood positive-calm/i)).toBeInTheDocument()
    })
    expect(screen.getByText(/42 sessions folded/i)).toBeInTheDocument()
  })

  it('names the brains that did not answer, in person terms', async () => {
    renderWithProviders(<AskPage />)
    await ask('what pie did we like')
    await waitFor(() => {
      expect(screen.getByText(/didn't answer: trips \(asleep\)/i)).toBeInTheDocument()
    })
  })

  it('says no brain had anything when every hit list is empty', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () =>
        HttpResponse.json({
          available: true,
          question: 'x',
          answers: [],
          global: { queried: true, hits: [] },
          skipped: [],
          state: null,
        }),
      ),
    )
    renderWithProviders(<AskPage />)
    await ask('anything at all')
    await waitFor(() => {
      expect(screen.getByText(/no brain had anything for that question/i)).toBeInTheDocument()
    })
  })

  it('names brains that answered with nothing relevant (quiet, not hidden)', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () =>
        HttpResponse.json({
          available: true,
          question: 'x',
          answers: [
            {
              projectId: 'recipes',
              hits: [{ filePath: 'notes/pie.md', snippet: 'cherry pie from March', score: null }],
            },
            { projectId: 'trips', hits: [] },
          ],
          global: { queried: true, hits: [] },
          skipped: [],
          state: null,
        }),
      ),
    )
    renderWithProviders(<AskPage />)
    await ask('what pie did we like')
    await waitFor(() => {
      expect(screen.getByText(/the recipes brain says:/i)).toBeInTheDocument()
    })
    expect(
      screen.getByText(/nothing relevant from: the trips brain, the shared brain/i),
    ).toBeInTheDocument()
  })

  it('shows how often a collapsed duplicate was seen', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () =>
        HttpResponse.json({
          available: true,
          question: 'x',
          answers: [
            {
              projectId: 'recipes',
              hits: [
                {
                  filePath: 'monthly/2026-05.md',
                  snippet: 'a recurring lesson',
                  score: null,
                  recurrence: 5,
                },
              ],
            },
          ],
          global: { queried: false },
          skipped: [],
          state: null,
        }),
      ),
    )
    renderWithProviders(<AskPage />)
    await ask('recurring lesson')
    await waitFor(() => {
      expect(screen.getByText(/\(seen 5x\)/i)).toBeInTheDocument()
    })
  })

  it('shows per-brain mesh moods under the state line (#184)', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () =>
        HttpResponse.json({
          available: true,
          question: 'x',
          answers: [
            {
              projectId: 'recipes',
              hits: [{ filePath: 'notes/pie.md', snippet: 'cherry pie from March', score: null }],
            },
          ],
          global: { queried: false },
          skipped: [],
          state: {
            mood: { valence: 0.08, arousal: 0.09 },
            region: 'positive-calm',
            dominantShare: 'rest',
            activeConcepts: [],
            sessionsFolded: 42,
            updatedAtMs: Date.now(),
          },
          meshState: {
            brains: [
              {
                projectId: 'recipes',
                sampledFrom: 'disk',
                state: {
                  mood: { valence: -0.05, arousal: 0.02 },
                  region: 'near-neutral',
                  dominantShare: 'rest',
                  activeConcepts: [],
                  sessionsFolded: 11,
                  updatedAtMs: Date.now(),
                },
              },
            ],
          },
        }),
      ),
    )
    renderWithProviders(<AskPage />)
    await ask('what pie did we like')
    await waitFor(() => {
      expect(screen.getByText(/state: mood positive-calm/i)).toBeInTheDocument()
    })
    expect(
      screen.getByText(
        /the recipes brain: mood near-neutral \(v -0\.05, a 0\.02\) — 11 sessions folded \(sampled from disk\)/i,
      ),
    ).toBeInTheDocument()
  })

  it('renders the voice as the primary answer when present (#185)', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () =>
        HttpResponse.json({
          available: true,
          question: 'x',
          voice: {
            text: 'A disposition is accumulating across 8 folded sessions.',
            backend: 'claude',
            model: 'claude-haiku-4-5',
          },
          answers: [],
          global: { queried: true, hits: [] },
          skipped: [],
          state: null,
        }),
      ),
    )
    renderWithProviders(<AskPage />)
    await ask('are you forming a personality')
    await waitFor(() => {
      expect(
        screen.getByText(/A disposition is accumulating across 8 folded sessions\./i),
      ).toBeInTheDocument()
    })
    // A voice answer IS an answer — no contradictory empty-state line.
    expect(screen.queryByText(/no brain had anything/i)).not.toBeInTheDocument()
  })

  it('translates the dark 404 into a person sentence', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () =>
        HttpResponse.json({ error: 'meta graph not enabled (SCNS_META_GRAPH=1)' }, { status: 404 }),
      ),
    )
    renderWithProviders(<AskPage />)
    await ask('hello')
    await waitFor(() => {
      expect(screen.getByText(/i can't answer right now\./i)).toBeInTheDocument()
    })
  })

  it('translates an available:false reason into a person sentence', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/graph/ask`, () =>
        HttpResponse.json({ available: false, reason: 'no-meta-registry' }),
      ),
    )
    renderWithProviders(<AskPage />)
    await ask('hello')
    await waitFor(() => {
      expect(screen.getByText(/point me at a folder/i)).toBeInTheDocument()
    })
  })
})
