# A surface for people who will never open a terminal — design

Status: design for discussion; no build. 2026-12-05.

## The ask, in one sentence

Someone who has never typed a shell command should be able to install this, create their first
brain, and have their first conversation with it — without ever seeing a terminal, a flag, or a
word of this project's internal vocabulary.

## Who the non-technical user actually is

Three concrete people, in increasing distance from the operator:

1. **The operator's household.** A partner or family member who watches the operator talk to
   "the brain" and wants one for their own things — recipes, trip research, a reading log, a
   long-running creative project. They can install an app from a download page. They will never
   edit a configuration file, and an error message mentioning a port number ends the session.
2. **The long-project creative.** A writer organizing a novel, a campaign, or serial fiction
   across months. They have deep folder structures and strong opinions about their material, no
   interest in how retrieval works, and a real need for "what did I decide about X in March?"
3. **The small-team knowledge keeper.** One person on a non-software team (a lab, a shop, a
   club) who maintains the shared knowledge and answers everyone's "where did we write that
   down?" They are the bridge case toward multi-user questions this document deliberately does
   not solve.

What they have in common: they judge the system entirely by the quality of its answers and the
clarity of its failures. They cannot audit a flag, read a log, or distinguish "broker not
running" from "broken forever."

## What hand-holding means, concretely

The full path, with zero terminal exposure at every step:

- **Install** — one downloaded app. First launch starts the background service itself, verifies
  it is healthy, and says so in a sentence ("Your brain is awake."). No instructions to run
  anything. If the service cannot start, the app says what it will try next, and offers one
  button, not a stack trace.
- **First brain** — the app offers two doors: "start an empty brain" or "point it at a folder
  you already have." Picking a folder registers it (the project registry already supports
  exactly this); the app reports progress as "reading your folder" and finishes with a count in
  person terms ("I know about 214 files now").
- **First conversation** — a single text box, front and center. The person asks a question; the
  answer arrives with provenance in plain words ("from your notes in `plot/act-two`") and, when
  the state layer is live, the short honest state line the ask surface already carries.
  The very first answer matters more than any other screen: it is the moment the system either
  becomes real to this person or doesn't.
- **Every failure self-explains.** The existing surfaces already answer degraded states with
  explicit reasons instead of errors; the UI's job is to translate each reason into a person
  sentence with one next action, and never to show the reason codes themselves.

## Candidate surfaces

**A. Menu-bar app (native shell).** An always-present icon: glance state, quick-ask field,
"open the full window." Lowest-friction daily use and the strongest "it's alive" presence.
But it is a packaging and signing commitment (notarization, updates, per-OS work), and it
still needs a full window for onboarding and browsing — so it cannot be the first thing built.

**B. The existing dashboard, extended.** The repository already ships a full web dashboard
(Next.js, local-only, talking to the broker's HTTP API). It is operator-grade on purpose:
dense tables, internal vocabulary, every subsystem visible. Non-technical users need the
opposite of that density — but the plumbing underneath it (the API client, the local serving
story, the component library) is exactly reusable.

**C. Chat-first UI over the ask endpoint.** The meta graph's ask surface is the natural
backend: it already fans a question out to every running brain, merges answers with
provenance, degrades in words rather than errors, and carries the honest state preamble on
exactly this user-initiated channel. A chat page over it is thin by construction — the
intelligence is already server-side.

**Recommendation: C carried by B, with A as the later shell.** Build the chat-first "Ask"
surface as a new page inside the existing dashboard app — same process, same API client, new
default landing experience behind a "simple mode." The operator dashboard remains untouched
for experts. Once the Ask surface has proven itself, wrap it (not the operator dashboard) in
the menu-bar shell. This sequences the risk: conversation quality first, packaging last.

## Onboarding without jargon

The system's internal vocabulary never reaches this user. One table, maintained as the UI's
glossary of record:

| Internal term                  | What the person sees                          |
| ------------------------------ | --------------------------------------------- |
| broker / child broker          | (never shown) "your brain" / "the X brain"    |
| meta-broker, registry          | (never shown) "the part that knows which brain knows" |
| project / project root         | "a brain" and "its folder"                    |
| vault, memory entries, chunks  | "what it remembers"                           |
| negative memories, avoid rules, lessons | "lessons it has learned" — never "negative", never "avoid": a lesson is what worked or didn't *in a situation*, not a verdict |
| injection / briefing           | (never shown — it just answers)               |
| affect state, mood             | "how it's been going" (the state line, verbatim from the ask surface) |
| flags, fold versions, schedulers | (never shown, ever)                         |

Onboarding teaches exactly three ideas, each in one sentence, each at the moment it first
matters — not as a tour: a brain belongs to a folder; it remembers what happens in that
folder; you can always ask it what it knows and it will tell you where an answer came from.

## Relationship to existing work — reuse vs. replace, called explicitly

- **The operator dashboard: reuse the plumbing, keep the surface.** The non-technical UI is a
  new page set inside the same app, not a fork and not a replacement. The operator surface
  stays exactly as it is — it serves a different person. One app, two modes, one API client.
- **The Copilot-app canvas series (#30–#51, blocked): neither reused nor replaced — different
  user, shared contracts.** That series embeds a canvas inside a coding assistant for people
  already inside a development session; it is blocked on upstream app platform work, and this
  design must not inherit that dependency. What it DOES share is the ownership and
  registration contracts those specs pinned down (canonical project identity, which broker
  owns which folder): the "point it at a folder" door in onboarding must follow the same
  registration semantics so a folder registered by a non-technical user is a first-class
  project any other surface can see. If the canvas series unblocks later, both surfaces sit on
  the same contracts rather than competing.
- **The ask endpoint and its state line: reused verbatim.** The UI renders what the server
  says; the voice stays one voice everywhere.

## Safety posture for non-technical users

These users cannot be expected to audit anything, so the defaults carry the whole burden:

- **Local-only by default.** Everything binds to the loopback interface, as it does today.
  No remote access, no sync, no account — until a deliberate, separate decision with a real
  authentication story. This is the single most load-bearing default.
- **Read-first by default.** The conversation surface rides a GET-only endpoint. Writing
  memory happens only through an explicit, visible verb ("remember this"), never as a side
  effect of asking.
- **Experimental layers stay invisible.** Flags, fold versions, and anything dark-by-default
  are operator decisions; this UI neither shows nor toggles them. A non-technical install runs
  the stable configuration, full stop.
- **Destructive verbs are rare, explicit, and reversible.** "Forget this" and "remove this
  brain" require confirmation in plain words stating what is about to happen, and removal
  detaches rather than deletes — the underlying data outlives a misclick and actual deletion
  stays an operator action.
- **Honest provenance, honest state.** The same invariants the engine already holds — answers
  carry where they came from; the state line describes, never performs — matter MORE here,
  because this user has no other way to calibrate trust.

## Phased build plan — smallest shippable slice first

- **Phase 0 — the Ask page.** One new page in the existing dashboard: a text box over the ask
  endpoint, answers rendered with plain-word provenance and the state line. No new backend, no
  packaging. Shippable alone, and it immediately gives the operator's household something to
  try over the operator's shoulder.
- **Phase 1 — simple mode.** The glossary applied: a landing experience that shows Ask plus a
  brain list in person terms, with plain-language health ("the recipes brain is asleep —
  wake it") over the existing status and registry APIs. The operator dashboard moves behind an
  "advanced" door in this mode.
- **Phase 2 — guided first run.** The install → first brain → first conversation path above:
  folder picking, registration with progress in person terms, the three-sentence onboarding.
  Still inside the web app; this phase proves the words before paying for packaging.
- **Phase 3 — the shell.** The menu-bar app wrapping the Ask surface, one-click service
  install, signing and updates. Only after phases 0–2 prove the conversation is worth
  packaging.
- **Phase 4 — memory verbs.** "Remember this," "forget this," and browsing what a brain
  remembers, with the safety posture above. Deliberately last: write paths for non-technical
  users deserve the most proven foundation.

## Open questions (genuinely the operator's to answer)

1. **Who is this actually for, first?** A household tool for people near the operator, or a
   step toward a product for strangers? The answer changes how much polish phases 2–3 deserve
   and whether packaging/signing costs are worth paying at all.
2. **One app or two?** This design keeps one dashboard app with a simple mode and an advanced
   door. The alternative — a separate, tiny consumer app — costs duplication but protects the
   operator surface from simplification pressure. Which failure mode is worse?
3. **Is the state line on by default for this audience?** The honest mood preamble is the seed
   of the personality; for a first-time non-technical user it may read as charming or as odd.
   Default on, default off, or part of onboarding's choices?
4. **What is the word for "brain"?** The user-facing vocabulary table needs a decision made
   once and kept: brain, memory, notebook, something else. It will be very hard to change
   after the first real user.
5. **How far away is remote/mobile?** Everything here assumes one machine and loopback. The
   moment "ask from my phone" matters, the local-only default — the strongest safety property
   this design has — needs an authentication story that does not currently exist.
