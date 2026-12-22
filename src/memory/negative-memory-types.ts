/**
 * Negative Memory types — lessons captured when the user expresses
 * frustration, corrections, or prohibitions about agent behavior.
 *
 * Vocabulary note (operator direction 2026-12-06, docs/affect-invariants.md):
 * "negative" here names the capture channel (correction feedback), not a
 * verdict on the memory. A stored entry is a LESSON — what not to repeat in a
 * situation like this — and its force comes from situational fit and the
 * critic's judgment, never from how harsh the feedback sounded. The
 * `NegativeMemory` / `dontRule` identifiers persist in vault frontmatter and
 * API payloads, so renaming them is a breaking migration deferred to its own
 * decision.
 */

import type { RecommendedTarget, SentimentSignalType } from './sentiment-analyzer.js'

/** Verdict from the negative-memory critic stage. */
export type CriticStatus = 'keep' | 'suppress' | 'revise'
export type CriticSource = 'heuristic' | 'llm'

export interface CriticVerdict {
  readonly status: CriticStatus
  readonly rationale: string
  readonly source: CriticSource
  readonly reviewedAt: string
  /**
   * Replacement text suggested by the critic when status === 'revise'.
   * Applicators should treat the revised text as authoritative.
   */
  readonly revisedRule?: string
  /**
   * Number of consecutive 'suppress' verdicts this memory has received.
   * Used by `scns memory critic --purge` to hard-delete persistent noise.
   */
  readonly consecutiveSuppressCount?: number
}

/**
 * #114 — the session's affect state AT THE CAPTURE MOMENT, recorded in the
 * memory's frontmatter so the during–after gap can be computed on read
 * (src/affect/gap.ts). Optional everywhere: absent whenever the affect
 * service was off, which is "never recorded", distinct from "neutral".
 */
export interface AffectAtCapture {
  readonly valence: number
  readonly arousal: number
  readonly capturedAtMs: number
  readonly foldVersion: number
}

/** A stored correction lesson: what not to repeat in a situation like this. */
export interface NegativeMemory {
  readonly id: string
  readonly originalText: string
  readonly dontRule: string
  readonly category: SentimentSignalType
  readonly recommendedTarget: RecommendedTarget
  readonly confidence: number
  readonly sessionId: string | null
  readonly source: 'copilot-tool' | 'heuristic' | 'manual'
  readonly targetApplied: boolean
  readonly appliedTo: string | null
  readonly createdAt: string
  /**
   * W5.4 provenance — who AUTHORED the feedback text, classified at the store
   * boundary with `classifyPromptAuthorship` (same discipline as
   * `retrieval_experience.prompt_origin`). Heuristic entries are always
   * `machine`; legacy files without the field parse as `unknown`.
   */
  readonly promptOrigin: 'human' | 'machine' | 'unknown'
  /** The classifier rule that produced {@link promptOrigin} (e.g. `no-machine-marker`). */
  readonly promptOriginRule?: string
  /** Last time the memory's body/rule was modified (defaults to createdAt). */
  readonly updatedAt?: string
  /** Critic verdict — null/undefined means "not yet reviewed". */
  readonly criticVerdict?: CriticVerdict | null
  /** Manual override: user-vouched memories bypass the critic. */
  readonly pinned?: boolean
  /** #114 — state at capture; absent when the affect service was off. */
  readonly affect?: AffectAtCapture | null
}

/** Input for creating a negative memory via the Copilot tool (primary path). */
export interface NegativeMemoryInput {
  readonly feedback: string
  readonly context?: string
  readonly category?: SentimentSignalType
  readonly target?: RecommendedTarget
  readonly severity?: 'low' | 'medium' | 'high'
  readonly sessionId?: string
  /**
   * Blind-review finding 1: how the report REACHED the broker. `team-agent`
   * (the extension ran under SCNS_TEAM_ID, i.e. a spawned autonomous agent)
   * forces machine origin regardless of prose shape — the shape classifier
   * defaults to `human` and must not let agent feedback mint High tasks.
   */
  readonly transportOrigin?: 'team-agent' | 'interactive'
  /** #114 — state at capture, when the affect service is on. */
  readonly affect?: AffectAtCapture
}

/** Input for creating a negative memory from heuristic detection (secondary path). */
export interface HeuristicNegativeMemoryInput {
  readonly originalText: string
  readonly dontRule: string
  readonly category: SentimentSignalType
  readonly recommendedTarget: RecommendedTarget
  readonly confidence: number
  readonly sessionId?: string
  /** #114 — state at capture, when the affect service is on. */
  readonly affect?: AffectAtCapture
}
