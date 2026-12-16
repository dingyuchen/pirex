import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import { test } from "bun:test";
import type { HostClipboardService, RendererClipboardBoundary } from "@opentui/core";
import { copyText } from "../../src/tui/selection.ts";

function clipboard(remote: boolean, native = true, osc = true) {
	const writes: string[] = [];
	const host: HostClipboardService = {
		maxWriteBytes: 1024,
		async read() {
			return { status: "empty" };
		},
		async clear() {
			return { status: "unsupported" };
		},
		async writeText(text) {
			writes.push("native " + text);
			return { status: native ? "written" : "unsupported" };
		},
		async dispose() {},
	};
	const renderer: RendererClipboardBoundary = {
		capabilities: { remote, osc52_support: osc ? "supported" : "unsupported" },
		copyToClipboardOSC52(text) {
			writes.push("terminal " + text);
			return true;
		},
		clearClipboardOSC52: () => false,
	};
	return { writes, host, renderer };
}

test("Rex forwards a copy after native success, including when a remote client attaches", async () => {
	for (const remote of [false, true]) {
		const { renderer, host, writes } = clipboard(remote);
		assert.equal(await Effect.runPromise(copyText(renderer, "hi", host, "Rex")), "clipboard");
		assert.deepEqual(writes, ["native hi", "terminal hi"]);
	}
});

test("outside Rex local copies stop at native success and SSH copies stay terminal-only", async () => {
	for (const remote of [false, true]) {
		const { renderer, host, writes } = clipboard(remote);
		assert.equal(await Effect.runPromise(copyText(renderer, "hi", host, "other")), remote ? "terminal" : "clipboard");
		assert.deepEqual(writes, [remote ? "terminal hi" : "native hi"]);
	}
});

test("Rex distinguishes terminal-only delivery from failure and native success", async () => {
	const terminal = clipboard(false, false);
	assert.equal(await Effect.runPromise(copyText(terminal.renderer, "hi", terminal.host, "rex")), "terminal");
	const native = clipboard(false, true, false);
	assert.equal(await Effect.runPromise(copyText(native.renderer, "hi", native.host, "rex")), "clipboard");
	const neither = clipboard(false, false, false);
	await assert.rejects(
		Effect.runPromise(copyText(neither.renderer, "hi", neither.host, "rex")),
		/Clipboard unavailable/,
	);
});
