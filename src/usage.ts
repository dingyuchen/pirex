// Read-only account queries. None of these start a turn, read chat history or reuse an earlier reading.
import { Effect, fromPromise, fromSync } from "./effect.ts";
import { commandOutput } from "./fsutil.ts";
import path from "node:path";
import { accountLimits, type Limit } from "./agents/limits.ts";
import { acpAgents } from "./agents/registry.ts";
import { aborted, type ModelChoice } from "./agents/types.ts";

export type UsageReport = { label: string; limits: Limit[]; note?: string };
type Reading = Omit<UsageReport, "label">;
const fields = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

function windowLimit(window: string, used: number, reset: unknown): Limit {
	const seconds = typeof reset === "string" ? Date.parse(reset) / 1000 : NaN;
	return { window, used: Math.round(used), ...(Number.isFinite(seconds) ? { reset: seconds } : {}) };
}

export function claudePlan(data: unknown): Reading {
	const raw = fields(data);
	const limits: Limit[] = [];
	const add = (window: string, value: unknown) => {
		const entry = fields(value);
		const used = entry["utilization"];
		if (typeof used === "number") limits.push(windowLimit(window, used, entry["resets_at"]));
	};
	add("5h", raw["five_hour"]);
	add("Week", raw["seven_day"]);
	add("Week OAuth apps", raw["seven_day_oauth_apps"]);
	for (const model of Array.isArray(raw["model_scoped"]) ? raw["model_scoped"] : []) {
		add("Week " + String(fields(model)["display_name"] ?? "model"), model);
	}
	for (const name of ["Opus", "Sonnet", "Cowork"]) {
		if (!limits.some(l => l.window === "Week " + name)) add("Week " + name, raw["seven_day_" + name.toLowerCase()]);
	}
	if (fields(raw["extra_usage"])["is_enabled"]) add("Extra", raw["extra_usage"]);
	return { limits };
}

export function codexPlan(data: unknown): Reading {
	const raw = fields(data);
	const buckets = { ...fields(raw["rateLimitsByLimitId"]) };
	if (!buckets["codex"] && raw["rateLimits"]) buckets["codex"] = raw["rateLimits"];
	const limits = Object.entries(buckets).flatMap(([id, bucket]) =>
		accountLimits("codex", bucket).map(limit => ({
			...limit,
			window: (id === "codex" ? "" : id + " · ") + (limit.window === "7d" ? "Week" : limit.window),
		})),
	);
	const credits = fields(raw["rateLimitResetCredits"])["availableCount"];
	const notes = [];
	if (raw["ordinaryUsageAllowed"] === false) notes.push("No included usage left");
	if (typeof credits === "number") notes.push(`Reset credits available: ${credits}`);
	return { limits, ...(notes.length ? { note: notes.join(" · ") } : {}) };
}

export function antigravityPlan(data: unknown): Reading {
	const command = fields(fields(data)["command"]);
	const groups = fields(command["data"])["groups"];
	if (command["name"] !== "usage" || !Array.isArray(groups)) throw new Error("Invalid quota response");
	const limits: Limit[] = [];
	for (const group of groups) {
		const buckets = fields(group)["buckets"];
		if (!Array.isArray(buckets)) continue;
		for (const bucket of buckets.map(fields)) {
			const left = bucket["remaining_fraction"];
			if (bucket["disabled"] || typeof left !== "number") continue;
			const name = String(fields(group)["name"] ?? "Models").replace(/ models$/i, "");
			const period = bucket["window"] === "weekly" ? "Week" : String(bucket["window"] ?? "Quota");
			limits.push(windowLimit(name + " · " + period, (1 - left) * 100, bucket["reset_time"]));
		}
	}
	return { limits };
}

export function queryUsage(
	providers: ModelChoice[],
	cwd: string,
	cancel: AbortSignal,
): Effect.Effect<UsageReport[], unknown> {
	return Effect.gen(function* () {
		const agents = yield* fromSync(() => acpAgents());
		return yield* Effect.forEach(
			providers,
			({ id, label }) => {
				const signal = AbortSignal.any([cancel, AbortSignal.timeout(15000)]);
				const command = agents.get(id);
				const read = Effect.gen(function* (): Effect.fn.Return<Reading, unknown> {
					if (signal.aborted) return yield* Effect.fail(signal.reason);
					if (id === "opencode") return { limits: [], note: "OpenCode does not report account quotas" };
					if (id === "claude") {
						const { claudeUsage } = yield* fromPromise(() => import("./agents/claude.ts"));
						return claudePlan(yield* claudeUsage(cwd, signal));
					}
					if (id === "codex") {
						const { codexUsage } = yield* fromPromise(() => import("./agents/codex.ts"));
						return codexPlan(yield* codexUsage(cwd, signal));
					}
					if (command && path.basename(command.command) === "agy") {
						const proc = yield* fromSync(() =>
							Bun.spawn([command.command, "usage", "--json"], {
								cwd,
								stdin: "ignore",
								stdout: "pipe",
								stderr: "pipe",
								signal,
								env: { ...process.env, ...command.env },
							}),
						);
						const { stdout, stderr, ok } = yield* commandOutput(proc);
						if (signal.aborted) return yield* Effect.fail(signal.reason);
						if (!ok) {
							return yield* Effect.fail(
								new Error(stderr.trim() || `agy usage failed (${proc.signalCode ?? `code ${proc.exitCode}`})`),
							);
						}
						return yield* fromSync(() => antigravityPlan(JSON.parse(stdout)));
					}
					return { limits: [], note: "Account quotas unavailable over ACP" };
				});
				return Effect.match(Effect.raceFirst(read, aborted(signal)), {
					onSuccess: result => ({ label, ...result }),
					onFailure: () => ({
						label,
						limits: [],
						note: signal.aborted ? "Usage query timed out" : "Unable to read usage · check CLI login and version",
					}),
				});
			},
			{ concurrency: "unbounded" },
		);
	});
}
