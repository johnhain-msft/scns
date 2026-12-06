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
import type { AskState, MetaGraphNode, MetaGraphOverview } from './api'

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
 * The graph's project nodes carry `content: "root=<path> status=<word>"`
 * (meta-graph.ts, deriveRegistryGraph). Parse defensively: a node whose
 * content does not match still lists, with the id as its name.
 */
export function brainsFromOverview(overview: MetaGraphOverview): BrainSummary[] {
  const nodes = overview.nodes ?? []
  return nodes
    .filter((n: MetaGraphNode) => n.kind === 'project' && n.projectId !== null)
    .map((n: MetaGraphNode) => {
      const match = n.content?.match(/^root=(.*) status=(\S+)$/)
      const root = match ? match[1] : null
      const status = match ? match[2] : null
      const name = root ? basename(root) : humanizeProjectId(n.projectId!)
      return { projectId: n.projectId!, root, status, name: name || n.projectId! }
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
