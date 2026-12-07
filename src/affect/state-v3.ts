/**
 * Affect state v3 — the scene-corpus retune (#132), DARK by default.
 *
 * Same architecture as v2 (src/affect/state-v2.ts, kept intact for
 * fold_version=2 replay, exactly as v1 was kept for v2): surprise-based
 * readings, three timescales, a pure two-level fold. Still pure — no I/O,
 * no clock reads, no randomness. Selected only when
 * `SCNS_AFFECT_FOLD_VERSION=3` (src/affect/fold-version.ts); rows it
 * writes stamp fold_version=3 and v2 rows read as absent, so activation
 * starts the mood fresh under the new formula.
 *
 * What the retune changes, each tagged to its #132 / corpus finding:
 *
 *  F2 CATASTROPHE MOVES. A fatal error reads at full weight with a harder
 *     target (−0.9, 0.8, w=1.0), so one catastrophe out of a success
 *     streak lands in alarm instead of being flattened by the step bound.
 *  F3 QUIET CORRECTIONS LAND. The 0.7 sentiment cutoff stays for the
 *     analyzer path, but a pure fallback detector recognizes the registers
 *     the pattern analyzer misses — flat verdicts, blame-with-you,
 *     disappointment, dismissal, shouting, sarcasm cues — with the same
 *     authorship gate and the analyzer's own instruction-document
 *     suppression. Two weak cues or one strong cue make a correction.
 *  F5 MOOD WEIGHS SESSION SUBSTANCE. The session-end mood fold scales its
 *     step by events/(events+15), so a routine 5-event worker session
 *     moves the mood a quarter as much as before and forty of them a day
 *     no longer dominate it. Settled-outcome drip is unchanged.
 *  F6 ROUTINE SUCCESS IS AMBIENT, NOT GOOD NEWS. Success valence scales
 *     with surprise (0.1 + 0.9·surprise), so habituated successes stop
 *     ratcheting valence upward — the "drift reads positive" finding.
 *     Failure semantics are unchanged (habituation already lives in
 *     weight/arousal).
 *  F7 NOVELTY HAS A VALENCE. A novel reading carries +0.25·novelty
 *     valence alongside its arousal — the wonder finding.
 *
 *  F1 (relief is a delta) is addressed OUTSIDE the fold: the relief seed
 *     region relocates to where organic relief actually lands under these
 *     dynamics (dream/affect-concepts.ts, versioned seed refresh), and
 *     F4 (sticky rest share) in blend.ts as `blendSharesV3` — both
 *     selected by the same fold-version switch.
 */

import { classifyPromptAuthorship } from '../memory/prompt-authorship.js'
import { analyzeSentiment, isAgentInstructionPrompt } from '../memory/sentiment-analyzer.js'

export const AFFECT_FOLD_VERSION_V3 = 3

export const AFFECT_V3_HALF_LIFE_MS = 10 * 60 * 1000

export const REPO_RATE_ALPHA = 0.02
export const FAST_RATE_ALPHA = 0.15
export const RATE_SEED = 0.9
export const REPO_MOOD_ALPHA = 0.1
/** F5 — session-substance saturation: the mood step scales by
 *  events/(events + K). K=15 ⇒ a 5-event session folds at 25% strength,
 *  a 45-event session at 75%, a long working session near full. */
export const MOOD_SUBSTANCE_K = 15

const VALENCE_RATE = 0.35
const AROUSAL_UP_RATE = 0.6
const AROUSAL_DOWN_RATE = 0.3

/** W5 (ask channel) — what sustained asking converges the mood arousal
 *  toward: engaged, not frantic. The EMA-toward-set-point form is
 *  deliberate — a saturating up-only bump would ratchet the mood arousal
 *  monotonically over months of asks, with nothing to bring it back. */
export const ASK_AROUSAL_TARGET = 0.4
/** Half the session-fold mood step — one ask is gentler than one session. */
export const ASK_MOOD_ALPHA = REPO_MOOD_ALPHA * 0.5
/** Weight of the (usually throwaway) session-half step for an ask. */
const ASK_SESSION_WEIGHT = 0.35

/** Analyzer-path cutoff, unchanged from v2 — the fallback detector below
 *  (F3) covers the registers the analyzer scores 0. */
const CORRECTION_SCORE_CUTOFF = 0.7

export interface AffectCountsV3 {
  readonly events: number
  readonly failures: number
  readonly denials: number
  readonly errors: number
  readonly corrections: number
}

export interface ReadingV3 {
  readonly valence: number
  readonly arousal: number
  readonly weight: number
}

export interface SessionAffectV3 {
  readonly valence: number
  readonly arousal: number
  readonly updatedAtMs: number
  readonly counts: AffectCountsV3
  readonly toolRates: ReadonlyMap<string, number>
  readonly pendingTools: ReadonlyMap<string, string>
  readonly sawExecutionComplete: boolean
}

export interface RepoAffectV3 {
  readonly moodValence: number
  readonly moodArousal: number
  readonly updatedAtMs: number
  readonly sessionsFolded: number
  readonly toolRates: ReadonlyMap<string, number>
}

export interface AffectV3 {
  readonly session: SessionAffectV3
  readonly repo: RepoAffectV3
}

const ZERO_COUNTS: AffectCountsV3 = {
  events: 0,
  failures: 0,
  denials: 0,
  errors: 0,
  corrections: 0,
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo === -1 ? 0 : lo
  return Math.min(hi, Math.max(lo, value))
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

function sanitizeTime(ms: number): number {
  return Number.isFinite(ms) ? ms : 0
}

const PENDING_TOOLS_CAP = 256
const SESSION_RATES_CAP = 512
const REPO_RATES_CAP = 1024

function setCapped<V>(map: Map<string, V>, key: string, value: V, cap: number): Map<string, V> {
  if (!map.has(key) && map.size >= cap) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
  map.set(key, value)
  return map
}

function decayFactor(fromMs: number, toMs: number): number {
  const dt = Math.max(0, sanitizeTime(toMs) - sanitizeTime(fromMs))
  return Math.pow(0.5, dt / AFFECT_V3_HALF_LIFE_MS)
}

export function initialRepoAffectV3(nowMs: number): RepoAffectV3 {
  return {
    moodValence: 0,
    moodArousal: 0,
    updatedAtMs: sanitizeTime(nowMs),
    sessionsFolded: 0,
    toolRates: new Map(),
  }
}

export function initialSessionAffectV3(repo: RepoAffectV3, nowMs: number): SessionAffectV3 {
  return {
    valence: clamp(repo.moodValence, -1, 1),
    arousal: 0,
    updatedAtMs: sanitizeTime(nowMs),
    counts: ZERO_COUNTS,
    toolRates: new Map(),
    pendingTools: new Map(),
    sawExecutionComplete: false,
  }
}

export function decayedSessionAffectV3(
  session: SessionAffectV3,
  repo: RepoAffectV3,
  nowMs: number,
): SessionAffectV3 {
  const d = decayFactor(session.updatedAtMs, nowMs)
  const rest = clamp(repo.moodValence, -1, 1)
  return {
    ...session,
    valence: clamp(rest + (session.valence - rest) * d, -1, 1),
    arousal: clamp01(session.arousal * d),
    updatedAtMs: Math.max(session.updatedAtMs, sanitizeTime(nowMs)),
  }
}

/** F6 — success valence scales with surprise: an expected success is
 *  ambient (≈0), a surprising one is good news. Failure is unchanged. */
export function appraiseToolOutcomeV3(ok: boolean, expected: number, stakes = 0.5): ReadingV3 {
  const e = clamp01(expected)
  const surprise = Math.abs((ok ? 1 : 0) - e)
  return {
    valence: ok ? surprise : -(0.5 + 0.5 * surprise),
    arousal: surprise * (0.6 + 0.4 * clamp01(stakes)),
    weight: 0.25 + 0.75 * surprise,
  }
}

/** F2 — error-fatal is a full-weight catastrophe reading; everything else
 *  carries over from v2. */
function fixedReadingV3(kind: string): ReadingV3 | null {
  switch (kind) {
    case 'permission-denied':
      return { valence: -0.6, arousal: 0.5, weight: 0.5 }
    case 'error-recoverable':
      return { valence: -0.3, arousal: 0.45, weight: 0.5 }
    case 'error-fatal':
      return { valence: -0.9, arousal: 0.8, weight: 1.0 }
    case 'tool-cancellation':
      return { valence: -0.25, arousal: 0.25, weight: 0.3 }
    case 'activity':
      return { valence: 0, arousal: 0.15, weight: 0.15 }
    default:
      return null
  }
}

function correctionReadingV3(score: number): ReadingV3 {
  const s = clamp01(score)
  // Harder than v2 on purpose: the corpus showed a single devastating
  // one-liner barely moved the state (correction class 31%). A rebuke is
  // high-stakes information from the one authority in the loop.
  return { valence: -(0.5 + 0.5 * s), arousal: 0.4 + 0.35 * s, weight: 0.9 }
}

// ── F3 — the quiet-correction fallback detector ────────────────────────
//
// The pattern analyzer (memory/sentiment-analyzer.ts) is tuned for a
// specific trigger vocabulary and scores the harshest real registers 0:
// "Stop. This is wrong." has no gerund for 'stop doing X'; "I expected
// better" matches nothing. This detector covers those registers with cue
// CLASSES rather than phrases. It runs only when the analyzer found
// nothing, keeps the same authorship gate, and reuses the analyzer's own
// instruction-document suppression so standing orders never read as
// corrections.

interface CorrectionCue {
  readonly re: RegExp
  readonly strong: boolean
}

const CORRECTION_CUES: readonly CorrectionCue[] = [
  // Flat verdicts — one is enough.
  {
    re: /\b(?:this|that|it)(?:'s| is| was)(?: all| still| just)? (?:wrong|broken|incorrect|unacceptable|not right|not working|a mess)\b/i,
    strong: true,
  },
  { re: /\bnot what I (?:asked|wanted|meant)(?: for)?\b/i, strong: true },
  { re: /\bwasting (?:my|our|everyone's) (?:time|afternoon|day)\b/i, strong: true },
  { re: /\bsame (?:mistake|error|bug|problem)\b/i, strong: true },
  {
    re: /\b(?:this|that|it) is (?:\w+ )?(?:garbage|trash|terrible|awful|useless|unacceptable)\b/i,
    strong: true,
  },
  { re: /\bI expected (?:better|more)\b/i, strong: true },
  { re: /\b(?:do|be) better than this\b/i, strong: true },
  { re: /\bcapable of (?:much |far )?better\b/i, strong: true },
  { re: /\brather (?:do|finish|write|fix) (?:it|this|that) myself\b/i, strong: true },
  { re: /\bhas to be redone\b/i, strong: true },
  { re: /\bmade things worse\b/i, strong: true },
  // Weak cues — need a second, different cue to land.
  { re: /(?:^|[.!?]\s+)(?:stop|no|don't|do not|revert|undo)\b[.,!]?/i, strong: false },
  { re: /\byou (?:keep|still|always|never|again)\b/i, strong: false },
  { re: /\byou (?:broke|break|breaking)\b/i, strong: false },
  { re: /\bagainst you\b/i, strong: false },
  { re: /\bI must decline\b/i, strong: false },
  { re: /\b(?:oh|well),? (?:wonderful|great|fantastic|perfect|brilliant)\b/i, strong: false },
  { re: /\bnobody asked\b/i, strong: false },
  { re: /\bmeans nothing\b/i, strong: false },
]

/** ≥2 words of ≥4 letters in all caps plus an exclamation mark — shouting. */
function isShouting(text: string): boolean {
  const capsWords = text.match(/\b[A-Z]{4,}\b/g) ?? []
  return capsWords.length >= 2 && text.includes('!')
}

function questionMajority(text: string): boolean {
  const sentences = text.split(/[.!]\s+/)
  const questions = sentences.filter((s) => s.trim().endsWith('?')).length
  const total = sentences.filter((s) => s.trim().length > 0).length
  return total > 0 && questions / total > 0.7
}

/**
 * The fallback: a correction score in [0,1], or 0 when nothing corrective
 * is present. One strong cue, shouting, or two distinct weak cues land;
 * a lone weak cue does not (so "Stop the dev server and rerun" stays an
 * instruction, not a rebuke).
 */
export function fallbackCorrectionScoreV3(prompt: string): number {
  if (prompt.length < 8 || prompt.length > 4000) return 0
  if (isAgentInstructionPrompt(prompt)) return 0
  if (questionMajority(prompt) && !/\byou\b/i.test(prompt)) return 0

  let strong = 0
  let weak = 0
  for (const cue of CORRECTION_CUES) {
    if (cue.re.test(prompt)) {
      if (cue.strong) strong += 1
      else weak += 1
    }
  }
  const shout = isShouting(prompt)
  if (strong === 0 && !shout && weak < 2) return 0
  const score = 0.45 + 0.15 * strong + 0.05 * weak + (shout ? 0.2 : 0)
  return clamp01(score)
}

function step(
  session: SessionAffectV3,
  repo: RepoAffectV3,
  reading: ReadingV3,
  nowMs: number,
): SessionAffectV3 {
  const decayed = decayedSessionAffectV3(session, repo, nowMs)
  const w = clamp01(reading.weight)
  const aroused = clamp01(reading.arousal)
  const rate = aroused > decayed.arousal ? AROUSAL_UP_RATE : AROUSAL_DOWN_RATE
  return {
    ...session,
    valence: clamp(
      decayed.valence + VALENCE_RATE * w * (clamp(reading.valence, -1, 1) - decayed.valence),
      -1,
      1,
    ),
    arousal: clamp01(decayed.arousal + rate * w * (aroused - decayed.arousal)),
    updatedAtMs: Math.max(session.updatedAtMs, sanitizeTime(nowMs)),
  }
}

function bumpCounts(
  counts: AffectCountsV3,
  kind: 'failure' | 'denial' | 'error' | 'correction' | null,
): AffectCountsV3 {
  return {
    events: counts.events + 1,
    failures: counts.failures + (kind === 'failure' ? 1 : 0),
    denials: counts.denials + (kind === 'denial' ? 1 : 0),
    errors: counts.errors + (kind === 'error' ? 1 : 0),
    corrections: counts.corrections + (kind === 'correction' ? 1 : 0),
  }
}

function foldToolOutcome(
  state: AffectV3,
  tool: string,
  ok: boolean,
  nowMs: number,
  extra: Partial<SessionAffectV3>,
): AffectV3 {
  const { session, repo } = state
  const repoExpected = repo.toolRates.get(tool) ?? RATE_SEED
  const expected = session.toolRates.get(tool) ?? repoExpected
  const next = step(session, repo, appraiseToolOutcomeV3(ok, expected), nowMs)

  const toolRates = setCapped(
    new Map(session.toolRates),
    tool,
    clamp01(expected + FAST_RATE_ALPHA * ((ok ? 1 : 0) - expected)),
    SESSION_RATES_CAP,
  )
  const repoRates = setCapped(
    new Map(repo.toolRates),
    tool,
    clamp01(repoExpected + REPO_RATE_ALPHA * ((ok ? 1 : 0) - repoExpected)),
    REPO_RATES_CAP,
  )

  return {
    session: {
      ...next,
      ...extra,
      toolRates,
      counts: bumpCounts(session.counts, ok ? null : 'failure'),
    },
    repo: { ...repo, toolRates: repoRates },
  }
}

export const EXIT_RATE_SEED = 0.85
const EXIT_RATE_KEY_PREFIX = 'exit\u0000'

/** Unchanged from v2 — the P2 exit-code fold already behaves per the lab. */
function foldExitOutcome(state: AffectV3, tool: string, ok: boolean, nowMs: number): AffectV3 {
  const { session, repo } = state
  const key = EXIT_RATE_KEY_PREFIX + tool
  const repoExpected = repo.toolRates.get(key) ?? EXIT_RATE_SEED
  const expected = session.toolRates.get(key) ?? repoExpected
  const surprise = Math.abs((ok ? 1 : 0) - clamp01(expected))

  const toolRates = setCapped(
    new Map(session.toolRates),
    key,
    clamp01(expected + FAST_RATE_ALPHA * ((ok ? 1 : 0) - expected)),
    SESSION_RATES_CAP,
  )
  const repoRates = setCapped(
    new Map(repo.toolRates),
    key,
    clamp01(repoExpected + REPO_RATE_ALPHA * ((ok ? 1 : 0) - repoExpected)),
    REPO_RATES_CAP,
  )
  const nextRepo = { ...repo, toolRates: repoRates }

  if (ok) {
    return { session: { ...session, toolRates }, repo: nextRepo }
  }
  const next = step(
    session,
    repo,
    { valence: -0.25 * surprise, arousal: 0.5 * surprise, weight: 0.2 + 0.4 * surprise },
    nowMs,
  )
  return { session: { ...next, toolRates }, repo: nextRepo }
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function foldHookEventV3(
  state: AffectV3,
  payload: Record<string, unknown>,
  nowMs: number,
): AffectV3 {
  const { session, repo } = state
  const hookEvent = asString(payload['hookEvent'])

  switch (hookEvent) {
    case 'session-start':
      return { session: initialSessionAffectV3(repo, nowMs), repo }

    case 'session-end': {
      const closing = decayedSessionAffectV3(session, repo, nowMs)
      // F5 — weight the mood step by session substance so a drip of tiny
      // machine sessions no longer owns the mood. Never turns into
      // grading: the weight scales the step, the DIRECTION stays the
      // session's own closing state.
      const substance = session.counts.events / (session.counts.events + MOOD_SUBSTANCE_K)
      const alpha = REPO_MOOD_ALPHA * substance
      return {
        session,
        repo: {
          ...repo,
          moodValence: clamp(
            repo.moodValence + alpha * (closing.valence - repo.moodValence),
            -1,
            1,
          ),
          moodArousal: clamp01(repo.moodArousal + alpha * (closing.arousal - repo.moodArousal)),
          updatedAtMs: Math.max(repo.updatedAtMs, sanitizeTime(nowMs)),
          sessionsFolded: repo.sessionsFolded + 1,
        },
      }
    }

    case 'tool-use': {
      const eventType = asString(payload['eventType'])
      const callId = asString(payload['toolCallId'])
      if (eventType === 'tool.execution_start') {
        if (!callId) return state
        const pendingTools = setCapped(
          new Map(session.pendingTools),
          callId,
          asString(payload['tool']) ?? 'unknown',
          PENDING_TOOLS_CAP,
        )
        return { session: { ...session, pendingTools }, repo }
      }
      if (eventType === 'tool.execution_complete') {
        const tool = (callId ? session.pendingTools.get(callId) : undefined) ?? 'unknown'
        const pendingTools = new Map(session.pendingTools)
        if (callId) pendingTools.delete(callId)
        return foldToolOutcome(state, tool, payload['success'] !== false, nowMs, {
          pendingTools,
          sawExecutionComplete: true,
        })
      }
      return state
    }

    case 'post-tool-use': {
      const exitCode = asNumber(payload['exitCode'])
      const base =
        exitCode !== null && Number.isInteger(exitCode)
          ? foldExitOutcome(state, asString(payload['tool']) ?? 'unknown', exitCode === 0, nowMs)
          : state
      const { session: s, repo: r } = base

      const resultType = asString(payload['resultType'])
      if (
        resultType === 'cancellation' ||
        resultType === 'cancelled' ||
        resultType === 'canceled'
      ) {
        const next = step(s, r, fixedReadingV3('tool-cancellation')!, nowMs)
        return { session: { ...next, counts: bumpCounts(s.counts, null) }, repo: r }
      }
      const outcome =
        resultType === 'success'
          ? true
          : resultType === 'failure' || resultType === 'error'
            ? false
            : null
      if (outcome !== null && !s.sawExecutionComplete) {
        return foldToolOutcome(base, asString(payload['tool']) ?? 'unknown', outcome, nowMs, {})
      }
      const next = step(s, r, fixedReadingV3('activity')!, nowMs)
      return { session: { ...next, counts: bumpCounts(s.counts, null) }, repo: r }
    }

    case 'pre-tool-use': {
      const decision = asString(payload['permissionDecision'])
      if (decision !== 'deny' && decision !== 'denied') return state
      const next = step(session, repo, fixedReadingV3('permission-denied')!, nowMs)
      return { session: { ...next, counts: bumpCounts(session.counts, 'denial') }, repo }
    }

    case 'error': {
      const kind = payload['recoverable'] === false ? 'error-fatal' : 'error-recoverable'
      const next = step(session, repo, fixedReadingV3(kind)!, nowMs)
      return { session: { ...next, counts: bumpCounts(session.counts, 'error') }, repo }
    }

    case 'user-prompt': {
      const prompt = asString(payload['prompt'])
      if (prompt !== null && classifyPromptAuthorship(prompt).author === 'human') {
        const sentiment = analyzeSentiment(prompt)
        const analyzerScore =
          sentiment.isNegative && sentiment.overallScore >= CORRECTION_SCORE_CUTOFF
            ? sentiment.overallScore
            : 0
        // F3 — the fallback runs only when the analyzer found nothing.
        const score = analyzerScore > 0 ? analyzerScore : fallbackCorrectionScoreV3(prompt)
        if (score > 0) {
          const next = step(session, repo, correctionReadingV3(score), nowMs)
          return { session: { ...next, counts: bumpCounts(session.counts, 'correction') }, repo }
        }
      }
      const next = step(session, repo, fixedReadingV3('activity')!, nowMs)
      return { session: { ...next, counts: bumpCounts(session.counts, null) }, repo }
    }

    default:
      return state
  }
}

export type AffectInputKindV3 = 'novelty' | 'context-pressure' | 'settled-outcome' | 'ask-exchange'

export function foldAffectInputV3(
  state: AffectV3,
  payload: Record<string, unknown>,
  nowMs: number,
): AffectV3 {
  const { session, repo } = state
  switch (asString(payload['kind'])) {
    case 'novelty': {
      const maxSim = asNumber(payload['maxSim'])
      if (maxSim === null) return state
      const novelty = clamp01(1 - clamp01(maxSim))
      if (novelty === 0) return state
      // F7 — novelty carries a small positive valence alongside arousal.
      const next = step(
        session,
        repo,
        { valence: 0.3 * novelty, arousal: 0.6 * novelty, weight: 0.3 + 0.5 * novelty },
        nowMs,
      )
      return { session: { ...next, counts: bumpCounts(session.counts, null) }, repo }
    }
    case 'context-pressure': {
      const used = asNumber(payload['used'])
      if (used === null) return state
      const over = clamp01((clamp01(used) - 0.5) / 0.5)
      if (over === 0) return state
      const next = step(
        session,
        repo,
        { valence: -0.2 * over, arousal: 0.3 * over, weight: 0.35 },
        nowMs,
      )
      return { session: { ...next, counts: bumpCounts(session.counts, null) }, repo }
    }
    case 'settled-outcome': {
      const value = asNumber(payload['value'])
      if (value === null) return state
      const signed = clamp(2 * clamp01(value) - 1, -1, 1)
      const next = step(
        session,
        repo,
        { valence: signed, arousal: 0.2 * Math.abs(signed), weight: 0.7 },
        nowMs,
      )
      return {
        session: { ...next, counts: bumpCounts(session.counts, null) },
        repo: {
          ...repo,
          moodValence: clamp(
            repo.moodValence + REPO_MOOD_ALPHA * 0.5 * (signed - repo.moodValence),
            -1,
            1,
          ),
          updatedAtMs: Math.max(repo.updatedAtMs, sanitizeTime(nowMs)),
        },
      }
    }

    case 'ask-exchange': {
      // W5 — the ask channel itself feeds affect (emitted only behind
      // SCNS_AFFECT_ASK_CHANNEL; this fold just defines what an ask feels
      // like when one arrives). An ask is user-initiated stimulation:
      // someone turned to this brain and consulted it. The reading is
      // AROUSAL-ONLY — valence has no target here because an ask carries
      // no outcome information at ask time (outcomes arrive later through
      // the feedback verb's settled-outcome), and grading the exchange by
      // hit count or anything else is pinned out. Session arousal rises
      // (never falls — an ask must not read as calming a frantic session);
      // the mood arousal takes a gentle EMA step toward the stimulation
      // set-point, which is self-limiting in both directions: sustained
      // asking converges there instead of ratcheting. Mood valence is
      // untouched. Asks from the dashboard carry no session id, so the
      // live emits are session-less and only this repo half persists.
      const decayed = decayedSessionAffectV3(session, repo, nowMs)
      const arousalStep =
        AROUSAL_UP_RATE * ASK_SESSION_WEIGHT * (ASK_AROUSAL_TARGET - decayed.arousal)
      return {
        session: {
          ...session,
          valence: decayed.valence,
          arousal: clamp01(decayed.arousal + Math.max(0, arousalStep)),
          updatedAtMs: Math.max(session.updatedAtMs, sanitizeTime(nowMs)),
          counts: bumpCounts(session.counts, null),
        },
        repo: {
          ...repo,
          moodArousal: clamp01(
            repo.moodArousal + ASK_MOOD_ALPHA * (ASK_AROUSAL_TARGET - repo.moodArousal),
          ),
          updatedAtMs: Math.max(repo.updatedAtMs, sanitizeTime(nowMs)),
        },
      }
    }

    default:
      return state
  }
}
