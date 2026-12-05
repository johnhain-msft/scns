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

export interface AskHit {
  readonly filePath: string | null
  readonly snippet: string
  readonly score: number | null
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
}

function fmtSigned(n: number): string {
  return (n >= 0 ? '+' : '') + n.toFixed(2)
}

function renderHits(hits: ReadonlyArray<AskHit>, indent: string): string[] {
  const lines: string[] = []
  for (const hit of hits) {
    const where = hit.filePath ? ` (${hit.filePath})` : ''
    const snippet = hit.snippet.replace(/\s+/g, ' ').trim().slice(0, 240)
    lines.push(`${indent}- ${snippet}${where}`)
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

/** Render a full ask response as terminal/plain text. */
export function renderAskResponse(body: AskResponseBody): string {
  if (body.error) {
    return `The meta graph is dark: ${body.error}`
  }
  if (body.available === false) {
    return `The meta graph cannot answer: ${body.reason ?? 'unknown reason'}`
  }

  const lines: string[] = []
  const stateLine = renderStateLine(body.state)
  if (stateLine) lines.push(stateLine, '')

  let anyAnswer = false
  for (const answer of body.answers ?? []) {
    if (answer.hits.length === 0) continue
    anyAnswer = true
    lines.push(`${answer.projectId}'s broker says:`)
    lines.push(...renderHits(answer.hits, '  '))
  }
  if (body.global?.queried && (body.global.hits?.length ?? 0) > 0) {
    anyAnswer = true
    lines.push(`the global brain says:`)
    lines.push(...renderHits(body.global.hits!, '  '))
  }
  if (!anyAnswer) {
    lines.push('No broker had anything for that question.')
  }

  const skipped = body.skipped ?? []
  if (skipped.length > 0) {
    lines.push('')
    lines.push(`not consulted: ${skipped.map((s) => `${s.projectId} (${s.reason})`).join(', ')}`)
  }
  return lines.join('\n')
}
