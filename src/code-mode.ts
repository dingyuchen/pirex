// Confined Code Mode runtime for Pirex orchestration tools, backed by `@opencode/codemode` (Psychoscript).
// Exposes a single `pirex_execute` tool whose scripts can invoke Pirex operations under `tools.pirex.*`
// with bounded program size, runtime, tool calls, output size, and no host filesystem/network/process capabilities.
import { CodeMode, Namespace, Tool, toolError } from "@opencode/codemode";
import { obj as closedObject, arr, bool, opt, str } from "@earendil-works/pi-schema";
import { obj } from "./agents/json.ts";
import { Effect } from "effect";
import type { CodeModeSpec } from "./agents/types.ts";
import { listAgents } from "./agents/registry.ts";
import { MESSAGE_LIMIT, openObject } from "./domain.ts";
import { isChildId } from "./layout.ts";
import {
	type PirexToolContext,
	outputs,
	runAgents,
	runCancelChild,
	runChildren,
	runDelegate,
	runDisplay,
	runSetTitle,
	runSendMessage,
	type ToolResult,
} from "./pirex-tools.ts";

export const CODE_MODE_TOOL_NAME = "pirex_execute";

export const CODE_MODE_LIMITS = {
	maxProgramBytes: 32 * 1024,
	timeoutMs: 30_000,
	maxToolCalls: 32,
	maxOutputBytes: 32 * 1024,
	maxResponseBytes: 64 * 1024,
} as const;

export type CodeModeLimits = Partial<Record<keyof typeof CODE_MODE_LIMITS, number>>;

function wrapSync<T>(fn: (args: Record<string, unknown>) => ToolResult<T>) {
	return (input: unknown) =>
		Effect.suspend(() => {
			let result: ToolResult<T>;
			try {
				result = fn(obj(input));
			} catch {
				return Effect.fail(toolError("Pirex tool failed unexpectedly."));
			}
			return result.ok ? Effect.succeed(result.data) : Effect.fail(toolError(result.text));
		});
}

function wrapAsync<T>(fn: (args: Record<string, unknown>) => Promise<ToolResult<T>>) {
	return (input: unknown) =>
		Effect.tryPromise({
			try: () => fn(obj(input)),
			catch: () => toolError("Pirex tool failed unexpectedly."),
		}).pipe(Effect.flatMap(result => (result.ok ? Effect.succeed(result.data) : Effect.fail(toolError(result.text)))));
}

const stringInput = (description: string) => opt(str({ description }));
const filePaths = (description: string) => opt(arr(str(), { description }));
const noArgs = openObject({});

function buildDescription(catalog: ReadonlyArray<CodeMode.ToolDescription>, limits: Required<CodeModeLimits>): string {
	const signatures = catalog.map(entry => `// ${entry.description}\n${entry.signature}`).join("\n\n");
	return [
		"Execute a confined JavaScript (Psychoscript) program with access to Pirex orchestration tools under `tools.pirex.*`.",
		"Use this single tool to inspect agents/children, delegate one or many tasks, switch child models, send messages, cancel children, or display images/Markdown in one turn.",
		"",
		"Runtime & syntax:",
		"- Top-level `await` is supported. Use `return <value>` or leave a final expression as the JSON-serializable result (`undefined` becomes `null`).",
		"- Pure JS built-ins (`Array`, `Object`, `JSON`, `Promise.all`, `Math`, `String`, `Map`, `Set`, `console.log`) and `tools.pirex.*` only. No `process`, `fs`, network, timers, or external packages.",
		"- `delegate` and `send_message` return immediately. Never wait or poll for child results or replies; end your turn and results arrive as `[Pirex]` messages.",
		`- Bounds: program <= ${limits.maxProgramBytes} bytes, timeout ${limits.timeoutMs} ms, <= ${limits.maxToolCalls} tool calls, output <= ${limits.maxOutputBytes} bytes.`,
		"",
		"Available tools:",
		"```ts",
		signatures,
		"```",
		"",
		"Example:",
		"```js",
		"const { agents } = await tools.pirex.agents();",
		'const job = await tools.pirex.delegate({ name: "Login tests", task: "...", worktree: true });',
		"return { child_id: job.child_id, existing: agents.length };",
		"```",
	].join("\n");
}

function formatResult(result: CodeMode.Result, maxResponseBytes: number): { text: string; isError: boolean } {
	const payload = {
		...(result.ok ? { ok: true, value: result.value ?? null } : { ok: false, error: result.error }),
		...(result.logs?.length ? { logs: result.logs } : {}),
		...(result.ok && result.warnings?.length ? { warnings: result.warnings } : {}),
		...(result.truncated ? { truncated: true } : {}),
		...(result.toolCalls.length ? { toolCalls: result.toolCalls.map(call => call.name) } : {}),
	};
	const text = JSON.stringify(payload);
	if (Buffer.byteLength(text) > maxResponseBytes)
		return errorPayload("ResponseTooLarge", "Return less data. Earlier tool calls may have completed.");
	return { text, isError: !result.ok };
}

function errorPayload(kind: string, message: string): { text: string; isError: boolean } {
	return {
		text: JSON.stringify({ ok: false, error: { kind, message } }),
		isError: true,
	};
}

export function createPirexCodeMode(
	runDir: string,
	childId?: string,
	limits?: CodeModeLimits,
	freshParent = false,
): CodeModeSpec {
	if (childId !== undefined && !isChildId(childId)) throw new Error("invalid child ID");
	const ctx: PirexToolContext = { runDir, childId };
	const resolvedLimits = { ...CODE_MODE_LIMITS, ...limits };
	const availableProviders = listAgents()
		.filter(agent => agent.available)
		.map(agent => agent.name);

	const pirexNamespace = Namespace.make({
		description: "Pirex multi-agent orchestration tools",
		tools: {
			...(freshParent && childId === undefined
				? {
						set_title: Tool.make({
							description: "Set this new parent session's terminal title once. Choose a short task name.",
							input: { type: "object", ...closedObject({ title: str() }) },
							output: outputs.set_title,
							execute: wrapSync(args => runSetTitle(runDir, args)),
						}),
					}
				: {}),
			delegate: Tool.make({
				description:
					"Start a new child pane (name + task) or switch an open direct child's model/effort (child_id + provider/model/effort). Returns immediately with child_id.",
				input: openObject({
					name: stringInput("Distinct 2-4 word task name for a new pane (up to 32 chars)."),
					task: stringInput("Complete, self-contained instruction for a new child."),
					worktree: opt(bool({ description: "Start a new child in an isolated Git worktree from HEAD." })),
					child_id: stringInput(
						"Existing direct child ID for a model/effort switch (do not combine with task/worktree).",
					),
					provider: stringInput(`Optional provider name (available: ${availableProviders.join(", ")}).`),
					model: stringInput("Optional model ID for the provider."),
					effort: stringInput("Optional reasoning/thinking effort level."),
					attachments: filePaths("Optional file paths to send with a new child task (up to 10, <= 20 MB each)."),
				}),
				output: outputs.delegate,
				execute: wrapAsync(args => runDelegate(ctx, args)),
			}),
			agents: Tool.make({
				description: "List other agents in this run with structured rows and a 120-character task preview.",
				input: noArgs,
				output: outputs.agents,
				execute: wrapSync(() => runAgents(ctx)),
			}),
			children: Tool.make({
				description: "List direct children with status, task previews, worktrees and usage counts.",
				input: noArgs,
				output: outputs.children,
				execute: wrapSync(() => runChildren(ctx)),
			}),
			send_message: Tool.make({
				description: `Send a message to \`parent\` or a child ID (at most ${MESSAGE_LIMIT} messages per run). Returns immediately.`,
				input: openObject({
					to: str({ description: "`parent`, or a child ID such as c-1a2b3c4d5e." }),
					text: str({ description: "Self-contained message text." }),
					attachments: filePaths("Optional file paths (up to 10, <= 20 MB each)."),
				}),
				output: outputs.send_message,
				execute: wrapSync(args => runSendMessage(ctx, args)),
			}),
			cancel_child: Tool.make({
				description: "Stop a direct child that is still working. Its cancelled result arrives later as a message.",
				input: openObject({
					child_id: str({ description: "Direct child ID, e.g. c-1a2b3c4d5e." }),
				}),
				output: outputs.cancel_child,
				execute: wrapSync(args => runCancelChild(ctx, args)),
			}),
			display: Tool.make({
				description: "Show an image, Markdown, or both inline in this conversation. Supply path, markdown, or both.",
				input: {
					type: "object",
					...closedObject({
						path: stringInput("Local PNG, JPEG, GIF, or WebP path."),
						markdown: stringInput("Markdown to display above the image or on its own."),
					}),
				},
				output: outputs.display,
				execute: wrapSync(args => runDisplay(ctx, args)),
			}),
		},
	});

	const runtime = CodeMode.make({
		tools: { pirex: pirexNamespace },
		limits: {
			timeoutMs: resolvedLimits.timeoutMs,
			maxToolCalls: resolvedLimits.maxToolCalls,
			maxOutputBytes: resolvedLimits.maxOutputBytes,
		},
	});

	const description = buildDescription(runtime.catalog, resolvedLimits);

	return {
		description,
		execute: async (code: string) => {
			if (typeof code !== "string" || !code.trim()) {
				return errorPayload("InvalidInput", "`code` must be a non-empty string.");
			}
			const size = Buffer.byteLength(code, "utf8");
			if (size > resolvedLimits.maxProgramBytes) {
				return errorPayload(
					"ProgramTooLarge",
					`Program size (${size} bytes) exceeds the ${resolvedLimits.maxProgramBytes}-byte limit.`,
				);
			}
			try {
				const result = await Effect.runPromise(runtime.execute(code));
				return formatResult(result, resolvedLimits.maxResponseBytes);
			} catch {
				return errorPayload("ExecutionFailure", "Code Mode execution failed unexpectedly.");
			}
		},
	};
}
