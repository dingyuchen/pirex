import assert from "node:assert/strict";
import { test } from "bun:test";
import { createKeymap, keyName, stroke, type Keymap } from "../../src/tui/keymap.js";

type Context = { busy?: boolean; selected?: boolean; blocked?: boolean };

const high: Keymap<Context> = [
	{
		key: "x",
		label: "Actions",
		when: c => !c.blocked,
		prefix: [
			{ key: "m", label: "Move", command: "move", when: c => !c.busy },
			{ key: "t", label: "Tools", prefix: [{ key: "a", label: "Add", command: "add" }] },
			{ key: "z", label: "Zoom", command: "zoom", when: c => !c.busy },
		],
	},
	{ key: "p", label: "Print", command: "print", when: c => !c.busy },
];
const low: Keymap<Context> = [
	{
		key: "x",
		label: "Extra",
		prefix: [
			{ key: "m", label: "Mark", command: "mark" },
			{
				key: "t",
				label: "Text",
				prefix: [
					{ key: "a", label: "Append", command: "append" },
					{ key: "r", label: "Replace", command: "replace" },
				],
			},
		],
	},
	{ key: "p", label: "Pages", prefix: [{ key: "d", label: "Delete", command: "delete" }] },
];
const resolver = createKeymap<Context>(c => (c.selected ? [high] : [high, low]));

test("higher commands hide prefixes and their descendants until their guard declines", () => {
	assert.deepEqual(resolver.resolve({}, [], "p"), { key: "p", kind: "command", command: "print", label: "Print" });
	assert.deepEqual(resolver.continuations({}, ["p"]), []);
	assert.equal(resolver.resolve({}, ["p"], "d"), undefined);
	assert.deepEqual(resolver.resolve({ busy: true }, [], "p"), { key: "p", kind: "prefix", label: "Pages" });
	assert.deepEqual(resolver.step({ busy: true }, { owner: "input", path: ["p"] }, "input", "d"), {
		kind: "command",
		command: "delete",
	});
});

test("higher prefixes hide commands and merge nested prefixes in layer order", () => {
	const { resolve, continuations } = createKeymap<Context>(() => [
		high,
		low,
		[{ key: "x", command: "cut", label: "Cut" }],
	]);
	assert.deepEqual(resolve({}, [], "x"), { kind: "prefix", key: "x", label: "Actions" });
	assert.deepEqual(continuations({}, ["x", "t"]), [
		{ kind: "command", key: "a", command: "add", label: "Add" },
		{ kind: "command", key: "r", command: "replace", label: "Replace" },
	]);
	assert.deepEqual(continuations({ busy: true }, ["x"]), [
		{ kind: "command", key: "m", command: "mark", label: "Mark" },
		{ kind: "prefix", key: "t", label: "Tools" },
	]);
});

test("every displayed choice resolves and dispatches identically under current guards", () => {
	for (const context of [{}, { busy: true }, { selected: true }, { blocked: true }]) {
		for (const path of [[], ["x"], ["x", "t"], ["p"]]) {
			for (const choice of resolver.continuations(context, path)) {
				assert.deepEqual(resolver.resolve(context, path, choice.key), choice);
				const state = { owner: "input", path };
				assert.deepEqual(
					resolver.step(context, state, "input", choice.key),
					choice.kind === "command"
						? { kind: "command", command: choice.command }
						: { kind: "prefix", state: { owner: "input", path: [...path, choice.key] } },
				);
			}
		}
	}
});

test("overlapping guards in one layer require explicit priority", () => {
	const first = { key: "b", command: "back", label: "Back" };
	const second = { key: "b", command: "begin", label: "Begin", when: (c: Context) => c.busy === true };
	const ambiguous = createKeymap<Context>(() => [[first, second]]);
	assert.equal(ambiguous.resolve({}, [], "b")?.label, "Back");
	assert.throws(() => ambiguous.continuations({ busy: true }, []), /Ambiguous.*b/);
	const ordered = createKeymap<Context>(() => [[first, { ...second, priority: 1 }]]);
	assert.equal(ordered.resolve({ busy: true }, [], "b")?.label, "Begin");
});

test("movement aliases are opt-in and preserve the original stroke for physical bindings", () => {
	const key = Object.freeze({ name: "p", ctrl: true, meta: false, shift: false, sequence: "\x10" });
	assert.deepEqual(stroke(key), { original: "C-p", alias: "up" });
	for (const [name, alias] of Object.entries({ n: "down", p: "up", f: "right", b: "left" })) {
		assert.deepEqual(stroke({ ...key, name }), { original: "C-" + name, alias });
	}
	assert.deepEqual(stroke({ ...key, name: "linefeed", ctrl: false }), { original: "linefeed" });
	assert.equal(keyName({ ...key, shift: true, meta: true }), "C-M-S-p");
	const maps = createKeymap<Context>(c => [
		[{ key: "up", label: "Previous", command: "previous", alias: !!c.selected }],
		[{ key: "C-p", label: "Select", command: "select" }],
	]);
	assert.equal(maps.resolve({}, [], stroke(key))?.label, "Select");
	assert.equal(maps.resolve({}, [], "up")?.label, "Previous");
	assert.equal(maps.resolve({ selected: true }, [], stroke(key))?.label, "Previous");
	assert.deepEqual(maps.resolve({ selected: true }, [], "C-p"), maps.resolve({ selected: true }, [], stroke(key)));
	assert.equal(maps.resolve({ selected: true }, [], stroke({ ...key, shift: true })), undefined);
});

test("prefix replay keeps alias and physical layers available for hints and dispatch", () => {
	const maps = createKeymap<Context>(() => [
		[{ key: "up", alias: true, label: "Move", prefix: [{ key: "a", label: "Above", command: "above" }] }],
		[{ key: "C-p", label: "Edit", prefix: [{ key: "b", label: "Below", command: "below" }] }],
	]);
	const start = maps.step({}, undefined, "input", { original: "C-p", alias: "up" });
	assert.ok(start.kind === "prefix");
	assert.deepEqual(
		maps.continuations({}, start.state.path).map(m => m.key),
		["a", "b"],
	);
	assert.deepEqual(maps.step({}, start.state, "input", "a"), { kind: "command", command: "above" });
	assert.equal(maps.resolve({}, ["up"], "b"), undefined);
});

test("fast nested input needs no timer and rechecks guards on ancestors and leaves", () => {
	const first = resolver.step({ selected: true }, undefined, "input", "x");
	assert.ok(first.kind === "prefix");
	const next = resolver.step({ selected: true }, first.state, "input", "t");
	assert.deepEqual(first.state, { owner: "input", path: ["x"] });
	assert.ok(next.kind === "prefix");
	assert.deepEqual(resolver.step({ selected: true }, next.state, "input", "a"), { kind: "command", command: "add" });
	assert.deepEqual(resolver.step({ selected: true, blocked: true }, next.state, "input", "a"), {
		kind: "invalid",
		path: ["x", "t", "a"],
	});
	assert.deepEqual(resolver.step({ selected: true, busy: true }, first.state, "input", "m"), {
		kind: "invalid",
		path: ["x", "m"],
	});
});

test("pending cancellations, invalid keys and mode switches never reuse stale state", () => {
	const state = { owner: "input", path: ["x", "t"] };
	for (const key of ["escape", "C-g"]) {
		assert.deepEqual(resolver.step({}, state, "input", key), { kind: "cancel" });
		assert.deepEqual(resolver.step({}, undefined, "input", key), { kind: "unbound" });
	}
	assert.deepEqual(resolver.step({}, state, "input", "p"), { kind: "invalid", path: ["x", "t", "p"] });
	assert.deepEqual(resolver.step({}, state, "other", "p"), { kind: "command", command: "print" });
	assert.deepEqual(resolver.step({}, state, "other", "a"), { kind: "unbound" });
});

test("pending cancellation takes precedence over bindings in both hints and dispatch", () => {
	const maps = createKeymap<Context>(() => [
		[
			{ key: "escape", label: "Dismiss", command: "dismiss" },
			{
				key: "C-g",
				label: "Go",
				prefix: [
					{ key: "escape", label: "Leave", command: "leave" },
					{ key: "C-g", label: "More", prefix: [{ key: "h", label: "Help", command: "help" }] },
					{ key: "g", label: "Go", command: "go" },
				],
			},
		],
	]);
	assert.deepEqual(maps.step({}, undefined, "input", "escape"), { kind: "command", command: "dismiss" });
	const start = maps.step({}, undefined, "input", "C-g");
	assert.ok(start.kind === "prefix");
	assert.deepEqual(
		maps.continuations({}, start.state.path).map(m => m.key),
		["g"],
	);
	for (const key of ["escape", "C-g"]) {
		assert.equal(maps.resolve({}, start.state.path, key), undefined);
		assert.deepEqual(maps.step({}, start.state, "input", { original: key }), { kind: "cancel" });
	}
	assert.deepEqual(maps.continuations({}, ["C-g", "C-g"]), []);
});
