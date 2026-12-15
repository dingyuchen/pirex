import assert from "node:assert/strict";
import { test } from "bun:test";
import { accountLimits, codexLimits, exhaustedReset } from "../src/agents/limits.ts";

test("Claude unified windows map to labelled percentages in a fixed order", () => {
	const info = {
		unifiedWindows: {
			seven_day_sonnet: { utilization: 0.1 },
			five_hour: { utilization: 0.426, resetsAt: 1_700_000_000 },
			seven_day: { utilization: 1, resetsAt: 1_700_500_000 },
			seven_day_opus: { utilization: 0 },
			unknown_window: { utilization: 0.5 },
		},
	};
	assert.deepEqual(accountLimits("claude", info), [
		{ window: "5h", used: 43, reset: 1_700_000_000 },
		{ window: "7d", used: 100, reset: 1_700_500_000 },
		{ window: "Opus 7d", used: 0 },
		{ window: "Sonnet 7d", used: 10 },
	]);
});

test("Claude falls back to the top-level window named by rateLimitType", () => {
	assert.deepEqual(accountLimits("claude", { rateLimitType: "seven_day_opus", utilization: 0.5, resetsAt: 42 }), [
		{ window: "Opus 7d", used: 50, reset: 42 },
	]);
	// A unified window takes precedence over the top-level fallback.
	assert.deepEqual(
		accountLimits("claude", {
			rateLimitType: "five_hour",
			utilization: 0.9,
			unifiedWindows: { five_hour: { utilization: 0.2 } },
		}),
		[{ window: "5h", used: 20 }],
	);
	assert.deepEqual(accountLimits("claude", { rateLimitType: "other", utilization: 0.5 }), []);
});

test("Codex primary and secondary windows are labelled from their durations", () => {
	assert.deepEqual(
		accountLimits("codex", {
			primary: { usedPercent: 12.6, windowDurationMins: 300, resetsAt: 100 },
			secondary: { usedPercent: 80, windowDurationMins: 10080 },
		}),
		[
			{ window: "5h", used: 13, reset: 100 },
			{ window: "7d", used: 80 },
		],
	);
	assert.deepEqual(
		accountLimits("codex", {
			primary: { usedPercent: 1, windowDurationMins: 45 },
			secondary: { usedPercent: 2 },
		}),
		[
			{ window: "45m", used: 1 },
			{ window: "secondary", used: 2 },
		],
	);
	assert.deepEqual(accountLimits("codex", { primary: { usedPercent: 3, windowDurationMins: "300" } }), [
		{ window: "primary", used: 3 },
	]);
});

test("malformed inputs yield no limits", () => {
	for (const info of [undefined, null, "x", 5, [], {}]) {
		assert.deepEqual(accountLimits("claude", info), []);
		assert.deepEqual(accountLimits("codex", info), []);
	}
	assert.deepEqual(accountLimits("claude", { unifiedWindows: "bad" }), []);
	assert.deepEqual(accountLimits("claude", { unifiedWindows: { five_hour: null, seven_day: "x" } }), []);
	for (const bad of [-0.1, Number.NaN, Number.POSITIVE_INFINITY, "0.5", null]) {
		assert.deepEqual(accountLimits("claude", { unifiedWindows: { five_hour: { utilization: bad } } }), []);
		assert.deepEqual(accountLimits("codex", { primary: { usedPercent: bad } }), []);
	}
	// Claude fields are not read for Codex and vice versa.
	assert.deepEqual(accountLimits("codex", { primary: { utilization: 0.5 } }), []);
	assert.deepEqual(accountLimits("claude", { unifiedWindows: { five_hour: { usedPercent: 50 } } }), []);
});

test("resets are kept only when they are finite numbers", () => {
	for (const reset of ["123", Number.NaN, Number.POSITIVE_INFINITY, null]) {
		assert.deepEqual(
			accountLimits("claude", { unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: reset } } }),
			[{ window: "5h", used: 30 }],
		);
		assert.deepEqual(
			accountLimits("codex", { primary: { usedPercent: 30, windowDurationMins: 60, resetsAt: reset } }),
			[{ window: "1h", used: 30 }],
		);
	}
	assert.deepEqual(accountLimits("codex", { primary: { usedPercent: 0, windowDurationMins: 1440, resetsAt: 0 } }), [
		{ window: "1d", used: 0, reset: 0 },
	]);
});

test("codexLimits reads both rateLimits and rateLimitsByLimitId without duplicating codex", () => {
	const main = { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_000 } };
	const modelBucket = { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2_000 } };
	assert.deepEqual(codexLimits({ rateLimits: main }), [{ window: "5h", used: 40, reset: 1_000 }]);
	assert.deepEqual(codexLimits({ rateLimits: main, rateLimitsByLimitId: { codex: main, codex_spark: modelBucket } }), [
		{ window: "5h", used: 40, reset: 1_000 },
		{ window: "codex_spark · 5h", used: 100, reset: 2_000 },
	]);
	assert.equal(
		exhaustedReset(
			codexLimits({ rateLimits: main, rateLimitsByLimitId: { codex: main, codex_spark: modelBucket } }),
			500 * 1000,
		),
		2_000,
	);
	// A custom limitId on top-level rateLimits is kept alongside rateLimitsByLimitId.codex, with codex ordered first.
	assert.deepEqual(
		codexLimits({
			rateLimits: { limitId: "codex_spark", ...modelBucket },
			rateLimitsByLimitId: { codex: main },
		}),
		[
			{ window: "5h", used: 40, reset: 1_000 },
			{ window: "codex_spark · 5h", used: 100, reset: 2_000 },
		],
	);
	// Null rateLimits falls through to rateLimitsByLimitId, and direct snapshots still work.
	assert.deepEqual(codexLimits({ rateLimits: null, rateLimitsByLimitId: { codex_spark: modelBucket } }), [
		{ window: "codex_spark · 5h", used: 100, reset: 2_000 },
	]);
	assert.deepEqual(codexLimits(main), [{ window: "5h", used: 40, reset: 1_000 }]);
	assert.deepEqual(codexLimits(null), []);
});
