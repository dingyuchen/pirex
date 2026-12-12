// The pieces of `pirex doctor` that need no processes: version ranges and the text report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, formatReport, outsideRange, parseVersion, TESTED_VERSIONS } from "../src/doctor.js";

test("versions are compared numerically and placed against a tested range", () => {
	assert.equal(parseVersion("codex-cli 0.177.1"), "0.177.1");
	assert.equal(parseVersion("2.1.346 (Claude Code)"), "2.1.346");
	assert.equal(parseVersion("no version"), undefined);
	assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
	assert.ok(compareVersions("2.1.341", "2.1.346") < 0);
	assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
	const range = { min: "1.2.0", below: "2.0.0" };
	assert.equal(outsideRange("1.2.0", range), undefined);
	assert.equal(outsideRange("1.99.99", range), undefined);
	assert.match(outsideRange("1.1.9", range) ?? "", /^older than tested/);
	assert.match(outsideRange("2.0.0", range) ?? "", /^newer than tested/);
	assert.equal(outsideRange("99.0.0", { min: "1.0.0" }), undefined);
	// Every tested range is well formed.
	for (const tested of Object.values(TESTED_VERSIONS)) {
		assert.ok(parseVersion(tested.min));
		if ("below" in tested) assert.ok(compareVersions(tested.below, tested.min) > 0);
	}
});

test("the report lines up its checks, gives a fix for each problem, and counts them", () => {
	const text = formatReport({
		ok: false,
		checks: [
			{ name: "runtime", status: "ok", detail: "Node.js 26.14.0 with FFI" },
			{ name: "rex server", status: "fail", detail: "not reachable", fix: "start Rex" },
			{ name: "git", status: "warn", detail: ".pirex/ is not ignored", fix: "exclude it" },
		],
	});
	assert.equal(
		text,
		[
			"✓ runtime     Node.js 26.14.0 with FFI",
			"✗ rex server  not reachable",
			"              fix: start Rex",
			"⚠ git         .pirex/ is not ignored",
			"              fix: exclude it",
			"",
			"1 problem, 1 warning",
		].join("\n"),
	);
});
