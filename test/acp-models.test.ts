// Model listing and switching for ACP agents (/model), against the fake ACP agent.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { AcpSession, acpModelCatalog } from "../src/agents/acp.js";
import type { TurnOutcome } from "../src/agents/types.js";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
const fake = (env: Record<string, string> = {}) => ({ command: process.execPath, args: [FAKE_ACP], env });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-acp-models-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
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
	const options = { cwd: cwd(), access: "full", signal: controller.signal } as const;
	const session = await AcpSession.start("fake", fake(), options);
	try {
		controller.abort(new Error("catalog dismissed"));
		assert.equal((await run(session, "hello")).text, "done: hello");
		await assert.rejects(AcpSession.start("fake", fake(), options), /catalog dismissed/);
	} finally {
		await session.close();
	}
});

test("ACP models: lists the model config option and switches models", async () => {
	const session = await AcpSession.start("fake", fake(), { cwd: cwd(), access: "full" });
	try {
		assert.equal(session.model, "fake-fast");
		assert.deepEqual(await session.listModels(), [
			{ id: "fake-fast", label: "Fake Fast", current: true },
			{ id: "fake-smart", label: "Fake Smart" },
		]);
		await session.setModel("fake-smart");
		assert.equal(session.model, "fake-smart");
		assert.equal(session.agent, "fake:fake-smart");
		assert.deepEqual((await session.listModels()).find(m => m.current)?.id, "fake-smart");
		assert.equal((await run(session, "hello")).text, "done: hello [model: fake-smart]");
		await assert.rejects(session.setModel("nope"), /no model "nope"/);
		assert.equal(session.agent, "fake:fake-smart");
	} finally {
		await session.close();
	}
});

test("ACP models: refused while busy", async () => {
	const session = await AcpSession.start("fake", fake(), { cwd: cwd(), access: "full" });
	try {
		const done = run(session, "wait [slow:400]");
		await assert.rejects(session.setModel("fake-smart"), /working/);
		await done;
		assert.equal(session.model, "fake-fast");
		assert.equal(session.agent, "fake");
	} finally {
		await session.close();
	}
});

test("ACP models: --agent provider:model selects the model at start", async () => {
	const session = await AcpSession.start("fake:fake-smart", fake(), {
		cwd: cwd(),
		access: "full",
		model: "fake-smart",
	});
	try {
		assert.equal(session.model, "fake-smart");
		assert.equal(session.agent, "fake:fake-smart");
		assert.equal((await run(session, "hi")).text, "done: hi [model: fake-smart]");
	} finally {
		await session.close();
	}
});

test("ACP models: no catalog means an empty list", async () => {
	const session = await AcpSession.start("fake", fake({ FAKE_ACP_NO_MODELS: "1" }), { cwd: cwd(), access: "full" });
	try {
		assert.equal(session.model, undefined);
		assert.deepEqual(await session.listModels(), []);
	} finally {
		await session.close();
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
