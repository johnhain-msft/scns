import { describe, it, expect } from 'vitest'
import {
  askRelevanceEnabled,
  cleanAskHits,
  stripFrontmatter,
  stripYamlMetadata,
  truncateAtWord,
} from '../../../src/meta-broker/ask-hygiene.js'

const FRONTMATTER_NOTE = `---
suggestionId: "32d7e783-40b4-426b-a273-cc231591620a"
author: "human"
reviewVerdict: "reject"
---

The broker deploy failed because the restart script never rebuilds.`

describe('stripFrontmatter', () => {
  it('removes a leading YAML frontmatter block', () => {
    const stripped = stripFrontmatter(FRONTMATTER_NOTE)
    expect(stripped.startsWith('The broker deploy failed')).toBe(true)
    expect(stripped).not.toContain('suggestionId')
  })

  it('leaves content without frontmatter untouched', () => {
    expect(stripFrontmatter('plain note text')).toBe('plain note text')
  })

  it('returns empty for a frontmatter-only chunk', () => {
    expect(stripFrontmatter('---\nid: x\ntype: user\n---\n').trim()).toBe('')
  })

  it('does not treat a mid-text horizontal rule as frontmatter', () => {
    const text = 'first paragraph\n\n---\n\nsecond paragraph'
    expect(stripFrontmatter(text)).toBe(text)
  })
})

const MEMORY_MD_CHUNK = [
  'change: src/ui/style.css',
  '',
  '---',
  'id: 55ad7c65-8f08-43de-aa1d-c2fda95e20e5',
  'name: Rename: Src/ui/style',
  'description: rename: src/ui/style.css',
  'type: user',
  'source: daily-log:2026-12-06',
  'createdAt: 2026-12-06T21:23:43Z',
  '---',
  '',
  'rename: src/ui/style.css',
].join('\n')

describe('stripYamlMetadata', () => {
  it('removes MID-SNIPPET entry metadata blocks, keeping the content around them', () => {
    const out = stripYamlMetadata(MEMORY_MD_CHUNK)
    expect(out).toContain('change: src/ui/style.css')
    expect(out).toContain('rename: src/ui/style.css')
    expect(out).not.toContain('id:')
    expect(out).not.toContain('type: user')
    expect(out).not.toContain('daily-log')
  })

  it('still strips a leading frontmatter block', () => {
    const out = stripYamlMetadata('---\nid: x\ntype: user\n---\n\nthe actual note')
    expect(out).toBe('the actual note')
  })

  it('drops an UNCLOSED trailing metadata block (truncated chunk)', () => {
    const out = stripYamlMetadata('real content here\n\n---\nid: abc\nname: X\ntype: user')
    expect(out).toBe('real content here')
  })

  it('leaves a single horizontal rule in prose alone', () => {
    const text = 'first paragraph\n\n---\n\nsecond paragraph'
    expect(stripYamlMetadata(text)).toBe(text)
  })

  it('leaves prose between two horizontal rules alone', () => {
    const text = 'intro\n\n---\n\na normal middle paragraph with words\n\n---\n\noutro'
    expect(stripYamlMetadata(text)).toBe(text)
  })
})

describe('truncateAtWord', () => {
  it('returns short text unchanged', () => {
    expect(truncateAtWord('short text', 240)).toBe('short text')
  })

  it('never cuts mid-word and appends an ellipsis', () => {
    const text = 'alpha bravo charlie delta echo foxtrot'
    const out = truncateAtWord(text, 20)
    expect(out.endsWith('…')).toBe(true)
    const body = out.slice(0, -1).trimEnd()
    expect(text.startsWith(body)).toBe(true)
    expect(text[body.length]).toBe(' ')
    expect(out.length).toBeLessThanOrEqual(21)
  })
})

describe('askRelevanceEnabled', () => {
  it('defaults on and flips off only at the literal "0"', () => {
    expect(askRelevanceEnabled({})).toBe(true)
    expect(askRelevanceEnabled({ SCNS_ASK_RELEVANCE: '1' })).toBe(true)
    expect(askRelevanceEnabled({ SCNS_ASK_RELEVANCE: '0' })).toBe(false)
  })
})

describe('cleanAskHits', () => {
  const question = 'why does the broker deploy keep failing'

  const relevant = {
    filePath: 'daily/2026-12-01.md',
    snippet: 'The broker deploy failed because the restart script never rebuilds the dist.',
    score: 0.9,
  }
  const noise = {
    filePath: 'decisions/2026-09-21-reject.md',
    snippet: 'Rejected: create workflow automation. Why (human, verbatim): not code.',
    score: 0.036,
  }

  it('drops hits sharing fewer than two content words with the question', () => {
    const out = cleanAskHits(question, [relevant, noise], 5, {})
    expect(out).toHaveLength(1)
    expect(out[0]!.filePath).toBe('daily/2026-12-01.md')
  })

  it('keeps single-shared-word hits when the question itself has one content word', () => {
    const out = cleanAskHits(
      'newsletter?',
      [{ filePath: 'daily/a.md', snippet: 'the newsletter cron ran at 8am', score: 0.5 }],
      5,
      {},
    )
    expect(out).toHaveLength(1)
  })

  it('fails open when the question has no content words (identity questions)', () => {
    const out = cleanAskHits('how are you?', [noise], 5, {})
    expect(out).toHaveLength(1)
  })

  it('SCNS_ASK_RELEVANCE=0 disables the floor entirely', () => {
    const out = cleanAskHits(question, [relevant, noise], 5, { SCNS_ASK_RELEVANCE: '0' })
    expect(out).toHaveLength(2)
  })

  it('strips frontmatter from snippets and drops frontmatter-only hits', () => {
    const out = cleanAskHits(
      question,
      [
        { filePath: 'notes/a.md', snippet: FRONTMATTER_NOTE, score: 0.8 },
        { filePath: 'notes/b.md', snippet: '---\nid: x\ntype: user\n---\n', score: 0.7 },
      ],
      5,
      {},
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.snippet.startsWith('The broker deploy failed')).toBe(true)
  })

  it('collapses near-duplicate hits across files and reports recurrence', () => {
    const lesson =
      'User request: why did the broker deploy fail today? The restart script never rebuilds.'
    const dupes = ['monthly/2026-05.md', 'monthly/2026-06.md', 'monthly/2026-07.md'].map(
      (filePath, i) => ({ filePath, snippet: lesson, score: 0.5 - i * 0.01 }),
    )
    const out = cleanAskHits(question, dupes, 5, {})
    expect(out).toHaveLength(1)
    expect(out[0]!.recurrence).toBe(3)
    expect(out[0]!.filePath).toBe('monthly/2026-05.md')
  })

  it('YAML metadata keys no longer leak words into floor scoring (the "name:" bug)', () => {
    // The live failure: a naming question matched the `name:` KEY inside a
    // raw MEMORY.md metadata block, so telemetry junk passed the floor.
    const out = cleanAskHits(
      'what should i name you',
      [{ filePath: 'MEMORY.md', snippet: MEMORY_MD_CHUNK, score: 0.9 }],
      5,
      {},
    )
    expect(out).toEqual([])
  })

  it('does NOT collapse distinct memories sharing a long templated preamble', () => {
    const preamble =
      'User request: why did the broker deploy fail today? The restart script never rebuilds. ' +
      'This recurring line pads the shared prefix well past one hundred and sixty characters so '
    const a = {
      filePath: 'daily/a.md',
      snippet: `${preamble}the first memory ends with the watchdog restarting.`,
      score: 0.9,
    }
    const b = {
      filePath: 'daily/b.md',
      snippet: `${preamble}the second memory ends with the dist never rebuilding.`,
      score: 0.8,
    }
    const out = cleanAskHits(question, [a, b], 5, {})
    expect(out).toHaveLength(2)
    expect(out.every((h) => h.recurrence === undefined)).toBe(true)
  })

  it('never collapses non-ASCII snippets on the empty normalization key', () => {
    const hits = [
      { filePath: 'notes/a.md', snippet: '完全に異なる最初のメモです', score: 0.9 },
      { filePath: 'notes/b.md', snippet: '全く別の二番目のメモです', score: 0.8 },
    ]
    const out = cleanAskHits('無関係な質問', hits, 5, { SCNS_ASK_RELEVANCE: '0' })
    expect(out).toHaveLength(2)
    expect(out.every((h) => h.recurrence === undefined)).toBe(true)
  })

  it('applies the rollup penalty to Windows-style paths too', () => {
    const rollup = {
      filePath: 'monthly\\2026-12.md',
      snippet: 'broker deploy failed: restart script never rebuilds (rollup)',
      score: 0.9,
    }
    const primary = {
      filePath: 'daily/2026-12-01.md',
      snippet: 'broker deploy failed: the restart script never rebuilds the dist',
      score: 0.8,
    }
    const out = cleanAskHits(question, [rollup, primary], 5, {})
    expect(out[0]!.filePath).toBe('daily/2026-12-01.md')
  })

  it('ranks a primary note above a rollup carrying the same score', () => {
    const rollup = {
      filePath: 'monthly/2026-12.md',
      snippet: 'broker deploy failed: restart script never rebuilds (rollup)',
      score: 0.9,
    }
    const primary = {
      filePath: 'daily/2026-12-01.md',
      snippet: 'broker deploy failed: the restart script never rebuilds the dist',
      score: 0.8,
    }
    const out = cleanAskHits(question, [rollup, primary], 5, {})
    expect(out[0]!.filePath).toBe('daily/2026-12-01.md')
  })

  it('caps results at topK and truncates snippets at word boundaries', () => {
    const long = {
      filePath: 'daily/long.md',
      snippet: `broker deploy failing ${'word '.repeat(300)}`,
      score: 0.9,
    }
    const out = cleanAskHits(
      question,
      [
        long,
        relevant,
        {
          ...relevant,
          filePath: 'daily/x.md',
          snippet: 'broker deploy fails when the watchdog restarts mid-build',
        },
      ],
      2,
      {},
    )
    expect(out.length).toBeLessThanOrEqual(2)
    for (const hit of out) {
      expect(hit.snippet.length).toBeLessThanOrEqual(700)
      expect(hit.snippet).not.toMatch(/\S{1,}…\S/)
    }
  })
})
