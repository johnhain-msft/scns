/**
 * Rendering for the ask surface — shared by `scns ask` and the ask MCP tool
 * so both voices read identically.
 *
 * The voice is modest and factual: a short honest state line (when the
 * broker has one), then each answering broker's hits with provenance
 * ("<project>'s broker says…"), then explicit degradation — which flag is
 * dark, which children were skipped and why. A readable state, not a
 * performance.
 */

import { truncateAtWord } from './ask-hygiene.js'

export interface AskHit {
  readonly filePath: string | null
  readonly snippet: string
  readonly score: number | null
  /** Copies of this content collapsed into one hit (#180); absent when 1. */
  readonly recurrence?: number
}

export interface AskResponseBody {
  readonly available?: boolean
  readonly reason?: string
  readonly error?: string
  readonly question?: string
  readonly answers?: ReadonlyArray<{
    readonly projectId: string
    readonly hits: ReadonlyArray<AskHit>
  }>
  readonly global?: { readonly queried: boolean; readonly hits?: ReadonlyArray<AskHit> }
  readonly skipped?: ReadonlyArray<{
    readonly projectId: string
    readonly status: string
    readonly reason: string
  }>
  readonly state?: {
    readonly mood: { readonly valence: number; readonly arousal: number }
    readonly region: string
    readonly dominantShare: string
    readonly activeConcepts: ReadonlyArray<string>
    readonly sessionsFolded: number
    readonly updatedAtMs: number
  } | null
  /** Per-brain moods, read-only views of what each brain folded (#184). */
  readonly meshState?: {
    readonly brains: ReadonlyArray<BrainStateEntry>
  }
  /** The brain's own synthesized words (#185); null when the voice is off or failed. */
  readonly voice?: {
    readonly text: string
    readonly backend: string
    readonly model: string
  } | null
}

export interface BrainStateEntry {
  readonly projectId: string
  readonly state: {
    readonly mood: { readonly valence: number; readonly arousal: number }
    readonly region: string
    readonly dominantShare: string
    readonly activeConcepts: ReadonlyArray<string>
    readonly sessionsFolded: number
    readonly updatedAtMs: number
  }
  /** 'live' from the running broker; 'disk' sampled from a stopped one. */
  readonly sampledFrom: 'live' | 'disk'
}

function fmtSigned(n: number): string {
  return (n >= 0 ? '+' : '') + n.toFixed(2)
}

function renderHits(hits: ReadonlyArray<AskHit>, indent: string): string[] {
  const lines: string[] = []
  for (const hit of hits) {
    const where = hit.filePath ? ` (${hit.filePath})` : ''
    const seen = hit.recurrence && hit.recurrence > 1 ? ` (seen ${hit.recurrence}x)` : ''
    const snippet = truncateAtWord(hit.snippet.replace(/\s+/g, ' ').trim(), 240)
    lines.push(`${indent}- ${snippet}${where}${seen}`)
  }
  return lines
}

/** Render the state preamble line, or null when there is no state to speak of. */
export function renderStateLine(state: AskResponseBody['state']): string | null {
  if (!state) return null
  const ago = Math.max(0, Date.now() - state.updatedAtMs)
  const hours = Math.round(ago / 3_600_000)
  const when = hours < 1 ? 'recently' : hours === 1 ? 'an hour ago' : `${hours} hours ago`
  const concepts =
    state.activeConcepts.length > 0 ? `; inside: ${state.activeConcepts.join(', ')}` : ''
  return (
    `state: mood ${state.region} (v ${fmtSigned(state.mood.valence)}, a ${state.mood.arousal.toFixed(2)}), ` +
    `leaning ${state.dominantShare}${concepts} — ${state.sessionsFolded} sessions folded, last ${when}`
  )
}

/**
 * One brain's mood as a short factual line (#184). Same modest voice as the
 * global state line; 'disk' sampling is named, never passed off as live.
 */
export function renderBrainStateLine(entry: BrainStateEntry): string {
  const { state } = entry
  const disk = entry.sampledFrom === 'disk' ? ' (sampled from disk)' : ''
  return (
    `the ${entry.projectId} brain: mood ${state.region} ` +
    `(v ${fmtSigned(state.mood.valence)}, a ${state.mood.arousal.toFixed(2)}) — ` +
    `${state.sessionsFolded} sessions folded${disk}`
  )
}

/** Render a full ask response as terminal/plain text. */
export function renderAskResponse(body: AskResponseBody): string {
  if (body.error) {
    return `The meta graph is dark: ${body.error}`
  }
  if (body.available === false) {
    return `The meta graph cannot answer: ${body.reason ?? 'unknown reason'}`
  }

  const lines: string[] = []
  // The voice speaks first when present; everything after it is receipts.
  if (body.voice) {
    lines.push(body.voice.text, '')
  }
  const stateLine = renderStateLine(body.state)
  if (stateLine) lines.push(stateLine)
  for (const brain of body.meshState?.brains ?? []) {
    lines.push(`  ${renderBrainStateLine(brain)}`)
  }
  if (lines.length > 0) lines.push('')

  let anyAnswer = false
  const emptyBrains: string[] = []
  for (const answer of body.answers ?? []) {
    if (answer.hits.length === 0) {
      emptyBrains.push(answer.projectId)
      continue
    }
    anyAnswer = true
    lines.push(`${answer.projectId}'s broker says:`)
    lines.push(...renderHits(answer.hits, '  '))
  }
  if (body.global?.queried) {
    if ((body.global.hits?.length ?? 0) > 0) {
      anyAnswer = true
      lines.push(`the global brain says:`)
      lines.push(...renderHits(body.global.hits!, '  '))
    } else {
      emptyBrains.push('the global brain')
    }
  }
  if (!anyAnswer && !body.voice) {
    lines.push('No broker had anything for that question.')
  } else if (emptyBrains.length > 0) {
    // Honest per-brain absence (#179): a brain that answered with nothing
    // relevant is said so, not silently dropped from the reply.
    lines.push(`nothing relevant from: ${emptyBrains.join(', ')}`)
  }

  const skipped = body.skipped ?? []
  if (skipped.length > 0) {
    lines.push('')
    lines.push(`not consulted: ${skipped.map((s) => `${s.projectId} (${s.reason})`).join(', ')}`)
  }
  return lines.join('\n')
}
