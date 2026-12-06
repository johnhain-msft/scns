# Affect layer invariants

These are the load-bearing rules of the affect layer (#104–#114 series). They were previously
scattered across module headers; this file is the one place a contributor (or a reviewer) can
check a change against. Each invariant names the tests that enforce it.

## 1. Affect ROUTES, never GRADES

The affect state may change **session posture** — thresholds, budgets, floors, when to pause,
when to recall a lesson, when to ask a human. It may never act as a **quality verdict on a
memory**: no filtering, ranking, withholding, or preferring of memories by their stored affect.

Why this is a principle and not a tuning choice: negative valence is not "bad". It is sometimes
*correct* for the state to read as sad or angry about a situation — that is exactly the signal
that makes the situation re-findable later. Memory is situational, not a good/bad, use/don't-use
switch. A memory stamped with appropriate sadness is as surfaceable as a pleasant one when the
situation matches. If retrieval ever becomes affect-aware, the similarity it uses must be
distance-in-situation on the valence/arousal plane — never "prefer positive".

The canonical outcome-in-context illustration (operator direction, 2026-12-06): code full of
beginner mistakes is the RIGHT artifact when the task is a lesson for students, and the wrong
one for a secure service. The same artifact, the same emotions around producing it — opposite
outcomes, decided entirely by the situation. This is why the six-band outcome is
acceptance-relative rather than an artifact-quality score, and why no stored emotion or outcome
may ever be read back as a context-free verdict. What a memory carries is facts, the affective
context around them, and the outcome *in that situation*; retrieval looks for all three
together, and a *different* kind of outcome than last time can be exactly what we want.

Where this is structural today (verified in the 2026-12-03 audit):

- `RecallLessonCandidate` (failure recall, #113) carries no affect field at all; the wiring
  that builds candidates from negative memories drops the affect stamp.
  Pinned by `test/unit/broker/failure-recall.test.ts` ("routes-never-grades").
- `selectInjectableNegativeRules` / `classifyNegativeMemory` never read affect; records with
  opposite-sign affect stamps classify and select identically.
  Pinned by `test/unit/memory/negative-memory-applicator.test.ts` ("affect routes, never grades").
- Consolidation and pruning are affect-blind (`consolidation-priorities.ts` ranks by type then
  recency).
- The #105/#114 affect stamps on experience rows and negative memories are capture-only: their
  sole reader today is the offline concept-clustering sweep, which proposes names for recurring
  regions and feeds no retrieval decision.

What IS allowed (and wired): dials that trade budget and caution against the state — degraded
affect buys the session *more* memory, *more* guardrails, and a lower bar for asking a human,
never less.

## 2. Inputs are structural only

The fold never reads free text from tool output. The only text it ever sees is the human's own
prompt, through the existing authorship + sentiment analyzers. Anything a tool prints — including
failure text — must be reduced to structure (result types, exit codes, flags) client-side before
it reaches the broker. Enforced by the hook route schema (tool result text is not part of the
`hook_received` payload) and the neutral-text contract tests.

## 3. Injected text never describes the agent's state

Nothing the affect layer injects may be a status report on the agent ("you are struggling") —
repeated failure is exactly the moment not to tell a model it is failing. Recall injections are
a prior lesson, the pre-tool check-in reason is a plain confirmation request. Pinned by the
banned-wrapper tests in `test/unit/broker/failure-recall.test.ts` and the generated-source
contract tests in `test/unit/copilot-extension/extension-template.test.ts`.

## 4. Machine failure is not human displeasure

`failed` / `needs-human` verdicts settle to **null**, not to a low gradient value (FR-059): null
settles nothing. The six-point human-outcome gradient carries human judgment only. The same
pattern applies to any new signal: when a value would conflate "the machine had trouble" with
"the human was displeased", it must stay null.

## 5. Dark by default, gain zero by default

`SCNS_AFFECT=1` alone is exposure-only. Text injection (`SCNS_AFFECT_RECALL`), the pre-tool
check-in (`SCNS_AFFECT_ASK`), and behavioral dials (`SCNS_AFFECT_GAIN` > 0) are each gated by
their own flag; at gain zero every dial reads exactly its default (golden-tested).

## Resolved tensions (flagged by the 2026-12-03 audit; resolved per operator direction, 2026-12-06)

The three tensions this section used to carry as "decisions pending" are decided. The common
direction: emotions and outcomes are contextual, never good or bad in themselves (see the
student-code illustration under invariant 1); clustering and retrieval treat the whole plane,
not just the painful parts of it; and nothing anywhere grades a lesson by how loudly it was
delivered.

- **Re-appraisal follows the gap, not the sign.** Prioritized replay orders by the during–after
  gap, with gap < 0 ("felt fine, was waste" — the system confident and wrong) replaying first,
  exactly as `src/affect/gap.ts` specifies. Selecting episodes by negative valence alone was the
  sign-as-verdict mistake.
- **Concept discovery names recurring regions, not bad regions.** Clustering admits any region
  the system keeps visiting; the waste rate is a recorded *property* of a cluster, never its
  admission ticket. Recurring good regions get vocabulary too — a named flow state is as
  routable as a named failure state.
- **Sentiment severity never grades a lesson's reach.** How harsh the human's prompt sounded
  stays as capture metadata only. A lesson's eligibility and its recall ranking come from
  situational fit and outcome evidence (the critic's judgment, relevance to the moment), so two
  lessons identical but for capture severity carry identical force.

The same direction governs mid-turn recall as it generalizes (#113 onward): recall is not
negative-only. What worked here before is as recallable as what failed here before, matched by
facts, affective context, and outcome-in-context — invariant 1's licensed form, distance, never
prefer-positive.
