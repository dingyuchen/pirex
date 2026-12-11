// Pirex's interactive terminal UI, built on OpenTUI (https://opentui.com): one conversation, live, in a terminal.
//
// Layout, top to bottom: a header (who this agent is, its workspace and task), the transcript (sticks to the bottom
// as it grows; scroll up to read back), a status line (working or idle, and how input will be used), and the input
// box. The transcript shows what Pirex records of the conversation (conversation.ts) and, live, each tool's output.
//
// Keyboard: Enter sends the line. While the agent works, the line steers the running work; while idle it starts the
// next turn. Commands start with "/". Ctrl-C clears the line; Ctrl-D on an empty line is /exit. When the agent asks
// for approval (supervised access), the input box asks: y allows, n declines.
//
// OpenTUI loads a native library; under Node it needs `--experimental-ffi` (bin/pirex.ts and pane.ts pass it).
import {
	BoxRenderable,
	type CliRenderer,
	createCliRenderer,
	InputRenderable,
	InputRenderableEvents,
	type KeyEvent,
	type RenderContext,
	ScrollBoxRenderable,
	StyledText,
	type TextChunk,
	TextRenderable,
	bold as boldChunk,
	fg,
	italic,
} from "@opentui/core";
import type { ApprovalRequest } from "./agents/types.js";
import type { Conversation } from "./conversation.js";
import type { TranscriptEntry } from "./domain.js";
import { errorMessage } from "./fsutil.js";

export const COLORS = {
	text: "#c0caf5",
	dim: "#737aa2",
	faint: "#565f89",
	cyan: "#7dcfff",
	blue: "#7aa2f7",
	green: "#9ece6a",
	red: "#f7768e",
	yellow: "#e0af68",
	magenta: "#bb9af7",
} as const;
export type ColorName = keyof typeof COLORS;

/** A piece of a line: text in a color, optionally bold or italic. */
export type Span = { readonly text: string; readonly color?: ColorName; readonly bold?: boolean; readonly italic?: boolean };
export const span = (text: string, color?: ColorName, style: { bold?: boolean; italic?: boolean } = {}): Span => ({
	text,
	...(color ? { color } : {}),
	...style,
});

function styled(spans: readonly Span[]): StyledText {
	const chunks: TextChunk[] = spans.map((part) => {
		let chunk = fg(COLORS[part.color ?? "text"])(part.text);
		if (part.bold) chunk = boldChunk(chunk);
		if (part.italic) chunk = italic(chunk);
		return chunk;
	});
	return new StyledText(chunks);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** How a transcript entry is shown, as lines of spans (none for entries that only change state). */
export function entryLines(entry: TranscriptEntry, { taskLabel = "task", toolName }: { taskLabel?: string; toolName?: string } = {}): Span[][] {
	const text = (entry.text ?? "").trim();
	const block = (label: string, color: ColorName): Span[][] => {
		const [first = "", ...rest] = text.split("\n");
		return [[span(`${label} ▸ `, color, { bold: true }), span(first)], ...rest.map((line) => [span(`  ${line}`)])];
	};
	switch (entry.kind) {
		case "task":
			return block(taskLabel, "magenta");
		case "user":
			return block("you", "magenta");
		case "steer":
			return block("steer", "yellow");
		case "pirex":
			return block("pirex", "blue");
		case "message": {
			const [first = "", ...rest] = text.split("\n");
			return [[span("● ", "cyan"), span(first)], ...rest.map((line) => [span(`  ${line}`)])];
		}
		case "reasoning":
			return [[span(`  ∴ ${clip(text, 300)}`, "faint", { italic: true })]];
		case "tool":
			return [[span("⚙ ", "yellow"), span(entry.name ?? "tool", "text", { bold: true }), span(` ${clip(text, 400)}`, "dim")]];
		case "tool-done":
			return [
				[
					span(entry.ok === false ? "✗ " : "✓ ", entry.ok === false ? "red" : "green"),
					span(toolName ?? "", "dim"),
					span(text ? ` ${clip(text, 300)}` : "", "dim"),
				],
			];
		case "notice":
			return [[span(`! ${text}`, entry.level === "error" ? "red" : entry.level === "warn" ? "yellow" : "dim")]];
		case "idle":
			if (entry.status && entry.status !== "completed") {
				return [[span(`✗ work ${entry.status}${text ? `: ${clip(text, 300)}` : ""}`, "red")]];
			}
			return [[span("◇ idle", "faint")]];
		default:
			return [];
	}
}

export type ChatOptions = {
	/** Header lines (the first is the title). */
	header: readonly (readonly Span[])[];
	conversation: Conversation;
	/** Earlier entries of this conversation, shown before anything new. */
	replay?: readonly TranscriptEntry[];
	/** How the delegated task is labelled in the transcript. */
	taskLabel?: string;
	/** A first hint under the header. */
	intro?: string | undefined;
	/** Lines for /status. */
	status?: () => readonly string[];
	/** Why leaving is refused, if it is. */
	canExit?: () => string | undefined;
	/** Runs before the work is interrupted by /cancel. */
	onCancel?: () => void | Promise<void>;
	/** May take a typed line instead of sending it (returns true when it did). */
	intercept?: (text: string) => boolean | Promise<boolean>;
};

const HELP = [
	"Enter        send: steers the running work, or starts the next turn when idle",
	"/cancel      stop the work in progress",
	"/status      show what this pane is attached to",
	"/exit        leave (Ctrl-D on an empty line)",
	"Ctrl-C       clear the line",
	"scroll       mouse wheel, or PageUp/PageDown after clicking the transcript",
];

/** A conversation in this terminal, until the person leaves. */
export class ChatUI {
	#renderer: CliRenderer;
	/** The renderer as renderables take it (OpenTUI's own types disagree under exactOptionalPropertyTypes). */
	#ctx: RenderContext;
	#options: ChatOptions;
	#log: ScrollBoxRenderable;
	#status: TextRenderable;
	#inputBox: BoxRenderable;
	#input: InputRenderable;
	#toolNames = new Map<string, string>();
	#toolLines = new Map<string, number>();
	#toolPartial = new Map<string, string>();
	#approvals: ApprovalRequest[] = [];
	#offConversation: () => void = () => {};
	#closed: Promise<void>;
	#leave: () => void = () => {};

	private constructor(renderer: CliRenderer, options: ChatOptions) {
		this.#renderer = renderer;
		this.#ctx = renderer as unknown as RenderContext;
		this.#options = options;
		const r = this.#ctx;
		const root = new BoxRenderable(r, { width: "100%", height: "100%", flexDirection: "column" });
		const header = new BoxRenderable(r, {
			flexDirection: "column",
			borderStyle: "rounded",
			borderColor: COLORS.faint,
			paddingLeft: 1,
			paddingRight: 1,
			flexShrink: 0,
		});
		for (const line of options.header) header.add(new TextRenderable(r, { content: styled(line), wrapMode: "none" }));
		this.#log = new ScrollBoxRenderable(r, {
			flexGrow: 1,
			minHeight: 0,
			stickyScroll: true,
			stickyStart: "bottom",
			paddingLeft: 1,
			paddingRight: 1,
		});
		this.#status = new TextRenderable(r, { content: "", flexShrink: 0, paddingLeft: 1 });
		this.#inputBox = new BoxRenderable(r, {
			borderStyle: "rounded",
			borderColor: COLORS.green,
			title: " message ",
			height: 3,
			flexShrink: 0,
			paddingLeft: 1,
		});
		this.#input = new InputRenderable(r, {
			width: "100%",
			placeholder: "type a message, /help for commands",
			textColor: COLORS.text,
			cursorColor: COLORS.text,
			maxLength: 100_000,
		});
		this.#inputBox.add(this.#input);
		root.add(header);
		root.add(this.#log);
		root.add(this.#status);
		root.add(this.#inputBox);
		renderer.root.add(root);
		this.#closed = new Promise<void>((resolve) => renderer.once("destroy", () => resolve()));
	}

	/** Take over the terminal (alternate screen) and show the conversation. */
	static async open(options: ChatOptions): Promise<ChatUI> {
		const renderer = await createCliRenderer({ exitOnCtrlC: false, exitSignals: ["SIGTERM", "SIGHUP", "SIGQUIT"], useMouse: true });
		const ui = new ChatUI(renderer, options);
		ui.#start();
		return ui;
	}

	#start(): void {
		const o = this.#options;
		for (const entry of o.replay ?? []) this.#show(entry);
		if (o.replay?.length) this.line([span("── reopened ──", "faint")]);
		if (o.intro) this.line([span(o.intro, "dim")]);
		for (const entry of o.conversation.recorded) this.#show(entry);
		this.#offConversation = o.conversation.on((event) => {
			if (event.type === "entry") this.#show(event.entry);
			else if (event.type === "tool-output") this.#toolOutput(event.id, event.text);
			else this.#ask(event.request);
		});
		this.#input.on(InputRenderableEvents.ENTER, (value: string) => {
			this.#input.value = "";
			void this.#submit(value.trim());
		});
		this.#renderer.keyInput.on("keypress", (key: KeyEvent) => {
			if (key.ctrl && key.name === "c") {
				key.preventDefault();
				if (this.#input.value) this.#input.value = "";
				else this.line([span("(Ctrl-C clears the line; /cancel stops the work, /exit leaves)", "faint")]);
			} else if (key.ctrl && key.name === "d" && !this.#input.value) {
				key.preventDefault();
				this.#exit();
			}
		});
		this.#input.focus();
		this.refresh();
	}

	/** Print a line of spans in the transcript. */
	line(spans: readonly Span[]): void {
		this.#log.content.add(new TextRenderable(this.#ctx, { content: styled(spans), wrapMode: "word" }));
	}

	/** Print a dim note in the transcript. */
	note(text: string, color: ColorName = "dim"): void {
		for (const part of text.split("\n")) this.line([span(`· ${part}`, color)]);
	}

	#show(entry: TranscriptEntry): void {
		if (entry.kind === "tool" && entry.id) this.#toolNames.set(entry.id, entry.name ?? "tool");
		if (entry.kind === "tool-done" && entry.id) {
			const rest = this.#toolPartial.get(entry.id);
			if (rest) this.#toolOutputLine(entry.id, rest);
			this.#toolPartial.delete(entry.id);
		}
		const toolName = entry.kind === "tool-done" && entry.id ? this.#toolNames.get(entry.id) : undefined;
		for (const spans of entryLines(entry, { ...(this.#options.taskLabel ? { taskLabel: this.#options.taskLabel } : {}), ...(toolName ? { toolName } : {}) })) {
			this.line(spans);
		}
		if (entry.kind === "busy" || entry.kind === "idle") this.refresh();
	}

	#toolOutput(id: string, text: string): void {
		const buffered = (this.#toolPartial.get(id) ?? "") + text;
		const lines = buffered.split("\n");
		this.#toolPartial.set(id, lines.pop() ?? "");
		for (const line of lines) this.#toolOutputLine(id, line);
	}

	#toolOutputLine(id: string, line: string): void {
		const shown = this.#toolLines.get(id) ?? 0;
		this.#toolLines.set(id, shown + 1);
		if (shown < 12) this.line([span(`  │ ${clip(line, 400)}`, "faint")]);
		else if (shown === 12) this.line([span("  │ …", "faint")]);
	}

	#ask(request: ApprovalRequest): void {
		this.#approvals.push(request);
		this.line([span("? ", "yellow", { bold: true }), span(`allow ${request.title}`, "yellow"), span(request.detail ? `  (${request.detail})` : "", "dim")]);
		this.refresh();
	}

	/** Redraw the status line and the input box's title for the conversation's state. */
	refresh(): void {
		const session = this.#options.conversation.session;
		const busy = session.busy;
		const who = `${session.agent}${session.model && !session.agent.includes(":") ? ` (${session.model})` : ""}`;
		if (this.#approvals.length) {
			this.#inputBox.title = " approve? y / n ";
			this.#inputBox.borderColor = COLORS.yellow;
		} else if (busy) {
			this.#inputBox.title = session.steering === "native" ? " steer: joins the running work " : " queued: sent when this turn ends ";
			this.#inputBox.borderColor = COLORS.yellow;
		} else {
			this.#inputBox.title = " message ";
			this.#inputBox.borderColor = COLORS.green;
		}
		this.#status.content = styled([
			span(busy ? "● working" : "◇ idle", busy ? "yellow" : "faint"),
			span(`  ${who}`, "dim"),
		]);
	}

	async #submit(text: string): Promise<void> {
		if (!text) return;
		const approval = this.#approvals[0];
		if (approval) {
			const answer = text.toLowerCase();
			if (answer !== "y" && answer !== "n" && answer !== "yes" && answer !== "no") {
				this.note("answer y or n");
				return;
			}
			this.#approvals.shift();
			const allow = answer.startsWith("y");
			approval.respond(allow);
			this.note(allow ? "allowed" : "declined", allow ? "green" : "yellow");
			this.refresh();
			return;
		}
		if (text.startsWith("/")) return this.#command(text);
		const o = this.#options;
		try {
			if (o.intercept && (await o.intercept(text))) return;
			o.conversation.send(text, "user");
		} catch (error) {
			this.note(`could not send: ${errorMessage(error)}`, "red");
		}
		this.refresh();
	}

	async #command(line: string): Promise<void> {
		const [name = ""] = line.slice(1).split(" ");
		const o = this.#options;
		switch (name) {
			case "help":
				for (const help of HELP) this.note(help);
				break;
			case "exit":
			case "quit":
				this.#exit();
				break;
			case "cancel":
				if (!o.conversation.busy) {
					this.note("nothing is running");
					break;
				}
				this.note("stopping the work in progress…", "yellow");
				try {
					await o.onCancel?.();
					await o.conversation.interrupt();
				} catch (error) {
					this.note(`cancel failed: ${errorMessage(error)}`, "red");
				}
				break;
			case "status":
				for (const statusLine of o.status?.() ?? []) this.note(statusLine);
				this.note(`conversation: ${o.conversation.busy ? "working" : "idle"} (${o.conversation.session.agent}, session ${o.conversation.session.sessionId})`);
				break;
			default:
				this.note(`unknown command /${name} (try /help)`, "yellow");
		}
	}

	#exit(): void {
		const refusal = this.#options.canExit?.();
		if (refusal) this.note(refusal, "yellow");
		else this.#leave();
	}

	/** Resolves when the person leaves (/exit, Ctrl-D) or the terminal goes away. Gives the terminal back. */
	async run(): Promise<void> {
		await Promise.race([new Promise<void>((resolve) => (this.#leave = resolve)), this.#closed]);
		this.close();
		await this.#renderer.closed.catch(() => {});
	}

	/** Give the terminal back. Idempotent. */
	close(): void {
		this.#offConversation();
		for (const approval of this.#approvals.splice(0)) approval.respond(false);
		this.#renderer.destroy();
	}
}
