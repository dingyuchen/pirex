// Pirex's interactive terminal UI: one Pi Durable conversation, live, in a terminal.
//
// What it shows comes from the conversation itself (`Conversation.watch()`): every committed entry (inputs, steers,
// answers, tool calls and results) and the live state in `pi.live` (whether a run is working, each running tool's
// output, why a run ended without an answer). So the pane shows exactly the conversation the agent works in, also one
// that another process started, and nothing that isn't in the store.
//
// Keyboard: Enter sends the line. While a run works, the line steers it (`whenBusy: "steer"`: placed after the
// current tool round, joining the running work); while idle it starts the next turn. Commands start with "/".
// Ctrl-C clears the line, Ctrl-D on an empty line is /exit.
import { stripVTControlCharacters } from "node:util";

const useColor = (stream) => stream.isTTY && !process.env.NO_COLOR;
const sgr = (code) => (text, on) => (on ? `\x1b[${code}m${text}\x1b[0m` : text);
const style = { dim: sgr("2"), bold: sgr("1"), cyan: sgr("36"), green: sgr("32"), red: sgr("31"), yellow: sgr("33"), magenta: sgr("35") };

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
const textOf = (content) =>
	typeof content === "string"
		? content
		: (content ?? [])
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("");

/**
 * A minimal line editor that keeps its prompt at the bottom while output scrolls above it. Raw mode, so a keystroke
 * reaches the program at once and Ctrl-C / Ctrl-D are keys, not signals.
 */
export class Terminal {
	#input;
	#output;
	#prompt = "› ";
	#buffer = "";
	#rows = 0; // rows the prompt line occupies on screen; 0 while hidden
	#handlers = {};
	#onData = (chunk) => this.#keys(chunk);
	#started = false;
	color;

	constructor({ input = process.stdin, output = process.stdout } = {}) {
		this.#input = input;
		this.#output = output;
		this.color = useColor(output);
	}

	paint(name, text) {
		return style[name](text, this.color);
	}

	/** Take the keyboard. `handlers`: `line(text)`, `interrupt()`, `eof()`. */
	start(handlers) {
		this.#handlers = handlers;
		this.#started = true;
		if (this.#input.isTTY) this.#input.setRawMode(true);
		this.#input.setEncoding("utf8");
		this.#input.on("data", this.#onData);
		this.#input.resume();
		this.#draw();
	}

	/** Give the terminal back (cooked mode, prompt removed). */
	stop() {
		if (!this.#started) return;
		this.#started = false;
		this.#hide();
		this.#input.off("data", this.#onData);
		if (this.#input.isTTY) this.#input.setRawMode(false);
		this.#input.pause();
	}

	setPrompt(prompt) {
		if (prompt === this.#prompt) return;
		this.#hide();
		this.#prompt = prompt;
		this.#draw();
	}

	/** Print `text` above the prompt. */
	print(text = "") {
		this.#hide();
		this.#output.write(`${String(text).replace(/\r?\n/g, "\r\n")}\r\n`);
		this.#draw();
	}

	#width() {
		return Math.max(20, this.#output.columns || 80);
	}

	#hide() {
		if (this.#rows === 0) return;
		this.#output.write(`\r${this.#rows > 1 ? `\x1b[${this.#rows - 1}A` : ""}\x1b[J`);
		this.#rows = 0;
	}

	#draw() {
		if (!this.#started) return;
		const line = `${this.#prompt}${this.#buffer}`;
		const length = [...stripVTControlCharacters(line)].length;
		this.#output.write(line);
		this.#rows = Math.floor(Math.max(0, length - 1) / this.#width()) + 1;
	}

	#keys(chunk) {
		// Drop escape sequences (arrows, function keys, focus reports); this editor only appends at the end.
		const text = chunk.replace(/\x1b\[[0-9;?<>]*[ -/]*[@-~]|\x1b[O\]][^\x07\x1b]?|\x1b./g, "");
		let changed = false;
		const flush = () => {
			if (changed) {
				this.#hide();
				this.#draw();
				changed = false;
			}
		};
		let previous = "";
		for (const char of text) {
			if (char === "\r" || char === "\n") {
				if (char === "\n" && previous === "\r") continue;
				const line = this.#buffer;
				this.#buffer = "";
				changed = true;
				flush();
				this.#handlers.line?.(line);
			} else if (char === "\x7f" || char === "\b") {
				this.#buffer = [...this.#buffer].slice(0, -1).join("");
				changed = true;
			} else if (char === "\x03") {
				if (this.#buffer) {
					this.#buffer = "";
					changed = true;
				} else {
					flush();
					this.#handlers.interrupt?.();
				}
			} else if (char === "\x04") {
				if (!this.#buffer) {
					flush();
					this.#handlers.eof?.();
				}
			} else if (char === "\x15") {
				this.#buffer = "";
				changed = true;
			} else if (char === "\x17") {
				this.#buffer = this.#buffer.replace(/\S*\s*$/, "");
				changed = true;
			} else if (char === "\t") {
				this.#buffer += " ";
				changed = true;
			} else if (char >= " ") {
				this.#buffer += char;
				changed = true;
			}
			previous = char;
		}
		flush();
	}
}

function describeCall(block) {
	const args = block.arguments ?? {};
	if (typeof args.prompt === "string") return clip(args.prompt.replace(/\s+/g, " "), 240);
	if (typeof args.task === "string") return `${clip(args.task.replace(/\s+/g, " "), 240)}${args.model ? `  [model ${args.model}]` : ""}`;
	return clip(JSON.stringify(args), 240);
}

/**
 * Renders a conversation's watch values into `term`: new entries once each, running tools' output line by line,
 * and run transitions. `describeUser(text)` may relabel an input (e.g. the delegated task).
 */
export class ConversationRenderer {
	#term;
	#printed = new Set();
	#toolLines = new Map(); // callId -> lines already shown
	#busy = false;
	#failure;
	#retry;
	#describeUser;
	onBusyChange = () => {};

	constructor(term, { describeUser } = {}) {
		this.#term = term;
		this.#describeUser = describeUser ?? (() => undefined);
	}

	get busy() {
		return this.#busy;
	}

	render(view) {
		const p = (name, text) => this.#term.paint(name, text);
		const live = view.docs?.["pi.live"] ?? {};
		const slots = new Map((live.tools ?? []).map((slot) => [slot.callId, slot]));
		for (const entry of view.entries ?? []) {
			if (this.#printed.has(entry.id)) continue;
			this.#printed.add(entry.id);
			// A commit that ends a call may bring its last output and its result together: output first.
			const slot = entry.kind === "pi.tool-result" ? slots.get(entry.model?.[0]?.toolCallId) : undefined;
			if (slot) this.#toolOutput(slot, p);
			this.#entry(entry, p);
		}
		for (const slot of slots.values()) this.#toolOutput(slot, p);
		const retry = live.generation?.retry;
		if (retry && retry.at !== this.#retry) {
			this.#retry = retry.at;
			this.#term.print(p("yellow", `  … model request failed, retrying: ${clip(retry.error, 200)}`));
		}
		const busy = live.run !== undefined;
		if (busy !== this.#busy) {
			this.#busy = busy;
			if (busy) this.#failure = undefined;
			this.onBusyChange(busy);
		}
		const failure = live.runFailure;
		if (!busy && failure && failure.taskId !== this.#failure) {
			this.#failure = failure.taskId;
			this.#term.print(p("red", `✗ run ended without an answer: ${failure.reason}${failure.detail ? ` (${clip(failure.detail, 300)})` : ""}`));
		}
	}

	#entry(entry, p) {
		const message = entry.model?.[0];
		switch (entry.kind) {
			case "pi.user": {
				const text = textOf(message?.content).trim();
				const label = this.#describeUser(text) ?? "you";
				this.#term.print(`${p("bold", p("magenta", `${label} ▸`))} ${text}`);
				break;
			}
			case "pirex.steer":
				this.#term.print(`${p("bold", p("yellow", "steer ▸"))} ${textOf(message?.content).trim()}`);
				break;
			case "pi.assistant": {
				for (const block of Array.isArray(message?.content) ? message.content : []) {
					if (block.type === "text" && block.text.trim()) this.#term.print(`${p("cyan", "●")} ${block.text.trim()}`);
					if (block.type === "toolCall") this.#term.print(`${p("yellow", "⚙")} ${p("bold", block.name)} ${p("dim", describeCall(block))}`);
				}
				if (message?.stopReason === "aborted") this.#term.print(p("dim", "  (answer aborted)"));
				if (message?.stopReason === "error") this.#term.print(p("red", `  (model error: ${clip(message.errorMessage ?? "", 300)})`));
				break;
			}
			case "pi.tool-result": {
				const result = message ?? {};
				const lines = textOf(result.content).trim().split("\n");
				const mark = result.isError ? p("red", "✗") : p("green", "✓");
				this.#term.print(`${mark} ${p("bold", result.toolName ?? "tool")} ${lines[0] ?? ""}`);
				for (const line of lines.slice(1, 8)) this.#term.print(`  ${line}`);
				if (lines.length > 8) this.#term.print(p("dim", `  … ${lines.length - 8} more line(s)`));
				break;
			}
			default:
				break;
		}
	}

	#toolOutput(slot, p) {
		const output = slot.output ?? "";
		const lines = output.split("\n");
		const complete = slot.status === "done" ? lines.filter((line, i) => line !== "" || i < lines.length - 1) : lines.slice(0, -1);
		const total = (slot.droppedLines ?? 0) + complete.length;
		const shown = this.#toolLines.get(slot.callId) ?? 0;
		if (total <= shown) return;
		const fresh = complete.slice(Math.max(0, complete.length - (total - shown)));
		for (const line of fresh) this.#term.print(p("dim", `  │ ${line}`));
		this.#toolLines.set(slot.callId, total);
	}
}

const HELP = [
	"Enter        send the line: steers the running work, or starts the next turn when idle",
	"/queue TEXT  queue TEXT as the next turn, after the current run answers",
	"/cancel      abort the current run",
	"/status      show what this pane is attached to",
	"/exit        leave (Ctrl-D on an empty line)",
	"Ctrl-C       clear the line",
];

/**
 * Attach `term` to `root` (a Pi Durable conversation) until the person leaves. Resolves with the reason ("exit").
 *
 * - `status()` returns lines for /status; `canExit()` returns why leaving is refused, if it is.
 * - `onCancel()` runs before the conversation is aborted by /cancel.
 * - `describeUser(text)` relabels an input in the transcript.
 * - `intercept(text)` may take a typed line instead of sending it (resolves true when it did).
 */
export async function chat({
	term,
	root,
	ctx,
	status = () => [],
	canExit = () => undefined,
	onCancel = async () => {},
	describeUser,
	intercept,
}) {
	const renderer = new ConversationRenderer(term, { describeUser });
	const prompt = (busy) => term.setPrompt(busy ? term.paint("yellow", "steer› ") : term.paint("green", "› "));
	renderer.onBusyChange = (busy) => {
		prompt(busy);
		if (!busy) term.print(term.paint("dim", "◇ idle: type a message for the next turn, /exit to leave"));
	};
	const watch = await root.watch(ctx);
	renderer.render(watch.value);
	prompt(renderer.busy);
	watch.start(async (call) => {
		if (call.kind === "value") renderer.render(call.value);
	});

	let leave;
	const left = new Promise((resolve) => (leave = resolve));
	const send = async (text, { queue = false } = {}) => {
		const busy = renderer.busy;
		try {
			if (intercept && (await intercept(text))) return;
			await root.submit(
				{
					type: "input",
					content: text,
					whenBusy: queue ? "followUp" : "steer",
					...(busy && !queue ? { entry: { kind: "pirex.steer", data: { text } } } : {}),
				},
				ctx,
			);
			if (busy) term.print(term.paint("dim", queue ? "  ↳ queued for the next turn" : "  ↳ steering: placed after the current tool round"));
		} catch (error) {
			term.print(term.paint("red", `could not send: ${error.message}`));
		}
	};
	const exit = () => {
		const refusal = canExit({ busy: renderer.busy });
		if (refusal) term.print(term.paint("yellow", refusal));
		else leave("exit");
	};
	const command = async (line) => {
		const [name, ...rest] = line.slice(1).split(" ");
		const arg = rest.join(" ").trim();
		switch (name) {
			case "help":
				for (const line of HELP) term.print(term.paint("dim", line));
				break;
			case "exit":
			case "quit":
				exit();
				break;
			case "cancel":
				if (!renderer.busy) {
					term.print(term.paint("dim", "nothing is running"));
					break;
				}
				term.print(term.paint("yellow", "cancelling the current run…"));
				await onCancel();
				await root.abort(ctx).catch((error) => term.print(term.paint("red", `abort failed: ${error.message}`)));
				break;
			case "status":
				for (const line of await status({ busy: renderer.busy })) term.print(term.paint("dim", line));
				term.print(term.paint("dim", `conversation: ${renderer.busy ? "working" : "idle"}`));
				break;
			case "queue":
				if (arg) await send(arg, { queue: true });
				break;
			default:
				term.print(term.paint("yellow", `unknown command /${name} (try /help)`));
		}
	};
	term.start({
		line: (line) => {
			const text = line.trim();
			if (!text) return;
			if (text.startsWith("/")) void command(text);
			else void send(text);
		},
		interrupt: () => term.print(term.paint("dim", "(Ctrl-C clears the line; /cancel stops the run, /exit leaves)")),
		eof: exit,
	});
	try {
		return await left;
	} finally {
		term.stop();
		await watch.stop().catch(() => {});
	}
}
