// The interactive UI's line editor and transcript renderer, on in-memory streams (the Rex acceptance scenarios drive
// the real thing through a terminal).
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConversationRenderer, Terminal } from "../src/tui.mjs";

function terminal() {
	const input = new PassThrough();
	const output = new PassThrough();
	let written = "";
	output.on("data", (chunk) => (written += chunk));
	const term = new Terminal({ input, output });
	const events = [];
	term.start({ line: (text) => events.push(["line", text]), interrupt: () => events.push(["interrupt"]), eof: () => events.push(["eof"]) });
	const keys = (text) => new Promise((resolve) => setImmediate(() => (input.write(text), setImmediate(resolve))));
	return { term, events, keys, screen: () => stripVTControlCharacters(written) };
}

test("lines are sent on Enter (also pasted with CRLF), with backspace, Ctrl-U and Ctrl-W editing", async () => {
	const { events, keys, term } = terminal();
	await keys("hellp\x7fo world\r");
	await keys("drop this\x15kept\r\n");
	await keys("two words\x17\r");
	await keys("\x1b[Aarrows ignored\x1b[D\r");
	term.stop();
	assert.deepEqual(events, [
		["line", "hello world"],
		["line", "kept"],
		["line", "two "],
		["line", "arrows ignored"],
	]);
});

test("Ctrl-C clears a line or interrupts on an empty one; Ctrl-D is EOF only on an empty line", async () => {
	const { events, keys, term } = terminal();
	await keys("abc\x03");
	await keys("\x03");
	await keys("x\x04\x7f\x04");
	term.stop();
	assert.deepEqual(events, [["interrupt"], ["eof"]]);
});

test("output printed while typing keeps the prompt and the half-typed line below it", async () => {
	const { keys, term, screen } = terminal();
	term.setPrompt("steer› ");
	await keys("half typed");
	term.print("● the agent says something");
	term.stop();
	const text = screen();
	const said = text.lastIndexOf("● the agent says something");
	assert.ok(said >= 0);
	assert.ok(text.indexOf("steer› half typed", said) > said, "prompt and line are redrawn after the output");
});

test("the renderer prints each entry once, running tool output line by line, and busy transitions", () => {
	const lines = [];
	const term = { print: (line) => lines.push(stripVTControlCharacters(line)), paint: (_name, text) => text };
	const renderer = new ConversationRenderer(term, { describeUser: (text) => (text === "the task" ? "task (from parent)" : undefined) });
	const busy = [];
	renderer.onBusyChange = (value) => busy.push(value);
	const user = { id: 1, kind: "pi.user", model: [{ role: "user", content: "the task" }] };
	const call = {
		id: 2,
		kind: "pi.assistant",
		model: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codex", arguments: { prompt: "the task" } }] }],
	};
	renderer.render({ entries: [user, call], docs: { "pi.live": { run: {}, tools: [{ callId: "c1", name: "codex", status: "running", output: "thread t\nturn.st" }] } } });
	const steer = { id: 3, kind: "pirex.steer", model: [{ role: "user", content: "also this" }] };
	const result = { id: 4, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c1", toolName: "codex", content: [{ type: "text", text: "Wrote x" }] }] };
	renderer.render({
		entries: [user, call, result, steer],
		docs: { "pi.live": { run: {}, tools: [{ callId: "c1", name: "codex", status: "done", output: "thread t\nturn.started\n" }] } },
	});
	renderer.render({ entries: [user, call, result, steer], docs: { "pi.live": { runFailure: { taskId: 9, reason: "aborted" } } } });
	assert.deepEqual(lines, [
		"task (from parent) ▸ the task",
		"⚙ codex the task",
		"  │ thread t",
		"  │ turn.started",
		"✓ codex Wrote x",
		"steer ▸ also this",
		"✗ run ended without an answer: aborted",
	]);
	assert.deepEqual(busy, [true, false]);
});
