// Bun's test runner consumes CLI flags. Forward --keep to the Rex fixture explicitly.
const child = Bun.spawn([process.execPath, "test", "--timeout", "120000", "./test/acceptance.ts"], {
	env: { ...process.env, PIREX_ACCEPTANCE_KEEP: process.argv.includes("--keep") ? "1" : "0" },
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exitCode = await child.exited;
