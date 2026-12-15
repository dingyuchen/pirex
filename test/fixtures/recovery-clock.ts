import assert from "node:assert/strict";
import { jest } from "bun:test";
import type { Conversation } from "../../src/conversation.ts";

/** Freeze the caller's clock only. Agent processes and their I/O still run normally. */
export function recoveryClock() {
	jest.useFakeTimers();
	return {
		advance: jest.advanceTimersByTime,
		[Symbol.dispose]() {
			jest.useRealTimers();
		},
		async until(conversation: Conversation, ready: () => boolean) {
			if (ready()) return;
			await new Promise<void>(resolve => {
				const off = conversation.on(() => {
					if (!ready()) return;
					off();
					resolve();
				});
			});
		},
		reset(conversation: Conversation) {
			const wait = conversation.usageWait;
			assert.ok(wait);
			const remaining = Date.parse(wait.resumeAt) - Date.now();
			assert.ok(remaining > 0);
			jest.advanceTimersByTime(remaining - 1);
			assert.equal(conversation.usageWait, wait, "still waiting just before the reset");
			jest.advanceTimersByTime(2);
			assert.equal(conversation.usageWait, undefined, "resumed at the reset");
		},
	};
}
