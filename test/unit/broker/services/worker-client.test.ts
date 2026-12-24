import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AcpClientOptions } from '../../../../src/broker/services/acp-client.js'

const { createAcp, createClaude, warn } = vi.hoisted(() => ({
  createAcp: vi.fn(() => ({ backend: 'copilot' })),
  createClaude: vi.fn(() => ({ backend: 'claude' })),
  warn: vi.fn(),
}))

vi.mock('../../../../src/broker/services/acp-client.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAcpClient: createAcp,
}))
vi.mock('../../../../src/broker/services/claude-worker-client.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createClaudeWorkerClient: createClaude,
}))
vi.mock('../../../../src/shared/logger.js', () => {
  const child = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn }
  return { logger: { ...child, child: () => child } }
})

const OPTS: AcpClientOptions = { cwd: 'isolated', model: 'some-model' }

async function load() {
  return import('../../../../src/broker/services/worker-client.js')
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
})
afterEach(() => vi.unstubAllEnvs())

describe('createWorkerClient', () => {
  it.each([undefined, '', 'copilot'])('SCNS_WORKER_BACKEND=%j uses copilot', async (value) => {
    vi.stubEnv('SCNS_WORKER_BACKEND', value)
    const { createWorkerClient } = await load()
    expect(createWorkerClient(OPTS)).toEqual({ backend: 'copilot' })
    expect(createAcp).toHaveBeenCalledWith(OPTS)
    expect(createClaude).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('SCNS_WORKER_BACKEND=claude uses Claude Code', async () => {
    vi.stubEnv('SCNS_WORKER_BACKEND', 'claude')
    const { createWorkerClient } = await load()
    expect(createWorkerClient(OPTS)).toEqual({ backend: 'claude' })
    expect(createClaude).toHaveBeenCalledWith(OPTS)
    expect(createAcp).not.toHaveBeenCalled()
  })

  it('an unknown value falls back to copilot and warns once', async () => {
    vi.stubEnv('SCNS_WORKER_BACKEND', 'cluade')
    const { createWorkerClient } = await load()
    expect(createWorkerClient(OPTS)).toEqual({ backend: 'copilot' })
    createWorkerClient(OPTS)
    expect(createAcp).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('think-only callers use the dispatcher by default', () => {
  const answering = (output: string) => ({
    initialize: async () => ({}),
    createSession: async () => 's1',
    sendPrompt: async () => ({ stopReason: 'end_turn', output }),
    close: async () => {},
  })

  it('the follow-up reader reaches the Claude backend with no injected factory', async () => {
    vi.stubEnv('SCNS_WORKER_BACKEND', 'claude')
    createClaude.mockReturnValueOnce(
      answering('same_need: yes\npattern: dispute\nconfidence: 0.78') as never,
    )
    const { createAcpFollowupProvider } =
      await import('../../../../src/memory/followup-satisfaction-acp.js')
    const verdict = await createAcpFollowupProvider({ cwd: 'isolated' }).classify({
      priorQuery: 'how does the scheduler work',
      nextTurn: 'that is not right',
    })
    expect(verdict).toEqual({ pattern: 'dispute', confidence: 0.78, sameNeed: 'yes' })
    expect(createAcp).not.toHaveBeenCalled()
  })

  it.each(['quality-gate', 'gated-negative-memory'])(
    'the deny-all replay backend (%s) follows the switch too',
    async (which) => {
      vi.stubEnv('SCNS_WORKER_BACKEND', 'claude')
      createClaude.mockReturnValueOnce(answering('replayed') as never)
      const { backend } =
        which === 'gated-negative-memory'
          ? (
              await import('../../../../src/memory/gated-negative-memory-runner.js')
            ).defaultMakeBackend('isolated')
          : (
              await import('../../../../src/broker/services/qg-behavioral-backend.js')
            ).defaultMakeBoundedBackend('isolated', 'guidance')
      const task = { id: 't', intent: 'do it', contextExcerpt: '' } as never
      expect(await backend.attempt(task, '', '')).toBe('replayed')
      expect(createAcp).not.toHaveBeenCalled()
    },
  )
})
