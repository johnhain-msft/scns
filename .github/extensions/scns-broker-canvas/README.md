# SCNS Broker Mesh — Copilot app canvas

A project-scoped [canvas extension](https://docs.github.com/en/copilot/how-tos/github-copilot-app/working-with-canvas-extensions)
for the GitHub Copilot app. It embeds the SCNS meta-dashboard — the global broker,
the meta-broker supervisor, every child broker, their sessions and the messages
between them — in the app's side panel, and gives the agent the same operator
controls as canvas actions.

The view is `scns meta-dashboard serve` (`src/meta-dashboard/`). This extension
only finds or starts that server and hands its loopback URL to the app, so the
browser tab at `http://127.0.0.1:3460` and the canvas are one implementation.

## Open it

1. Build SCNS once: `npm run build` (the extension starts `dist/cli.js`).
2. Open this repository in the GitHub Copilot app (or run `copilot app` from the
   repository root). The app discovers `.github/extensions/*/extension.mjs` for
   the session's working directory.
3. In a session, ask: **"open the SCNS Broker Mesh canvas"** — or pick it under
   Customize → Canvas → Installed.

For a personal (every-repository) install, copy this directory to
`~/.copilot/extensions/scns-broker-canvas/` and tell it where SCNS lives: either
set `SCNS_REPO` in the environment the Copilot app runs under, or drop a
`config.json` next to the copied `extension.mjs`:

```json
{ "repoRoot": "C:\\repos\\scns" }
```

Inside the repository neither is needed — the extension resolves the root from
its own location (`.github/extensions/<name>/` → repository root).

## What the agent can do

| Action | Effect |
| --- | --- |
| `get_overview` | Fresh snapshot: supervisor, global broker, children with state/port/sessions/teams, totals, warnings |
| `list_sessions` | Sessions across brokers (optional `brokerId`) |
| `list_messages` | Recent inter-session messages with the delivered/read/disposition ladder |
| `send_message` | Send as the operator console: broadcast, direct (`receiverId`) or team (`teamId`) |
| `wake_project` | `stopped/idle` → respawn on the next supervisor tick |
| `reset_project` | Clear `failed` / operator-stopped so the supervisor respawns |
| `stop_project` | Operator stop — the supervisor shuts the child down and keeps it down |
| `remove_project` | Unregister a stopped/failed/registered project |
| `register_project` | Register an absolute path; a child broker is spawned for it |
| `refresh` | Re-sample every broker now |

Every action is a registry write or a broker REST call made by the dashboard
server; the extension holds no broker token and no SQLite handle.

## How it runs

- The dashboard server runs on the Node configured for SCNS (`SCNS_NODE` if set,
  otherwise `node` on `PATH`) so its ABI matches the repository's `better-sqlite3`
  build rather than the Copilot runtime's bundled Node.
- It is started with `--port 0 --json --exit-with-pid <extension pid>`, so it
  picks a free port, announces its URL on stdout, and exits by itself when the
  extension is gone (an extension the CLI kills cannot clean up after itself).
- An already-running dashboard (`~/.scns/run/meta-dashboard.json`, still
  answering `/api/ping`) is reused instead.
- If the server cannot start, the canvas shows the error and the fix instead of
  a blank panel.

## Troubleshooting

- **Canvas not listed** — the app only discovers project extensions for the
  session's working directory. Open this repository, start a new session.
- **"SCNS is not built"** — run `npm run build` in the repository root.
- **Brokers show as unreachable** — the server authenticates with
  `BROKER_TOKEN` (env) or `~/.scns/.internal-token`; make sure the extension
  process inherits the same token the brokers were started with.
- **Stop requested never settles** — the supervisor executing the stop must be
  built from a version that knows the `stop-operator` action; restart the
  meta-broker after upgrading.
