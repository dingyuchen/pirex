import { createKeymap, type Keymap } from "./keymap.js";

export type KeyContext = {
	overlay: boolean;
	released?: boolean;
	selected: "table" | "link" | "item" | undefined;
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

export type Action =
	| "model"
	| "lineage"
	| "new"
	| "resume"
	| "suggest.move"
	| "suggest.complete"
	| "suggest.accept"
	| "suggest.dismiss"
	| "question.move"
	| "question.dismiss"
	| "history.move"
	| "transcript.move"
	| "transcript.release"
	| "table.pan"
	| "link.open"
	| "item.toggle"
	| "item.attach"
	| "send"
	| "clear"
	| "exit"
	| "paste"
	| "detach"
	| "edit"
	| "page";

type Layer = Keymap<KeyContext, Action>;
type Guard = (context: KeyContext) => boolean;

function bind(keys: string[], command: Action, label: string, when?: Guard): Layer {
	return keys.map(key => ({ key, command, label, ...(when && { when }) }));
}

function movement(keys: string[], command: Action, label: string, when?: Guard): Layer {
	return bind(keys, command, label, when).map(binding => ({ ...binding, alias: true }));
}

const enter = ["return", "enter", "kpenter"];
const arrows = ["up", "down"];
const shifted = (keys: string[]) => keys.flatMap(key => [key, "S-" + key]);
const control = (key: string) => ["C-" + key, "C-S-" + key, "C-M-" + key, "C-M-S-" + key];
const modified = (keys: string[]) => shifted(keys).flatMap(key => [key, "M-" + key, "C-" + key, "C-M-" + key]);

const suggestions: Layer = [
	...movement(arrows, "suggest.move", "Move suggestion"),
	...bind(["tab"], "suggest.complete", "Complete suggestion"),
	...bind(enter, "suggest.accept", "Accept suggestion"),
	...bind(["escape", "C-escape"], "suggest.dismiss", "Dismiss suggestions"),
];

const question: Layer = [
	...bind(["escape"], "question.dismiss", "Dismiss question"),
	...movement(["up"], "question.move", "Previous answer", c => c.answering && (c.empty || c.firstLine)),
	...movement(["down"], "question.move", "Next answer", c => c.answering && (c.empty || c.lastLine)),
];

const history: Layer = [
	...movement(["up"], "history.move", "Previous message", c => c.history && c.firstLine),
	...movement(["down"], "history.move", "Next message", c => c.recalling && c.lastLine),
];

const table: Layer = movement(shifted(["left", "right", "home", "end"]), "table.pan", "Pan table");
const link: Layer = bind(shifted(["return", "enter", "z", "space"]), "link.open", "Open link");
const transcript: Layer = [
	...bind(["j", "k"], "transcript.move", "Move selection"),
	...movement(shifted(arrows), "transcript.move", "Move selection"),
	...bind(shifted(["z", "space"]), "item.toggle", "Toggle item"),
	...bind(shifted(["a"]), "item.attach", "Attach item"),
	...bind(modified(["escape", "return", "enter"]), "transcript.release", "Clear selection"),
];

const threads: Layer = [
	{ key: "n", command: "new", label: "New thread" },
	{ key: "r", command: "resume", label: "Resume thread" },
];
const commands: Layer = [
	{ key: "m", command: "model", label: "Choose model" },
	{ key: "l", command: "lineage", label: "Show lineage" },
	{ key: "t", prefix: threads, label: "Threads" },
	{ key: "j", command: "transcript.move", label: "Next transcript item", when: c => c.selectable },
	{ key: "k", command: "transcript.move", label: "Previous transcript item", when: c => c.selectable },
];

const leader: Layer = [{ key: "M-x", prefix: commands, label: "Commands", when: c => !c.approval && !c.starting }];

const shared: Layer = [
	...leader,
	...bind(
		enter.map(key => "C-" + key),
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

export function modeOwner(c: KeyContext): string {
	if (c.overlay) return "picker";
	if (c.selected) return "transcript";
	if (c.approval) return "approval";
	if (c.starting) return "starting";
	const composer = c.answering ? "answer" : c.question ? "question" : "composer";
	return c.suggestions ? composer + ".suggestions" : composer;
}

export function activeMaps(c: KeyContext): readonly Layer[] {
	// Pickers have an exclusive input fallback, including for unbound keys.
	if (c.overlay) return [];
	if (c.released) return [shared];
	if (c.selected) {
		if (c.selected === "table") return [table, transcript, leader];
		if (c.selected === "link") return [link, transcript, leader];
		return [transcript, leader];
	}
	const maps: Layer[] = [];
	if (c.suggestions) maps.push(suggestions);
	if (c.question && !c.approval) maps.push(question);
	if (!c.approval) maps.push(history);
	maps.push(shared);
	return maps;
}

export const bindings = createKeymap<KeyContext, Action>(activeMaps);

const annotations: Partial<Record<Action, string>> = {
	model: "Change the active model",
	lineage: "Browse related agents",
	new: "Start a conversation",
	resume: "Open a saved conversation",
};

export function hints(context: KeyContext, path: readonly string[]) {
	const label = path.length > 1 && bindings.resolve(context, path.slice(0, -1), path.at(-1)!)?.label;
	const title = label ? `${path.join(" ")}  ${label}` : path.join(" ");
	const rows = bindings.continuations(context, path).map(match => ({
		key: match.key,
		label: match.label,
		annotation:
			match.kind === "prefix"
				? `+ ${bindings.continuations(context, [...path, match.key]).length} commands`
				: (annotations[match.command] ?? ""),
	}));
	return { title, rows };
}

export function opensPicker(action: Action): boolean {
	return action === "model" || action === "lineage" || action === "resume";
}
