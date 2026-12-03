/**
 * Affect state v2 (#112) — surprise-based readings, three timescales, and a
 * pure two-level fold over the event log.
 *
 * Still pure: no I/O, no clock reads, no randomness — state in, event
 * payload in, timestamp in, state out. Replaying the same event stream
 * reproduces the live state exactly; the broker service
 * (broker/services/affect-state.ts) is an incremental cache of this fold,
 * never the source of truth.
 *
 * What changed from v1 (src/affect/core.ts, kept intact for fold_version=1
 * replay and the #105 rows it stamped):
 *
 *  - READINGS, not fixed impulses. A tool outcome moves the state by how
 *    SURPRISING it was given that tool's track record — expected success
 *    rates at two speeds (slow per-repository, fast per-session seeded from
 *    it). A streak of identical failures habituates: arousal falls while
 *    valence stays low, which is the alarm → stuck shift.
 *  - THREE TIMESCALES. A reading (one event, no memory) → the session state
 *    (readings smoothed over minutes) → the repository mood (slow average
 *    across sessions, folded at session end). The mood sets where a new
 *    session RESTS: the session's valence decays toward the mood's valence,
 *    not toward zero. Arousal always rests to zero — activation is
 *    transient by construction, so a bad week lowers the resting valence
 *    without pinning a permanent alarm.
 *  - EXPANDED INPUTS, still structural only. Tool outcomes in BOTH payload
 *    shapes the stream has ever carried; human-correction sentiment
 *    computed ONLY on prompts the authorship check attributes to a human
 *    (both checks are pure, so the fold stays a pure function of the log);
 *    and `affect_input` events — novelty, context pressure, settled
 *    outcomes — emitted by the subsystems that compute those signals. The
 *    state never reads free text from TOOL OUTPUT; the only text it ever
 *    sees is the human's own prompt, through the existing analyzers.
 *
 * Dedup rule for the two tool-outcome shapes: the extension historically
 * emits BOTH a `tool-use`/`tool.execution_complete` listener event (with a
 * `success` boolean) and a `post-tool-use` hook (which carries `resultType`
 * only since the #102 forwarder). Appraising both would count every call
 * twice, so `execution_complete` is authoritative: once a session has seen
 * one, `post-tool-use` degrades to plain activity. A stream with only
 * resultType-bearing `post-tool-use` events (no listener stream) is
 * appraised through those instead. At most one double-count is possible per
 * session (a `post-tool-use` arriving before the first `execution_complete`).
 */

import { classifyPromptAuthorship } from '../memory/prompt-authorship.js'
import { analyzeSentiment } from '../memory/sentiment-analyzer.js'

export const AFFECT_FOLD_VERSION_V2 = 2

/** Session axes half-life (unchanged from v1: the lab bench found 5–40 min
 *  predictively indistinguishable, so this stays a smoothness choice). */
export const AFFECT_V2_HALF_LIFE_MS = 10 * 60 * 1000

/** Slow per-repository tool-rate EMA step (per completion). */
export const REPO_RATE_ALPHA = 0.02
/** Fast per-session tool-rate EMA step — the habituation speed. Lab bench:
 *  slow habituation (0.15) edged faster settings; the margin was small. */
export const FAST_RATE_ALPHA = 0.15
/** Expected success for a tool never seen before. */
export const RATE_SEED = 0.9
/** Repository mood EMA step, applied once per session end. */
export const REPO_MOOD_ALPHA = 0.1

/** Smoothing rates for folding a reading into the session state (the
 *  momentum form: arousal rises faster than it falls). */
const VALENCE_RATE = 0.35
const AROUSAL_UP_RATE = 0.6
const AROUSAL_DOWN_RATE = 0.3

/** Sentiment cut-off mirroring the live hooks-route threshold. */
const CORRECTION_SCORE_CUTOFF = 0.7

export interface AffectCountsV2 {
  readonly events: number
  readonly failures: number
  readonly denials: number
  readonly errors: number
  /** Human corrections recognized by authorship + sentiment. */
  readonly corrections: number
}

/** One event appraised alone — the no-memory timescale. */
export interface ReadingV2 {
  readonly valence: number
  readonly arousal: number
  /** How much this reading should move the state (surprise-weighted). */
  readonly weight: number
}

export interface SessionAffectV2 {
  readonly valence: number
  readonly arousal: number
  readonly updatedAtMs: number
  readonly counts: AffectCountsV2
  /** Fast per-session expected success per tool (habituation state). */
  readonly toolRates: ReadonlyMap<string, number>
  /** toolCallId → tool name, bridging execution_start to _complete. */
  readonly pendingTools: ReadonlyMap<string, string>
  /** Dedup flag: this session's outcomes come from execution_complete. */
  readonly sawExecutionComplete: boolean
}

export interface RepoAffectV2 {
  /** Where a new session rests; slow EMA of session-end valences. */
  readonly moodValence: number
  /** Recorded for observability; never a rest point (arousal rests to 0). */
  readonly moodArousal: number
  readonly updatedAtMs: number
  readonly sessionsFolded: number
  /** Slow per-repository expected success per tool. */
  readonly toolRates: ReadonlyMap<string, number>
}

export interface AffectV2 {
  readonly session: SessionAffectV2
  readonly repo: RepoAffectV2
}

const ZERO_COUNTS: AffectCountsV2 = {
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

/** Deterministic size caps so no event stream, however pathological, can
 *  grow the fold state unboundedly. Eviction is oldest-insertion-first
 *  (Map order), which is itself deterministic under replay. */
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

/** 0.5^(dt / half-life), dt floored at 0 (a backwards clock never amplifies). */
function decayFactor(fromMs: number, toMs: number): number {
  const dt = Math.max(0, sanitizeTime(toMs) - sanitizeTime(fromMs))
  return Math.pow(0.5, dt / AFFECT_V2_HALF_LIFE_MS)
}

export function initialRepoAffect(nowMs: number): RepoAffectV2 {
  return {
    moodValence: 0,
    moodArousal: 0,
    updatedAtMs: sanitizeTime(nowMs),
    sessionsFolded: 0,
    toolRates: new Map(),
  }
}

/** A fresh session RESTS at the repository mood's valence, arousal 0. */
export function initialSessionAffect(repo: RepoAffectV2, nowMs: number): SessionAffectV2 {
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

/** Decay-applied READ view at `nowMs`: valence toward the mood's rest
 *  point, arousal toward 0. Counts never decay. */
export function decayedSessionAffect(
  session: SessionAffectV2,
  repo: RepoAffectV2,
  nowMs: number,
): SessionAffectV2 {
  const d = decayFactor(session.updatedAtMs, nowMs)
  const rest = clamp(repo.moodValence, -1, 1)
  return {
    ...session,
    valence: clamp(rest + (session.valence - rest) * d, -1, 1),
    arousal: clamp01(session.arousal * d),
    updatedAtMs: Math.max(session.updatedAtMs, sanitizeTime(nowMs)),
  }
}

/** The report's appraisal: sign from the outcome, size/arousal/weight from
 *  how surprising it was given the expected success rate. */
export function appraiseToolOutcome(ok: boolean, expected: number, stakes = 0.5): ReadingV2 {
  const e = clamp01(expected)
  const surprise = Math.abs((ok ? 1 : 0) - e)
  const size = 0.5 + 0.5 * surprise
  return {
    valence: ok ? size : -size,
    arousal: surprise * (0.6 + 0.4 * clamp01(stakes)),
    weight: 0.25 + 0.75 * surprise,
  }
}

/** Fixed readings for the structural events that carry no track record. */
function fixedReading(kind: string): ReadingV2 | null {
  switch (kind) {
    case 'permission-denied':
      return { valence: -0.6, arousal: 0.5, weight: 0.5 }
    case 'error-recoverable':
      return { valence: -0.3, arousal: 0.35, weight: 0.4 }
    case 'error-fatal':
      return { valence: -0.8, arousal: 0.6, weight: 0.7 }
    case 'tool-cancellation':
      return { valence: -0.25, arousal: 0.25, weight: 0.3 }
    case 'activity':
      return { valence: 0, arousal: 0.15, weight: 0.15 }
    default:
      return null
  }
}

/** Human-correction reading from the pure sentiment analysis. */
function correctionReading(score: number): ReadingV2 {
  const s = clamp01(score)
  return { valence: -(0.4 + 0.4 * s), arousal: 0.3 + 0.2 * s, weight: 0.6 }
}

/** Fold one reading into the session state at `nowMs` (momentum form). */
function step(
  session: SessionAffectV2,
  repo: RepoAffectV2,
  reading: ReadingV2,
  nowMs: number,
): SessionAffectV2 {
  const decayed = decayedSessionAffect(session, repo, nowMs)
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
  counts: AffectCountsV2,
  kind: 'failure' | 'denial' | 'error' | 'correction' | null,
): AffectCountsV2 {
  return {
    events: counts.events + 1,
    failures: counts.failures + (kind === 'failure' ? 1 : 0),
    denials: counts.denials + (kind === 'denial' ? 1 : 0),
    errors: counts.errors + (kind === 'error' ? 1 : 0),
    corrections: counts.corrections + (kind === 'correction' ? 1 : 0),
  }
}

/** Shared handling for an appraised tool outcome: read the expectation
 *  (fast rate, seeded from the slow rate), step the state, advance BOTH
 *  rate estimators. */
function foldToolOutcome(
  state: AffectV2,
  tool: string,
  ok: boolean,
  nowMs: number,
  extra: Partial<SessionAffectV2>,
): AffectV2 {
  const { session, repo } = state
  const repoExpected = repo.toolRates.get(tool) ?? RATE_SEED
  const expected = session.toolRates.get(tool) ?? repoExpected
  const next = step(session, repo, appraiseToolOutcome(ok, expected), nowMs)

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

/** Expected zero-exit rate for a command class never seen before — lower
 *  than RATE_SEED on purpose: non-zero exits are ordinary shell life
 *  (greps with no match, probes, tests meant to fail), so the first one
 *  should surprise less than a first tool failure does. */
export const EXIT_RATE_SEED = 0.85

/** Exit-code expectations live in the SAME capped rate maps as tool
 *  expectations, under a key no host tool name can collide with (tool
 *  names never contain NUL). Kept out of the tool's own key on purpose:
 *  `toolExpectation` feeds the #113 recall surprise gate, and a healthy
 *  bash tool whose COMMANDS fail often must not silently switch recall
 *  off for genuine bash TOOL failures. */
const EXIT_RATE_KEY_PREFIX = 'exit\u0000'

/**
 * P2 — fold one command-level exit code. A bash tool reports SUCCESS even
 * when the command exits non-zero (verified live: exit 2 → resultType
 * "success"), so the most common failure experience — a red build, a
 * failing test — never reaches the tool-outcome appraisal. The exit code
 * arrives as structural hook metadata and folds as a WEAKER,
 * expectation-gated reading:
 *
 *  - surprise feeds arousal more than valence — a surprising non-zero is
 *    activating, not (much) unpleasant: John's rule that a failure is not
 *    necessarily distress;
 *  - its own rate series habituates at the session's fast alpha, so a
 *    command that has been failing stops reading as anything at all;
 *  - a zero exit only settles the expectation (no reading — the tool
 *    outcome already credited the success);
 *  - never counted as a tool failure (`counts.failures` stays honest).
 */
function foldExitOutcome(state: AffectV2, tool: string, ok: boolean, nowMs: number): AffectV2 {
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

/**
 * Fold one `hook_received` payload. Treats the payload as untrusted: every
 * read is type-checked and junk degrades to "no change" or plain activity,
 * exactly as in v1.
 *
 * `session-start` resets the session to the repository rest point;
 * `session-end` folds the closing session state into the repository mood
 * (the only place the mood moves).
 */
export function foldHookEventV2(
  state: AffectV2,
  payload: Record<string, unknown>,
  nowMs: number,
): AffectV2 {
  const { session, repo } = state
  const hookEvent = asString(payload['hookEvent'])

  switch (hookEvent) {
    case 'session-start':
      return { session: initialSessionAffect(repo, nowMs), repo }

    case 'session-end': {
      const closing = decayedSessionAffect(session, repo, nowMs)
      return {
        session,
        repo: {
          ...repo,
          moodValence: clamp(
            repo.moodValence + REPO_MOOD_ALPHA * (closing.valence - repo.moodValence),
            -1,
            1,
          ),
          moodArousal: clamp01(
            repo.moodArousal + REPO_MOOD_ALPHA * (closing.arousal - repo.moodArousal),
          ),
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
      // P2 — the command-level exit code, folded FIRST and independently of
      // the resultType dedup below: the exit code only ever rides the
      // post-tool-use hook (the listener stream cannot carry it), so it is
      // not a double-count surface, and in live streams the dedup parks
      // this branch on plain activity — a reading placed after the guard
      // would be dead code.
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
        const next = step(s, r, fixedReading('tool-cancellation')!, nowMs)
        return { session: { ...next, counts: bumpCounts(s.counts, null) }, repo: r }
      }
      const outcome =
        resultType === 'success'
          ? true
          : resultType === 'failure' || resultType === 'error'
            ? false
            : null
      // Dedup: execution_complete is authoritative once seen (see header).
      if (outcome !== null && !s.sawExecutionComplete) {
        return foldToolOutcome(base, asString(payload['tool']) ?? 'unknown', outcome, nowMs, {})
      }
      const next = step(s, r, fixedReading('activity')!, nowMs)
      return { session: { ...next, counts: bumpCounts(s.counts, null) }, repo: r }
    }

    case 'pre-tool-use': {
      const decision = asString(payload['permissionDecision'])
      if (decision !== 'deny' && decision !== 'denied') return state
      const next = step(session, repo, fixedReading('permission-denied')!, nowMs)
      return { session: { ...next, counts: bumpCounts(session.counts, 'denial') }, repo }
    }

    case 'error': {
      const kind = payload['recoverable'] === false ? 'error-fatal' : 'error-recoverable'
      const next = step(session, repo, fixedReading(kind)!, nowMs)
      return { session: { ...next, counts: bumpCounts(session.counts, 'error') }, repo }
    }

    case 'user-prompt': {
      const prompt = asString(payload['prompt'])
      if (prompt !== null && classifyPromptAuthorship(prompt).author === 'human') {
        const sentiment = analyzeSentiment(prompt)
        if (sentiment.isNegative && sentiment.overallScore >= CORRECTION_SCORE_CUTOFF) {
          const next = step(session, repo, correctionReading(sentiment.overallScore), nowMs)
          return { session: { ...next, counts: bumpCounts(session.counts, 'correction') }, repo }
        }
      }
      const next = step(session, repo, fixedReading('activity')!, nowMs)
      return { session: { ...next, counts: bumpCounts(session.counts, null) }, repo }
    }

    default:
      return state
  }
}

/** The `affect_input` payload contract: structural signals emitted by the
 *  subsystems that compute them (novelty by the elicitation gate, context
 *  pressure by the context tracker, settled outcomes by the settle paths).
 *  Junk degrades to "no change". */
export type AffectInputKind = 'novelty' | 'context-pressure' | 'settled-outcome'

/**
 * Fold one `affect_input` event payload (`{kind, ...}`):
 *  - `novelty {maxSim}`: raises arousal by how LOW the similarity is;
 *    leaves valence alone.
 *  - `context-pressure {used}`: mildly unpleasant above half the window.
 *  - `settled-outcome {value}`: the six-point gradient folded back as
 *    `2·value − 1` — into the session state AND (scaled by the mood step)
 *    into the repository mood, since settlements often outlive sessions.
 */
export function foldAffectInputV2(
  state: AffectV2,
  payload: Record<string, unknown>,
  nowMs: number,
): AffectV2 {
  const { session, repo } = state
  switch (asString(payload['kind'])) {
    case 'novelty': {
      const maxSim = asNumber(payload['maxSim'])
      if (maxSim === null) return state
      const novelty = clamp01(1 - clamp01(maxSim))
      if (novelty === 0) return state
      const next = step(
        session,
        repo,
        { valence: 0, arousal: 0.5 * novelty, weight: 0.2 + 0.4 * novelty },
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
        { valence: -0.2 * over, arousal: 0.15 * over, weight: 0.3 },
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
        { valence: signed, arousal: 0.2 * Math.abs(signed), weight: 0.5 },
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
    default:
      return state
  }
}
