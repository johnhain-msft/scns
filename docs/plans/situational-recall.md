# Situational mid-turn recall — design (#113 generalized)

Status: broker side BUILT and DARK behind the existing `SCNS_AFFECT_RECALL` flag family;
extension activation and the region-entry producer are the deliberate follow-ups. 2026-12-06,
per the operator direction recorded in `docs/affect-invariants.md` (resolved tensions).

## The ask, in one sentence

Mid-turn memory should arrive at every moment of *surprise* — not only when something fails —
drawn from *all* the lesson surfaces, matched by what the lesson is about AND by how much the
captured situation resembles this one.

## Why #113 alone was not enough

The original recall-on-failure path is negative-only twice over: the only trigger is a tool
failure, and the only candidate surface is the correction-lesson store. That bakes
sign-as-verdict into the architecture — as if memory were only for avoiding things. The
resolved direction says otherwise: a surprising success in the wrong context ("bad" code
accepted — because the task was a student lesson) is exactly as informative as a surprising
failure, and what *worked* here before is as recallable as what failed here before.

## Triggers (all surprise-based; one shared per-session cap)

| Trigger | Gate | Status |
| --- | --- | --- |
| Surprising failure | tool still expected to succeed (`expectation ≥ 0.5`, no history ⇒ surprising) | live since #113, unchanged |
| Surprising success | tool expected to fail (`expectation < 0.5`; no history ⇒ ordinary) | BUILT, dark — `recallForSuccess`, route `event: 'success'` |
| State-region entry | session state crosses INTO a named concept region whose recorded waste rate ≥ 0.6 | seam BUILT, dark — `detectRegionEntry` + `regionEntryArmsRecall` + `recallForSituation`; no producer wired |

The expectation gates reuse the #112 machinery (`toolExpectation`: session fast rate → repo
slow rate → seed). The no-history defaults are deliberately opposite: an unknown tool failing
is surprising; an unknown tool succeeding is the norm.

The region-entry trigger is the concepts work (#108) finally earning routing keep: a named
region arms the trigger only on its *recorded outcome evidence* (the waste rate the de-gated
clustering now keeps current as a property) — never on where the region sits on the plane.
Using state to decide WHEN to recall is routing, which invariant 1 explicitly licenses; the
lessons it surfaces are still ranked by distance alone.

## Candidate surfaces (all lesson surfaces, as equals)

- **Correction lessons** (negative-memory store): the store's lexical search order IS its
  situational-fit ranking; critic-suppressed entries never surface; capture severity is
  structurally absent from the candidate type (resolved tension 3).
- **General lessons** (scoped lesson store): the same lexical fit discipline applied to
  tags + body. No critic, no pins — human/agent-curated already.
- Surfaces are *interleaved* best-of-each-first, so neither structurally outranks the other;
  each fails open alone (a throwing lessons directory never takes the correction surface down).

## Matching: semantic relevance AND distance-in-situation

Ranking is pinned-first, then a 50/50 blend of:

- **relevance rank** — the candidate's position in its surface's own order, normalized; and
- **distance-in-situation** — Euclidean distance on the valence/arousal plane between the
  session's current state and the candidate's #114 affect-at-capture stamp, normalized by the
  plane diagonal. A candidate with no stamp (or a session with no state) takes the neutral
  midpoint (0.5): stamps *refine* the ranking, they never gate it.

This is invariant 1's own licensed form, made structural: the distance function reads
coordinates, never signs — a lesson captured in sadness outranks a pleasant one exactly when
the situation matches it, and equidistant opposite-sign stamps tie (pinned by test). With few
candidates the relevance step dominates; as the pool grows, situation increasingly refines.

The region-entry path has no tool and therefore no lexical key: it ranks stamped candidates by
pure distance (pinned first), and unstamped candidates cannot serve it at all.

This is also the resolution of "retrieval is affect-blind" (R5) at the mid-turn surface. The
start-of-turn briefing retrieval stays affect-blind for now; if it ever becomes affect-aware,
this same distance-only form — over the #105 stamps it already writes — is the licensed shape.

## Posture (every #113 property, kept by every trigger)

- **Neutral text**: the wrapper names the tool (or "the current situation") and the
  repository's memory, never the agent — `BANNED_WRAPPER_PATTERN` applies to all variants.
- **Capped**: ONE cap (3/session) shared across all triggers, charged only on delivery.
- **Fail-open**: bounded lookups (300ms race), throwing stores, junk input, unknown sessions —
  all degrade to no recall, never an error on a hook path.
- **Write-nothing**: reads existing surfaces only.
- **Dark**: all of it behind `SCNS_AFFECT_RECALL=1`; the flag off means the route 404s and the
  extension's fetch helper degrades to null end to end.

## Delivery channels (why activation is a follow-up)

The extension consults the broker only from `onPostToolUseFailure` today; successes are pure
fire-and-forget by design (cost). Activation needs two small extension-template changes, each
with its own validation:

1. **Surprising success**: calling the consult on *every* success would add an HTTP wait to
   the hot path. Instead the extension keeps a tiny local streak counter per tool and consults
   with `event: 'success'` only when the succeeding tool had recent failures (the relief
   shape) — the server's expectation gate stays authoritative, so an over-eager local gate
   costs one bounded call and changes nothing.
2. **Region entry**: the producer is server-side (the hook fold already sees every event): on
   fold, detect the entry edge (`detectRegionEntry` over `loadNamedStateRegions`), check
   `regionEntryArmsRecall`, call `recallForSituation`, and PARK the text (bounded, short TTL).
   Delivery rides the next consult of any kind — or, if that proves too rare, the pre-tool
   hook's existing response path. Parking and delivery are the follow-up's design decision;
   the matching/capping half is built and pinned.

## What landed in this package (dark)

- `failure-recall.ts` generalized: `recallForSuccess`, `recallForSituation`, multi-surface
  interleaved lookup, stamp-aware blended ranking (`rankCandidates`,
  `situationDistanceNorm`), situation wrapper (`formatSituationRecallText`).
- `region-entry.ts`: `detectRegionEntry` (entry edges, first-reading counts),
  `regionEntryArmsRecall` (waste-evidence floor), `loadNamedStateRegions` (seeds + committed,
  tolerant).
- Route: `POST /api/affect/recall` accepts `event: 'failure' | 'success'` (default failure);
  a dep without the success method degrades to null.
- Wiring (`cli.ts`, inside the existing `SCNS_AFFECT_RECALL` block): correction lessons carry
  their #114 stamps as `capturedAffect`; general lessons searched lexically from the scoped
  lesson store; `getSessionAffect` from the affect service; `listStampedLessons` for the
  situation path.

## Follow-ups, in order

1. Extension template: the local success-streak gate + `event: 'success'` consult (activates
   the second trigger live).
2. The region-entry producer: fold-time detection + parked delivery (activates the third).
3. Only if evidence warrants: distance-in-situation in the start-of-turn briefing retrieval,
   same licensed form, its own flag.
