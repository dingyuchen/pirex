import type { CliRenderer, KeyEvent } from "@opentui/core";
import { createDefaultOpenTuiKeymap, createOpenTuiKeymapHost } from "@opentui/keymap/opentui";
import { registerLeader, registerEscapeClearsPendingSequence } from "@opentui/keymap/addons";
import { movementAliases } from "./keys.ts";

export type KeyContext = {
	overlay: boolean;
	selected: "table" | "image" | "link" | "block" | "item" | undefined;
	suggestions: boolean;
	question: boolean;
	answering: boolean;
	approval: boolean;
	starting: boolean;
	empty: boolean;
	attachments: boolean;
	queued: boolean;
	selectable: boolean;
	firstLine: boolean;
	lastLine: boolean;
	history: boolean;
	recalling: boolean;
};

type Guard = (context: KeyContext) => boolean;

function bind<T extends string>(keys: string[], command: T, label: string, when?: Guard) {
	return keys.map(key => ({ key, command, label, ...(when && { when }) }));
}

function movement<T extends string>(keys: string[], command: T, label: string, when?: Guard) {
	return bind(
		keys.flatMap(key => {
			const alias = movementAliases.get(key);
			return alias ? [key, alias] : [key];
		}),
		command,
		label,
		when,
	);
}

const enter = ["return", "enter", "kpenter"];
const arrows = ["up", "down"];
const shifted = (keys: string[]) => keys.flatMap(key => [key, "shift+" + key]);
const control = (key: string) => ["ctrl+" + key, "ctrl+shift+" + key, "ctrl+meta+" + key, "ctrl+meta+shift+" + key];
const modified = (keys: string[]) =>
	shifted(keys).flatMap(key => [key, "meta+" + key, "ctrl+" + key, "ctrl+meta+" + key]);

const suggestions = [
	...movement(arrows, "suggest.move", "Move suggestion"),
	...bind(["tab"], "suggest.complete", "Complete suggestion"),
	...bind(enter, "suggest.accept", "Accept suggestion"),
	...bind(["escape", "ctrl+escape"], "suggest.dismiss", "Dismiss suggestions"),
];

const question = [
	...bind(["escape"], "question.dismiss", "Dismiss question"),
	...movement(["up"], "question.move", "Previous answer", c => c.answering && (c.empty || c.firstLine)),
	...movement(["down"], "question.move", "Next answer", c => c.answering && (c.empty || c.lastLine)),
];

const history = [
	...movement(["up"], "history.move", "Previous message", c => c.history && c.firstLine),
	...movement(["down"], "history.move", "Next message", c => c.recalling && c.lastLine),
];

const table = movement(shifted(["left", "right", "home", "end"]), "table.pan", "Pan table");
const image = bind(enter, "image.open", "Open image");
const link = bind(shifted(["return", "enter", "z", "space"]), "link.open", "Open link");
const block = bind(shifted(["c"]), "block.copy", "Copy block");
const transcript = [
	...bind(["j", "k"], "transcript.move", "Move selection"),
	...movement(shifted(arrows), "transcript.move", "Move selection"),
	...bind(["meta+a"], "transcript.edge", "Start of conversation"),
	...bind(["meta+e"], "transcript.edge", "End of conversation"),
	...bind(shifted(["z", "space"]), "item.toggle", "Toggle item"),
	...bind(shifted(["a"]), "item.attach", "Attach item"),
	...bind(modified(["escape", "return", "enter"]), "transcript.release", "Clear selection"),
];

const threads = [...bind(["<leader>tn"], "new", "New thread"), ...bind(["<leader>tr"], "resume", "Resume thread")];
const shortcuts = [
	...bind(["<leader>m"], "model", "Choose model"),
	...bind(["<leader>l"], "lineage", "Show lineage"),
	...bind(["<leader>p"], "pick", "Pick transcript item"),
	...threads,
	...bind(["meta+n"], "transcript.move", "Next transcript item", c => c.selectable),
	...bind(["meta+p"], "transcript.move", "Previous transcript item", c => c.selectable),
];

const shared = [
	...bind(
		enter.map(key => "ctrl+" + key),
		"send",
		"Send now",
	),
	...bind(control("c"), "clear", "Clear line"),
	...bind(control("d"), "exit", "Exit", c => c.empty),
	...bind(control("v"), "paste", "Paste clipboard"),
	...bind(modified(["backspace"]), "detach", "Detach last attachment", c => c.empty && c.attachments),
	...bind(
		shifted(["backspace"]),
		"edit",
		"Edit queued steer",
		c => c.empty && !c.attachments && c.queued && !c.approval && !c.answering,
	),
	...bind(modified(["pageup", "pagedown"]), "page", "Scroll transcript"),
];

const layers = [
	[70, shortcuts, c => !c.approval && !c.starting],
	[60, table, c => c.selected === "table"],
	[60, image, c => c.selected === "image"],
	[60, link, c => c.selected === "link"],
	[60, block, c => c.selected === "block"],
	[50, transcript, c => !!c.selected],
	[40, suggestions, c => !c.selected && c.suggestions],
	[30, question, c => !c.selected && c.question && !c.approval],
	[20, history, c => !c.selected && !c.approval],
	[10, shared, () => true],
] as const satisfies readonly [priority: number, bindings: ReturnType<typeof bind>, active: Guard][];
export type Action = (typeof layers)[number][1][number]["command"];

export function modeOwner(c: KeyContext): string {
	if (c.overlay) return "picker";
	if (c.selected) return "transcript";
	if (c.approval) return "approval";
	if (c.starting) return "starting";
	const composer = c.answering ? "answer" : c.question ? "question" : "composer";
	return c.suggestions ? composer + ".suggestions" : composer;
}

const annotations: Partial<Record<Action, string>> = {
	model: "Change the active model",
	lineage: "Browse related agents",
	pick: "Search and preview the transcript",
	new: "Start a conversation",
	resume: "Open a saved conversation",
};

export type PrefixState = {
	owner: string;
	path: string[];
	title: string;
	rows: { key: string; label: string; annotation: string }[];
	index: number;
};
export function createBindings(
	renderer: CliRenderer,
	ui: {
		read: () => KeyContext;
		before: (event: KeyEvent) => "consume" | "textarea" | undefined;
		run: (action: Action, event: KeyEvent) => void;
		pending: (prefix: PrefixState) => void;
		miss: (event: KeyEvent) => void;
		path: () => readonly string[] | undefined;
		release: (action: Action) => void;
	},
) {
	const map = createDefaultOpenTuiKeymap(renderer);
	registerLeader(map, { trigger: "ctrl+x" });
	registerEscapeClearsPendingSequence(map);
	let context: KeyContext | undefined;
	map.registerBindingFields({
		when(value, ctx) {
			if (typeof value !== "function") throw new TypeError("Expected a binding guard");
			ctx.activeWhen(() => !!context && value(context));
		},
	});
	for (const [priority, bindings, active] of layers) {
		map.registerLayer({
			priority,
			enabled: () => !!context && active(context),
			bindings: bindings.map(({ key, command, label, when }) => ({
				key,
				desc: label,
				...(when && { when }),
				...(annotations[command] ? { group: annotations[command] } : {}),
				// Enter may still submit a completed command with an optional argument.
				preventDefault: command !== "suggest.accept",
				cmd: ({ event }) => {
					if (bindings === shared) ui.release(command);
					ui.run(command, event);
				},
			})),
		});
	}
	const { createCommandEvent } = createOpenTuiKeymapHost(renderer);
	function send(name: string, ctrl = false) {
		renderer.keyInput.emit("keypress", Object.assign(createCommandEvent(), { name, ctrl }));
	}
	let restoring = false;
	map.intercept(
		"key",
		({ event, consume }) => {
			if (restoring) return;
			const overlay = ui.before(event);
			if (overlay) {
				// Stopping propagation would also block the focused overlay's textarea.
				context = undefined;
				if (overlay === "consume") consume();
				return;
			}
			context = ui.read();
			const path = ui.path();
			if (!path || map.hasPendingSequence()) return;
			// OpenTUI clears a chord on focus change. Restore it before the next command key.
			restoring = true;
			try {
				send("x", true);
				for (const key of path.slice(1)) send(key);
			} finally {
				restoring = false;
			}
		},
		{ priority: 100 },
	);
	map.intercept("key:after", ({ event, reason, pendingSequence }) => {
		if (restoring || !context) return;
		if (reason === "sequence-pending") {
			const path = pendingSequence.map(part => (part.tokenName === "leader" ? "C-x" : part.stroke.name));
			// Snapshot the menu while the sequence is active. Drawing it must never dispatch keys.
			ui.pending({ owner: modeOwner(context), path, index: 0, ...hints(path) });
		} else if (
			reason === "sequence-miss" ||
			reason === "no-match" ||
			(reason === "intercept-consumed" && event.name === "escape")
		)
			ui.miss(event);
	});
	function hints(path: readonly string[]) {
		const rows = map.getActiveKeys({ includeMetadata: true }).map(k => ({
			key: k.stroke.name,
			label: k.continues ? "Threads" : String(k.bindingAttrs?.["desc"] ?? ""),
			annotation: k.continues ? `+ ${threads.length} commands` : String(k.bindingAttrs?.["group"] ?? ""),
		}));
		return { title: path.join(" ") + (path.length > 1 ? "  Threads" : ""), rows };
	}
	return { send, clear: () => map.clearPendingSequence() };
}

export function opensPicker(action: Action): action is "model" | "lineage" | "resume" | "pick" {
	return action === "model" || action === "lineage" || action === "resume" || action === "pick";
}
