# The meta coordination graph — design

Status: design accepted for build, pending review. 2026-12-03.

## The ask, in one sentence

The meta level that sits above every registered child broker should hold a graph it can READ
across the children with — answer questions, relate projects, route a question to the broker
that can answer it and merge what comes back — while making NO decisions and owning NO child's
state.

Today that level is a registry plus a supervisor: `projects` is the only meta-owned table, the
meta-broker process is a headless supervision loop with no HTTP listener at all, and the one
cross-broker read in the tree (`pruning-runner.ts`) reads child vault files directly. There is
no surface that can answer "which broker knows about X?" or "what connects project A to
project B?".

## Decisions (with the precedent each one leans on)

### 1. The graph API rides the singleton broker, not a new listener

The meta-broker process stays headless — adding a listener to it means a new port, a new auth
story, and a new supervision problem. The singleton broker already serves meta-level reads
exactly the way we want: `GET /api/meta/resolve` opens `meta-broker.db` read-only per request,
answers every failure as an explicit reason, and never throws. The graph API extends that
precedent: `GET /api/meta/graph/*` on the singleton broker, flag-gated (`SCNS_META_GRAPH=1`,
404 naming the flag when dark — the affect-route pattern).

This also matches the stated topology intent in the supervisor's own spawn-env comment: the
singleton "big brain" retains global visibility; the child observes only itself.

### 2. Storage: two new tables in `meta-broker.db`, additive via `applyMetaSchema`

`applyMetaSchema` is already an idempotent additive migrator every writer calls; appending
`CREATE TABLE IF NOT EXISTS` blocks is the whole migration story.

```
meta_nodes(
  node_id     TEXT PRIMARY KEY,     -- '<kind>:<stable id>'
  kind        TEXT NOT NULL,        -- 'project' | 'broker' | 'target-repo' | 'concept' | 'lesson-digest'
  project_id  TEXT,                 -- owning project, NULL for shared nodes
  label       TEXT NOT NULL,
  content     TEXT,                 -- short digest, never raw memory bodies
  content_key TEXT,                 -- stable hash for expensive/derived judgments
  source      TEXT NOT NULL,        -- 'registry' | 'child-http' | 'semantic'
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
meta_edges(
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  src_node    TEXT NOT NULL,
  dst_node    TEXT NOT NULL,
  edge_type   TEXT NOT NULL,        -- 'owns' | 'writes-to' | 'fetches-from' | 'mentions' | 'similar-to'
  weight      REAL NOT NULL DEFAULT 1.0,
  source      TEXT NOT NULL,
  confidence  REAL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(src_node, dst_node, edge_type)
);
```

The vault graph's durability lesson carries over: structure derived from the registry
(project/broker/target-repo nodes, `owns`/`writes-to`/`fetches-from` edges — the #63 target
graph made queryable) is cheap and REBUILT on every refresh; anything expensive or judged
(cross-project `similar-to` links) is keyed on stable content hashes so it survives rebuilds.
No `GraphStore` abstraction — raw tables plus free functions taking `db` first, which is the
house pattern.

### 3. Reading across children: HTTP when running, files only when stopped

Three sources feed the graph, in order of preference:

1. **The registry** (read-only): projects, status, ports, the target graph. Always available
   to the singleton (children cannot see the registry at all — their `SCNS_HOME` is relocated —
   which is one more reason the graph lives on the singleton).
2. **A running child's HTTP read surface** (loopback + the shared bearer token, addresses
   constructed from `bound_port` exactly as the supervisor does): `/api/health` for identity,
   `/api/memory/stats`, `/api/memory/lessons`, `/api/memory/search` for fan-out queries.
   Flag-gated child endpoints answering 404 are read as "disabled", not "broken".
3. **A stopped child's vault, read-only on disk** — the `pruning-runner.ts` path
   (`<projectDbDir>/<projectId>/home/.scns/memory/vault.db`, `{readonly: true,
   fileMustExist: true}`, null-not-throw). The one-writer rule stands: when the child is
   `running`, its own broker answers; the file path is only for brokers that are not.

### 4. Answering and coordinating, concretely

- `GET /api/meta/graph/overview` — nodes + edges (the registry-derived skeleton plus digests),
  with per-project attribution.
- `GET /api/meta/graph/project/:id` — one project's neighborhood: its targets, its digests,
  its cross-project links.
- `GET /api/meta/graph/ask?q=…` — "which broker knows about X": bounded parallel fan-out of
  `/api/memory/search` to RUNNING children (per-child timeout, failures degrade to absence),
  merged and returned with the owning project attached to every hit. Coordination means
  exactly this: routing a question to the right children and merging answers with provenance.
  It never forwards a write, never picks an arm, never injects anything into any session.

### 5. "Reads, never decides" is enforced structurally, not by convention

- Every route is GET; the module's child-HTTP client implements GET only — there is no code
  path that can issue a write to a child.
- Registry and vault opens are `{readonly: true, fileMustExist: true}` with the
  `meta-supervision.ts` never-throw contract.
- The refresh pass (below) writes ONLY `meta_nodes`/`meta_edges` in `meta-broker.db` — tables
  no child reads and the supervisor ignores, so the graph cannot steer supervision by
  construction.
- The validation suite includes a child-side recorder proving zero non-GET requests arrive at
  any child during a full overview + ask cycle.

### 6. Refresh: a scheduler task on the singleton, never the hot path

`meta-graph-refresh` on the existing task-scheduler seam (the same one the affect session
reaper uses), every 30 minutes and on demand via the task-run route: rebuild derived
nodes/edges from the registry, pull digests from running children, decay-or-drop nodes whose
project was removed. Ask-time fan-out does not touch the stored graph; the stored graph makes
the overview cheap and gives semantic links a place to live.

### 7. Isolation boundary (the write-guard interplay)

A cross-broker READ is allowed; it must never become a write or a memory-bleed path. The graph
returns digests and attributions, not raw injectable context; nothing it returns is wired into
any session's briefing. Child write-guards (the foreign-cwd refusal) stay fully in force —
the graph's client carries no cwd claim and performs only GETs, so even a bug in the client
meets the server-side guard. Per-project memory stays per-project: the ask endpoint reports
WHERE knowledge lives; it does not copy memories between brains.

## Build order (each step lands green on its own)

1. Tables + `applyMetaSchema` additions + the registry-derived rebuild (pure function over
   `listProjects`/`getGlobalTargets` output) + unit tests.
2. Flag-gated routes: overview and project neighborhood from the stored graph.
3. The ask fan-out with the GET-only child client + the zero-writes recorder test.
4. The refresh scheduler task + child digest pulls.
5. (Later, separate decision) semantic `similar-to` links between project digests — needs an
   embedding budget and a staleness policy; not part of the first cut.

## Validation (the handoff's bar)

Register two projects, seed one distinctive memory in each through their own brokers, then:
`/api/meta/graph/ask?q=<distinctive term>` answers with the right project for each term,
reading both children; the recorder test shows zero writes to either child; the registry,
both vaults, and both child DBs are byte-identical before and after an overview + ask cycle
except for the children's own request logs.
