import { Cause, Effect, Exit } from "effect";
// Model listing and switching for ACP agents (/model), against the fake ACP agent.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "bun:test";
import { AcpSession, acpModelCatalog } from "@/agents/acp.ts";
import type { TurnOutcome } from "@/agents/types.ts";
import { withinSeconds } from "./fixtures/recovery-clock.ts";
import { removeDir } from "./fixtures/platform.ts";

const FAKE_ACP = path.resolve(import.meta.dir, "fixtures/fake-acp-agent.ts");
const fake = (env: Record<string, string> = {}) => ({ command: process.execPath, args: [FAKE_ACP], env });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-acp-models-"));
afterAll(() => removeDir(tmp));
const cwd = () => fs.mkdtempSync(path.join(tmp, "session-"));

function run(session: AcpSession, text: string): Promise<TurnOutcome> {
	return new Promise(resolve => {
		const off = session.on(event => {
			if (event.type === "idle") {
				off();
				resolve(event.outcome);
			}
		});
		session.send(text);
	});
}

test("ACP models: cancellation applies only during startup", async () => {
	const controller = new AbortController();
	const options = { cwd: cwd(), access: "full" } as const;
	const start = () => Effect.runPromiseExit(AcpSession.start("fake", fake(), options), { signal: controller.signal });
	const started = await start();
	assert.ok(Exit.isSuccess(started));
	const session = started.value;
	try {
		controller.abort(new Error("catalog dismissed"));
		assert.equal((await run(session, "hello")).text, "done: hello");
		const cancelled = await start();
		assert.ok(Exit.isFailure(cancelled) && Cause.hasInterrupts(cancelled.cause));
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: lists the model config option and switches models", async () => {
	const session = await Effect.runPromise(AcpSession.start("fake", fake(), { cwd: cwd(), access: "full" }));
	try {
		assert.equal(session.model, "fake-fast");
		assert.deepEqual(await Effect.runPromise(session.listModels()), [
			{ id: "fake-fast", label: "Fake Fast", current: true },
			{ id: "fake-smart", label: "Fake Smart" },
		]);
		await Effect.runPromise(session.setModel("fake-smart"));
		assert.equal(session.model, "fake-smart");
		assert.equal(session.agent, "fake:fake-smart");
		assert.deepEqual((await Effect.runPromise(session.listModels())).find(m => m.current)?.id, "fake-smart");
		assert.equal((await run(session, "hello")).text, "done: hello [model: fake-smart]");
		await assert.rejects(Effect.runPromise(session.setModel("nope")), /no model "nope"/);
		assert.equal(session.agent, "fake:fake-smart");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: refused while busy", async () => {
	const session = await Effect.runPromise(AcpSession.start("fake", fake(), { cwd: cwd(), access: "full" }));
	try {
		const done = run(session, "wait [slow:400]");
		await assert.rejects(Effect.runPromise(session.setModel("fake-smart")), /working/);
		await done;
		assert.equal(session.model, "fake-fast");
		assert.equal(session.agent, "fake");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: --agent provider:model selects the model at start", async () => {
	const session = await Effect.runPromise(
		AcpSession.start("fake:fake-smart", fake(), {
			cwd: cwd(),
			access: "full",
			model: "fake-smart",
		}),
	);
	try {
		assert.equal(session.model, "fake-smart");
		assert.equal(session.agent, "fake:fake-smart");
		assert.equal((await run(session, "hi")).text, "done: hi [model: fake-smart]");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: no catalog means an empty list", async () => {
	const session = await Effect.runPromise(
		AcpSession.start("fake", fake({ FAKE_ACP_NO_MODELS: "1" }), { cwd: cwd(), access: "full" }),
	);
	try {
		assert.equal(session.model, undefined);
		assert.deepEqual(await Effect.runPromise(session.listModels()), []);
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: the legacy models state and grouped config options are read", () => {
	assert.deepEqual(
		acpModelCatalog({
			models: {
				currentModelId: "b",
				availableModels: [
					{ modelId: "a", name: "A" },
					{ modelId: "b", name: "B" },
				],
			},
		}),
		{
			models: [
				{ id: "a", label: "A" },
				{ id: "b", label: "B", current: true },
			],
			current: "b",
		},
	);
	const grouped = acpModelCatalog({
		models: { currentModelId: "old", availableModels: [{ modelId: "old" }] },
		configOptions: [
			{ id: "mode", category: "mode", type: "select", currentValue: "x", options: [{ value: "x", name: "X" }] },
			{
				id: "m",
				category: "model",
				type: "select",
				currentValue: "c",
				options: [{ value: "b" }, null, { group: "g", name: "G", options: [{ value: 1 }, { value: "c", name: "C" }] }],
			},
		],
	});
	assert.deepEqual(grouped, {
		configId: "m",
		models: [
			{ id: "b", label: "b" },
			{ id: "c", label: "C", current: true },
		],
		current: "c",
	});
	assert.deepEqual(acpModelCatalog({}), { models: [] });
});

test("ACP models: startup rejects unknown models against the published catalog", async () => {
	await assert.rejects(
		Effect.runPromise(AcpSession.start("fake:nope", fake(), { cwd: cwd(), access: "full", model: "nope" })),
		/has no model "nope".*known: fake-fast, fake-smart/,
	);
});

test("ACP models: Antigravity legacy model-effort variants normalize at startup and reject conflicts", async () => {
	const logs: string[] = [];
	const session = await Effect.runPromise(
		AcpSession.start("fake:fake-smart-high", fake({ FAKE_ACP_ANTIGRAVITY: "1" }), {
			cwd: cwd(),
			access: "full",
			model: "fake-smart-high",
			log: line => logs.push(line),
		}),
	);
	try {
		assert.equal(session.model, "fake-smart");
		assert.equal(session.agent, "fake:fake-smart");
		const current = (await Effect.runPromise(session.listModels())).find(m => m.current);
		assert.equal(current?.id, "fake-smart");
		assert.equal(current?.effort, "high");
		assert.ok(logs.some(line => line.includes('normalized legacy ACP model variant "fake-smart-high"')));
	} finally {
		await Effect.runPromise(session.close());
	}

	await assert.rejects(
		Effect.runPromise(
			AcpSession.start("fake:fake-smart-high", fake({ FAKE_ACP_ANTIGRAVITY: "1" }), {
				cwd: cwd(),
				access: "full",
				model: "fake-smart-high",
				effort: "low",
			}),
		),
		/Conflicting effort "low"/,
	);
});

test("ACP models: mismatch on session/set_config_option fails instead of masking active model", async () => {
	const logs: string[] = [];
	await assert.rejects(
		Effect.runPromise(
			AcpSession.start("fake:fake-smart", fake({ FAKE_ACP_IGNORE_MODEL: "1" }), {
				cwd: cwd(),
				access: "full",
				model: "fake-smart",
				log: line => logs.push(line),
			}),
		),
		/did not switch to model "fake-smart" \(active: "fake-fast"\)/,
	);
	assert.ok(logs.some(line => line.includes("acp model mismatch: requested=fake-smart, active=fake-fast")));

	const session = await Effect.runPromise(
		AcpSession.start("fake", fake({ FAKE_ACP_IGNORE_MODEL: "1" }), {
			cwd: cwd(),
			access: "full",
			log: line => logs.push(line),
		}),
	);
	try {
		await assert.rejects(Effect.runPromise(session.setModel("fake-smart")), /did not switch to model "fake-smart"/);
		assert.equal(session.model, "fake-fast");
		assert.equal(session.agent, "fake");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: logs session init and mid-turn config_option_update transitions", async () => {
	const logs: string[] = [];
	const session = await Effect.runPromise(
		AcpSession.start("fake", fake({ FAKE_ACP_EFFORT: "1" }), {
			cwd: cwd(),
			access: "full",
			log: line => logs.push(line),
		}),
	);
	try {
		assert.ok(logs.some(line => line.includes("acp session") && line.includes("model=fake-fast")));
		assert.equal((await run(session, "[emit-config-update]")).text, "updated");
		assert.equal(session.model, "fake-smart");
		assert.ok(logs.some(line => line.includes("acp config_option_update: model=fake-fast->fake-smart")));
	} finally {
		await Effect.runPromise(session.close());
	}
});

const currentEffort = async (session: AcpSession) =>
	(await Effect.runPromise(session.listModels())).find(m => m.current)?.effort;

test("ACP models: a switch the agent answers with a third model is rolled back", async () => {
	const env = { FAKE_ACP_EXTRA_MODEL: "1", FAKE_ACP_SUBSTITUTE: "fake-smart=fake-tiny" };
	const session = await Effect.runPromise(AcpSession.start("fake", fake(env), { cwd: cwd(), access: "full" }));
	try {
		await assert.rejects(
			Effect.runPromise(session.setModel("fake-smart")),
			/did not switch to model "fake-smart" \(active: "fake-tiny"\)/,
		);
		assert.equal(session.model, "fake-fast");
		assert.equal(session.agent, "fake");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: an effort change that moves the model fails and restores model and effort", async () => {
	const env = { FAKE_ACP_EFFORT: "1", FAKE_ACP_EFFORT_MOVES_MODEL: "fake-fast" };
	const session = await Effect.runPromise(AcpSession.start("fake", fake(env), { cwd: cwd(), access: "full" }));
	try {
		await assert.rejects(Effect.runPromise(session.setModel("fake-smart", "high")), /did not keep model "fake-smart"/);
		assert.equal(session.model, "fake-fast");
		assert.equal(session.agent, "fake");
		assert.equal(await currentEffort(session), "low");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: a failed effort restores the earlier model and its effort", async () => {
	const env = { FAKE_ACP_EFFORT: "1", FAKE_ACP_MODEL_RESETS_EFFORT: "1" };
	const session = await Effect.runPromise(AcpSession.start("fake", fake(env), { cwd: cwd(), access: "full" }));
	try {
		await Effect.runPromise(session.setModel("fake-fast", "high"));
		assert.equal(await currentEffort(session), "high");
		await assert.rejects(Effect.runPromise(session.setModel("fake-smart", "max")), /Unsupported effort "max"/);
		assert.equal(session.model, "fake-fast");
		assert.equal(session.agent, "fake:fake-fast");
		assert.equal(await currentEffort(session), "high");
	} finally {
		await Effect.runPromise(session.close());
	}
});

test("ACP models: an agent that never answers a model change fails it, and cannot hold up the rollback either", async () => {
	for (const [stall, seconds] of [
		["all", 31],
		["effort", 62],
	] as const) {
		const env = { FAKE_ACP_EFFORT: "1", FAKE_ACP_STALL: stall };
		const session = await Effect.runPromise(AcpSession.start("fake", fake(env), { cwd: cwd(), access: "full" }));
		try {
			const exit = await withinSeconds(
				seconds,
				() => Effect.runPromiseExit(session.setModel("fake-smart", "high")),
				() => stall === "all" || session.model === "fake-smart",
			);
			assert.ok(Exit.isFailure(exit) && Cause.isTimeoutError(Cause.squash(exit.cause)));
			assert.equal(session.agent, "fake");
		} finally {
			await Effect.runPromise(session.close());
		}
	}
});
