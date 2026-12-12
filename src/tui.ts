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
// Attachments: `/attach PATH…`, pasting or dragging in file paths, and Ctrl-V or `/paste` (a screenshot on the
// clipboard) put files in the composer's tray, above the input box: each is a chip with a preview of the picture (or
// the file's name and type). A click on a chip, `/detach N`, or Backspace on an empty line removes one. Enter sends
// them with the line (or alone). The transcript shows the pictures that were sent and the ones the agent sends back,
// again when the conversation reopens (images.ts draws them).
//
// OpenTUI loads a native library; under Node it needs `--experimental-ffi` (bin/pirex.ts and pane.ts pass it).
import {
	BoxRenderable,
	type CliRenderer,
	createCliRenderer,
	decodePasteBytes,
	InputRenderable,
	InputRenderableEvents,
	type KeyEvent,
	type PasteEvent,
	type RenderContext,
	ScrollBoxRenderable,
	StyledText,
	type TextChunk,
	TextRenderable,
	bold as boldChunk,
	fg,
	italic,
} from "@opentui/core";
import { describeAttachment, displaySafe, formatBytes, LIMITS, pastedPaths, shellWords } from "./attachments.js";
import type { ApprovalRequest } from "./agents/types.js";
import type { Conversation } from "./conversation.js";
import type { Attachment, TranscriptEntry } from "./domain.js";
import { errorMessage } from "./fsutil.js";
import { AttachmentView, type ClipboardImage, readClipboardImage, Thumbnails } from "./images.js";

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

export function styled(spans: readonly Span[]): StyledText {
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
		case "media":
			return entry.id === undefined
				? [[span("● ", "cyan"), span("the agent sent:", "dim")]]
				: [[span("  │ ", "faint"), span("the tool returned:", "faint")]];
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

/** The line under an attachment in the transcript: `▣ shot.png · 1280×800 · 412 KB`. */
export const attachmentCaption = (attachment: Attachment): Span[] => [
	span(attachment.kind === "image" ? "▣ " : "▤ ", attachment.kind === "image" ? "cyan" : "blue"),
	span(describeAttachment(attachment), "dim"),
];

/** Largest picture in the transcript, and in a composer chip, in cells. */
const TRANSCRIPT_IMAGE = { cols: 64, rows: 16 } as const;
const CHIP_IMAGE = { cols: 18, rows: 4 } as const;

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
	/** May take a typed line (and its attachments) instead of sending it (returns true when it did). */
	intercept?: (text: string, attachments: readonly Attachment[]) => boolean | Promise<boolean>;
	/** Where relative attachment paths start (default: the current directory). */
	cwd?: string;
	/** Reads a screenshot from the clipboard (default: the system clipboard). */
	clipboard?: () => Promise<ClipboardImage | string>;
};

const HELP = [
	"Enter        send: steers the running work, or starts the next turn when idle",
	"/attach PATH attach files or images (quote paths with spaces); pasting or dragging in paths works too",
	"/paste       attach the screenshot on the clipboard (also Ctrl-V)",
	"/detach [N]  remove attachment N, or all; Backspace on an empty line or a click on a chip removes one",
	"/cancel      stop the work in progress",
	"/status      show what this pane is attached to",
	"/exit        leave (Ctrl-D on an empty line)",
	"Ctrl-C       clear the line",
	"scroll       mouse wheel, or PageUp/PageDown",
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
	#tray: BoxRenderable;
	#thumbnails = new Thumbnails();
	/** Attachments waiting in the composer, sent with the next line. */
	#pending: Attachment[] = [];
	#chips: AttachmentView[] = [];
	/** Pictures in the transcript, sized again when the terminal is resized. */
	#views: AttachmentView[] = [];
	#toolNames = new Map<string, string>();
	#toolLines = new Map<string, number>();
	#toolPartial = new Map<string, string>();
	#approvals: ApprovalRequest[] = [];
	#offConversation: () => void = () => {};
	#closed: Promise<void>;
	#leave: () => void = () => {};

	private constructor(renderer: CliRenderer, options: ChatOptions) {
		this.#renderer = renderer;
		this.#ctx = renderer.root.ctx;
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
		this.#tray = new BoxRenderable(r, { flexDirection: "row", flexWrap: "wrap", flexShrink: 0, paddingLeft: 1, columnGap: 1, visible: false });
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
		root.add(this.#tray);
		root.add(this.#inputBox);
		renderer.root.add(root);
		this.#closed = new Promise<void>((resolve) => renderer.once("destroy", () => resolve()));
	}

	/** Take over the terminal (alternate screen) and show the conversation; or use `renderer` (tests). */
	static async open(options: ChatOptions, renderer?: CliRenderer): Promise<ChatUI> {
		const ui = new ChatUI(renderer ?? (await createCliRenderer({ exitOnCtrlC: false, exitSignals: ["SIGTERM", "SIGHUP", "SIGQUIT"], useMouse: true })), options);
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
			} else if (key.ctrl && key.name === "v") {
				key.preventDefault();
				void this.pasteClipboard();
			} else if (key.name === "backspace" && !this.#input.value && this.#pending.length) {
				key.preventDefault();
				this.detach(this.#pending.length - 1);
			} else if (key.name === "pageup" || key.name === "pagedown") {
				// Scroll the transcript (pictures take room) without leaving the input.
				key.preventDefault();
				const page = Math.max(1, Number(this.#log.height) - 2);
				this.#log.scrollBy(key.name === "pageup" ? -page : page);
			}
		});
		this.#renderer.keyInput.on("paste", (event: PasteEvent) => this.#paste(event));
		this.#renderer.on("resize", () => {
			const cols = this.#transcriptCols();
			for (const view of this.#views) view.refit(cols);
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

	/** The pending attachments (composer tray). */
	get pending(): readonly Attachment[] {
		return this.#pending;
	}

	/** The pictures and files shown in the transcript so far. */
	get views(): readonly AttachmentView[] {
		return this.#views;
	}

	/** The composer's chips. */
	get chips(): readonly AttachmentView[] {
		return this.#chips;
	}

	#transcriptCols(): number {
		return Math.max(4, Math.min(TRANSCRIPT_IMAGE.cols, this.#renderer.width - 8));
	}

	#showAttachments(attachments: readonly Attachment[], indent: number): void {
		for (const attachment of attachments) {
			const view = new AttachmentView(this.#ctx, {
				attachment,
				thumbnails: this.#thumbnails,
				maxCols: this.#transcriptCols(),
				maxRows: TRANSCRIPT_IMAGE.rows,
				caption: styled(attachmentCaption(attachment)),
				unavailable: (reason) => styled([span(`(no preview: ${reason})`, "faint")]),
				paddingLeft: indent,
			});
			this.#log.content.add(view);
			this.#views.push(view);
		}
	}

	/** Put an attachment in the composer's tray. */
	#addPending(attachment: Attachment): void {
		if (this.#pending.some((pending) => pending.sha256 === attachment.sha256 && pending.name === attachment.name)) {
			this.note(`${displaySafe(attachment.name)} is already attached`, "yellow");
			return;
		}
		if (this.#pending.length >= LIMITS.maxPerMessage) {
			this.note(`at most ${LIMITS.maxPerMessage} attachments per message`, "yellow");
			return;
		}
		this.#pending.push(attachment);
		this.#renderTray();
	}

	/** Attach the file `spec` names (relative to the workspace). Returns whether it was attached. */
	attachFile(spec: string): boolean {
		try {
			this.#addPending(this.#options.conversation.attach(spec, this.#options.cwd ? { cwd: this.#options.cwd } : {}));
			return true;
		} catch (error) {
			this.note(`not attached: ${displaySafe(errorMessage(error), 300)}`, "red");
			return false;
		}
	}

	#attachBytes(bytes: Uint8Array, name: string, source: string): void {
		try {
			this.#addPending(this.#options.conversation.attachBytes(bytes, name, source));
		} catch (error) {
			this.note(`not attached: ${displaySafe(errorMessage(error), 300)}`, "red");
		}
	}

	/** Attach the screenshot on the clipboard (Ctrl-V, /paste). */
	async pasteClipboard(): Promise<void> {
		let image: ClipboardImage | string;
		try {
			image = await (this.#options.clipboard ?? readClipboardImage)();
		} catch (error) {
			image = `could not read the clipboard: ${errorMessage(error)}`;
		}
		if (typeof image === "string") {
			this.note(image, "yellow");
			return;
		}
		const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
		this.#attachBytes(image.bytes, `screenshot-${stamp}`, "clipboard");
	}

	/** A paste of file paths (or dragged files) attaches them; a pasted image attaches it; other text is typed. */
	#paste(event: PasteEvent): void {
		const mime = event.metadata?.mimeType ?? "";
		if (event.metadata?.kind === "binary" && mime.startsWith("image/")) {
			event.preventDefault();
			this.#attachBytes(event.bytes, "pasted-image", "paste");
			return;
		}
		if (event.bytes.length === 0) {
			// Terminals paste nothing when the clipboard holds only an image: take it from the clipboard itself.
			event.preventDefault();
			void this.pasteClipboard();
			return;
		}
		const files = pastedPaths(decodePasteBytes(event.bytes), this.#options.cwd ?? process.cwd());
		if (!files) return;
		event.preventDefault();
		for (const file of files) this.attachFile(file);
	}

	/** Remove pending attachment `index` (0-based). */
	detach(index: number): void {
		const [removed] = this.#pending.splice(index, 1);
		if (!removed) return;
		this.#renderTray();
	}

	#renderTray(): void {
		for (const chip of this.#chips) {
			this.#tray.remove(chip);
			chip.destroyRecursively();
		}
		this.#chips = this.#pending.map((attachment, index) => {
			const details = attachment.width && attachment.height ? `${attachment.width}×${attachment.height} · ` : `${attachment.mime} · `;
			const chip = new AttachmentView(this.#ctx, {
				attachment,
				thumbnails: this.#thumbnails,
				maxCols: CHIP_IMAGE.cols,
				maxRows: CHIP_IMAGE.rows,
				caption: styled([span(displaySafe(attachment.name, 22), "text"), span(`\n${details}${formatBytes(attachment.bytes)}`, "dim")]),
				unavailable: () => styled([span("(no preview)", "faint")]),
				border: true,
				borderStyle: "rounded",
				borderColor: COLORS.faint,
				title: ` ${index + 1} `,
				bottomTitle: " ✕ ",
				bottomTitleAlignment: "right",
				paddingLeft: 1,
				paddingRight: 1,
				onMouseDown: () => this.detach(index),
			});
			this.#tray.add(chip);
			return chip;
		});
		this.#tray.visible = this.#chips.length > 0;
		this.refresh();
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
		if (entry.attachments?.length) this.#showAttachments(entry.attachments, entry.kind === "media" && entry.id !== undefined ? 4 : 2);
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
		const count = this.#pending.length;
		if (count && !this.#approvals.length) {
			this.#inputBox.title = `${this.#inputBox.title.trimEnd()} + ${count} attachment${count === 1 ? "" : "s"} (⌫ removes) `;
		}
		this.#status.content = styled([
			span(busy ? "● working" : "◇ idle", busy ? "yellow" : "faint"),
			span(`  ${who}`, "dim"),
		]);
	}

	async #submit(text: string): Promise<void> {
		if (!text && !this.#pending.length) return;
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
		const attachments = [...this.#pending];
		try {
			if (!(o.intercept && (await o.intercept(text, attachments)))) o.conversation.send(text, "user", attachments);
			// Sent: the tray empties (it keeps the attachments when sending failed).
			this.#pending = [];
			this.#renderTray();
		} catch (error) {
			this.note(`could not send: ${errorMessage(error)}`, "red");
		}
		this.refresh();
	}

	async #command(line: string): Promise<void> {
		const [name = ""] = line.slice(1).split(" ");
		const o = this.#options;
		const rest = line.slice(1 + name.length).trim();
		switch (name) {
			case "help":
				for (const help of HELP) this.note(help);
				break;
			case "attach": {
				const specs = shellWords(rest);
				if (!specs?.length) this.note("usage: /attach PATH [PATH…] (quote paths with spaces)", "yellow");
				for (const spec of specs ?? []) this.attachFile(spec);
				break;
			}
			case "paste":
				await this.pasteClipboard();
				break;
			case "detach": {
				if (!rest || rest === "all") {
					this.#pending = [];
					this.#renderTray();
					break;
				}
				const index = Number(rest) - 1;
				if (Number.isInteger(index) && this.#pending[index]) this.detach(index);
				else this.note(`no attachment ${rest} (there ${this.#pending.length === 1 ? "is 1" : `are ${this.#pending.length}`})`, "yellow");
				break;
			}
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
		this.#thumbnails.dispose();
	}
}
