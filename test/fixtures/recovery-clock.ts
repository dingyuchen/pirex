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

/** Wait for `ready` without the clock, which a test may have frozen. */
async function settled(ready: () => boolean): Promise<void> {
	while (!ready()) await new Promise(resolve => setImmediate(resolve));
}

/** Run `work` on a frozen clock that moves on `seconds` at most. Work that outlasts them fails the test. */
export async function withinSeconds<T>(seconds: number, work: () => Promise<T>, from?: () => boolean): Promise<T> {
	jest.useFakeTimers();
	try {
		let done = false;
		const result = work().finally(() => {
			done = true;
		});
		if (from) await settled(from);
		for (let i = 0; !done && i < seconds * 10; i++) {
			jest.advanceTimersByTime(100);
			await new Promise(resolve => setImmediate(resolve));
		}
		assert.ok(done, `still waiting after ${seconds} s`);
		return await result;
	} finally {
		jest.useRealTimers();
	}
}
