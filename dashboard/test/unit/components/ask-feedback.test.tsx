/**
 * Ask feedback verb surface — pins the person-facing contract:
 *  - NEVER a bare thumbs up/down: "keep it" stays disabled until a situated choice AND the
 *    person's context words are both present;
 *  - the write goes to the broker that OWNS the answering brain;
 *  - no feedback ⇒ no request at all (the zero-write ask baseline survives rendering).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '../../mocks/server'
import { renderWithProviders } from '../../helpers/render'
import { AskFeedback } from '@/components/ask-feedback'
import type { AskState } from '@/lib/api'

const CHILD_URL = 'http://localhost:3500'

const STATE: AskState = {
  mood: { valence: -0.1, arousal: 0.3 },
  region: 'negative-calm',
  dominantShare: 'rest',
  activeConcepts: [],
  sessionsFolded: 12,
  updatedAtMs: 1_700_000_000_000,
  foldVersion: 3,
}

let posts: Array<{ url: string; body: Record<string, unknown> }>

beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }))
afterEach(() => {
  server.resetHandlers()
  posts = []
})
afterAll(() => server.close())

function wire() {
  posts = []
  server.use(
    http.post(`${CHILD_URL}/api/experience/feedback`, async ({ request }) => {
      posts.push({ url: CHILD_URL, body: (await request.json()) as Record<string, unknown> })
      return HttpResponse.json({ recorded: true, experienceId: 7, settled: true })
    }),
  )
}

function renderVerb() {
  return renderWithProviders(
    <AskFeedback
      question="what temperature does the oven run at"
      answeredBy="recipes-ab12cd34"
      brainName="recipes"
      answerText="use 160 instead of 180"
      brokerUrl={CHILD_URL}
      state={STATE}
      askedAt="2026-12-07T02:00:00.000Z"
    />,
  )
}

describe('AskFeedback', () => {
  it('renders collapsed and sends NOTHING until the person acts (zero-write baseline)', async () => {
    wire()
    renderVerb()
    expect(screen.getByRole('button', { name: /how did that land/i })).toBeInTheDocument()
    expect(posts).toHaveLength(0)
  })

  it('refuses a bare verdict: keep-it stays disabled until choice AND context words exist', async () => {
    wire()
    renderVerb()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /how did that land/i }))
    const keep = screen.getByRole('button', { name: /keep it/i })
    expect(keep).toBeDisabled()
    await user.click(screen.getByRole('button', { name: /served what I was doing/i }))
    expect(keep).toBeDisabled()
    await user.type(screen.getByLabelText(/what you were doing/i), 'baking bread today')
    expect(keep).toBeEnabled()
    expect(posts).toHaveLength(0)
  })

  it('posts the outcome-in-context to the OWNING broker, with the ask-time state sample', async () => {
    wire()
    renderVerb()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /how did that land/i }))
    await user.click(screen.getByRole('button', { name: /didn't serve this need/i }))
    await user.type(screen.getByLabelText(/what you were doing/i), 'mid-deploy, needed ports')
    await user.click(screen.getByRole('button', { name: /keep it/i }))
    await waitFor(() => expect(posts).toHaveLength(1))
    const body = posts[0]!.body
    expect(body['answeredBy']).toBe('recipes-ab12cd34')
    expect(body['outcome']).toBe(0.2)
    expect(body['context']).toBe('mid-deploy, needed ports')
    expect(body['question']).toBe('what temperature does the oven run at')
    expect(body['affect']).toEqual({
      valence: -0.1,
      arousal: 0.3,
      capturedAtMs: 1_700_000_000_000,
      foldVersion: 3,
    })
    expect(
      await screen.findByText(/keeps outcomes together with the situation/i),
    ).toBeInTheDocument()
  })

  it('degrades in person words when the broker refuses', async () => {
    wire()
    server.use(
      http.post(`${CHILD_URL}/api/experience/feedback`, () =>
        HttpResponse.json({ recorded: false, error: 'nope' }, { status: 503 }),
      ),
    )
    renderVerb()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /how did that land/i }))
    await user.click(screen.getByRole('button', { name: /partly/i }))
    await user.type(screen.getByLabelText(/what you were doing/i), 'planning a session')
    await user.click(screen.getByRole('button', { name: /keep it/i }))
    expect(await screen.findByText(/still waking up/i)).toBeInTheDocument()
  })
})
