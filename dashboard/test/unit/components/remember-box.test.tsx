/**
 * "Remember this" — the explicit human memory verb surface.
 *
 * Pins the verb's person-facing contract: the write goes to the broker that OWNS the chosen
 * brain (child port for a child brain, the main broker for the shared brain — never a meta
 * forward), and the confirmation names the brain and shows where the note was kept.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '../../mocks/server'
import { renderWithProviders } from '../../helpers/render'
import { RememberBox } from '@/components/remember-box'

const BROKER_URL = 'http://localhost:3456'
const CHILD_URL = 'http://localhost:3500'

const projects = {
  available: true,
  projects: [
    {
      projectId: 'recipes-12345678',
      projectRoot: '/Users/someone/Documents/recipes',
      status: 'running',
      boundPort: 3500,
      lastSeenAt: '2026-12-07T00:00:00.000Z',
    },
  ],
}

let rememberCalls: Array<{ url: string; text: string }>

beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }))
afterEach(() => {
  server.resetHandlers()
  rememberCalls = []
})
afterAll(() => server.close())

function wireHandlers() {
  rememberCalls = []
  server.use(
    http.get(`${BROKER_URL}/api/meta/projects`, () => HttpResponse.json(projects)),
    http.post(`${BROKER_URL}/api/memory/remember`, async ({ request }) => {
      const body = (await request.json()) as { text: string }
      rememberCalls.push({ url: BROKER_URL, text: body.text })
      return HttpResponse.json({
        stored: true,
        key: 'remember/2026-12-07-x.md',
        rememberedAs: 'remember/2026-12-07-x.md',
      })
    }),
    http.post(`${CHILD_URL}/api/memory/remember`, async ({ request }) => {
      const body = (await request.json()) as { text: string }
      rememberCalls.push({ url: CHILD_URL, text: body.text })
      return HttpResponse.json({
        stored: true,
        key: 'remember/2026-12-07-y.md',
        rememberedAs: 'remember/2026-12-07-y.md',
      })
    }),
  )
}

describe('RememberBox', () => {
  it('sends the words to the MAIN broker for the shared brain and confirms in person words', async () => {
    wireHandlers()
    renderWithProviders(<RememberBox />)
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('What should be remembered'),
      'the oven runs hot, use 160',
    )
    await user.click(screen.getByRole('button', { name: 'Remember' }))
    await waitFor(() => expect(rememberCalls).toHaveLength(1))
    expect(rememberCalls[0]).toEqual({ url: BROKER_URL, text: 'the oven runs hot, use 160' })
    expect(await screen.findByText(/The shared brain will remember that/)).toBeInTheDocument()
    expect(screen.getByText(/kept in remember\/2026-12-07-x\.md/)).toBeInTheDocument()
  })

  it("sends the words to the OWNING child's broker when a child brain is chosen", async () => {
    wireHandlers()
    renderWithProviders(<RememberBox />)
    const user = userEvent.setup()
    // The awake child must appear as an option once the registry list loads.
    await screen.findByRole('option', { name: 'the recipes brain' })
    await user.selectOptions(
      screen.getByLabelText('Which brain should remember it'),
      'recipes-12345678',
    )
    await user.type(screen.getByLabelText('What should be remembered'), 'keep the good pan')
    await user.click(screen.getByRole('button', { name: 'Remember' }))
    await waitFor(() => expect(rememberCalls).toHaveLength(1))
    expect(rememberCalls[0]).toEqual({ url: CHILD_URL, text: 'keep the good pan' })
    expect(await screen.findByText(/The recipes brain will remember that/)).toBeInTheDocument()
  })

  it('stays calm when the broker refuses — person sentence, no jargon', async () => {
    wireHandlers()
    server.use(
      http.post(`${BROKER_URL}/api/memory/remember`, () =>
        HttpResponse.json(
          { error: 'Memory store not initialized', stored: false },
          { status: 503 },
        ),
      ),
    )
    renderWithProviders(<RememberBox />)
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('What should be remembered'), 'anything')
    await user.click(screen.getByRole('button', { name: 'Remember' }))
    expect(
      await screen.findByText(/still waking up its memory — give it a moment/),
    ).toBeInTheDocument()
  })

  it('does nothing on empty input', async () => {
    wireHandlers()
    renderWithProviders(<RememberBox />)
    expect(screen.getByRole('button', { name: 'Remember' })).toBeDisabled()
  })
})
