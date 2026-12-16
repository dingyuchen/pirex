// Enter with the suggestion list open on a command's optional argument, in OpenTUI's headless test renderer: with
// nothing typed or chosen for the argument, the line runs as typed.
import { Effect } from "../../src/effect.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { SessionBase } from "../../src/agents/types.ts";
import { Conversation } from "../../src/conversation.ts";
import type { Attachment } from "../../src/domain.ts";
import { ChatUI, chatTitle } from "../../src/tui/index.tsx";

class FakeSession extends SessionBase {
	readonly agent = "fake";
	readonly sessionId = "fake-session";
	readonly model = undefined;
	readonly steering = "native" as const;
	sent: string[] = [];
	send(text: string, _attachments: readonly Attachment[] = []): void {
		this.sent.push(text);
		this.begin();
	}
	interrupt() {
		return Effect.void;
	}
	close() {
		return Effect.void;
	}
}

let tmp = "";
let setup: TestRendererSetup | undefined;
let ui: ChatUI | undefined;
beforeAll(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-tui-suggest-"));
});
afterEach(async () => {
	ui?.close();
	ui = undefined;
	await setup?.dispose().catch(() => {});
	setup = undefined;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("Enter after Tab-completing a command with an optional argument runs the line as typed", async () => {
	setup = await createTestRenderer({ width: 100, height: 30 });
	const t = setup;
	const session = new FakeSession();
	const conversation = new Conversation(session, path.join(tmp, "transcript.jsonl"));
	ui = await Effect.runPromise(
		ChatUI.open({ header: { left: chatTitle(session.agent, session.model, tmp) }, conversation, cwd: tmp }, t.renderer),
	);
	const text = () => t.captureCharFrame();
	const composer = () =>
		text()
			.split("\n")
			.find(line => line.startsWith("│ ")) ?? "";
	const frame = async (until: () => boolean, what: string): Promise<void> => {
		for (let i = 0; i < 50; i++) {
			await t.renderOnce();
			if (until()) return;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		throw new Error(`never rendered ${what}:\n${text()}`);
	};

	for (const [typed, command] of [
		["/to", "/tools "],
		["/dif", "/diff "],
		["/hun", "/hunk "],
	] as const) {
		await t.mockInput.typeText(typed);
		t.mockInput.pressTab();
		await frame(
			() => composer().startsWith(`│ ${command}`) && text().includes("Tab complete"),
			`${command} with its argument list`,
		);
		t.mockInput.pressEnter();
		await frame(() => /│ type a message/.test(composer()), `Enter runs ${command.trim()}`);
	}
	assert.deepEqual(session.sent, [], "commands are not sent to the agent");
});
