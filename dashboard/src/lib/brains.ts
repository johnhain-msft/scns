/**
 * Person vocabulary for the simple surfaces (docs/plans/non-technical-ui.md).
 *
 * The glossary of record: internal terms (project, broker, registry, status
 * machine states) are translated here, in one pure module, so no page bakes
 * its own wording. "Brain" is the provisional user-facing word (W4 Q4).
 *
 * A lesson is what worked or didn't IN A SITUATION, not a verdict — nothing
 * in this module may phrase memory as "negative", "avoid", or "don't"
 * (docs/affect-invariants.md).
 */
import type { AskState, MetaProjectsResponse } from './api'

export interface BrainSummary {
  readonly projectId: string
  /** The folder the brain belongs to, as stored in the registry. */
  readonly root: string | null
  /** Raw registry status word, e.g. 'running' (never shown to the person). */
  readonly status: string | null
  /** Person-facing name: the folder's basename. */
  readonly name: string
}

/** Last path segment, tolerant of either separator; '' for degenerate input. */
function basename(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx === -1 ? trimmed : trimmed.slice(idx + 1)
}

/** Drop the trailing `-<8 hex>` disambiguator from a derived project id. */
function humanizeProjectId(projectId: string): string {
  return projectId.replace(/-[0-9a-f]{8}$/, '')
}

/**
 * Brains from the LIVE registry list (GET /api/meta/projects). This replaced
 * the graph-overview node parsing: the overview is a cron-built snapshot up
 * to 30 minutes stale, so a freshly registered brain was missing from the
 * list for up to half an hour. The live rows carry the fields directly — no
 * `content` string to parse.
 */
export function brainsFromProjects(res: MetaProjectsResponse): BrainSummary[] {
  const projects = res.projects ?? []
  return projects.map((p) => {
    const name = basename(p.projectRoot) || humanizeProjectId(p.projectId)
    return {
      projectId: p.projectId,
      root: p.projectRoot,
      status: p.status,
      name: name || p.projectId,
    }
  })
}

/**
 * Registry status → a person sentence fragment. Follows the glossary: a
 * brain is awake, waking up, or asleep — port numbers and state-machine
 * words never reach the person.
 */
export function personStatus(status: string | null): string {
  switch (status) {
    case 'running':
      return 'awake'
    case 'registered':
    case 'starting':
      return 'waking up'
    case 'failing':
      return 'having trouble — it may recover on its own'
    case 'failed':
      return 'asleep — something went wrong waking it'
    case 'stopped':
      return 'asleep'
    default:
      return 'in an unknown state'
  }
}

/** Map projectId → person name, for translating ask provenance. */
export function brainNames(brains: ReadonlyArray<BrainSummary>): Map<string, string> {
  return new Map(brains.map((b) => [b.projectId, b.name]))
}

/**
 * The short honest state line — "how it's been going". Mirrors
 * `renderStateLine` in src/meta-broker/ask-render.ts (engine) so every ask
 * surface — CLI, MCP tool, this page — speaks with one voice. Keep the two
 * in step when either changes.
 */
/**
 * One brain's mood as a short factual line. Mirrors `renderBrainStateLine`
 * in src/meta-broker/ask-render.ts (engine) — keep the two in step. The
 * person-facing name replaces the raw project id; 'disk' sampling is named,
 * never passed off as live.
 */
export function renderBrainStateLine(
  name: string,
  state: AskState,
  sampledFrom: 'live' | 'disk',
): string {
  const signed = (n: number): string => (n >= 0 ? '+' : '') + n.toFixed(2)
  const disk = sampledFrom === 'disk' ? ' (sampled from disk)' : ''
  return (
    `the ${name} brain: mood ${state.region} ` +
    `(v ${signed(state.mood.valence)}, a ${state.mood.arousal.toFixed(2)}) — ` +
    `${state.sessionsFolded} sessions folded${disk}`
  )
}

/**
 * Word-boundary truncation with an ellipsis. Mirrors `truncateAtWord` in
 * src/meta-broker/ask-hygiene.ts (engine) — snippets never cut mid-word on
 * any ask surface. Keep the two in step when either changes.
 */
export function truncateSnippetAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  const slice = text.slice(0, maxLen)
  const lastSpace = slice.lastIndexOf(' ')
  const body = lastSpace > 0 ? slice.slice(0, lastSpace) : slice
  return `${body.trimEnd()}…`
}

export function renderStateLine(state: AskState | null | undefined, nowMs?: number): string | null {
  if (!state) return null
  const now = nowMs ?? Date.now()
  const ago = Math.max(0, now - state.updatedAtMs)
  const hours = Math.round(ago / 3_600_000)
  const when = hours < 1 ? 'recently' : hours === 1 ? 'an hour ago' : `${hours} hours ago`
  const concepts =
    state.activeConcepts.length > 0 ? `; inside: ${state.activeConcepts.join(', ')}` : ''
  const signed = (n: number): string => (n >= 0 ? '+' : '') + n.toFixed(2)
  return (
    `state: mood ${state.region} (v ${signed(state.mood.valence)}, a ${state.mood.arousal.toFixed(2)}), ` +
    `leaning ${state.dominantShare}${concepts} — ${state.sessionsFolded} sessions folded, last ${when}`
  )
}

/**
 * Translate an `available: false` reason from the meta surfaces into a
 * person sentence. Reason codes themselves never reach the person
 * (non-technical-ui.md: "never show the reason codes").
 */
export function personUnavailable(reason: string | undefined): string {
  if (reason === 'no-meta-registry') {
    return "I don't know about any brains yet — point me at a folder to start one."
  }
  if (reason?.startsWith('graph-not-built')) {
    return "I'm still getting organized — check back in a little while."
  }
  return "I can't answer right now. Trying again in a minute usually helps."
}
