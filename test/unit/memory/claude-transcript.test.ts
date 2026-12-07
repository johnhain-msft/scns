/**
 * The Claude Code transcript oracle — second source for GATE authorship ground truth.
 *
 * Pins the live-measured shape of the Claude user slot (2026-12-07): tool_result wrappers,
 * slash-command envelopes (NOT flagged isMeta), interrupt notices, and compaction continuations
 * all masquerade as `type:"user"` records — each one re-read as a human turn is the authorship
 * contamination class that manufactured ACCEPTs on the Copilot side. Hook-injected context
 * (SCNS briefings) lands in `attachment` records, which the parser must never read.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CLAUDE_PROJECTS_DIR_ENV,
  createClaudeSessionTranscript,
  isClaudeInjectedTurn,
  parseClaudeTranscript,
  resolveClaudeProjectsDir,
} from '../../../src/memory/claude-transcript.js'

function userRecord(
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'user',
    userType: 'external',
    isSidechain: false,
    sessionId: 'fixture-session',
    timestamp: '2026-12-07T00:00:00.000Z',
    message: { role: 'user', content },
    ...extra,
  }
}

const jsonl = (records: ReadonlyArray<Record<string, unknown>>): string =>
  records.map((r) => JSON.stringify(r)).join('\n') + '\n'

describe('isClaudeInjectedTurn', () => {
  it('keeps the shared system-injected classes (empty, <system-reminder>, <skill-context>)', () => {
    expect(isClaudeInjectedTurn('')).toBe(true)
    expect(isClaudeInjectedTurn('<system-reminder>x</system-reminder>')).toBe(true)
    expect(isClaudeInjectedTurn('<skill-context>x')).toBe(true)
  })

  it('filters the Claude-specific machine classes, none of which carry isMeta', () => {
    expect(isClaudeInjectedTurn('<command-name>/model</command-name>\n<command-message>')).toBe(
      true,
    )
    expect(
      isClaudeInjectedTurn('<local-command-stdout>Set model to X</local-command-stdout>'),
    ).toBe(true)
    expect(
      isClaudeInjectedTurn('<local-command-caveat>Caveat: generated</local-command-caveat>'),
    ).toBe(true)
    expect(isClaudeInjectedTurn('<task-notification>done</task-notification>')).toBe(true)
    expect(isClaudeInjectedTurn('[Request interrupted by user]')).toBe(true)
    expect(
      isClaudeInjectedTurn(
        'This session is being continued from a previous conversation that ran out of context.',
      ),
    ).toBe(true)
  })

  it('keeps genuine prompts, including ones that merely mention a marker', () => {
    expect(isClaudeInjectedTurn('fix the login bug')).toBe(false)
    expect(isClaudeInjectedTurn('why does <command-name> appear in my transcript?')).toBe(false)
  })
})

describe('parseClaudeTranscript', () => {
  it('returns only genuine human prompts, in order', () => {
    const turns = parseClaudeTranscript(
      jsonl([
        { type: 'summary', summary: 'not a turn' },
        userRecord('first real prompt'),
        userRecord([{ type: 'tool_result', tool_use_id: 't1', content: 'tool output' }]),
        userRecord('second real prompt'),
      ]),
    )
    expect(turns.map((t) => t.text)).toEqual(['first real prompt', 'second real prompt'])
    expect(turns[0]!.timestampMs).toBe(Date.parse('2026-12-07T00:00:00.000Z'))
  })

  it('drops every machine-shaped user record: tool_result, isMeta, sidechain, non-external', () => {
    const turns = parseClaudeTranscript(
      jsonl([
        userRecord([{ type: 'tool_result', content: 'x' }]),
        userRecord('meta turn', { isMeta: true }),
        userRecord('sidechain turn', { isSidechain: true }),
        userRecord('internal turn', { userType: 'internal' }),
        { type: 'assistant', message: { role: 'assistant', content: 'reply' } },
        {
          type: 'attachment',
          attachment: { type: 'hook_additional_context', content: 'briefing' },
        },
      ]),
    )
    expect(turns).toEqual([])
  })

  it('filters injected text turns but still advances the turn index past them', () => {
    const turns = parseClaudeTranscript(
      jsonl([
        userRecord('<command-name>/model</command-name>'),
        userRecord('real prompt after a slash command'),
      ]),
    )
    expect(turns).toHaveLength(1)
    // Index 0 was spent on the filtered command envelope — same semantics as the Copilot store's
    // turn_index, where filtered injections still occupy their slot.
    expect(turns[0]!.turnIndex).toBe(1)
  })

  it('joins text blocks and survives corrupt lines', () => {
    const turns = parseClaudeTranscript(
      'not json at all\n' +
        jsonl([
          userRecord([
            { type: 'text', text: 'part one' },
            { type: 'text', text: 'part two' },
          ]),
        ]),
    )
    expect(turns.map((t) => t.text)).toEqual(['part one\npart two'])
  })

  it('treats an unparsable timestamp as unknown time, not NaN', () => {
    const turns = parseClaudeTranscript(jsonl([userRecord('prompt', { timestamp: 'garbage' })]))
    expect(turns[0]!.timestampMs).toBeNull()
  })
})

describe('createClaudeSessionTranscript', () => {
  const cleanups: string[] = []
  afterEach(() => {
    for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function fixtureTree(): { root: string; sessionId: string } {
    const root = mkdtempSync(join(tmpdir(), 'scns-claude-transcript-'))
    cleanups.push(root)
    const sessionId = '11111111-2222-3333-4444-555555555555'
    const projectDir = join(root, '-Users-someone-example-project')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(
      join(projectDir, `${sessionId}.jsonl`),
      jsonl([
        userRecord('please run the tests'),
        userRecord([{ type: 'tool_result', content: 'test output' }]),
        userRecord('now fix the failing one'),
      ]),
    )
    return { root, sessionId }
  }

  it('resolves the default dir under HOME and honors the env override', () => {
    // join(): the resolver builds the path with the native separator (win32-safe assertion).
    expect(resolveClaudeProjectsDir({ HOME: '/home/u' })).toBe(
      join('/home/u', '.claude', 'projects'),
    )
    expect(resolveClaudeProjectsDir({ [CLAUDE_PROJECTS_DIR_ENV]: '/x/projects' })).toBe(
      '/x/projects',
    )
  })

  it('degrades to fallback when the projects dir does not exist', () => {
    const t = createClaudeSessionTranscript({ dir: '/nonexistent/claude/projects' })
    expect(t.mode).toBe('fallback')
    expect(t.reason).toContain('/nonexistent/claude/projects')
    expect(t.humanTurns('11111111-2222-3333-4444-555555555555')).toEqual([])
  })

  it('names the env var when an override is misconfigured', () => {
    const t = createClaudeSessionTranscript({
      env: { [CLAUDE_PROJECTS_DIR_ENV]: '/nonexistent/override' },
    })
    expect(t.mode).toBe('fallback')
    expect(t.reason).toContain(CLAUDE_PROJECTS_DIR_ENV)
  })

  it('finds a session file across project subdirectories and returns its human turns', () => {
    const { root, sessionId } = fixtureTree()
    const t = createClaudeSessionTranscript({ dir: root })
    expect(t.mode).toBe('oracle')
    const turns = t.humanTurns(sessionId)
    expect(turns.map((x) => x.text)).toEqual(['please run the tests', 'now fix the failing one'])
    // Second lookup serves the cache; same result.
    expect(t.humanTurns(sessionId)).toEqual(turns)
    t.close()
  })

  it('returns empty for unknown ids and refuses non-uuid-shaped ids outright', () => {
    const { root } = fixtureTree()
    const t = createClaudeSessionTranscript({ dir: root })
    expect(t.humanTurns('99999999-9999-9999-9999-999999999999')).toEqual([])
    // A session id becomes a filename — path-walking shapes must never reach the filesystem.
    expect(t.humanTurns('../../../etc/passwd')).toEqual([])
    expect(t.humanTurns('')).toEqual([])
    t.close()
  })
})
