# Meta-dashboard — the broker mesh, visually

`scns meta-dashboard serve` puts the whole SCNS broker mesh on one loopback page:
the **global broker** on `:3456`, the **meta-broker supervisor**, every registered
**child broker** with its sessions and teams, and the **messages flowing between
sessions**. The same server is embedded in the GitHub Copilot app as the
**SCNS Broker Mesh** canvas (`.github/extensions/scns-broker-canvas/`), so the
browser tab and the canvas are one implementation.

```
┌ browser tab ───────────────┐   ┌ Copilot app canvas ──────────┐
│ http://127.0.0.1:3460      │   │ extension.mjs → same URL     │
└──────────────┬─────────────┘   └──────────────┬───────────────┘
               │ static UI + JSON API + SSE      │
        ┌──────┴──────────────────────────────────┴──────┐
        │ scns meta-dashboard serve  (src/meta-dashboard) │
        │  · reads ~/.scns/meta-broker.db READ-ONLY       │
        │  · samples each live broker over HTTP           │
        │  · writes the registry ONLY for operator actions│
        └────┬──────────────┬──────────────┬─────────────┘
             │              │              │
      global broker    child :3503    child :3504 …   (same REST surface)
```

## Run it

```bash
npm run build
node dist/cli.js meta-dashboard serve            # http://127.0.0.1:3460
node dist/cli.js meta-dashboard serve --open     # … and open the browser
node dist/cli.js meta-dashboard snapshot         # one overview as JSON
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--port` | `3460` | `0` picks a free port (the canvas does this) |
| `--host` | `127.0.0.1` | loopback only unless you have a reason |
| `--meta-db` | `~/.scns/meta-broker.db` | the supervisor's registry |
| `--broker-url` | `$SCNS_BROKER_URL` or `http://127.0.0.1:3456` | the global broker |
| `--token` | `BROKER_TOKEN`, then `~/.scns/.internal-token` | bearer token the brokers enforce |
| `--poll-ms` | `5000` | how often open pages are refreshed |
| `--message-since` | `7d` | message window asked of each broker (`1h`, `24h`, `7d`, `all`) |
| `--json` | — | print one `{"event":"listening","url":…}` line (for embedding) |
| `--exit-with-pid` | — | exit when that process is gone (the canvas passes its own pid) |

The server writes `~/.scns/run/meta-dashboard.json` (`url`, `port`, `pid`) while it
runs, so a second starter — the canvas, or you — reuses it instead of starting
another.

## What you see

- **Overview** — KPI tiles (global broker, supervisor, children running / parked /
  needing attention, sessions, messages in the last 10 minutes), a **topology** —
  supervisor → global broker → every child, each child card carrying one dot per
  session coloured by heartbeat health, with arcs below the card for messages
  between its sessions (solid = direct, dashed = broadcast, animated = under
  10 minutes old) — a *needs attention* list, and the latest messages.
- **Brokers** — one card per broker: state (icon + label, never colour alone),
  root, port, pid, uptime, memory, idle-for, last seen, sessions, notes
  (identity mismatch, pending stop, probe errors) and the actions that make
  sense for that state.
- **Sessions** — every session on every broker with status, purpose, working
  directory, heartbeat age/health and team; filter by broker/status/text;
  *Message* opens the compose box addressed to that session.
- **Messages** — the merged feed, newest first, with `sender → receiver` (or
  `everyone` / `team …`), the delivery ladder (sent · delivered · read ·
  disposition) and a **compose box** that sends as the operator.
- **Activity** — what changed since the dashboard started: broker state flips,
  sessions joining/leaving/changing status, new messages, teams, operator
  actions. Derived by diffing snapshots, so it is bounded and needs no event
  log pull.

Click any broker (topology card, table link, chip) to open the details drawer:
live health, the full registry row, its sessions, and actions.

## Operator actions and what they write

The supervisor has no HTTP listener; the **registry is the control channel**.
Every action below is a registry write (or a broker REST call) that the
supervisor's next tick (5 s) executes — the same mechanism `meta-broker reset`
and `/api/meta/resolve` already use.

| Action | Registry transition | Who does the process work |
| --- | --- | --- |
| **Wake** | `stopped/idle` → `registered` | supervisor spawns next tick |
| **Reset & respawn** | `failed` / `stopped` → `registered` | supervisor spawns next tick |
| **Stop** | any live state → `stopped/operator`, *identity kept* | supervisor's new `stop-operator` action: verified SIGTERM→SIGKILL, then identity cleared |
| **Pin down** | `stopped/idle` → `stopped/operator` | nothing to kill; demand can no longer wake it |
| **Remove** | row deleted (refused while a port is bound) | — |
| **Register project** | upsert with `deriveProjectId(root)` | supervisor spawns next tick |
| **Send** | `POST /api/register` (operator identity) + `POST /api/messages` or `/api/teams/:id/messages` on that broker | the broker |

**Stop is new plumbing.** Until this change there was no way to stop a child
on purpose from outside the supervisor: a hand-edited `stopped` row plus a kill
was overwritten with `failing` and respawned within a tick. Now
`requestOperatorStop` records the intent with the runtime identity intact, the
planner emits `stop-operator` for "stopped/operator with a bound port", and the
supervisor stops the child through the same verified path the idle reaper uses.
While that is pending the dashboard shows **stop requested**. A supervisor built
before this change does not know the action — restart the meta-broker after
upgrading, or the request stays pending (the child keeps running; nothing is
lost).

The dashboard sends as **`meta-dashboard-operator`**, a real session row it
registers (idempotently) on whichever broker it sends through. It is drawn in
the operator colour, counted out of the people-totals, and hidden from the
sessions table unless *show operator console* is ticked.

## Security model

Same posture as the Copilot app's own first-party canvases:

- binds `127.0.0.1`; requests whose `Host` is not the server's own are refused;
- strict CSP (`default-src 'none'; script-src 'self'; …; frame-ancestors 'none'`),
  the UI is three static files with no inline script;
- state-changing POSTs must be JSON, same-origin (`Origin` / `Sec-Fetch-Site`
  when a browser sends them) and under 64 KB;
- the **broker token never reaches the browser** — the server holds it and makes
  every broker call itself;
- the registry is opened read-only for reading; only the five actions above write.

Read-only polling is marked with the supervisor's `x-scns-meta-probe` header, so
the dashboard's sampling does **not** count as demand on a child and cannot
defeat idle reaping. Operator actions are real demand and are not marked.

## Copilot app canvas

`.github/extensions/scns-broker-canvas/` is a project-scoped canvas extension.
Open this repository in the GitHub Copilot app (or run `copilot app` from the
repository root), start a session, and ask for **"the SCNS Broker Mesh canvas"**,
or pick it under Customize → Canvas → Installed.

The extension finds a running dashboard (`~/.scns/run/meta-dashboard.json`) or
starts one with `--port 0 --json --exit-with-pid <its pid>` on the Node configured
for SCNS (`SCNS_NODE` if set, otherwise `node` on `PATH`), and returns
the URL to the host. If the server cannot start, the panel shows the error and
the fix. The agent gets the same controls as canvas actions: `get_overview`,
`list_sessions`, `list_messages`, `send_message`, `wake_project`, `reset_project`,
`stop_project`, `remove_project`, `register_project`, `refresh`. See the
extension's README for details.

## Limitations

- Messages that a broker has settled into `messages_history` are not exposed by
  any broker REST route, so the feed shows the live `messages` table only.
- The global broker is not a registry project: it has no wake/reset/stop here.
- Idle detection is per child; the dashboard shows the child's own *idle for*
  figure, it does not compute one.
- The Next.js dashboard under `dashboard/` is untouched; this view is standalone.
