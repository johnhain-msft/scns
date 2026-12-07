/**
 * Routing transcript — ONE `SessionTranscript` over several per-CLI sources.
 *
 * The settle producers take a single oracle (`gateTranscript` in cli.ts). Rather than teach every
 * consumer about CLIs, this router keeps the seam: sources are tried IN ORDER per session id and
 * the first one that actually has turns for that id answers. Session-id spaces are disjoint
 * (Copilot store rowids vs Claude session uuids), so "has turns" is an unambiguous claim check —
 * a source returning an empty list simply doesn't know the session, and the next one is asked.
 *
 * Mode composition: `'oracle'` when ANY source is an oracle — the settle keeps ground truth for
 * the sessions that source covers, and a conversation NO source knows still classifies as
 * `no-transcript` (empty turns), exactly as with a single oracle. `'fallback'` only when EVERY
 * source degraded; the combined reason names each one so the startup notice stays actionable.
 *
 * Read-only by composition: this adds no storage of its own, and `close()` closes every source.
 */

import type { HumanTurn, SessionTranscript } from './session-transcript.js'

const EMPTY: readonly HumanTurn[] = Object.freeze([])

export function createRoutingTranscript(sources: readonly SessionTranscript[]): SessionTranscript {
  const oracles = sources.filter((s) => s.mode === 'oracle')
  const mode = oracles.length > 0 ? 'oracle' : 'fallback'
  const reason =
    mode === 'oracle'
      ? ''
      : sources
          .map((s) => s.reason)
          .filter((r) => r !== '')
          .join('; ') || 'no transcript sources configured'

  return {
    mode,
    reason,
    path: oracles[0]?.path ?? sources[0]?.path ?? null,
    humanTurns(sessionId: string): readonly HumanTurn[] {
      for (const source of oracles) {
        try {
          const turns = source.humanTurns(sessionId)
          if (turns.length > 0) return turns
        } catch {
          /* a broken source must not mask the next one — same fail-safe as each source itself */
        }
      }
      return EMPTY
    },
    close(): void {
      for (const source of sources) {
        try {
          source.close()
        } catch {
          /* already closed */
        }
      }
    },
  }
}
