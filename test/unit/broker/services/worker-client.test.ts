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
// The eval around the shadow runner's backend needs a vault; the backend is what matters here.
vi.mock('../../../../src/dream/shadow-negative-memory-eval.js', () => ({
  runShadowNegativeMemoryEval: async (opts: {
    backend: { attempt: (task: unknown, skill: string, memory: string) => Promise<string> }
  }) => opts.backend.attempt({ id: 't', intent: 'do it', contextExcerpt: '' }, '', ''),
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
  createAcp.mockReturnValue({ backend: 'copilot' })
  createClaude.mockReturnValue({ backend: 'claude' })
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

const answering = (output: string) => ({
  initialize: async () => ({}),
  createSession: async () => 's1',
  sendPrompt: async () => ({ stopReason: 'end_turn', output }),
  close: async () => {},
})

const CWD = { cwd: 'isolated' }
const TASK = { id: 't', intent: 'do it', contextExcerpt: '' } as never

const SNAPSHOT = {
  sessions: [],
  activeSessionIds: [],
  openTasks: [],
  completedTasks: [],
  orphanedTasks: [],
  unreadMessages: [],
  openIntents: [],
  orphanedMessages: [],
  orphanedIntents: [],
  scopedOutCoordination: { messages: 0, intents: 0, tasks: 0 },
  completeness: { level: 'complete', gaps: [] },
  humanTurns: [],
}

/** Every think-only factory, called with no injected client factory. */
const THINK_ONLY: Record<string, () => Promise<unknown>> = {
  'follow-up reader': async () =>
    (await import('../../../../src/memory/followup-satisfaction-acp.js'))
      .createAcpFollowupProvider(CWD)
      .classify({ priorQuery: 'q', nextTurn: 'n' }),
  'gate question': async () =>
    (await import('../../../../src/memory/gate-question-acp.js'))
      .createAcpGateQuestionProvider(CWD)
      .generate({ taskDescription: 'task' } as never),
  judge: async () =>
    (await import('../../../../src/memory/judge-acp.js'))
      .createAcpJudge(CWD)
      .judge({ question: 'q', gold: 'g', candidate: 'c' }),
  'QA generator': async () =>
    (await import('../../../../src/memory/qa-generator-acp.js'))
      .createAcpQaGenerator(CWD)
      .generate({ question: 'q', context: 'c', intent: 'DEFAULT' } as never),
  'fact extractor': async () =>
    (await import('../../../../src/memory/fact-extractor-acp.js'))
      .createAcpFactExtractor(CWD)
      .extract({ chunks: [{ id: '0', path: 'a.md', content: 'x' }] }),
  'conversation event extractor': async () =>
    (await import('../../../../src/memory/conversation-event-extractor-acp.js'))
      .createAcpConversationEventExtractor(CWD)
      .extract({ episodeId: 'e', speakers: ['A'], turns: [{ speaker: 'A', text: 'x' }] } as never),
  'pruning evaluator': async () =>
    (await import('../../../../src/memory/pruning-evaluator-acp.js'))
      .createAcpPruningEvaluator(CWD)
      .assess({
        candidates: [{ memoryId: 'm', path: 'm.md', rule: 'r', body: 'b' }],
        snapshot: SNAPSHOT,
      } as never),
  'causal provider': async () =>
    (await import('../../../../src/memory/causal-runner.js'))
      .createAcpCausalProvider(CWD)
      .infer({
        candidates: [{ causeKey: 'a', effectKey: 'b', causeContent: 'x', effectContent: 'y' }],
      } as never),
  'overlap checker': async () =>
    (await import('../../../../src/suggest/proposal-triage-acp.js')).createAcpOverlapChecker(CWD)(
      'question',
    ),
  'elaboration writer': async () =>
    (await import('../../../../src/suggest/proposal-triage-acp.js')).createAcpElaborationWriter(
      CWD,
    )({ title: 't', type: 'x', description: 'd' } as never),
  ideation: async () =>
    (await import('../../../../src/ideate/backend.js'))
      .createDefaultIdeationBackend(CWD)
      .ideate('prompt'),
  'gated negative memory': async () =>
    (await import('../../../../src/memory/gated-negative-memory-runner.js'))
      .defaultMakeBackend('isolated')
      .backend.attempt(TASK, '', ''),
  'quality gate': async () =>
    (await import('../../../../src/broker/services/qg-behavioral-backend.js'))
      .defaultMakeBoundedBackend('isolated', 'guidance')
      .backend.attempt(TASK, '', ''),
}

describe('think-only callers use the dispatcher by default', () => {
  it.each(Object.keys(THINK_ONLY))('%s', async (name) => {
    vi.stubEnv('SCNS_WORKER_BACKEND', 'claude')
    const client = answering('text')
    const sendPrompt = vi.spyOn(client, 'sendPrompt')
    createClaude.mockReturnValue(client as never)
    // Some of them reject a reply they cannot parse; only the routing matters here.
    await THINK_ONLY[name]!().catch(() => {})
    expect(sendPrompt).toHaveBeenCalled()
    expect(createAcp).not.toHaveBeenCalled()
  })
})

describe('callers whose agent may use tools stay on Copilot whatever SCNS_WORKER_BACKEND says', () => {
  beforeEach(() => {
    vi.stubEnv('SCNS_WORKER_BACKEND', 'claude')
    createAcp.mockReturnValue(answering('text') as never)
  })
  const worktree = () => ({ cwd: 'isolated', cleanup: () => {} })

  it('agent-spawner', async () => {
    createAcp.mockImplementation(() => {
      throw new Error('stop here')
    })
    const { createAgentSpawner } = await import('../../../../src/broker/services/agent-spawner.js')
    const { createBrokerTestDb } = await import('../../../helpers/broker-db-harness.js')
    const testDb = createBrokerTestDb()
    try {
      testDb.db.prepare('INSERT INTO teams (id, name) VALUES (?, ?)').run('t1', 'T1')
      const events = new Proxy({}, { get: () => () => {} })
      const spawner = createAgentSpawner(testDb.db, events as never, {
        brokerUrl: 'http://localhost:9999',
        workingDir: 'repo',
        deps: {
          detectPlatform: () => 'linux',
          findCli: () => ({ command: 'copilot' }),
          isTmuxAvailable: () => false,
          spawnProcess: vi.fn(),
          spawnSync: vi.fn(() => ({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') })),
          execSync: vi.fn(),
          mkdirSync: vi.fn(),
          createWriteStream: vi.fn(() => ({ write: vi.fn(), end: vi.fn() })),
          writeFileSync: vi.fn(),
          openSync: vi.fn(() => 99),
          closeSync: vi.fn(),
        } as never,
      })
      await spawner
        .spawn({
          team_id: 't1',
          name: 'dev-1',
          role: 'scns-dev',
          prompt: 'task',
          launch_method: 'acp',
          working_dir: 'repo',
        })
        .catch(() => {})
      await spawner.shutdownAll()
    } finally {
      testDb.close()
    }
    expect(createAcp).toHaveBeenCalled()
    expect(createClaude).not.toHaveBeenCalled()
  })

  it('validate-loss-runner', async () => {
    const { runValidateLossWithOptIns } =
      await import('../../../../src/selfopt/validate-loss-runner.js')
    await runValidateLossWithOptIns({
      projectRoot: 'repo',
      env: { SCNS_SELFOPT_VALIDATE_LOSS_ACP: '1' },
      makeWorktree: worktree,
    })
    expect(createAcp).toHaveBeenCalled()
    expect(createClaude).not.toHaveBeenCalled()
  })

  it('shadow-eval-runner', async () => {
    const { runShadowEvalWithOptIns } =
      await import('../../../../src/selfopt/shadow-eval-runner.js')
    await runShadowEvalWithOptIns({
      vault: {} as never,
      projectRoot: 'repo',
      brokerDbPath: 'unused',
      env: { SCNS_SELFOPT_ACP_REPLAY: '1' },
      makeWorktree: worktree,
    })
    expect(createAcp).toHaveBeenCalled()
    expect(createClaude).not.toHaveBeenCalled()
  })
})
