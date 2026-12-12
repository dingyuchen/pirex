// Runtime-reported account usage. No polling, local cost guesses or separate credentials.
export type Limit = { window: string; used: number; reset?: number };

function fields(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

export function accountLimits(agent: "claude" | "codex", info: unknown): Limit[] {
	const data = fields(info);
	const claude = agent === "claude";
	const windows = claude ? fields(data["unifiedWindows"]) : data;
	const labels: Record<string, string> = { five_hour: "5h", seven_day: "7d", seven_day_opus: "Opus 7d", seven_day_sonnet: "Sonnet 7d" };
	const keys = claude ? Object.keys(labels) : ["primary", "secondary"];
	return keys.flatMap(key => {
		const raw = fields(windows[key] ?? (claude && data["rateLimitType"] === key ? data : null));
		const value = raw[claude ? "utilization" : "usedPercent"];
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return [];
		const used = Math.round(value * (claude ? 100 : 1));
		const minutes = raw["windowDurationMins"];
		const window = labels[key] ?? (typeof minutes !== "number" ? key : minutes % 1440 === 0 ? minutes / 1440 + "d" : minutes % 60 === 0 ? minutes / 60 + "h" : minutes + "m");
		const reset = raw["resetsAt"];
		return [{ window, used, ...(typeof reset === "number" && Number.isFinite(reset) ? { reset } : {}) }];
	});
}
