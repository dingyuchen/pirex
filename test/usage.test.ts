import assert from "node:assert/strict";
import { test } from "bun:test";
import { antigravityPlan, claudePlan, codexPlan } from "../src/usage.js";
import { usageLines } from "../src/tui-usage.js";

test("live usage separates account windows, model scopes and reset credits", () => {
	const iso = "2026-12-12T08:00:00Z";
	const reset = Date.parse(iso) / 1000;
	assert.deepEqual(
		claudePlan({
			five_hour: { utilization: 25, resets_at: iso },
			model_scoped: [{ display_name: "Opus", utilization: 13 }],
			seven_day_opus: { utilization: 13 },
			extra_usage: { is_enabled: false, utilization: 10 },
		}).limits,
		[
			{ window: "5h", used: 25, reset },
			{ window: "Week Opus", used: 13 },
		],
	);
	const rateLimits = { primary: { usedPercent: 36, windowDurationMins: 300, resetsAt: reset } };
	assert.deepEqual(
		codexPlan({ rateLimits, rateLimitsByLimitId: { codex: rateLimits }, rateLimitResetCredits: { availableCount: 2 } }),
		{ limits: [{ window: "5h", used: 36, reset }], note: "Reset credits available: 2" },
	);
	const plan = antigravityPlan({
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini Models",
						buckets: [
							{ window: "weekly", remaining_fraction: 0.83, reset_time: iso },
							{ window: "5h", disabled: true, remaining_fraction: 1 },
						],
					},
					{ name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0 }] },
				],
			},
		},
	});
	assert.deepEqual(plan.limits, [
		{ window: "Gemini · Week", used: 17, reset },
		{ window: "Claude and GPT · 5h", used: 100 },
	]);
	for (const width of [48, 100]) {
		const lines = usageLines([{ label: "Antigravity", ...plan }], width, (reset - 3600) * 1000);
		const text = lines.map(line => line.map(s => s.text).join("")).join("\n");
		assert.match(text, /83% left/);
		assert.match(text, /in 1h 0m/);
		assert.match(text, /0% left/);
	}
});
