// The composer's command table, fuzzy scorer and suggestions, without a renderer.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import {
	COMMANDS,
	complete,
	findCommand,
	fuzzyMatch,
	helpLines,
	lastWord,
	quotePath,
	rank,
	suggest,
	usage,
} from "@/tui/commands.tsx";
import { WINDOWS } from "../fixtures/platform.ts";

const names = (query: string): string[] => rank(query, COMMANDS, c => c.name).map(({ item }) => item.name);

test("the scorer matches subsequences and prefers prefixes, word starts and contiguous runs", () => {
	assert.equal(fuzzyMatch("chg", "changes")?.positions.join(), "0,1,4");
	assert.equal(fuzzyMatch("xyz", "changes"), undefined);
	assert.equal(fuzzyMatch("changesx", "changes"), undefined, "longer than the target");
	assert.deepEqual(fuzzyMatch("", "anything"), { score: 0, positions: [] });
	assert.equal(fuzzyMatch("CH", "changes")?.positions.join(), "0,1", "case-insensitive");
	const score = (q: string, t: string) => fuzzyMatch(q, t)?.score ?? -Infinity;
	assert.ok(score("fo", "fold") > score("fo", "unfold"), "prefix beats a later run");
	assert.ok(score("ds", "diff-staged") > score("ds", "doodads"), "word start beats a mid-word letter");
	assert.ok(score("ab", "abxx") > score("ab", "axbx"), "contiguous beats gapped");
	assert.ok(score("ab", "ab") > score("ab", "abc"), "exact beats a longer target");
	assert.ok(score("ab", "abc") > score("ab", "abcdef"), "shorter wins ties");
	assert.ok(score("fb", "foo_bar") > score("fb", "fooxbar"), "underscore starts a word");
	assert.ok(score("fb", "fooBar") > score("fb", "foobar"), "camel case starts a word");
	assert.equal(fuzzyMatch("ab", "xa_ab")?.positions.join(), "3,4", "the best alignment, not the first");
});

test("commands rank by fuzzy match: /chg → /changes, /uf → /unfold", () => {
	assert.equal(names("chg")[0], "changes");
	assert.equal(names("uf")[0], "unfold");
	assert.deepEqual(names("fo"), ["fold", "unfold"]);
	assert.equal(names("f")[0], "fold", "prefix matches first, in table order");
	assert.deepEqual(names("f").slice(0, 2).sort(), ["find", "fold"]);
	assert.deepEqual(names("d").slice(0, 2), ["diff", "detach"], "the shorter of two prefixes first");
	assert.equal(names("di")[0], "diff");
	assert.equal(names("exit")[0], "exit");
	assert.equal(names("").length, COMMANDS.length, "an empty query offers everything, in table order");
	assert.equal(names("")[0], "model");
	assert.deepEqual(names("zzz"), []);
});

test("one table drives help, usage and lookup", () => {
	const help = helpLines();
	for (const command of COMMANDS)
		assert.ok(
			help.some(line => line.startsWith("/" + command.name)),
			command.name,
		);
	assert.ok(help.some(line => line.includes("/diff [--staged]") && line.includes("staged edits")));
	assert.ok(help.some(line => line.startsWith("↑↓")));
	assert.ok(
		help.some(line => line.startsWith("@") && line.includes("mention project files or delegate models")),
		"/help documents @ mentions",
	);
	assert.ok(
		help.some(line => line.includes("/quit")),
		"aliases are listed",
	);
	assert.equal(findCommand("hunk"), findCommand("diff"));
	assert.ok(help.some(line => line.includes("/diff [--staged]") && line.includes("/hunk")));
	assert.equal(findCommand("quit")?.name, "exit");
	assert.equal(findCommand("lineage")?.name, "lineage");
	assert.equal(findCommand("nope"), undefined);
	assert.equal(findCommand("work"), undefined);
	assert.equal(usage("fold"), "usage: /fold [all|attachments|tools|work]");
	assert.equal(findCommand("tools"), undefined);
	assert.equal(usage("find"), "usage: /find TEXT");
	assert.equal(usage("lineage"), "usage: /lineage");
	assert.equal(usage("status"), "usage: /status");
});

test("/clear completes as an alias for /new and appears in help", () => {
	assert.equal(findCommand("clear"), findCommand("new"));
	assert.ok(helpLines().some(line => line.startsWith("/new ") && line.includes("/clear")));
	for (const [query, label] of [
		["/ne", "/new"],
		["/cle", "/clear"],
	] as const) {
		const found = suggest(query, { cwd: "." })!;
		const first = found.items[0]!;
		assert.equal(first.command?.name, "new");
		assert.equal(complete(query, found, first), label);
	}
	assert.equal(suggest("/", { cwd: "." })?.items.length, COMMANDS.length);
});

test("arguments complete from fixed words, attachment numbers and paths", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-commands-"));
	try {
		fs.writeFileSync(path.join(dir, "shot.png"), "");
		fs.writeFileSync(path.join(dir, "notes.md"), "");
		fs.writeFileSync(path.join(dir, ".hidden"), "");
		fs.mkdirSync(path.join(dir, "design drafts"));
		fs.writeFileSync(path.join(dir, "design drafts", "v1.png"), "");
		const sources = {
			cwd: dir,
			transcript: () => [
				{ number: 1, name: "shot.png" },
				{ number: 2, name: "notes.md" },
			],
			tray: () => [{ number: 3, name: "a.png" }],
		};
		const labels = (line: string) => suggest(line, sources)?.items.map(i => i.label);

		assert.deepEqual(labels("/fold "), ["all", "attachments", "tools", "work"]);
		assert.deepEqual(labels("/unfold to"), ["tools"]);
		assert.equal(labels("/fold 1"), undefined);
		assert.equal(labels("/unfold tools "), undefined, "one argument only");
		assert.deepEqual(labels("/diff --"), ["--staged"]);
		assert.deepEqual(labels("/hunk --"), ["--staged"]);
		assert.deepEqual(labels("/detach "), ["all", "1", "#3"]);
		assert.equal(labels("/model cl"), undefined);
		assert.equal(labels("/model "), undefined);
		assert.equal(findCommand("handoff"), undefined);
		assert.equal(labels("/handoff "), undefined);
		assert.equal(labels("/find foo"), undefined, "free text has no suggestions");
		assert.equal(labels("/nope x"), undefined);
		assert.equal(labels("hello /fold"), undefined, "only at the start of the composer");
		assert.deepEqual(labels("/changes"), ["/changes"]);

		assert.deepEqual(labels("/attach "), ["design drafts/", "notes.md", "shot.png"], "hidden files stay hidden");
		assert.equal(labels("/attach .")?.[0], ".hidden", "a leading dot shows hidden files");
		assert.deepEqual(labels("/attach sh"), ["shot.png"]);
		assert.deepEqual(labels("/attach shot.png no"), ["notes.md"], "several paths");
		assert.deepEqual(labels("/attach #"), ["#1", "#2"], "transcript numbers");
		assert.deepEqual(labels('/attach "design drafts/'), ["v1.png"], "inside an open quote");
		assert.deepEqual(labels("/attach missing/"), undefined);

		const line = "/attach de";
		const found = suggest(line, sources)!;
		const dirItem = found.items[0]!;
		assert.equal(dirItem.partial, true);
		const next = complete(line, found, dirItem);
		assert.equal(next, '/attach "design drafts/', "a directory keeps its quote open to continue");
		const inner = suggest(next, sources)!;
		assert.equal(complete(next, inner, inner.items[0]!), '/attach "design drafts/v1.png" ');

		const cmd = suggest("/chg", sources)!;
		assert.equal(cmd.kind, "command");
		assert.equal(cmd.items[0]?.label, "/changes");
		assert.deepEqual(cmd.items[0]?.positions, [1, 2, 5], "positions in the label, after the slash");
		assert.equal(complete("/chg", cmd, cmd.items[0]!), "/changes", "no space when it takes no arguments");
		const fold = suggest("/fo", sources)!;
		assert.equal(complete("/fo", fold, fold.items[0]!), "/fold ");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the last word and path quoting follow the /attach parser", () => {
	assert.deepEqual(lastWord(" a b"), { start: 3, raw: "b", word: "b", before: 1 });
	assert.deepEqual(lastWord(" a "), { start: 3, raw: "", word: "", before: 1 });
	assert.deepEqual(lastWord(' "a b'), { start: 1, raw: '"a b', word: "a b", before: 0 });
	if (WINDOWS) {
		assert.deepEqual(lastWord(" C:\\a\\b"), { start: 1, raw: "C:\\a\\b", word: "C:\\a\\b", before: 0 });
		assert.equal(quotePath("C:\\a b\\", true), '"C:\\a b\\');
	} else assert.deepEqual(lastWord(" a\\ b"), { start: 1, raw: "a\\ b", word: "a b", before: 0 });
	assert.equal(quotePath("plain.png"), "plain.png");
	assert.equal(quotePath("a b.png"), '"a b.png"');
	assert.equal(quotePath("a b/", true), '"a b/');
	if (!WINDOWS) assert.equal(quotePath('say "hi".png'), 'say\\ \\"hi\\".png');
});
