import { describe, it, expect, beforeAll, afterEach, afterAll, beforeEach, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '../../mocks/server'
import { renderWithProviders } from '../../helpers/render'
import SimplePage from '@/app/simple/page'

const routerPush = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn() }),
  usePathname: () => '/simple',
}))

const BROKER_URL = 'http://localhost:3456'

// The brain list reads the LIVE registry (GET /api/meta/projects), not the
// cron-built graph overview — a freshly registered brain lists immediately.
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
      status: 'failed',
      boundPort: null,
      lastSeenAt: null,
    },
  ],
}

beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }))
afterEach(() => {
  server.resetHandlers()
  routerPush.mockClear()
  window.localStorage.clear()
})
afterAll(() => server.close())

describe('SimplePage', () => {
  beforeEach(() => {
    server.use(http.get(`${BROKER_URL}/api/meta/projects`, () => HttpResponse.json(mockProjects)))
  })

  it('lists the brains by folder name with plain-language health', async () => {
    renderWithProviders(<SimplePage />)
    // An awake brain's name appears both in the brain list and as a choice in
    // the "remember this" box — at least one of each is the page working.
    await waitFor(() => {
      expect(screen.getAllByText(/the recipes brain/i).length).toBeGreaterThan(0)
    })
    expect(screen.getByText('awake')).toBeInTheDocument()
    expect(screen.getByText(/the trips brain/i)).toBeInTheDocument()
    expect(screen.getByText(/asleep — something went wrong/i)).toBeInTheDocument()
    // Internal vocabulary never reaches this page.
    expect(screen.queryByText(/broker/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/\bregistry\b/i)).not.toBeInTheDocument()
  })

  it('explains an empty world in person terms', async () => {
    server.use(
      http.get(`${BROKER_URL}/api/meta/projects`, () =>
        HttpResponse.json({ available: false, reason: 'no-meta-registry' }),
      ),
    )
    renderWithProviders(<SimplePage />)
    await waitFor(() => {
      expect(screen.getAllByText(/point me at a folder/i).length).toBeGreaterThan(0)
    })
  })

  it('remembers simple mode and opens the advanced door on request', async () => {
    const user = userEvent.setup()
    renderWithProviders(<SimplePage />)
    await waitFor(() => {
      expect(window.localStorage.getItem('scns-ui-mode')).toBe('simple')
    })
    await user.click(screen.getByRole('button', { name: /advanced dashboard/i }))
    expect(window.localStorage.getItem('scns-ui-mode')).toBe('operator')
    expect(routerPush).toHaveBeenCalledWith('/')
  })

  describe('the folder door', () => {
    it('registers a folder and narrates waking in person terms', async () => {
      server.use(
        http.post(`${BROKER_URL}/api/meta/projects`, () =>
          HttpResponse.json(
            {
              registered: true,
              created: true,
              project: {
                projectId: 'recipes-ab12cd34',
                projectRoot: '/Users/someone/recipes',
                status: 'registered',
              },
            },
            { status: 201 },
          ),
        ),
        http.get(`${BROKER_URL}/api/meta/resolve`, () =>
          HttpResponse.json({
            resolved: true,
            projectId: 'recipes-ab12cd34',
            projectRoot: '/Users/someone/recipes',
            boundPort: 3460,
            status: 'running',
            brokerUrl: 'http://127.0.0.1:3460',
          }),
        ),
      )
      const user = userEvent.setup()
      renderWithProviders(<SimplePage />)
      await user.type(
        screen.getByLabelText(/folder to start a brain from/i),
        '/Users/someone/recipes',
      )
      await user.click(screen.getByRole('button', { name: /^start$/i }))
      await waitFor(() => {
        expect(screen.getByText(/the recipes brain is awake/i)).toBeInTheDocument()
      })
    })

    it('explains a folder it could not find, with an example address', async () => {
      server.use(
        http.post(`${BROKER_URL}/api/meta/projects`, () =>
          HttpResponse.json({ error: 'root is not an existing directory' }, { status: 400 }),
        ),
      )
      const user = userEvent.setup()
      renderWithProviders(<SimplePage />)
      await user.type(screen.getByLabelText(/folder to start a brain from/i), '/no/such/place')
      await user.click(screen.getByRole('button', { name: /^start$/i }))
      await waitFor(() => {
        expect(screen.getByText(/couldn't find a folder at that address/i)).toBeInTheDocument()
      })
    })
  })
})
