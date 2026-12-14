// Runtime-reported account usage. No polling, local cost guesses or separate credentials.
export type Limit = { window: string; used: number; reset?: number };

function fields(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function accountLimits(agent: "claude" | "codex", info: unknown): Limit[] {
	const data = fields(info);
	const claude = agent === "claude";
	const windows = claude ? fields(data["unifiedWindows"]) : data;
	const labels: Record<string, string> = {
		five_hour: "5h",
		seven_day: "7d",
		seven_day_opus: "Opus 7d",
		seven_day_sonnet: "Sonnet 7d",
	};
	const keys = claude ? Object.keys(labels) : ["primary", "secondary"];
	return keys.flatMap(key => {
		const raw = fields(windows[key] ?? (claude && data["rateLimitType"] === key ? data : null));
		const value = raw[claude ? "utilization" : "usedPercent"];
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return [];
		const used = Math.round(value * (claude ? 100 : 1));
		const minutes = raw["windowDurationMins"];
		const window =
			labels[key] ??
			(typeof minutes !== "number"
				? key
				: minutes % 1440 === 0
					? minutes / 1440 + "d"
					: minutes % 60 === 0
						? minutes / 60 + "h"
						: minutes + "m");
		const reset = raw["resetsAt"];
		return [{ window, used, ...(typeof reset === "number" && Number.isFinite(reset) ? { reset } : {}) }];
	});
}

/**
 * Parse Codex rate-limit payloads (`account/rateLimits/updated` or `account/rateLimits/read`), reading both
 * `rateLimits` and `rateLimitsByLimitId` buckets (or a direct snapshot).
 */
export function codexLimits(info: unknown): Limit[] {
	const raw = fields(info);
	const byId = fields(raw["rateLimitsByLimitId"]);
	const buckets = new Map<string, Limit[]>();
	const add = (id: string, bucket: unknown): void => {
		if (buckets.has(id)) return;
		const parsed = accountLimits("codex", bucket);
		if (parsed.length) buckets.set(id, parsed);
	};
	if ("codex" in byId) add("codex", byId["codex"]);
	if (raw["rateLimits"] && typeof raw["rateLimits"] === "object") {
		const top = fields(raw["rateLimits"]);
		const id = typeof top["limitId"] === "string" && top["limitId"] ? top["limitId"] : "codex";
		add(id, raw["rateLimits"]);
	}
	for (const [id, bucket] of Object.entries(byId)) add(id, bucket);
	if (!buckets.size) return accountLimits("codex", info);
	const ordered = buckets.has("codex")
		? ([["codex", buckets.get("codex")!] as const, ...[...buckets.entries()].filter(([id]) => id !== "codex")] as const)
		: [...buckets.entries()];
	return ordered.flatMap(([id, limits]) =>
		limits.map(limit => ({
			...limit,
			window: id === "codex" ? limit.window : `${id} · ${limit.window}`,
		})),
	);
}

/**
 * When the exhausted usage windows reset (Unix seconds): the latest future reset among windows at 100%. Undefined when
 * no window is exhausted or none says when it resets, so a limit that is not the account's is never waited out.
 */
export function exhaustedReset(limits: readonly Limit[], now = Date.now()): number | undefined {
	const resets = limits
		.filter(limit => limit.used >= 100 && limit.reset !== undefined && limit.reset * 1000 > now)
		.map(limit => limit.reset ?? 0);
	return resets.length ? Math.max(...resets) : undefined;
}
