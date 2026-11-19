/**
 * Meta-dashboard — activity feed derived from consecutive snapshots.
 *
 * Brokers keep an event log, but reading it across N children means N
 * unbounded `/api/events/since/0` pulls (the singleton's events table is tens
 * of megabytes). The dashboard already has everything it needs to narrate
 * what changed: it diffs the previous `MetaOverview` against the next one.
 * A session that appears, a broker that flips state, a message that is new —
 * each becomes one feed line. Bounded by construction, works for every broker
 * the same way, and costs no extra request.
 *
 * `diffOverviews` is pure; `createActivityLog` is the ring buffer around it.
 */
import type { ActivityEntry, BrokerNode, MetaOverview, Severity } from './types.js'

const STATE_SEVERITY: Record<string, Severity> = {
  running: 'good',
  starting: 'warning',
  failing: 'serious',
  failed: 'critical',
  'stopped-idle': 'neutral',
  'stopped-operator': 'neutral',
  'stop-requested': 'warning',
  registered: 'neutral',
  unreachable: 'serious',
}

type Draft = Omit<ActivityEntry, 'id' | 'at'>

function brokersOf(o: MetaOverview): ReadonlyArray<BrokerNode> {
  return [o.global, ...o.children]
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…` : id
}

function preview(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** What changed between two snapshots, oldest-first. `prev` null = first snapshot. */
export function diffOverviews(prev: MetaOverview | null, next: MetaOverview): Draft[] {
  const out: Draft[] = []
  const prevBrokers = new Map(prev ? brokersOf(prev).map((b) => [b.id, b]) : [])

  if (prev && prev.supervisor.alive !== next.supervisor.alive) {
    out.push({
      kind: 'supervisor',
      brokerId: null,
      sessionId: null,
      severity: next.supervisor.alive ? 'good' : 'critical',
      text: next.supervisor.alive
        ? `meta-broker supervisor is up (pid ${next.supervisor.pid})`
        : 'meta-broker supervisor is no longer running',
    })
  }

  for (const broker of brokersOf(next)) {
    const before = prevBrokers.get(broker.id)
    if (before && before.state !== broker.state) {
      out.push({
        kind: 'broker-state',
        brokerId: broker.id,
        sessionId: null,
        severity: STATE_SEVERITY[broker.state] ?? 'neutral',
        text: `${broker.label}: ${before.state} → ${broker.state}${broker.port ? ` (port ${broker.port})` : ''}`,
      })
    } else if (!before && prev) {
      out.push({
        kind: 'broker-state',
        brokerId: broker.id,
        sessionId: null,
        severity: 'neutral',
        text: `${broker.label} registered (${broker.state})`,
      })
    }

    const prevSessions = new Map(before ? before.sessions.map((s) => [s.id, s]) : [])
    for (const s of broker.sessions) {
      const was = prevSessions.get(s.id)
      if (!was) {
        if (!prev) continue
        out.push({
          kind: 'session-joined',
          brokerId: broker.id,
          sessionId: s.id,
          severity: 'good',
          text: `${s.isOperator ? 'operator console' : shortId(s.id)} joined ${broker.label}${s.purpose ? ` — ${preview(s.purpose, 60)}` : ''}`,
        })
      } else if (was.status !== s.status) {
        out.push({
          kind: 'session-status',
          brokerId: broker.id,
          sessionId: s.id,
          severity: s.status === 'zombie' || s.status === 'expired' ? 'serious' : 'neutral',
          text: `${shortId(s.id)} on ${broker.label}: ${was.status} → ${s.status}`,
        })
      }
      prevSessions.delete(s.id)
    }
    for (const gone of prevSessions.values()) {
      out.push({
        kind: 'session-left',
        brokerId: broker.id,
        sessionId: gone.id,
        severity: 'neutral',
        text: `${shortId(gone.id)} left ${broker.label}`,
      })
    }

    const prevTeams = new Set(before ? before.teams.map((t) => t.id) : [])
    for (const t of broker.teams) {
      if (prev && !prevTeams.has(t.id)) {
        out.push({
          kind: 'team-created',
          brokerId: broker.id,
          sessionId: null,
          severity: 'good',
          text: `team "${t.name}" created on ${broker.label}`,
        })
      }
      prevTeams.delete(t.id)
    }
    for (const goneId of prevTeams) {
      const name = before?.teams.find((t) => t.id === goneId)?.name ?? goneId
      out.push({
        kind: 'team-gone',
        brokerId: broker.id,
        sessionId: null,
        severity: 'neutral',
        text: `team "${name}" archived on ${broker.label}`,
      })
    }

    const prevMessages = new Set(before ? before.messages.map((m) => m.id) : [])
    const fresh = broker.messages.filter((m) => !prevMessages.has(m.id))
    // Oldest first so the feed reads chronologically within one snapshot.
    fresh.sort((a, b) => ((a.ageMs ?? 0) < (b.ageMs ?? 0) ? 1 : -1))
    for (const m of fresh) {
      if (!prev) continue
      const to = m.receiverId
        ? shortId(m.receiverId)
        : m.teamId
          ? `team ${shortId(m.teamId)}`
          : 'everyone'
      out.push({
        kind: 'message',
        brokerId: broker.id,
        sessionId: m.senderId,
        severity: 'neutral',
        text: `${m.senderId ? shortId(m.senderId) : '?'} → ${to} on ${broker.label}: ${preview(m.content)}`,
      })
    }
  }
  return out
}

export interface ActivityLog {
  /** Diff `next` against the last recorded snapshot and append the result. */
  observe(next: MetaOverview): ReadonlyArray<ActivityEntry>
  /** Append an entry the dashboard itself caused (an operator action). */
  record(draft: Omit<ActivityEntry, 'id' | 'at'>): ActivityEntry
  list(limit?: number): ReadonlyArray<ActivityEntry>
  /** Entries with id greater than `afterId`, oldest first. */
  since(afterId: number): ReadonlyArray<ActivityEntry>
}

export function createActivityLog(
  opts: { readonly max?: number; readonly now?: () => number } = {},
): ActivityLog {
  const max = opts.max ?? 500
  const now = opts.now ?? Date.now
  const entries: ActivityEntry[] = []
  let nextId = 1
  let last: MetaOverview | null = null

  const push = (draft: Draft): ActivityEntry => {
    const entry: ActivityEntry = { ...draft, id: nextId++, at: new Date(now()).toISOString() }
    entries.push(entry)
    if (entries.length > max) entries.splice(0, entries.length - max)
    return entry
  }

  return {
    observe(next) {
      const drafts = diffOverviews(last, next)
      last = next
      return drafts.map(push)
    },
    record(draft) {
      return push(draft)
    },
    list(limit = 100) {
      return entries.slice(-limit).reverse()
    },
    since(afterId) {
      return entries.filter((e) => e.id > afterId)
    },
  }
}
