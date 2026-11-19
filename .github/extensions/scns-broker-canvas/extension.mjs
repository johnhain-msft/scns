// SCNS Broker Mesh — GitHub Copilot app canvas.
//
// Project-scoped canvas extension (discovered from .github/extensions/ when a
// Copilot session's working directory is this repository). It embeds the SCNS
// meta-dashboard — the global broker, the meta-broker supervisor, every child
// broker, their sessions and the messages between them — and exposes the same
// operator controls to the agent as canvas actions.
//
// The view itself is `scns meta-dashboard serve` (src/meta-dashboard/). This
// file finds a running instance or starts one, hands its loopback URL to the
// host, and maps agent actions onto its JSON API. No UI lives here.
import { createCanvas, joinSession } from "@github/copilot-sdk/extension";
import {
	CANVAS_ID,
	DASHBOARD_TITLE,
	TABS,
	canvasUrl,
	createDashboardApi,
	createDashboardLauncher,
	repoRootFrom,
	startFallbackPage,
	summarizeMessages,
	summarizeOverview,
} from "./lib.mjs";

const repoRoot = repoRootFrom(import.meta.url);
const launcher = createDashboardLauncher({
	repoRoot,
	log: (text) => console.error(`[scns-broker-canvas] ${text}`),
});
/** instanceId → url, so onClose can tell when the last panel is gone. */
const instances = new Map();
let fallback = null;

async function dashboard() {
	const { url } = await launcher.ensureRunning();
	return { url, api: createDashboardApi(url) };
}

function requireString(input, key) {
	const value = input && typeof input[key] === "string" ? input[key].trim() : "";
	if (value === "") throw new Error(`${key} is required`);
	return value;
}

const projectIdSchema = {
	type: "object",
	properties: {
		projectId: {
			type: "string",
			description: "Registry project id, e.g. 'alpha-aaaaaaaa' (see get_overview).",
		},
	},
	required: ["projectId"],
	additionalProperties: false,
};

const session = await joinSession({
	canvases: [
		createCanvas({
			id: CANVAS_ID,
			displayName: DASHBOARD_TITLE,
			description:
				"Live map of the SCNS global broker, meta-broker supervisor and every child broker — sessions, teams and the messages between them — with wake, reset, stop, register and send controls.",
			inputSchema: {
				type: "object",
				properties: {
					tab: {
						type: "string",
						enum: TABS,
						description: "Tab to open on (default overview).",
					},
				},
				additionalProperties: false,
			},
			actions: [
				{
					name: "get_overview",
					description:
						"Fresh snapshot of the whole broker mesh: supervisor liveness, the global broker, every child broker with state/port/sessions/teams, message counts, warnings.",
					handler: async () => summarizeOverview(await (await dashboard()).api.overview({ fresh: true })),
				},
				{
					name: "list_sessions",
					description: "Sessions across all brokers, or on one broker (brokerId = 'global' or a project id).",
					inputSchema: {
						type: "object",
						properties: { brokerId: { type: "string" } },
						additionalProperties: false,
					},
					handler: async (ctx) => {
						const o = summarizeOverview(await (await dashboard()).api.overview({ fresh: true }));
						const wanted = ctx.input && typeof ctx.input.brokerId === "string" ? ctx.input.brokerId : null;
						return [o.global, ...o.children]
							.filter((b) => !wanted || b.id === wanted)
							.flatMap((b) => b.sessions.map((s) => ({ brokerId: b.id, broker: b.label, ...s })));
					},
				},
				{
					name: "list_messages",
					description:
						"Recent messages between sessions, newest first, across all brokers or on one (brokerId). Each row has from, to ('everyone' for a broadcast), content, age and the delivered/read/disposition ladder.",
					inputSchema: {
						type: "object",
						properties: {
							brokerId: { type: "string" },
							limit: { type: "integer", minimum: 1, maximum: 200 },
						},
						additionalProperties: false,
					},
					handler: async (ctx) => {
						const o = await (await dashboard()).api.overview({ fresh: true });
						return summarizeMessages(o, {
							brokerId: ctx.input && typeof ctx.input.brokerId === "string" ? ctx.input.brokerId : null,
							limit: ctx.input && Number.isInteger(ctx.input.limit) ? ctx.input.limit : 50,
						});
					},
				},
				{
					name: "send_message",
					description:
						"Send a message as the operator console through a broker. Omit receiverId and teamId to broadcast to every session on that broker; set receiverId for one session, or teamId to post into a team channel.",
					inputSchema: {
						type: "object",
						properties: {
							brokerId: { type: "string", description: "'global' or a project id" },
							content: { type: "string" },
							receiverId: { type: "string" },
							teamId: { type: "string" },
						},
						required: ["brokerId", "content"],
						additionalProperties: false,
					},
					handler: async (ctx) => {
						const brokerId = requireString(ctx.input, "brokerId");
						const content = requireString(ctx.input, "content");
						const receiverId =
							ctx.input && typeof ctx.input.receiverId === "string" ? ctx.input.receiverId : null;
						const teamId = ctx.input && typeof ctx.input.teamId === "string" ? ctx.input.teamId : null;
						return (await dashboard()).api.send(brokerId, { receiverId, teamId, content });
					},
				},
				{
					name: "wake_project",
					description: "Wake an idle-parked child broker (stopped/idle → spawned on the supervisor's next tick).",
					inputSchema: projectIdSchema,
					handler: async (ctx) => (await dashboard()).api.action(requireString(ctx.input, "projectId"), "wake"),
				},
				{
					name: "reset_project",
					description: "Clear a failed or operator-stopped child so the supervisor respawns it.",
					inputSchema: projectIdSchema,
					handler: async (ctx) => (await dashboard()).api.action(requireString(ctx.input, "projectId"), "reset"),
				},
				{
					name: "stop_project",
					description:
						"Operator stop: the supervisor shuts the child broker down on its next tick and keeps it down until reset_project.",
					inputSchema: projectIdSchema,
					handler: async (ctx) => (await dashboard()).api.action(requireString(ctx.input, "projectId"), "stop"),
				},
				{
					name: "remove_project",
					description: "Remove a stopped/failed/registered project from the registry (its database stays on disk).",
					inputSchema: projectIdSchema,
					handler: async (ctx) => (await dashboard()).api.action(requireString(ctx.input, "projectId"), "remove"),
				},
				{
					name: "register_project",
					description:
						"Register an absolute directory path so the meta-broker spawns a dedicated child broker for it.",
					inputSchema: {
						type: "object",
						properties: {
							path: { type: "string" },
							port: { type: "integer", minimum: 1, maximum: 65535 },
						},
						required: ["path"],
						additionalProperties: false,
					},
					handler: async (ctx) =>
						(await dashboard()).api.register({
							path: requireString(ctx.input, "path"),
							port: ctx.input && Number.isInteger(ctx.input.port) ? ctx.input.port : null,
						}),
				},
				{
					name: "refresh",
					description: "Force the dashboard to re-sample every broker now and push the result to open panels.",
					handler: async () => summarizeOverview(await (await dashboard()).api.refresh()),
				},
			],
			open: async (ctx) => {
				try {
					const { url } = await launcher.ensureRunning();
					instances.set(ctx.instanceId, url);
					return { url: canvasUrl(url, ctx.input), title: DASHBOARD_TITLE, status: "Live" };
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					console.error(`[scns-broker-canvas] dashboard unavailable: ${message}`);
					if (!fallback) fallback = await startFallbackPage(message, { repoRoot });
					instances.set(ctx.instanceId, fallback.url);
					return { url: fallback.url, title: DASHBOARD_TITLE, status: "Unavailable" };
				}
			},
			onClose: async (ctx) => {
				instances.delete(ctx.instanceId);
				// The dashboard process stays up for this extension's lifetime (it
				// watches our pid and exits with us), so reopening is instant.
			},
		}),
	],
});

try {
	await session.log(`${DASHBOARD_TITLE} canvas ready — repository ${repoRoot}`, {
		level: "info",
		ephemeral: true,
	});
} catch {
	/* logging is best-effort */
}
