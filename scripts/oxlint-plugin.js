// Project lint rules. Most of them come from an audit of how Pirex uses Effect: each rule names the defect it guards
// against, so a new instance of a fixed bug fails `bun run lint` instead of waiting for the next audit.

import fs from "node:fs";
import path from "node:path";

/** The `src` directory of the project holding `file`: the nearest ancestor directory with a `src` child. */
function sourceRoot(file) {
	for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
		const src = path.join(dir, "src");
		if (fs.statSync(src, { throwIfNoEntry: false })?.isDirectory()) return src;
		if (path.dirname(dir) === dir) return undefined;
	}
}

/** Whether `child` is `parent` or inside it. */
function within(parent, child) {
	const relative = path.relative(parent, child);
	return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Whether `node` is `Effect.<name>` for one of `names` (`Effect.runFork`, say). */
function effectMember(node, names) {
	return (
		node?.type === "MemberExpression" &&
		!node.computed &&
		node.object.type === "Identifier" &&
		node.object.name === "Effect" &&
		names.includes(node.property.name)
	);
}

/** The property name of `a.b`, `a.#b` or `a["b"]`, or undefined. */
function propertyName(node) {
	if (node?.type !== "MemberExpression") return undefined;
	if (!node.computed) return node.property.name;
	return node.property.type === "Literal" ? String(node.property.value) : undefined;
}

/** Whether `node` is `Effect.Effect<…>`. */
function isEffectType(node) {
	return (
		node?.type === "TSTypeReference" &&
		node.typeName.type === "TSQualifiedName" &&
		node.typeName.left.type === "Identifier" &&
		node.typeName.left.name === "Effect" &&
		node.typeName.right.name === "Effect"
	);
}

/** Visit `node` and every node inside it. */
function walk(node, visit) {
	if (!node || typeof node.type !== "string") return;
	visit(node);
	for (const key of Object.keys(node)) {
		if (key === "parent") continue;
		const value = node[key];
		if (Array.isArray(value)) for (const item of value) walk(item, visit);
		else if (value && typeof value.type === "string") walk(value, visit);
	}
}

// Combinators that see the whole cause (failures, defects and interruption), so a fork ending in one of them cannot
// fail without anyone noticing. `Effect.ignore` and `Effect.catch` are not here: they let defects through. Neither is
// `Effect.onError`, a cleanup hook that reports nothing.
const CAUSE_HANDLERS = [
	"catchCause",
	"ignoreCause",
	"tapCause",
	"matchCause",
	"matchCauseEffect",
	"onExit",
	"exit",
	"sandbox",
];

function handlesCause(node) {
	if (effectMember(node, CAUSE_HANDLERS)) return true;
	if (node.type !== "CallExpression") return false;
	if (effectMember(node.callee, CAUSE_HANDLERS)) return true;
	// `effect.pipe(…, Effect.catchCause(…))`: the last step decides.
	if (propertyName(node.callee) === "pipe" && node.arguments.length > 0)
		return handlesCause(node.arguments[node.arguments.length - 1]);
	return false;
}

/** Whether the value of `node` (a call) is thrown away. */
function discarded(node) {
	const parent = node.parent;
	if (parent.type === "ExpressionStatement") return true;
	if (parent.type === "UnaryExpression" && parent.operator === "void") return true;
	// `() => Effect.runFork(…)` as a callback: nobody reads what the callback returns.
	if (parent.type === "ArrowFunctionExpression" && parent.body === node) return true;
	return false;
}

export default {
	meta: { name: "pirex" },
	rules: {
		// `@/x.ts` names `src/x.ts` from anywhere. A relative path may only reach down, to a sibling or a file below it.
		"no-relative-src-import": {
			meta: { fixable: "code" },
			create(context) {
				const file = path.resolve(context.filename);
				const src = sourceRoot(file);
				function check(source) {
					if (source?.type !== "Literal" || typeof source.value !== "string" || !source.value.startsWith(".")) return;
					const target = path.resolve(path.dirname(file), source.value);
					if (!src || !within(src, target)) return;
					// Inside src, `./x.ts` and `./dir/x.ts` stay; anything climbing with `..` goes through the alias.
					if (within(src, file) && !source.value.split("/").includes("..")) return;
					const alias = `@/${path.relative(src, target).split(path.sep).join("/")}`;
					context.report({
						node: source,
						message: `Import ${JSON.stringify(alias)} instead of reaching into src with a relative path.`,
						fix: fixer => fixer.replaceText(source, JSON.stringify(alias)),
					});
				}
				return {
					ImportDeclaration: node => check(node.source),
					ExportNamedDeclaration: node => check(node.source),
					ExportAllDeclaration: node => check(node.source),
					ImportExpression: node => check(node.source),
				};
			},
		},

		"no-catch": {
			create(context) {
				return {
					CatchClause(node) {
						context.report({ node, message: "Use Effect instead of try/catch." });
					},
				};
			},
		},

		// Audit: `attempt` ran `Effect.runSync(Effect.result(Effect.try(…)))`, starting a fiber for every synchronous try.
		"no-run-sync": {
			create(context) {
				return {
					MemberExpression(node) {
						if (effectMember(node, ["runSync", "runSyncExit"]))
							context.report({
								node,
								message:
									"Effect.runSync starts a fiber for synchronous work. Use `attempt` (Result.try) for a fallible call, or stay inside Effect.",
							});
					},
				};
			},
		},

		// Audit: lookups, startup and usage queries took an AbortSignal and raced `aborted(signal)`. Interruption already
		// cancels an Effect, a signal only reached the code that remembered to check it, and `raceFirst` waits for the
		// interrupted loser anyway, so a raced signal could not end a stuck wait early.
		"no-abort-signal": {
			create(context) {
				return {
					TSTypeReference(node) {
						if (node.typeName.type !== "Identifier" || node.typeName.name !== "AbortSignal") return;
						// `(signal: AbortSignal) => Promise` hands a signal out to promise code (as `fromPromise` does),
						// which is how interruption reaches it.
						for (let at = node.parent; at; at = at.parent) {
							if (at.type === "TSFunctionType") return;
							if (at.type.endsWith("Statement") || at.type.endsWith("Declaration") || at.type === "Program") break;
						}
						context.report({
							node,
							message:
								"Don't take an AbortSignal: interrupt the Effect instead (and use `fromPromise` to hand a signal to promise code).",
						});
					},
					CallExpression(node) {
						if (!effectMember(node.callee, ["race", "raceFirst", "raceAll", "raceAllFirst"])) return;
						const args = node.arguments.flatMap(arg => (arg.type === "ArrayExpression" ? arg.elements : [arg]));
						for (const arg of args) {
							const callee = arg?.type === "CallExpression" ? arg.callee : undefined;
							const name = callee?.type === "Identifier" ? callee.name : propertyName(callee);
							if (name && /abort/i.test(name))
								context.report({
									node: arg,
									message:
										"Racing an abort signal can't cancel anything: the race waits for the interrupted side. Interrupt the fiber instead.",
								});
						}
					},
				};
			},
		},

		// Audit: the server startup gate ran its work with `Effect.uninterruptible`, so cancelling or timing out startup
		// did nothing until the lock wait and the startup finished.
		"no-uninterruptible": {
			create(context) {
				return {
					MemberExpression(node) {
						if (effectMember(node, ["uninterruptible"]))
							context.report({
								node,
								message:
									"Effect.uninterruptible also blocks cancellation of every wait inside. Use Effect.uninterruptibleMask and `restore` the parts that may wait.",
							});
					},
				};
			},
		},

		// Audit: the startup gate waited for its lock inside `acquireUseRelease`'s acquire step, which is uninterruptible,
		// so a 30-second lock wait ignored cancellation and timeouts.
		"no-waiting-acquire": {
			create(context) {
				const waits = [
					"sleep",
					"retry",
					"repeat",
					"schedule",
					"timeout",
					"timeoutOption",
					"timeoutOrElse",
					"never",
					"race",
					"raceFirst",
					"raceAll",
					"raceAllFirst",
					"delay",
				];
				return {
					CallExpression(node) {
						if (!effectMember(node.callee, ["acquireRelease", "acquireUseRelease"])) return;
						walk(node.arguments[0], inner => {
							if (effectMember(inner, waits))
								context.report({
									node: inner,
									message:
										"The acquire step is uninterruptible: don't wait, retry or time out inside it. Wait before acquiring, or use uninterruptibleMask.",
								});
						});
					},
				};
			},
		},

		// Audit: reading a child's stdout to EOF outlived its timeout, because a grandchild that inherits the pipe keeps it
		// open after the child is killed. `commandOutput` waits for the exit, then drains the pipes for a bounded time.
		"no-pipe-text": {
			create(context) {
				const pipe = node => ["stdout", "stderr"].includes(propertyName(node));
				return {
					NewExpression(node) {
						if (node.callee.type === "Identifier" && node.callee.name === "Response" && pipe(node.arguments[0]))
							context.report({ node, message: "Use `commandOutput`: a pipe held open by a grandchild never ends." });
					},
					CallExpression(node) {
						const reads =
							(propertyName(node.callee) === "text" && pipe(node.callee.object)) ||
							(node.callee.type === "MemberExpression" &&
								node.callee.object.type === "Identifier" &&
								node.callee.object.name === "Bun" &&
								(propertyName(node.callee) ?? "").startsWith("readableStreamTo") &&
								pipe(node.arguments[0]));
						if (reads)
							context.report({ node, message: "Use `commandOutput`: a pipe held open by a grandchild never ends." });
					},
				};
			},
		},

		// Audit: worktree Git ran through `Bun.spawnSync`, freezing the pane's input, rendering and timers for seconds, and
		// for good when a hook hung.
		"no-spawn-sync": {
			create(context) {
				const sync = ["spawnSync", "execSync", "execFileSync"];
				return {
					CallExpression(node) {
						const callee = node.callee;
						const name = callee.type === "Identifier" ? callee.name : propertyName(callee);
						if (sync.includes(name))
							context.report({
								node,
								message:
									"A synchronous process blocks the event loop (input, rendering, timers). Use Bun.spawn with `commandOutput`.",
							});
					},
				};
			},
		},

		// Audit: slash commands, the worker's cancel request, `/lineage` reopening and model lookups ran in
		// `Effect.runFork(…)` fibers that nobody kept. Effect 4 logs nothing for an unhandled failure or defect in such a
		// fiber, and nothing can interrupt it, so errors vanished and "Esc cancel" cancelled nothing.
		"no-unobserved-fork": {
			create(context) {
				return {
					CallExpression(node) {
						if (!effectMember(node.callee, ["runFork"]) || !discarded(node)) return;
						const effect = node.arguments[0];
						if (effect && handlesCause(effect)) return;
						context.report({
							node,
							message:
								"This fiber is dropped, so its failures and defects vanish. Use `runDetached` (which reports them), keep the fiber, or end the effect with a cause handler such as Effect.catchCause.",
						});
					},
				};
			},
		},

		// Audit: `intercept` returned `boolean | Effect<boolean>`. Nobody returned an Effect, but callers still had to
		// handle one, and re-check their state after a yield that never came.
		"no-maybe-effect": {
			create(context) {
				return {
					TSUnionType(node) {
						if (!node.types.some(isEffectType)) return;
						const others = node.types.filter(
							type => !isEffectType(type) && type.type !== "TSUndefinedKeyword" && type.type !== "TSNullKeyword",
						);
						if (others.length > 0)
							context.report({
								node,
								message:
									"A value that may or may not be an Effect makes every caller handle both. Return one or the other (wrap plain values with Effect.succeed or Effect.sync).",
							});
					},
				};
			},
		},

		// Audit: `close(): Effect<void, unknown>` gave every caller an error to discard (`Effect.ignore(x.close())`), and
		// hid that closing has nothing useful to fail with. A close that returns nothing should handle its own failures.
		"infallible-close": {
			create(context) {
				const check = (key, returnType) => {
					const name = key?.type === "Identifier" || key?.type === "PrivateIdentifier" ? key.name : undefined;
					if (name !== "close") return;
					const type = returnType?.typeAnnotation;
					if (!isEffectType(type)) return;
					const params = (type.typeArguments ?? type.typeParameters)?.params ?? [];
					const [value, error] = params;
					if (value?.type !== "TSVoidKeyword" || !error || error.type === "TSNeverKeyword") return;
					context.report({
						node: error,
						message:
							"`close` should not fail: callers can only ignore the error. Log it inside and return Effect<void>.",
					});
				};
				const fn = value =>
					value && ["FunctionExpression", "ArrowFunctionExpression", "TSFunctionType"].includes(value.type)
						? value.returnType
						: undefined;
				return {
					MethodDefinition: node => check(node.key, node.value.returnType),
					TSMethodSignature: node => check(node.key, node.returnType),
					TSPropertySignature: node => check(node.key, fn(node.typeAnnotation?.typeAnnotation)),
					PropertyDefinition: node => check(node.key, fn(node.value) ?? fn(node.typeAnnotation?.typeAnnotation)),
					Property: node => check(node.key, fn(node.value)),
				};
			},
		},

		// Audit: replaced sessions, queued candidates and aborted previews closed in detached fibers. The pane exited
		// without waiting, so agents were never told to stop and their process groups were never killed.
		"no-detached-close": {
			create(context) {
				// `session.close()`. `this.close()` is an object closing itself, which its own close already accounts for.
				const closes = effect =>
					effect?.type === "CallExpression" &&
					propertyName(effect.callee) === "close" &&
					effect.callee.object.type !== "ThisExpression";
				const detaches = callee =>
					effectMember(callee, ["runFork", "forkDetach", "forkDaemon"]) ||
					(callee.type === "Identifier" && callee.name === "runDetached");
				return {
					CallExpression(node) {
						if (detaches(node.callee) && discarded(node) && closes(node.arguments[0]))
							context.report({
								node,
								message:
									"Nobody waits for a detached close, so the process can exit before the agent stops. Retire a session through `conversation.retire` (which `conversation.close` waits for), or yield the close.",
							});
					},
				};
			},
		},

		// Audit: the MCP handlers ran Code Mode with `Effect.runPromise(execute(code))` and dropped the request's signal, so
		// a cancelled tool call kept running and its later tool calls still executed.
		"run-promise-signal": {
			create(context) {
				return {
					CallExpression(node) {
						if (!effectMember(node.callee, ["runPromise", "runPromiseExit"]) || node.arguments.length > 1) return;
						for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
							const signal = scope.set.get("signal");
							if (signal && signal.defs.length > 0) {
								context.report({
									node,
									message: "A `signal` is in scope: pass `{ signal }` so cancelling the caller interrupts the effect.",
								});
								return;
							}
						}
					},
				};
			},
		},
	},
};
