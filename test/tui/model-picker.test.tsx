import { Effect, fromPromise } from "../../src/effect.ts";
import assert from "node:assert/strict";
import type { TestRendererSetup } from "@opentui/core/testing";
import { testRender } from "@opentui/solid";
import { afterEach, test } from "bun:test";
import type { ModelChoice } from "../../src/agents/types.ts";
import type { Catalog } from "../../src/models.ts";
import { ModelPicker } from "../../src/tui/models.tsx";

let setup: TestRendererSetup | undefined;
afterEach(async () => {
	await setup?.dispose();
	setup = undefined;
});

test("late catalogs keep a moved selection, even when their rows shift the viewport", async () => {
	const early = Promise.withResolvers<Catalog>();
	const late = Promise.withResolvers<Catalog>();
	const second = Object.freeze({ id: "second", label: "Second model", efforts: ["low", "high"] });
	const picked: { choice: ModelChoice; effort: string | undefined }[] = [];
	const done = Promise.withResolvers<string | undefined>();
	const picker = new ModelPicker(
		{
			providers: () => [
				{ id: "slow", label: "Slow" },
				{ id: "rapid", label: "Rapid" },
			],
			listModels: () => Effect.succeed([]),
			open: provider => fromPromise(() => (provider === "slow" ? late.promise : early.promise)),
		},
		done.resolve,
	);
	const t = (setup = await testRender(() => <picker.View />, { width: 80, height: 21 }));
	const key = (name: string, sequence = "") => picker.key({ name, sequence, ctrl: false, shift: false, meta: false });
	const frame = async () => {
		await t.renderOnce();
		return t.captureCharFrame();
	};
	picker.show();
	assert.match(await frame(), /Loading slow, rapid/);
	early.resolve({
		provider: "rapid",
		context: "active" as const,
		handoff: undefined,
		models: [{ id: "primary", label: "Primary model" }, second],
		close: Effect.void,
		select: (choice, effort) =>
			Effect.sync(() => {
				picked.push({ choice, effort });
				return "applied" as const;
			}),
	});
	await early.promise;
	key("down");
	assert.match(await frame(), /> Second model/);
	late.resolve({
		provider: "slow",
		context: "new" as const,
		handoff: undefined,
		models: Array.from({ length: 6 }, (_, index) => ({ id: `slow-${index}`, label: `Slow model ${index}` })),
		close: Effect.void,
		select: () => Effect.succeed("applied" as const),
	});
	await late.promise;
	assert.match(await frame(), /Switch Model +8\/8[\s\S]*> Second model/);
	t.mockInput.pressKey("s");
	assert.match(await frame(), /Switch Model +1\/7/);
	t.mockInput.pressKey("e");
	assert.match(await frame(), /Switch Model +1\/1[\s\S]*> Second model/);
	key("right");
	assert.match(await frame(), /Effort  ◀ {3}●─{9}○ {3}▶ *\n {14}low {6}high/);
	t.resize(23, 21);
	assert.match(await frame(), /Effort ◀ low ▶/);
	key("enter");
	assert.equal(await done.promise, undefined);
	assert.equal(picked[0]?.choice, second);
	assert.equal(picked[0]?.effort, "low");
});

test("a selection that fails after its list was dismissed is reported and leaves a reopened picker alone", async () => {
	const selecting = Promise.withResolvers<"applied">();
	const closed: string[] = [];
	const done: (string | undefined)[] = [];
	const late: string[] = [];
	const picker = new ModelPicker(
		{
			providers: () => [{ id: "only", label: "Only" }],
			open: provider =>
				Effect.succeed<Catalog>({
					provider,
					context: "new",
					handoff: undefined,
					models: [{ id: "m", label: "Model" }],
					close: Effect.sync(() => void closed.push(provider)),
					select: () => fromPromise(() => selecting.promise),
				}),
			listModels: () => Effect.succeed([]),
		},
		error => done.push(error),
		error => late.push(error),
	);
	setup = await testRender(() => <picker.View />, { width: 80, height: 21 });
	picker.show();
	await Bun.sleep(5);
	picker.key({ name: "enter", sequence: "", ctrl: false, shift: false, meta: false });
	picker.close();
	picker.show();
	await Bun.sleep(5);
	selecting.reject(new Error("the candidate went away"));
	await Bun.sleep(5);
	assert.ok(picker.active);
	assert.deepEqual([done, late, closed], [[undefined], ["the candidate went away"], ["only"]]);
});
