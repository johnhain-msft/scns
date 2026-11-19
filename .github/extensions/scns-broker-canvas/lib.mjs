// SCNS Broker Mesh canvas — SDK-free helpers.
//
// Everything that can be exercised without a Copilot runtime lives here, so the
// unit tests under test/unit/copilot-extension/ can import it directly. The
// entry point (extension.mjs) only wires these to `createCanvas`.
//
// Design constraint worth stating: the extension runs under the Copilot app's
// own Node runtime, whose ABI may not match the better-sqlite3 build in this
// repo. The dashboard server therefore runs as a SEPARATE process on the Node
// binary from `SCNS_NODE` (or `node` on `PATH`), and this module talks to it
// over loopback HTTP. The canvas is "find or start that server, then hand its
// URL to the host".
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CANVAS_ID = "scns-broker-mesh";
export const DASHBOARD_TITLE = "SCNS Broker Mesh";
export const TABS = ["overview", "brokers", "sessions", "messages", "activity"];

/**
 * Where the SCNS checkout is. Inside the repository that is three levels up
 * from `.github/extensions/<name>/`. A copy installed under
 * `~/.copilot/extensions/` says so explicitly: `SCNS_REPO` in the environment,
 * or a `config.json` beside the extension with `{ "repoRoot": "..." }`.
 */
export function repoRootFrom(importMetaUrl, { env = process.env, read = readFileSync, exists = existsSync } = {}) {
	if (env.SCNS_REPO && env.SCNS_REPO.trim() !== "") return path.resolve(env.SCNS_REPO.trim());
	const here = path.dirname(fileURLToPath(importMetaUrl));
	const configPath = path.join(here, "config.json");
	if (exists(configPath)) {
		try {
			const config = JSON.parse(read(configPath, "utf8"));
			if (config && typeof config.repoRoot === "string" && config.repoRoot.trim() !== "") {
				return path.resolve(config.repoRoot.trim());
			}
		} catch {
			/* malformed config → fall through to the in-repo default */
		}
	}
	return path.resolve(here, "..", "..", "..");
}

export function scnsHomeFrom(env = process.env) {
	const override = env.SCNS_HOME;
	return override && override.trim() !== "" ? override : homedir();
}

export function announcePathFor(home) {
	return path.join(home, ".scns", "run", "meta-dashboard.json");
}

/**
 * Candidate Node binaries, most specific first. `SCNS_NODE` wins when set and
 * present on disk; otherwise `resolveNodeBinary` falls back to `node` on `PATH`.
 */
export function nodeCandidates({ env = process.env } = {}) {
	const list = [];
	if (env.SCNS_NODE && env.SCNS_NODE.trim() !== "") list.push(env.SCNS_NODE.trim());
	return list;
}

export function resolveNodeBinary({
	env = process.env,
	exists = existsSync,
} = {}) {
	for (const candidate of nodeCandidates({ env })) {
		if (exists(candidate)) return candidate;
	}
	return "node";
}

const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/i;

/** The `--json` announcement line `scns meta-dashboard serve` prints, or null. */
export function parseAnnouncement(line) {
	let parsed;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	if (parsed.event !== "listening" || typeof parsed.url !== "string") return null;
	if (!LOOPBACK_URL.test(parsed.url)) return null;
	return parsed;
}

export async function pingDashboard(url, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
	try {
		const res = await fetchImpl(new URL("/api/ping", url), {
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return null;
		const body = await res.json();
		return body && body.ok === true && body.name === "scns-meta-dashboard" ? body : null;
	} catch {
		return null;
	}
}

/**
 * A dashboard another process already started (the user's own `scns
 * meta-dashboard serve`, or an earlier extension instance) announces itself at
 * `announcePath`. Reuse it when it still answers; a stale file is ignored.
 */
export async function findAnnouncedDashboard({
	announcePath,
	fetchImpl = fetch,
	read = readFileSync,
	exists = existsSync,
}) {
	if (!exists(announcePath)) return null;
	let record;
	try {
		record = JSON.parse(read(announcePath, "utf8"));
	} catch {
		return null;
	}
	if (!record || typeof record.url !== "string" || !LOOPBACK_URL.test(record.url)) return null;
	return (await pingDashboard(record.url, { fetchImpl })) ? record.url : null;
}

/**
 * Start `scns meta-dashboard serve --port 0 --json` and resolve with its URL
 * once it announces. Rejects with the stderr tail when the process exits or
 * stays silent past `timeoutMs` — the canvas shows that text, so make it useful.
 */
export function spawnDashboard({
	repoRoot,
	node,
	env = process.env,
	spawnImpl = spawn,
	timeoutMs = 30_000,
	parentPid = process.pid,
	exists = existsSync,
	extraArgs = [],
}) {
	const cli = path.join(repoRoot, "dist", "cli.js");
	if (!exists(cli)) {
		return Promise.reject(
			new Error(`SCNS is not built (${cli} is missing). Run \`npm run build\` in ${repoRoot}.`),
		);
	}
	const args = [
		cli,
		"meta-dashboard",
		"serve",
		"--port",
		"0",
		"--json",
		"--exit-with-pid",
		String(parentPid),
		...extraArgs,
	];
	return new Promise((resolve, reject) => {
		let child;
		try {
			child = spawnImpl(node, args, {
				cwd: repoRoot,
				env,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (err) {
			reject(new Error(`could not start ${node}: ${err.message}`));
			return;
		}
		let settled = false;
		let stdoutBuf = "";
		const stderrTail = [];
		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn(value);
		};
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				/* already gone */
			}
			finish(
				reject,
				new Error(
					`dashboard did not announce within ${timeoutMs}ms${stderrTail.length ? `: ${stderrTail.join(" ").slice(-400)}` : ""}`,
				),
			);
		}, timeoutMs);
		child.stdout?.on("data", (chunk) => {
			stdoutBuf += chunk.toString("utf8");
			let nl;
			while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
				const line = stdoutBuf.slice(0, nl).trim();
				stdoutBuf = stdoutBuf.slice(nl + 1);
				const announcement = parseAnnouncement(line);
				if (announcement) finish(resolve, { url: announcement.url, port: announcement.port, child });
			}
		});
		child.stderr?.on("data", (chunk) => {
			stderrTail.push(chunk.toString("utf8"));
			if (stderrTail.length > 20) stderrTail.shift();
		});
		child.on("error", (err) => finish(reject, new Error(`could not start ${node}: ${err.message}`)));
		child.on("exit", (code, signal) =>
			finish(
				reject,
				new Error(
					`dashboard exited before announcing (code ${code ?? "null"}, signal ${signal ?? "null"})${stderrTail.length ? `: ${stderrTail.join(" ").slice(-400)}` : ""}`,
				),
			),
		);
	});
}

/**
 * Find-or-start, memoised. One dashboard per extension process; concurrent
 * `open`s share the same in-flight start.
 */
export function createDashboardLauncher({
	repoRoot,
	env = process.env,
	fetchImpl = fetch,
	spawnImpl = spawn,
	exists = existsSync,
	read = readFileSync,
	announcePath = announcePathFor(scnsHomeFrom(env)),
	node = resolveNodeBinary({ env, exists }),
	parentPid = process.pid,
	log = () => {},
}) {
	let current = null; // { url, spawned, child }
	let starting = null;

	async function start() {
		const announced = await findAnnouncedDashboard({ announcePath, fetchImpl, read, exists });
		if (announced) {
			log(`reusing dashboard at ${announced}`);
			return { url: announced, spawned: false, child: null };
		}
		log(`starting dashboard with ${node} in ${repoRoot}`);
		const { url, child } = await spawnDashboard({
			repoRoot,
			node,
			env,
			spawnImpl,
			parentPid,
			exists,
		});
		child.on("exit", () => {
			if (current && current.child === child) current = null;
		});
		return { url, spawned: true, child };
	}

	return {
		current: () => current,
		async ensureRunning() {
			if (current && (await pingDashboard(current.url, { fetchImpl }))) return current;
			current = null;
			if (!starting) {
				starting = start()
					.then((entry) => {
						current = entry;
						return entry;
					})
					.finally(() => {
						starting = null;
					});
			}
			return starting;
		},
		async stopIfSpawned() {
			if (current && current.spawned && current.child) {
				try {
					current.child.kill();
				} catch {
					/* already gone */
				}
			}
			current = null;
		},
	};
}

/** Thin client over the dashboard's JSON API — what the agent actions call. */
export function createDashboardApi(url, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
	const base = url.replace(/\/+$/, "");
	async function call(pathname, { method = "GET", body } = {}) {
		const headers = { Accept: "application/json" };
		if (body !== undefined) headers["Content-Type"] = "application/json";
		const res = await fetchImpl(`${base}${pathname}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
		const text = await res.text();
		let data = null;
		try {
			data = text ? JSON.parse(text) : null;
		} catch {
			data = { error: text };
		}
		if (!res.ok) {
			throw new Error((data && (data.detail || data.error)) || `HTTP ${res.status} from ${pathname}`);
		}
		return data;
	}
	const enc = encodeURIComponent;
	return {
		ping: () => call("/api/ping"),
		overview: ({ fresh = false } = {}) => call(`/api/overview${fresh ? "?fresh=1" : ""}`),
		activity: (limit = 100) => call(`/api/activity?limit=${enc(String(limit))}`),
		brokerMessages: (brokerId, { limit = 200, since = "all" } = {}) =>
			call(`/api/brokers/${enc(brokerId)}/messages?limit=${enc(String(limit))}&since=${enc(since)}`),
		action: (brokerId, verb) => call(`/api/brokers/${enc(brokerId)}/${enc(verb)}`, { method: "POST", body: {} }),
		register: ({ path: projectPath, port = null, autonomyLevel = null }) =>
			call("/api/projects", { method: "POST", body: { path: projectPath, port, autonomyLevel } }),
		send: (brokerId, { receiverId = null, teamId = null, content }) =>
			call(`/api/brokers/${enc(brokerId)}/messages`, {
				method: "POST",
				body: { receiverId, teamId, content },
			}),
		refresh: () => call("/api/refresh", { method: "POST", body: {} }),
	};
}

function ago(ms) {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return "unknown";
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s ago`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.round(m / 60);
	if (h < 48) return `${h}h ago`;
	return `${Math.round(h / 24)}d ago`;
}

function brokerSummary(b) {
	return {
		id: b.id,
		label: b.label,
		state: b.state,
		severity: b.severity,
		port: b.port,
		url: b.url,
		projectRoot: b.projectRoot,
		reachable: b.health.reachable,
		uptimeSeconds: b.health.uptimeSeconds,
		pid: b.health.pid ?? (b.registry ? b.registry.childPid : null),
		idleForSeconds: b.health.lastRequestAgeSeconds,
		stoppedReason: b.registry ? b.registry.stoppedReason : null,
		lastError: b.registry ? b.registry.lastError : null,
		sessions: b.sessions
			.filter((s) => !s.isOperator)
			.map((s) => ({
				id: s.id,
				status: s.status,
				purpose: s.purpose,
				workingDir: s.workingDir,
				heartbeat: ago(s.heartbeatAgeMs),
				team: s.team ? `${s.team.name} (${s.team.role})` : null,
			})),
		teams: b.teams.map((t) => ({ id: t.id, name: t.name })),
		messageCount: b.messages.length,
		notes: b.notes,
	};
}

/** The compact shape the agent reads — brokers, sessions, roll-ups. */
export function summarizeOverview(o) {
	return {
		generatedAt: o.generatedAt,
		supervisor: { alive: o.supervisor.alive, pid: o.supervisor.pid, registry: o.supervisor.registryPath },
		global: brokerSummary(o.global),
		children: o.children.map(brokerSummary),
		totals: o.totals,
		warnings: o.warnings,
	};
}

/** Messages across brokers (or one), newest first, trimmed for an agent. */
export function summarizeMessages(o, { brokerId = null, limit = 50 } = {}) {
	const brokers = [o.global, ...o.children].filter((b) => !brokerId || b.id === brokerId);
	const nameOn = (b, id) => {
		if (!id) return null;
		const s = b.sessions.find((x) => x.id === id);
		return s && s.isOperator ? "operator" : id;
	};
	return brokers
		.flatMap((b) =>
			b.messages.map((m) => ({
				brokerId: b.id,
				broker: b.label,
				id: m.id,
				from: nameOn(b, m.senderId) ?? "?",
				to: m.receiverId ? nameOn(b, m.receiverId) : m.teamId ? `team:${m.teamId}` : "everyone",
				content: m.content.length > 300 ? `${m.content.slice(0, 299)}…` : m.content,
				createdAt: m.createdAt,
				age: ago(m.ageMs),
				delivered: Boolean(m.deliveredAt),
				read: Boolean(m.readAt),
				disposition: m.disposition,
			})),
		)
		.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
		.slice(0, limit);
}

/** Deep-link into a tab when the agent asks for one. */
export function canvasUrl(baseUrl, input) {
	const base = baseUrl.replace(/\/+$/, "");
	const tab = input && typeof input.tab === "string" && TABS.includes(input.tab) ? input.tab : null;
	return tab ? `${base}/#${tab}` : `${base}/`;
}

const esc = (v) =>
	String(v ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");

/**
 * When the dashboard cannot start, the canvas still needs SOMETHING to show —
 * a blank panel tells the user nothing. This serves the error and the fix.
 */
export function startFallbackPage(message, { host = "127.0.0.1", repoRoot = "" } = {}) {
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(DASHBOARD_TITLE)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;color:#0b0b0b;background:#fcfcfb}@media(prefers-color-scheme:dark){body{color:#f0efec;background:#1a1a19}}
pre{white-space:pre-wrap;padding:10px;border:1px solid #88888855;border-radius:8px}code{font-family:ui-monospace,Consolas,monospace}</style></head>
<body><h1>${esc(DASHBOARD_TITLE)} is unavailable</h1><p>The dashboard server could not be started from this extension.</p><pre>${esc(message)}</pre>
<p>To fix: build SCNS (<code>npm run build</code>${repoRoot ? ` in <code>${esc(repoRoot)}</code>` : ""}) or start the server yourself with <code>node dist/cli.js meta-dashboard serve</code>, then reopen the canvas.</p></body></html>`;
	return new Promise((resolve, reject) => {
		const server = createServer((req, res) => {
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
			});
			res.end(html);
		});
		server.once("error", reject);
		server.listen(0, host, () => {
			const { port } = server.address();
			resolve({
				url: `http://${host}:${port}/`,
				close: () => new Promise((r) => server.close(() => r())),
			});
		});
	});
}
