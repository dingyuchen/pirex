// Pirex's interactive terminal UI, built on OpenTUI (https://opentui.com): one conversation, live, in a terminal.
//
// The header and child counts sit above a sticky transcript. Your groups align right, agents and children left.
// Enter sends or queues; Ctrl+Enter flushes queued steers; Shift+Enter inserts a new line. Ctrl-C clears, Ctrl-D leaves, y/n answers an approval. Up/Down recall sent messages.
// Typing / opens fuzzy command suggestions above the composer (see tui/commands.ts for the table).
// /attach, path drops and Ctrl-V add previews to the tray and inline pills for images. Delete a pill or click × on a file to remove one.
// From the composer, Alt-p selects the newest transcript item and Alt-n selects the oldest. k / j
// and ↑↓ move through the selection; Alt-a / Alt-e jump to the conversation's start / end. z or Space folds or opens, a reattaches an attachment, Esc returns
// to the composer and the end of the log.
// Pictures and captions also accept clicks. Replaying a transcript restores numbers and default folds. Child results fold to one
// clickable status row each (tui/replies.ts); hidden items inside closed groups, calls or results are skipped until opened.
// /continue ends a usage wait or retry delay now (handing off to a provider queued with /model). /resume lists this
// workspace's saved threads (tui/history.ts) and switches the pane to the chosen one: run() then resolves with it.
//
// OpenTUI loads its native library through Bun's FFI; the compiled `pirex` binary embeds it.
import {
	type BoxRenderable,
	type CliRenderer,
	createCliRenderer,
	decodePasteBytes,
	type KeyEvent,
	type PasteEvent,
	type ProgramStatus,
	type RenderContext,
	type ScrollBoxRenderable,
} from "@opentui/core";
import { type JSX, render, useTerminalDimensions } from "@opentui/solid";
import {
	type Accessor,
	batch,
	createMemo,
	createSignal,
	For,
	Index,
	onCleanup,
	onMount,
	Show,
	type Signal,
} from "solid-js";
import { approvalBadge } from "../approvals.ts";
import type { Limit } from "../agents/limits.ts";
import { AttachmentServer } from "../attachment-server.ts";
import { displaySafe, LIMITS, pastedPaths, shellWords } from "../attachments.ts";
import type { ApprovalRequest } from "../agents/types.ts";
import { type Conversation, HANDOFF_CONTINUE_PROMPT, resumeLabel } from "../conversation.ts";
import type { ApprovalOutcome, Attachment, TranscriptEntry } from "../domain.ts";
import { Cause, Deferred, Exit, Fiber } from "effect";
import { attempt, Effect, fromPromise, fromSync, Result } from "../effect.ts";
import { errorMessage } from "../fsutil.ts";
import type { HistoryThread, OpenedThread, ThreadHistory } from "../history.ts";
import type { LineageSource } from "../lineage.ts";
import { type ClipboardImage, readClipboardImage, Thumbnails } from "../images.ts";
import { reportResume, type ResumeTarget } from "../resume.ts";
import { shortWorkspace, terminalTitle } from "../title.ts";
import type { ModelSource } from "../models.ts";
import { configureSelection, copyText, includeCrossedRows } from "./selection.ts";
import { shortcut } from "./keys.ts";

import { createBindings, type PrefixState, modeOwner, opensPicker, type KeyContext, type Action } from "./bindings.ts";
import { ApprovalPicker, WhichKey } from "./picker-list.tsx";
import { QuestionList } from "./questions.tsx";
import { ModelPicker } from "./models.tsx";
import { HistoryPicker } from "./history.tsx";
import { Picker } from "./pick.tsx";
import { LineagePicker } from "./lineage.tsx";
import { UsagePicker } from "./usage.tsx";
import { findEntries, gitReview } from "../review.ts";
import type { DiffLauncher } from "../hunk/launch.ts";
import { agentLabel, attachmentKey } from "./layout.ts";
import { TrayItem, type TranscriptAttachmentView } from "./attachments.tsx";
import { ScrollableTable, TABLE_PAN_STEP } from "./tables.tsx";
import { TranscriptLink, openImage, openLink } from "./links.tsx";
import { MathCache, initMathEngine } from "./latex.ts";
import { MermaidCache } from "./mermaid.tsx";
import { destroyMarkdownResources } from "./markdown.tsx";
import { Transcript, TranscriptView } from "./groups.tsx";
import { type ComposerDraft, type ComposerInput, composerInnerWidth, composerMaxLines } from "./composer.tsx";
import {
	complete,
	findCommand,
	helpLines,
	isFoldTarget,
	suggest,
	SuggestionList,
	usage,
	type CommandName,
} from "./commands.tsx";
import { ProjectFileIndex } from "./file-index.ts";
import { findMention, MentionModelCache, suggestMentions } from "./mentions.ts";
import { COLORS, type ColorName } from "./style.ts";
export { COLORS, type ColorName };

const MENTION_DEBOUNCE_MS = 100;
const SUGGESTION_KEYS = new Set(["up", "down", "tab", "return", "enter", "kpenter", "linefeed", "escape"]);

type ChatTitle = { agent: string; model: string | null | undefined; workspace: string };

export function chatTitle(agent: string, model: string | undefined | null, workspace: string): ChatTitle {
	return { agent, model, workspace };
}

type HeaderSummary =
	| {
			kind: "parent";
			asking: readonly string[];
			working: number;
			waiting: number;
			resumesAt?: string;
			done: number;
			failed: number;
	  }
	| { kind: "child"; name: string | undefined; id: string; launch: number };

function HeaderTitle(props: { title: ChatTitle }) {
	const model = createMemo(() => props.title.model || props.title.agent.split(":").slice(1).join(":"));
	return (
		<>
			<span style={{ fg: COLORS.blue, bold: true }}>pirex</span>
			<span style={{ fg: COLORS.text }}>{"  " + agentLabel(props.title.agent) + (model() ? " · " + model() : "")}</span>
			<span style={{ fg: COLORS.dim }}>{"  " + displaySafe(shortWorkspace(props.title.workspace), 500)}</span>
		</>
	);
}

type Segment = [text: string, color: ColorName, bold?: boolean];

function Spans(props: { parts: Segment[] }) {
	return (
		<Index each={props.parts}>
			{part => <span style={{ fg: COLORS[part()[1]], bold: !!part()[2] }}>{part()[0]}</span>}
		</Index>
	);
}

function headerParts(summary: HeaderSummary, limits: readonly Limit[], width: number): Segment[] {
	const parts: Segment[] = [];
	if (summary.kind === "child") {
		parts.push([`${summary.name || "child"} ${summary.id} · launch ${summary.launch}`, "dim"]);
	} else {
		const { asking, working, waiting, resumesAt, done, failed } = summary;
		const badge = approvalBadge(asking);
		if (badge) parts.push([badge + "  ", "yellow", true]);
		let gap = "";
		const count = (text: string, color: ColorName) => {
			parts.push([gap + text, color]);
			gap = " ";
		};
		if (working) count(`◐ ${working} working`, "yellow");
		if (resumesAt) count(`◷ ${waiting} waiting · resumes ${resumeLabel(resumesAt)}`, "yellow");
		if (done) count(`✓ ${done} done`, "green");
		if (failed) count(`✗ ${failed} failed`, "red");
	}
	let used = parts.reduce((sum, [text]) => sum + text.length, 0);
	for (const limit of limits) {
		const label = `  ${limit.window} ${limit.used}%`;
		used += label.length;
		if (used > width - 16) break;
		parts.push([label, limit.used >= 90 ? "yellow" : "dim"]);
	}
	return parts;
}

const messagePlaceholder = "type a message, /help for commands";

export { HANDOFF_CONTINUE_PROMPT };

type ComposerRole = "message" | "approval" | "question";
const pickerOrder = ["model", "resume", "lineage", "usage"] as const;
type PickerName = (typeof pickerOrder)[number];
type Popup = "approval" | "question" | "prefix" | "pick" | PickerName;
type ComposerChrome = { title: string; color: ColorName; status: Segment[] };
type PaneDetails =
	| {
			kind: "parent";
			runId: string;
			agent: string;
			model: string | null | undefined;
			childAgent: string;
			access: string;
			workspace: string;
			rexSession: string;
	  }
	| {
			kind: "child";
			id: string;
			launch: number;
			agent: string;
			model: string | null | undefined;
			runId: string;
			workspace: string;
			checkout: string | undefined;
			task: string;
	  };

export type TaskResult = { status: "done" | "failed" | "cancelled"; owner: string; autoCloseEligible: boolean };

/** The delegated task can finish before its transcript is mounted. */
export function taskResultLine(result: TaskResult) {
	const color = result.status === "done" ? COLORS.green : COLORS.yellow;
	return (
		<>
			<span style={{ fg: color, bold: true }}>{result.status === "done" ? "✔ " : "! "}</span>
			<span style={{ fg: color }}>{`delegated task ${result.status}; result sent to ${result.owner}. `}</span>
			<span style={{ fg: COLORS.dim }}>
				{result.autoCloseEligible
					? `Pane closes once delivered to ${result.owner}; type to keep talking, or /exit to close.`
					: "Keep talking to this agent, or /exit to close."}
			</span>
		</>
	);
}

type QueuedSteer = {
	text: string;
	attachments: Attachment[];
	draft: ComposerDraft;
	pillIds: Map<Attachment, string>;
};

export type ChatOptions = {
	header: { left: ChatTitle; right?: () => HeaderSummary };
	/** Terminal window/tab title (OSC 0) set while this pane is open (cleared on exit). */
	title?: string | undefined;
	resume?: ResumeTarget;
	models?: ModelSource;
	details?: () => PaneDetails;
	conversation: Conversation;
	/** An idle agent may be waiting for delegated work. Refresh when that work settles. */
	awaitingWork?: () => boolean;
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
	onCancel?: () => void | Effect.Effect<void, unknown>;
	/** May take a typed line (and its attachments) instead of sending it (returns true when it did). */
	intercept?: (text: string, attachments: readonly Attachment[]) => boolean | Effect.Effect<boolean, unknown>;
	/** Where relative attachment paths start (default: the current directory). */
	cwd?: string;
	/** `/resume`: this workspace's saved threads, and how to open one in this pane. */
	history?: ThreadHistory;
	/** `/new` / `/clear` in a parent pane: create and open a fresh run in place of this one. */
	newRun?: () => Effect.Effect<OpenedThread, unknown>;
	/** Show the fresh-context divider on open (after `/new` switched to a fresh run). */
	fresh?: boolean;
	/** Initial composer text (e.g. text drafted while `/new` was starting). */
	draft?: string | undefined;
	/** `/lineage`: this run's parent and subagents, and how to focus or reopen one. */
	lineage?: LineageSource;
	/** Reads a screenshot from the clipboard (default: the system clipboard). */
	clipboard?: () => Effect.Effect<ClipboardImage | string, unknown>;
	/** Puts copied transcript text on the clipboard (default: system clipboard and OSC 52 in Rex). */
	copy?: (text: string) => Effect.Effect<void, unknown>;
	openLink?: (href: string) => Effect.Effect<void, unknown>;
	/** `/diff`: launch an interactive diff viewer (Hunk) that feeds review prompts back to this conversation. */
	diff?: DiffLauncher;
};

/** A conversation in this terminal, until the person leaves. */
export class ChatUI {
	#renderer: CliRenderer;
	/** The renderer as renderables take it (OpenTUI's own types disagree under exactOptionalPropertyTypes). */
	#ctx: RenderContext;
	#options: ChatOptions;
	#log!: ScrollBoxRenderable;
	#noticeTimer?: ReturnType<typeof setTimeout>;
	#input!: ComposerInput;
	#tray!: BoxRenderable;
	#inputReady = false;
	readonly #left: Signal<ChatTitle>;
	readonly #right = createSignal<{ summary: HeaderSummary; limits: readonly Limit[] } | null>();
	readonly #notice = createSignal<Segment[]>([]);
	readonly #destination = createSignal("");
	readonly #queue = createSignal<readonly QueuedSteer[]>([]);
	readonly #trayItems = createSignal<readonly Attachment[]>([]);
	readonly #composerHeight = createSignal(3);
	readonly #placeholder = createSignal(messagePlaceholder);
	readonly #chrome = createSignal<ComposerChrome>({ title: " message ", color: "green", status: [] });
	readonly #role = createSignal<ComposerRole>("message");
	readonly #popup = createSignal<Popup>("prefix");
	readonly #shield = createSignal(false);
	readonly #transcriptState = createSignal<TranscriptView>();
	#steers: QueuedSteer[] = [];
	#thumbnails = new Thumbnails();
	readonly #math = new MathCache();
	readonly #mermaid: MermaidCache;
	readonly #attachments: AttachmentServer;
	/** Attachments waiting in the composer, sent with the next line. */
	#pending: Attachment[] = [];
	readonly #chips = new Map<Attachment, BoxRenderable>();
	readonly #trayNumbers = createSignal<readonly number[]>([]);
	#nextPillId = 0;
	#pillAttachments = new Map<string, Attachment>();
	#attachmentPills = new Map<Attachment, string>();
	#suppressPillSync = 0;
	#whichKey: WhichKey;
	#approvalPicker: ApprovalPicker;
	#stackedApproval: ApprovalRequest | undefined;
	#stackedQuestions: QuestionList;
	#approvalInput!: ComposerInput;
	#questionInput!: ComposerInput;
	#sendingAnswer = false;
	#cancellingPicker = false;
	#bindings: ReturnType<typeof createBindings>;
	#prefix: PrefixState | undefined;
	#hintTimer: ReturnType<typeof setTimeout> | undefined;
	#exitReason: "exit" | "switch" | "closed" | undefined;
	#startingSession = false;
	/** A thread chosen with /resume is opening: the composer waits. */
	#switching = false;
	/** The /resume switch in flight, if any: run() waits for it, so a thread opened late is released. */
	#switch: Deferred.Deferred<void> | undefined;
	/** The opening thread was given up on (Esc): it is released when it arrives. */
	#openingThread: { cancelled: boolean; cancel: () => void } | undefined;
	#suggestions: SuggestionList;
	#mentions: MentionModelCache;
	#files: ProjectFileIndex;
	#questions: QuestionList;
	#approvalDraft: ComposerDraft | undefined;
	/** Set while typing in an `@` mention: the list is searched again when it stops. */
	#suggestTimer: ReturnType<typeof setTimeout> | undefined;
	/** The line the suggestion list was closed for (Esc, history recall): it stays closed until the line changes. */
	#dismissed: string | undefined;
	readonly #pick = createSignal<Picker>();
	readonly #pickers;
	#history: string[] = [];
	#historyIndex = 0;
	#draft = "";
	#approvals: ApprovalRequest[] = [];
	#reported: ProgramStatus["state"] | ApprovalRequest | undefined;
	#offConversation: () => void = () => {};
	#reviewsAbort = new AbortController();
	#reviewClosers = new Set<() => void>();
	#reviewsClosed = false;
	#reviewQueue: string[] = [];
	#drainingQueue = false;

	readonly #leave = Deferred.makeUnsafe<OpenedThread | undefined>();

	private constructor(renderer: CliRenderer, options: ChatOptions) {
		this.#renderer = renderer;
		this.#bindings = createBindings(renderer, {
			read: () => this.#keyContext(),
			before: key => this.#beforeKey(key),
			path: () => this.#prefix?.path,
			// Paging scrolls from where the reader is.
			release: action => this.#releaseTranscript(action !== "page"),
			pending: prefix => {
				this.#cancelPrefix(false);
				this.#prefix = prefix;
				this.#syncPopups();
			},
			miss: key => {
				if (this.#prefix) {
					if (key.name !== "escape")
						this.#showNotice([
							" " + displaySafe([...this.#prefix.path, key.name].join(" "), 80) + " is undefined",
							"yellow",
						]);
					this.#cancelPrefix();
					key.preventDefault();
				} else this.#releaseTranscript();
			},
			run: (action, key) => {
				// A transcript preview changes the selection that owns the prefix. Consume it before previewing.
				if (this.#whichKey.visible && opensPicker(action) && action !== "pick") {
					this.#runAction(action, shortcut(key).name);
					if (!this.#overlay) this.#cancelPrefix();
				} else {
					this.#cancelPrefix();
					if (this.#runAction(action, shortcut(key).name)) key.preventDefault();
				}
			},
		});
		configureSelection(renderer);
		this.#ctx = renderer.root.ctx;
		this.#options = options;
		this.#mermaid = new MermaidCache({ exportDir: options.conversation.attachments });
		this.#attachments = new AttachmentServer(options.conversation.attachments);
		this.#left = createSignal(options.header.left);
		this.#questions = new QuestionList();
		this.#suggestions = new SuggestionList(index => this.#acceptSuggestion(index, "click"));
		this.#mentions = new MentionModelCache(options.models);
		this.#files = new ProjectFileIndex(options.cwd ?? process.cwd());
		this.#approvalPicker = new ApprovalPicker(answer => {
			if (this.#stackedApproval) this.#approvalInput.value = answer;
		});
		this.#stackedQuestions = new QuestionList();
		const closed =
			<T,>(finish: (result: T) => void) =>
			(result: T) => {
				if (renderer.isDestroyed) return;
				finish(result);
				this.#scheduleDrain();
				this.#suggest();
				this.refresh();
			};
		this.#pickers = {
			model:
				options.models &&
				new ModelPicker(
					options.models,
					closed(error => {
						if (error) this.note(displaySafe(error, 300), "yellow");
						if (!this.#cancellingPicker) this.#sessionChanged();
					}),
					error => this.note(displaySafe(error, 300), "yellow"),
				),
			resume:
				options.history &&
				new HistoryPicker(
					options.history.threads,
					thread => Effect.runFork(this.#switchTo(thread)),
					closed(cancelled => {
						if (cancelled) this.#openingThread?.cancel();
						else this.#cancelPrefix();
					}),
				),
			lineage:
				options.lineage &&
				new LineagePicker(
					options.lineage,
					closed(result => {
						if (result) this.#cancelPrefix();
						if (result?.action === "focused") this.note(`focused ${result.address}`);
						else if (result?.action === "reopened") this.note(`reopened ${result.address} in a new Rex pane`);
					}),
				),
			usage: new UsagePicker(closed<void>(() => {})),
		};
		this.#whichKey = new WhichKey(key => {
			if (this.#prefix && !this.#covered) this.#bindings.send(key);
		});
		renderer.once("destroy", () => {
			this.#exitReason ??= "closed";
			this.#attachments.stop();
			Deferred.doneUnsafe(this.#leave, Effect.succeed(undefined));
		});
	}

	get #transcript(): TranscriptView {
		return this.#transcriptState[0]()!;
	}

	#setupTranscript(log: ScrollBoxRenderable): void {
		const options = this.#options;
		this.#log = log;
		this.#transcriptState[1](
			new TranscriptView(this.#ctx, log, {
				agent: options.conversation.session.agent,
				child: options.taskLabel !== undefined,
				width: this.#renderer.width - 2,
				cwd: options.cwd ?? process.cwd(),
				thumbnails: this.#thumbnails,
				math: this.#math,
				mermaid: this.#mermaid,
				attach: a => this.#addPending(a),
				openLink: href => this.#openImage(href),
				onSelectionChange: () => this.refresh(),
			}),
		);
	}

	#view() {
		const dimensions = useTerminalDimensions();
		const renderer = this.#renderer;
		const zIndex = (popup: Popup) => (this.#popup[0]() === popup ? 2 : 0);
		onMount(() => this.#installRendererEffects());
		const Questions = this.#questions.View;
		const Suggestions = this.#suggestions.View;
		const ApprovalPanel = this.#approvalPicker.View;
		const StackedQuestions = this.#stackedQuestions.View;
		const KeyHints = this.#whichKey.View;
		const left = this.#left[0];
		const right = this.#right[0];
		const queue = this.#queue[0];
		const width = () => dimensions().width;
		return (
			<box width="100%" height="100%" flexDirection="column">
				<box flexDirection="row" height={1} flexShrink={0}>
					<text wrapMode="none" flexShrink={1} minWidth={0}>
						<HeaderTitle title={left()} />
					</text>
					<box flexGrow={1} />
					<text flexShrink={0} wrapMode="none">
						<Show
							when={right()}
							fallback={
								<Show when={right() === null}>
									<span style={{ fg: COLORS.yellow }}>status unavailable</span>
								</Show>
							}
						>
							{(content: Accessor<{ summary: HeaderSummary; limits: readonly Limit[] }>) => (
								<Spans parts={headerParts(content().summary, content().limits, width())} />
							)}
						</Show>
					</text>
				</box>
				<text height={1} flexShrink={0} wrapMode="none" fg={COLORS.faint}>
					{"─".repeat(dimensions().width)}
				</text>
				<scrollbox
					ref={log => this.#setupTranscript(log)}
					flexGrow={1}
					flexBasis={0}
					minHeight={0}
					stickyScroll
					stickyStart="bottom"
					paddingLeft={1}
					paddingRight={1}
					scrollbarOptions={{ visible: false }}
					onMouseDown={event => {
						event.preventDefault();
						if (event.button !== 0 || event.modifiers.ctrl) return;
						if (!event.target?.selectable) this.#transcript.startSelection(event.x, event.y);
						const selection = renderer.getSelection();
						if (selection?.isDragging) includeCrossedRows(selection, renderer);
					}}
				>
					<Show when={this.#transcriptState[0]()}>
						{(view: Accessor<TranscriptView>) => <Transcript view={view()} />}
					</Show>
				</scrollbox>
				<text
					visible={!!this.#destination[0]()}
					wrapMode="char"
					paddingLeft={1}
					flexShrink={0}
					maxHeight="30%"
					fg={COLORS.cyan}
				>
					{this.#destination[0]()}
				</text>
				<box flexDirection="row" height={1} flexShrink={0}>
					<text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" paddingLeft={1}>
						<Spans parts={this.#chrome[0]().status} />
					</text>
					<text flexShrink={0} wrapMode="none" selectable={false}>
						<Spans parts={this.#notice[0]()} />
					</text>
				</box>
				<text visible={!!queue().length} wrapMode="none" paddingLeft={1} flexShrink={0} maxHeight="25%">
					<Show when={queue().length}>
						<span style={{ fg: COLORS.cyan }}>{`queued (${queue().length})`}</span>
						<span style={{ fg: COLORS.dim }}>{" · Ctrl+Enter send now · Backspace edit last"}</span>
						<For each={queue()}>
							{(item, index) => (
								<>
									<span style={{ fg: COLORS.dim }}>{`\n  ${index() + 1}. `}</span>
									<For each={item.attachments}>
										{attachment => <span style={{ fg: COLORS.cyan }}>{`[${displaySafe(attachment.name, 22)}] `}</span>}
									</For>
									<span style={{ fg: COLORS.text }}>{displaySafe(item.text.replace(/\s+/g, " "), 200)}</span>
								</>
							)}
						</For>
					</Show>
				</text>
				<box
					ref={node => (this.#tray = node)}
					onSizeChange={() => this.#syncComposerHeight()}
					flexDirection="row"
					flexWrap="wrap"
					flexShrink={0}
					paddingLeft={1}
					columnGap={2}
					visible={!!this.#trayItems[0]().length}
				>
					<Show when={this.#trayItems[0]().length}>
						<text fg={COLORS.dim}>attached</text>
						<For each={this.#trayItems[0]()}>
							{(attachment, index) => (
								<TrayItem
									ref={node => this.#chips.set(attachment, node)}
									attachment={attachment}
									number={this.#trayNumbers[0]()[index()] ?? index() + 1}
									thumbnails={this.#thumbnails}
									remove={() => this.detach(index())}
								/>
							)}
						</For>
						<box flexGrow={1} />
						<text textAlign="right" fg={COLORS.dim}>
							{this.#trayHint()}
						</text>
					</Show>
				</box>
				<Questions />
				<Suggestions />
				<ApprovalPanel dimensions={dimensions} zIndex={zIndex("approval")} />
				<StackedQuestions zIndex={zIndex("question")} />
				<For each={pickerOrder}>
					{name => {
						const Panel = this.#pickers[name]?.View;
						return Panel && <Panel dimensions={dimensions} zIndex={zIndex(name)} focused={this.#popup[0]() === name} />;
					}}
				</For>
				<Show when={this.#pick[0]()} keyed>
					{(picker: Picker) => <picker.View focused={this.#popup[0]() === "pick"} zIndex={zIndex("pick")} />}
				</Show>
				<KeyHints dimensions={dimensions} zIndex={zIndex("prefix")} />
				<box
					border
					borderStyle="rounded"
					borderColor={COLORS[this.#chrome[0]().color]}
					title={this.#chrome[0]().title}
					height={this.#composerHeight[0]()}
					minHeight={3}
					flexShrink={1}
					paddingLeft={1}
					paddingRight={1}
					zIndex={this.#role[0]() === "message" ? 0 : 2}
				>
					<composer
						ref={node => (this.#input = node)}
						visible={this.#role[0]() === "message"}
						focused={this.#role[0]() === "message" && this.#popup[0]() !== "model" && this.#popup[0]() !== "pick"}
						placeholder={this.#placeholder[0]()}
						textColor={COLORS.text}
						cursorColor={COLORS.text}
						onInput={() => this.#composerChanged()}
						onCursorChange={() => {
							if (this.#suggestions.open) this.#suggestTyped();
						}}
						onSubmit={() => this.#submitComposer(false)}
					/>
					<composer
						ref={node => (this.#approvalInput = node)}
						visible={this.#role[0]() === "approval"}
						focused={this.#role[0]() === "approval"}
						placeholder="y / n"
						onInput={() => this.#syncComposerHeight()}
						onSubmit={() => this.#answerStackedApproval()}
					/>
					<composer
						ref={node => (this.#questionInput = node)}
						visible={this.#role[0]() === "question"}
						focused={this.#role[0]() === "question"}
						placeholder="type your own answer"
						onInput={() => {
							this.#syncComposerHeight();
							this.refresh();
						}}
						onSubmit={() => Effect.runFork(this.#answerQuestion())}
					/>
				</box>
				<box
					position="absolute"
					top={0}
					left={0}
					width="100%"
					height="100%"
					zIndex={1}
					visible={this.#shield[0]()}
					onMouseDown={event => event.preventDefault()}
				/>
			</box>
		);
	}

	#installRendererEffects(): void {
		const renderer = this.#renderer;
		const relayout = () => {
			this.#transcript.relayout(renderer.width - 2);
			this.#pick[0]()?.refresh();
		};
		const resize = () => {
			relayout();
			this.#syncComposerHeight();
			this.refresh();
		};
		const capabilities = () => {
			relayout();
			this.#syncComposerHeight();
		};
		// The pixel-size reply can arrive after resize and capability events.
		let resolution = this.#ctx.resolution;
		const update = Effect.sync(() => {
			if (resolution === this.#ctx.resolution) return;
			resolution = this.#ctx.resolution;
			relayout();
		});
		const frame = () => Effect.runPromise(update);
		const blur = () => this.#cancelPrefix();
		// Mouse reporting hands drags to OpenTUI, which highlights the text but copies nothing.
		const selection = () => Effect.runFork(this.#copySelection());
		const paste = (event: PasteEvent) => {
			if (this.#popup[0]() === "model" || this.#popup[0]() === "pick") return;
			if (this.#stackedApproval || this.#sendingAnswer || this.#overlay || this.#prefix) event.preventDefault();
			else if (!this.#stackedQuestions.pending) this.#paste(event);
		};
		renderer.on("resize", resize);
		renderer.on("capabilities", capabilities);
		renderer.on("blur", blur);
		renderer.on("selection", selection);
		renderer.keyInput.on("paste", paste);
		renderer.setFrameCallback(frame);
		const timer = this.#options.header.right ? setInterval(() => this.#updateHeader(), 2000).unref() : undefined;
		const refitMath = () => {
			if (!renderer.isDestroyed) relayout();
		};
		const applyPalette = (palette?: { defaultForeground?: string | null; defaultBackground?: string | null }) => {
			if (renderer.isDestroyed) return;
			const mode = renderer.themeMode === "light" ? "light" : "dark";
			const nextFg = palette?.defaultForeground ?? (mode === "light" ? "#1a1b26" : "#c0caf5");
			const nextBg = palette?.defaultBackground ?? (mode === "light" ? "#ffffff" : "#1a1b26");
			const mathChanged = this.#math.color !== nextFg;
			if (mathChanged) this.#math.color = nextFg;
			const mermaidChanged = this.#mermaid.setTheme({ fg: nextFg, bg: nextBg, mode });
			if (mathChanged || mermaidChanged) refitMath();
		};
		// OpenTUI invalidates and refreshes its palette on theme changes.
		const theme = () => applyPalette();
		renderer.on("theme_mode", theme);
		renderer.on("palette", applyPalette);
		applyPalette();
		Effect.runFork(
			Effect.ignore(
				Effect.map(
					fromPromise(() => renderer.getPalette()),
					applyPalette,
				),
			),
		);
		Effect.runFork(Effect.ignore(Effect.map(initMathEngine(), refitMath)));
		onCleanup(() => {
			renderer.off("resize", resize);
			renderer.off("capabilities", capabilities);
			renderer.off("theme_mode", theme);
			renderer.off("palette", applyPalette);
			renderer.off("blur", blur);
			renderer.off("selection", selection);
			renderer.keyInput.off("paste", paste);
			renderer.removeFrameCallback(frame);
			clearInterval(timer);
			this.#cancelPrefix();
			clearTimeout(this.#noticeTimer);
			clearTimeout(this.#suggestTimer);
			this.#openingThread?.cancel();
			this.#pick[0]()?.cancel();
			this.#pickers.usage.close();
			this.#mentions.close();
			this.#files.close();
			this.#closeReviews();
			// Unanswered requests are withdrawn when the conversation closes.
			this.#approvals = [];
			this.#offConversation();
			this.#thumbnails.dispose();
			this.#math.dispose();
			this.#mermaid.dispose();
			Effect.runFork(destroyMarkdownResources(this.#ctx));
		});
	}

	/** Take over the terminal (alternate screen) and show the conversation; or use `renderer` (tests). */
	static open(options: ChatOptions, renderer?: CliRenderer): Effect.Effect<ChatUI, unknown> {
		return Effect.gen(function* () {
			const terminal =
				renderer ??
				(yield* fromPromise(() =>
					createCliRenderer({
						exitOnCtrlC: false,
						exitSignals: ["SIGTERM", "SIGHUP", "SIGQUIT"],
						useMouse: true,
					}),
				));
			const ui = yield* fromSync(() => new ChatUI(terminal, options));
			yield* fromPromise(() => render(() => ui.#view(), terminal)).pipe(
				Effect.onError(() => Effect.sync(() => ui.close())),
			);
			if (!renderer) {
				const onHangup = () => {
					if (!ui.#renderer.isDestroyed) ui.#renderer.destroy();
				};
				process.stdin.once("end", onHangup);
				process.stdin.once("close", onHangup);
				if (process.stdin.readableEnded || process.stdin.destroyed) queueMicrotask(onHangup);
				ui.#renderer.once("destroy", () => {
					process.stdin.off("end", onHangup);
					process.stdin.off("close", onHangup);
				});
				if (options.resume) {
					const target = options.resume;
					const refresh = () => {
						if (!ui.#exitReason) reportResume(target);
					};
					refresh();
					ui.#renderer.on("focus", refresh);
					ui.#renderer.once("destroy", () => ui.#renderer.off("focus", refresh));
				}
			}
			ui.#start();
			return ui;
		});
	}

	setTerminalTitle(title: string | undefined): void {
		if (!title || this.#renderer.isDestroyed) return;
		const safe = terminalTitle(title);
		if (!safe) return;
		attempt(() => this.#renderer.setTerminalTitle(safe));
	}

	#start(): void {
		const o = this.#options;
		this.setTerminalTitle(o.title);
		for (const entry of o.replay ?? []) this.#show(entry, true);
		if (o.replay?.length) this.#transcript.system(() => <span style={{ fg: COLORS.faint }}>── reopened ──</span>);
		if (o.fresh)
			this.#transcript.system(() => <span style={{ fg: COLORS.cyan }}>── new session · fresh context ──</span>);
		if (o.intro) this.#transcript.system(() => <span style={{ fg: COLORS.dim }}>{o.intro}</span>);
		if (o.draft) {
			this.#input.setNonPillText(o.draft);
			this.#input.gotoBufferEnd();
		}
		for (const entry of o.conversation.recorded) this.#show(entry);
		// Questions asked before this UI opened (an agent can ask as soon as the task is sent).
		for (const request of o.conversation.approvals) this.#ask(request);
		this.#offConversation = o.conversation.on(event => {
			if (event.type === "entry") {
				this.#show(event.entry);
				if (event.entry.kind === "idle") this.#scheduleDrain();
			} else if (event.type === "tool-output") {
				this.#transcript.toolChunk(event.id, event.text);
				this.#pick[0]()?.refresh();
			} else if (event.type === "approval") this.#ask(event.request);
			else if (event.type === "session") {
				this.#sessionChanged();
				this.#scheduleDrain();
			} else if (event.type === "approval-settled") {
				this.#settled(event.request, event.outcome);
				this.#scheduleDrain();
			} else {
				this.refresh();
				if (event.type === "state") this.#scheduleDrain();
			}
		});
		this.#inputReady = true;
		this.#syncComposerHeight();
		this.refresh();
	}

	#composerChanged(): void {
		if (!this.#inputReady) return;
		this.#syncPillsFromComposer();
		this.#syncComposerHeight();
		this.#suggestTyped();
		if (this.#questions.pending) {
			if (!this.#input.value && !this.#pending.length && !this.#approvals.length) this.#questions.deferred = false;
			this.refresh();
		}
	}

	/** Show the active session's agent and model (after /model, also a switch queued until the work ended). */
	#sessionChanged(): void {
		this.#cancelPrefix();
		if (this.#renderer.isDestroyed) return;
		const session = this.#options.conversation.session;
		this.#transcript.setAgent(session.agent);
		this.#left[1](chatTitle(session.agent, session.model, this.#options.cwd ?? process.cwd()));
		this.refresh();
	}

	#syncComposerHeight(): void {
		if (this.#renderer.isDestroyed) return;
		const lines = this.#activeInput.visualLines(composerInnerWidth(this.#renderer.width));
		const trayHeight = this.#pending.length ? this.#tray.height : 0;
		this.#composerHeight[1](Math.min(lines, composerMaxLines(this.#renderer.height - trayHeight)) + 2);
	}

	#updateHeader(): void {
		const right = this.#options.header.right;
		if (!right) return;
		const updated = attempt(() => {
			this.#right[1]({
				summary: right(),
				limits: this.#options.conversation.session.limits ?? [],
			});
		});
		if (Result.isFailure(updated)) this.#right[1](null);
	}

	/** A thread chosen with /resume is opening and not given up on: the composer waits for it. */
	get #opening(): boolean {
		return !this.#startingSession && this.#switching && !this.#openingThread?.cancelled;
	}

	#closePickers(cancelThread = false, except?: PickerName): void {
		this.#pick[0]()?.cancel();
		for (const name of pickerOrder) {
			if (name === except) continue;
			if (name === "resume") this.#pickers.resume?.close(cancelThread);
			else this.#pickers[name]?.close();
		}
	}

	get #activePicker() {
		if (this.#pick[0]()) return "pick";
		return this.#pickers.usage.active ? "usage" : pickerOrder.find(name => this.#pickers[name]?.active);
	}

	get #overlay(): boolean {
		return !!this.#activePicker;
	}

	/** Why `run()` finished: explicit `/exit`/`Ctrl-D`, `/resume` switch, or external close/signal. */
	get exitReason(): "exit" | "switch" | "closed" | undefined {
		return this.#exitReason;
	}

	/** Current non-pill composer draft text (preserved across `/new` run switches). */
	get draftText(): string {
		return this.#input.strippedText();
	}

	/** Whether the operator has an unsent draft, tray attachment, open overlay, transcript selection, or local action. */
	get hasPendingInteraction(): boolean {
		return (
			this.#input.value.length > 0 ||
			(this.#approvalDraft !== undefined && this.#approvalDraft.text.length > 0) ||
			this.#pending.length > 0 ||
			this.#approvals.length > 0 ||
			this.#overlay ||
			this.#stackedQuestions.pending ||
			!!this.#prefix ||
			this.#startingSession ||
			this.#switching ||
			this.#steers.length > 0 ||
			this.#reviewQueue.length > 0 ||
			this.#drainingQueue ||
			this.#reviewClosers.size > 0 ||
			this.#transcript.selected !== undefined
		);
	}

	get #answering(): boolean {
		return this.#questions.pending && !this.#questions.deferred && !this.#approvals.length && !this.#overlay;
	}

	#keyContext(): KeyContext {
		const transcript = this.#transcript;
		const item = transcript.selected;
		const input = this.#input;
		return {
			overlay: this.#overlay,
			selected:
				item instanceof ScrollableTable
					? "table"
					: item instanceof TranscriptLink
						? "link"
						: item?.openImage
							? "image"
							: item
								? "item"
								: undefined,
			suggestions: this.#suggestions.open,
			question: this.#questions.pending,
			answering: this.#answering,
			approval: !!this.#approvals.length,
			starting: this.#startingSession || this.#opening,
			get empty() {
				return !input.value;
			},
			attachments: !!this.#pending.length,
			queued: !!this.#steers.length,
			get selectable() {
				return transcript.hasSelectable;
			},
			get firstLine() {
				return input.onFirstVisualLine;
			},
			get lastLine() {
				return input.onLastVisualLine;
			},
			history: !!this.#history.length,
			recalling: this.#historyIndex < this.#history.length,
		};
	}

	get #activeInput(): ComposerInput {
		return this.#stackedApproval
			? this.#approvalInput
			: this.#stackedQuestions.pending
				? this.#questionInput
				: this.#input;
	}

	get #covered(): boolean {
		return !!this.#stackedApproval || this.#stackedQuestions.pending || this.#overlay;
	}

	#syncPopups(): void {
		const role = this.#stackedApproval ? "approval" : this.#stackedQuestions.pending ? "question" : "message";
		const roleChanged = this.#role[0]() !== role;
		const top = role === "message" ? this.#activePicker : role;
		batch(() => {
			this.#role[1](role);
			this.#popup[1](top ?? "prefix");
			this.#shield[1](!!top || !!this.#prefix);
		});
		if (roleChanged) this.#syncComposerHeight();
		this.#stackedQuestions.draw(false, !!this.#questionInput.value);
		if (!this.#prefix) return;
		if (top) {
			clearTimeout(this.#hintTimer);
			this.#hintTimer = undefined;
		} else if (this.#prefix.owner !== modeOwner(this.#keyContext())) this.#cancelPrefix();
		else if (!this.#whichKey.visible && !this.#hintTimer) this.#hintTimer = setTimeout(() => this.#showHints(), 350);
	}

	#cancelPrefix(clearSequence = true): void {
		if (!this.#prefix) return;
		clearTimeout(this.#hintTimer);
		this.#hintTimer = undefined;
		if (clearSequence) this.#bindings.clear();
		this.#prefix = undefined;
		if (!this.#renderer.isDestroyed) {
			this.#whichKey.close();
			this.#shield[1](this.#covered);
		}
	}

	#showHints(): void {
		const state = this.#prefix;
		if (!state || this.#renderer.isDestroyed) return;
		const context = this.#keyContext();
		if (state.owner !== modeOwner(context)) return this.#cancelPrefix();
		this.#whichKey.show(state.title, state.rows, state.index);
		this.#syncPopups();
	}

	/** Leave the transcript selection and, by default, return to the end of the log, following new output. */
	#releaseTranscript(toEnd = true) {
		if (this.#transcript.selected) {
			this.#transcript.select(undefined);
			if (toEnd) this.#log.scrollTo(Infinity);
			this.refresh();
		}
	}

	#beforeKey(key: KeyEvent): "consume" | "textarea" | undefined {
		const input = shortcut(key);
		// A key that may act on the list must not act on one for text typed since.
		if (this.#suggestTimer && (input.ctrl || input.meta || SUGGESTION_KEYS.has(input.name))) this.#suggest();
		if (this.#stackedApproval) {
			if (this.#approvalPicker.key(input)) return "consume";
			if (!input.ctrl || input.name !== "return") return "textarea";
			this.#answerStackedApproval(true);
			return "consume";
		}
		if (this.#stackedQuestions.pending) {
			if (this.#sendingAnswer) return "consume";
			if (input.name === "escape") this.#dismissQuestion();
			else if (!this.#questionInput.value && (input.name === "up" || input.name === "down")) {
				if (this.#stackedQuestions.move(input.name === "up" ? -1 : 1)) this.refresh();
			} else return "textarea";
			return "consume";
		}
		const active = this.#activePicker;
		if (active === "pick") return this.#pick[0]()!.handle(key) ?? "consume";
		const picker = active && this.#pickers[active];
		if (picker) {
			this.#cancellingPicker = input.name === "escape" || (input.ctrl && input.name === "c");
			try {
				// The model picker handles search editing and effort shortcuts itself.
				if (picker === this.#pickers.model) return picker.key(key) ?? "consume";
				if (
					input.name === "linefeed" ||
					(input.ctrl && !input.meta && !input.shift && (input.name === "j" || input.name === "k"))
				) {
					picker.key({ ...input, ctrl: false, name: input.name === "k" ? "up" : "down", sequence: "" });
				} else picker.key(input);
			} finally {
				this.#cancellingPicker = false;
			}
			return "consume";
		}
		const prefix = this.#prefix;
		if (!prefix) return undefined;
		if (prefix.owner !== modeOwner(this.#keyContext())) {
			this.#cancelPrefix();
			return undefined;
		}
		const { name } = input;
		if (input.ctrl && name === "g") this.#cancelPrefix();
		else if (name === "backspace") {
			this.#cancelPrefix();
			// Replay the parent prefix so all sibling commands are available again.
			if (prefix.path.length > 1) {
				this.#bindings.send("x", true);
				for (const part of prefix.path.slice(1, -1)) this.#bindings.send(part);
			}
		} else if (name === "up" || name === "down") {
			const count = prefix.rows.length;
			prefix.index = (prefix.index + count + (name === "up" ? -1 : 1)) % count;
			if (this.#whichKey.visible) this.#showHints();
		} else if (name === "return" || name === "enter" || name === "kpenter") {
			const pick = prefix.rows[prefix.index];
			if (pick) this.#bindings.send(pick.key);
		} else return undefined;
		return "consume";
	}

	#runAction(action: Action, name: string): boolean {
		if (action === "new" || opensPicker(action)) Effect.runFork(this.#command("/" + action));
		else if (action === "suggest.accept") return this.#acceptSuggestion(this.#suggestions.index, "enter");
		else {
			const step = name === "up" || name === "k" || name === "p" ? -1 : 1;
			this.#actions[action]({ name, step, item: this.#transcript.selected });
		}
		return true;
	}

	readonly #actions = {
		"suggest.move": ({ step }) => this.#suggestions.move(step),
		"suggest.complete": () => this.#acceptSuggestion(this.#suggestions.index, "tab"),
		"suggest.dismiss": () => {
			this.#dismissed = this.#input.value;
			this.#suggest();
		},
		"question.dismiss": () => {
			this.#questions.dismiss(!!this.#input.value || !!this.#pending.length);
			this.refresh();
		},
		"question.move": ({ step }) => {
			if (!this.#input.value && this.#questions.move(step)) this.refresh();
		},
		"transcript.move": ({ item, step, name }) => {
			this.#transcript.select(this.#transcript.step(item, step, name === "n" || name === "p"));
			this.refresh();
		},
		"transcript.edge": ({ name }) => {
			this.#transcript.selectEdge(name === "a" ? "start" : "end");
			this.refresh();
		},
		"transcript.release": () => this.#releaseTranscript(),
		"table.pan": ({ item, name }) => {
			if (item instanceof ScrollableTable) {
				if (name === "home" || name === "end") item.scrollTo(name === "home" ? 0 : Infinity);
				else item.pan(name === "left" ? -TABLE_PAN_STEP : TABLE_PAN_STEP);
			}
			this.refresh();
		},
		"image.open": ({ item }) => {
			if (item && !(item instanceof TranscriptLink)) item.openImage?.();
		},
		"link.open": ({ item }) => {
			if (item instanceof TranscriptLink) this.#openHref(item.href);
		},
		"item.toggle": ({ item }) => {
			if (item && !(item instanceof TranscriptLink)) item.toggle();
			this.#transcript.select(this.#transcript.selected);
			this.refresh();
		},
		"item.attach": ({ item }) => {
			if (item?.kind === "attachment" && "attachment" in item) this.#addPending(item.attachment as Attachment);
		},
		"history.move": ({ step }) => this.#recall(step),
		send: () => this.#submitComposer(true),
		clear: () => {
			this.#historyIndex = this.#history.length;
			if (this.#input.value) this.#input.value = "";
			else
				this.#transcript.system(() => (
					<span style={{ fg: COLORS.faint }}>(Ctrl-C clears the line; /cancel stops the work, /exit leaves)</span>
				));
		},
		exit: () => this.#exit(),
		paste: () => Effect.runFork(this.pasteClipboard()),
		detach: () => this.detach(this.#pending.length - 1),
		edit: () => this.#editLastSteer(),
		page: ({ name }) => {
			const page = Math.max(1, Number(this.#log.height) - 2);
			this.#log.scrollBy(name === "pageup" ? -page : page);
		},
	} satisfies Partial<
		Record<Action, (context: { name: string; step: -1 | 1; item: TranscriptView["selected"] }) => void>
	>;

	#recall(step: number): void {
		if (this.#historyIndex === this.#history.length) this.#draft = this.#input.strippedText();
		this.#historyIndex = Math.max(0, Math.min(this.#history.length, this.#historyIndex + step));
		const recalled = this.#history[this.#historyIndex] ?? this.#draft;
		this.#input.setNonPillText(recalled);
		// A recalled line is not being typed: it opens no suggestions.
		this.#dismissed = this.#input.value;
		this.#suggest();
		this.#input.gotoBufferEnd();
	}

	/** Update the list after the text or cursor moved. While an `@` mention is typed, wait for a pause before searching. */
	#suggestTyped(): void {
		const mention = this.#input.slashCommand()
			? undefined
			: findMention(this.#input.value, this.#input.cursorIndex, this.#input.pillRanges());
		const shown = this.#suggestions.found;
		if (!mention?.query || (shown && (shown.kind !== "mention" || shown.start !== mention.start))) {
			this.#suggest();
			return;
		}
		clearTimeout(this.#suggestTimer);
		this.#suggestTimer = setTimeout(() => this.#suggest(), MENTION_DEBOUNCE_MS);
	}

	/** Open, update or close the suggestion list for what the composer holds. */
	#suggest(): void {
		clearTimeout(this.#suggestTimer);
		this.#suggestTimer = undefined;
		if (this.#prefix && this.#covered) return;
		const value = this.#input.value;
		if (this.#dismissed !== undefined && value !== this.#dismissed) this.#dismissed = undefined;
		const closed =
			this.#startingSession ||
			this.#opening ||
			this.#dismissed !== undefined ||
			this.#approvals.length > 0 ||
			this.#overlay ||
			this.#renderer.isDestroyed;
		const was = this.#suggestions.open;
		const cwd = this.#options.cwd ?? process.cwd();
		const cmd = closed ? undefined : this.#input.slashCommand();
		let found = cmd
			? suggest(cmd.text, {
					cwd,
					transcript: () => this.views.map(v => ({ number: v.number, name: v.attachment.name })),
					tray: () => this.#pending.map((a, i) => ({ number: this.#trayNumbers[0]()[i] ?? i + 1, name: a.name })),
				})
			: undefined;
		if (!closed && !found && !cmd) {
			const cursor = this.#input.cursorIndex;
			const pillRanges = this.#input.pillRanges();
			if (findMention(value, cursor, pillRanges)) {
				const update = () => {
					if (!this.#renderer.isDestroyed) this.#suggest();
				};
				this.#mentions.ensureLoaded(update);
				this.#files.refresh(update);
				found = suggestMentions(
					value,
					cursor,
					{
						cwd,
						searchFiles: query => this.#files.search(query),
						delegates: this.#mentions.delegates(),
						loading: this.#mentions.loading(),
					},
					pillRanges,
				);
			}
		}
		this.#suggestions.show(found);
		if (was !== this.#suggestions.open) this.refresh();
	}

	/**
	 * Use suggestion `index`. Mentions always insert at the cursor with a trailing space without sending. For commands,
	 * Tab and clicks open /model directly or complete other suggestions in the line; Enter runs a highlighted command or
	 * completes one that needs an argument; on an argument it takes the highlighted value and sends the line, unless
	 * nothing was typed or chosen for it (then the line goes as typed). Returns false when Enter should send as typed.
	 */
	#acceptSuggestion(index: number, how: "tab" | "enter" | "click"): boolean {
		const found = this.#suggestions.found;
		const item = found?.items[index];
		if (!found || !item) return false;
		if (found.kind === "mention") {
			// A click can land before the list catches up with the typed text, which it replaces all the same.
			this.#input.replaceRange(found.start, this.#input.cursorIndex, item.insert + " ");
			this.#input.focus();
			return true;
		}
		const cmd = this.#input.slashCommand();
		if (!cmd) return false;
		if (how === "enter" && found.kind === "argument" && !found.word && !this.#suggestions.moved) return false;
		const next = complete(cmd.text, found, item);
		const openModels = found.kind === "command" && item.command?.name === "model" && !!this.#pickers.model;
		const run = openModels || (how === "enter" && (found.kind === "command" ? !item.command?.required : !item.partial));
		if (run) {
			this.#input.replaceRange(cmd.removeStart, cmd.removeEnd, "");
			this.#historyIndex = this.#history.length;
			Effect.runFork(this.#command(next.trim()));
		} else {
			this.#input.replaceRange(cmd.start, cmd.end, next);
			this.#input.focus();
		}
		return true;
	}

	/** Print a line in the transcript. */
	line(content: () => JSX.Element): void {
		this.#transcript.system(content);
	}

	/** Print a dim note in the transcript. */
	note(text: string, color: ColorName = "dim"): void {
		for (const part of text.split("\n"))
			this.#transcript.system(() => <span style={{ fg: COLORS[color] }}>{`· ${part}`}</span>);
	}

	/** The pending attachments (composer tray). */
	get pending(): readonly Attachment[] {
		return this.#pending;
	}

	/** The pictures and files shown in the transcript so far. */
	get views(): readonly TranscriptAttachmentView[] {
		return this.#transcript.views;
	}

	/** The composer's chips. */
	get chips(): readonly BoxRenderable[] {
		return this.#pending.flatMap(attachment => {
			const chip = this.#chips.get(attachment);
			return chip ? [chip] : [];
		});
	}

	#withoutPillSync<T>(fn: () => T): T {
		this.#suppressPillSync++;
		try {
			return fn();
		} finally {
			this.#suppressPillSync--;
		}
	}

	#clearPendingPills(): void {
		this.#withoutPillSync(() => {
			this.#input.removeAllPills();
		});
	}

	/** Keep `#pending` image attachments strictly synced with the live pill extmarks in the composer (deletes & undo). */
	#syncPillsFromComposer(): void {
		if (this.#suppressPillSync > 0 || this.#renderer.isDestroyed) return;
		const livePills = this.#input.pills();
		const liveIds = new Set(livePills.map(pill => pill.id));
		let changed = false;

		const kept: Attachment[] = [];
		for (const attachment of this.#pending) {
			if (attachment.kind !== "image") {
				kept.push(attachment);
				continue;
			}
			const pillId = this.#attachmentPills.get(attachment);
			if (pillId && liveIds.has(pillId)) kept.push(attachment);
			else changed = true;
		}
		if (changed) this.#pending = kept;

		const staleIds: string[] = [];
		for (const pill of livePills) {
			const attachment = this.#pillAttachments.get(pill.id);
			if (!attachment) {
				staleIds.push(pill.id);
				continue;
			}
			if (this.#pending.includes(attachment)) continue;
			const duplicate = this.#pending.some(
				pending => pending.sha256 === attachment.sha256 && pending.name === attachment.name,
			);
			if (duplicate || this.#pending.length >= LIMITS.maxPerMessage) {
				staleIds.push(pill.id);
				continue;
			}
			this.#pending.push(attachment);
			changed = true;
		}

		if (staleIds.length) {
			this.#withoutPillSync(() => {
				for (const id of staleIds) this.#input.removePill(id);
			});
		}

		if (changed) this.#renderTray();
	}

	/** Open a local image through the attachment server. */
	#openImage(href: string): void {
		const url = attempt(() => this.#attachments.url(Bun.fileURLToPath(href)));
		if (Result.isSuccess(url)) this.#openHref(url.success, openImage);
		else this.note("Could not open image", "yellow");
	}

	#openHref(href: string, opener = openLink): void {
		Effect.runFork(
			(this.#options.openLink ?? opener)(href).pipe(
				Effect.catch(() =>
					Effect.sync(() => {
						if (!this.#renderer.isDestroyed) this.note("Could not open link", "yellow");
					}),
				),
			),
		);
	}

	/** Put an attachment in the composer's tray (and insert an inline pill for images). */
	#addPending(attachment: Attachment): void {
		if (this.#renderer.isDestroyed) return;
		if (this.#pending.some(pending => pending.sha256 === attachment.sha256 && pending.name === attachment.name)) {
			this.note(`${displaySafe(attachment.name)} is already attached`, "yellow");
			return;
		}
		if (this.#pending.length >= LIMITS.maxPerMessage) {
			this.note(`at most ${LIMITS.maxPerMessage} attachments per message`, "yellow");
			return;
		}
		if (attachment.kind === "image") {
			const pillId = String(++this.#nextPillId);
			const label = `[▣ ${displaySafe(attachment.name, 22)}]`;
			const inserted = this.#withoutPillSync(() => this.#input.insertPill(pillId, label));
			if (!inserted) {
				this.note("composer is full", "yellow");
				return;
			}
			this.#pillAttachments.set(pillId, attachment);
			this.#attachmentPills.set(attachment, pillId);
		}
		this.#pending.push(attachment);
		this.#renderTray();
	}

	/** Attach the file `spec` names (relative to the workspace). Returns whether it was attached. */
	attachFile(spec: string): boolean {
		const attached = attempt(() => {
			this.#addPending(this.#options.conversation.attach(spec, this.#options.cwd ? { cwd: this.#options.cwd } : {}));
		});
		if (Result.isFailure(attached))
			this.note(`not attached: ${displaySafe(errorMessage(attached.failure), 300)}`, "red");
		return Result.isSuccess(attached);
	}

	#attachBytes(bytes: Uint8Array, name: string, source: string): void {
		const attached = attempt(() => this.#addPending(this.#options.conversation.attachBytes(bytes, name, source)));
		if (Result.isFailure(attached)) {
			this.note(`not attached: ${displaySafe(errorMessage(attached.failure), 300)}`, "red");
		}
	}

	/** Copy on drag end and briefly show the result without adding a transcript entry. */
	#copySelection(): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const text = this.#renderer.getSelection()?.getSelectedText();
			if (!text) return;
			const copied = yield* Effect.result<void | "terminal" | "clipboard", unknown, never>(
				this.#options.copy ? this.#options.copy(text) : copyText(this.#renderer, text),
			);
			const notice: Segment = Result.isFailure(copied)
				? [" Could not copy to clipboard", "yellow"]
				: [copied.success === "terminal" ? " Sent to terminal" : " Copied to clipboard", "green"];
			if (this.#renderer.isDestroyed) return;
			this.#showNotice(notice);
		});
	}

	#showNotice(notice: Segment): void {
		this.#notice[1]([notice]);
		clearTimeout(this.#noticeTimer);
		this.#noticeTimer = setTimeout(() => {
			if (!this.#renderer.isDestroyed) this.#notice[1]([]);
		}, 1800);
	}

	/** Attach the screenshot on the clipboard (Ctrl-V, /paste). */
	pasteClipboard(): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const image = Result.getOrElse(
				yield* Effect.result((this.#options.clipboard ?? readClipboardImage)()),
				error => `could not read the clipboard: ${errorMessage(error)}`,
			);
			if (typeof image === "string") {
				this.note(image, "yellow");
				return;
			}
			const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
			this.#attachBytes(image.bytes, `screenshot-${stamp}`, "clipboard");
		});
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
			Effect.runFork(this.pasteClipboard());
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
		const pillId = this.#attachmentPills.get(removed);
		if (pillId) {
			this.#withoutPillSync(() => {
				this.#input.removePill(pillId);
			});
		}
		this.#renderTray();
	}

	#renderTray(): void {
		if (!this.#pending.length && !this.#input.value) this.#questions.deferred = false;
		for (const attachment of this.#chips.keys()) {
			if (!this.#pending.includes(attachment)) this.#chips.delete(attachment);
		}
		let next = this.#transcript.numbers.size + 1;
		batch(() => {
			this.#trayNumbers[1](this.#pending.map(a => this.#transcript.numbers.get(attachmentKey(a)) ?? next++));
			this.#trayItems[1]([...this.#pending]);
		});
		this.#syncComposerHeight();
		this.refresh();
	}

	#trayHint(): string {
		const items = this.#trayItems[0]();
		const hasImages = items.some(a => a.kind === "image");
		const hasFiles = items.some(a => a.kind !== "image");
		const remove =
			hasImages && hasFiles
				? "⌫/Del pill or click × removes"
				: hasImages
					? "⌫/Del pill removes"
					: "⌫ or click × removes";
		return `Ctrl-V paste · /attach #N
${remove}`;
	}

	#show(entry: TranscriptEntry, replay = false): void {
		if (!replay && entry.kind === "message" && entry.questions?.length) {
			if (this.#prefix || this.#stackedQuestions.pending || this.#stackedApproval)
				this.#stackedQuestions.add(entry.questions, false);
			else
				this.#questions.add(
					entry.questions,
					!!this.#pending.length || (!!this.#input.value && !this.#approvals.length),
				);
			this.refresh();
		}
		if (
			entry.text &&
			(entry.kind === "user" || entry.kind === "steer" || (entry.kind === "task" && !this.#options.taskLabel))
		) {
			this.#history.push(entry.text);
			this.#historyIndex = this.#history.length;
		}
		const count = this.#transcript.numbers.size;
		this.#transcript.entry(entry);
		this.#pick[0]()?.refresh();
		if (this.#pending.length && count !== this.#transcript.numbers.size) this.#renderTray();
		if (entry.kind === "busy" || entry.kind === "idle") this.refresh();
	}

	#dismissQuestion(): void {
		this.#stackedQuestions.dismiss(false);
		this.#questionInput.value = "";
		this.refresh();
	}

	// Keep synchronous interceptions in the same turn as the input event.
	#intercept(text: string, attachments: readonly Attachment[]) {
		return Effect.flatMap(
			fromSync(() => this.#options.intercept?.(text, attachments)),
			handled => (Effect.isEffect(handled) ? handled : Effect.succeed(handled)),
		);
	}

	#answerQuestion(): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const text = this.#stackedQuestions.answer(this.#questionInput.value);
			if (!text) {
				this.#questionInput.value = "";
				this.refresh();
				return;
			}
			this.#sendingAnswer = true;
			yield* this.#intercept(text, []).pipe(
				Effect.flatMap(handled =>
					fromSync(() => {
						if (this.#renderer.isDestroyed) return;
						if (!handled) this.#options.conversation.send(text, "user", []);
						this.#dismissQuestion();
					}),
				),
				Effect.catch(error =>
					Effect.sync(() => {
						if (!this.#renderer.isDestroyed) this.note(`could not send: ${errorMessage(error)}`, "red");
					}),
				),
				Effect.ensuring(
					Effect.sync(() => {
						this.#sendingAnswer = false;
					}),
				),
			);
		});
	}

	#showApproval(request: ApprovalRequest | undefined): void {
		this.#stackedApproval = request;
		this.#approvalInput.value = "";
		if (request) this.#approvalPicker.show(request.title, request.detail);
		else this.#approvalPicker.close();
	}

	#answerStackedApproval(immediate = false): void {
		const text = this.#approvalInput.value.trim();
		if (!this.#stackedApproval || !text) return;
		this.#approvalInput.value = "";
		if (/^(y(es)?|no?)$/i.test(text)) this.#respond(/^y/i.test(text));
		else if (immediate) {
			const sent = attempt(() => this.#options.conversation.send(text, "user", [], undefined, { immediate: true }));
			if (Result.isFailure(sent)) {
				this.note(`could not send: ${errorMessage(sent.failure)}`, "red");
			}
		} else this.note("answer y or n");
	}

	#respond(allow: boolean): void {
		const approval = this.#approvals.shift();
		if (!approval) return;
		approval.respond(allow);
		this.#syncApproval();
		this.note(allow ? "allowed" : "declined", allow ? "green" : "yellow");
		this.refresh();
	}

	#ask(request: ApprovalRequest): void {
		const stacked = !!this.#prefix || this.#stackedQuestions.pending || !!this.#stackedApproval;
		if (!stacked) {
			this.#closePickers(true);
		} else if (this.#opening) this.#pickers.resume?.close(true);
		const first = !this.#approvals.length;
		this.#approvals.push(request);
		if (first && stacked) this.#showApproval(request);
		else if (first && this.#questions.pending && this.#input.value) {
			this.#approvalDraft = this.#input.captureDraft();
			this.#withoutPillSync(() => {
				this.#input.value = "";
			});
		}
		this.#suggest();
		this.#transcript.approval(() => (
			<>
				<span style={{ fg: COLORS.yellow, bold: true }}>{"? "}</span>
				<span style={{ fg: COLORS.yellow }}>{`allow ${request.title}`}</span>
				{request.detail && <span style={{ fg: COLORS.dim }}>{`  (${request.detail})`}</span>}
			</>
		));
		this.#syncApproval();
		this.refresh();
	}

	/** A question was answered (here, or by the conversation withdrawing it when its work ended). */
	#settled(request: ApprovalRequest, outcome: ApprovalOutcome): void {
		const index = this.#approvals.indexOf(request);
		if (index < 0) return;
		this.#approvals.splice(index, 1);
		if (outcome === "cancelled") this.note(`no longer asking: allow ${request.title}`, "dim");
		this.#syncApproval();
		this.refresh();
	}

	#syncApproval(): void {
		const first = this.#approvals[0];
		if (this.#stackedApproval && first !== this.#stackedApproval) this.#showApproval(first);
		if (!first && this.#approvalDraft !== undefined) {
			const draft = this.#approvalDraft;
			this.#approvalDraft = undefined;
			this.#withoutPillSync(() => {
				this.#input.restoreDraft(draft);
				this.#input.gotoBufferEnd();
			});
		}
	}

	/** OSC 7501 replaces the entire record. Only report transitions, so redraws cannot re-announce a result. */
	#reportStatus(): void {
		if (!this.#inputReady) return;
		const { conversation, awaitingWork } = this.#options;
		const approval = this.#approvals[0];
		const outcome = conversation.lastOutcome?.status;
		const status =
			approval ??
			(conversation.turnInProgress || awaitingWork?.() || this.#steers.length || this.#reviewQueue.length
				? "working"
				: outcome === "completed"
					? "done"
					: outcome === "failed"
						? "error"
						: "idle");
		if (this.#reported === status) return;
		attempt(() => {
			const sent = this.#renderer.setProgramStatus(
				typeof status === "string"
					? { state: status, app: "pirex" }
					: {
							state: "blocked",
							kind: "permission",
							app: "pirex",
							message: `allow ${status.title}`.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 300),
						},
			);
			if (sent) this.#reported = status;
		});
	}

	/** Redraw the status line and the input box's title for the conversation's state. */
	refresh(): void {
		if (this.#renderer.isDestroyed) return;
		this.#syncPopups();
		this.#reportStatus();
		const conversation = this.#options.conversation;
		const busy = conversation.busy;
		const wait = conversation.usageWait;
		this.#updateHeader();
		this.#placeholder[1](this.#answering ? "type your own answer" : messagePlaceholder);
		this.#questions.draw(!!this.#approvals.length || this.#overlay || this.#suggestions.open, !!this.#input.value);
		if (this.#opening) {
			this.#chrome[1]({
				title: " opening a saved thread… ",
				color: "yellow",
				status: [["Wait for the thread to open, or Esc to stay here", "yellow"]],
			});
			return;
		}
		if (this.#startingSession) {
			this.#chrome[1]({
				title: " starting a new session… ",
				color: "yellow",
				status: [["Wait for the new session before sending", "yellow"]],
			});
			return;
		}
		const [title, color]: [string, ColorName] = this.#approvals.length
			? [" approve? y / n ", "yellow"]
			: this.#stackedQuestions.pending || (this.#answering && !this.#suggestions.open)
				? [" answer ", "cyan"]
				: wait || conversation.retrying
					? [" paused: a message goes now · /continue · /cancel ", "yellow"]
					: busy
						? [" steer: Enter queues · Ctrl+Enter steers now ", "yellow"]
						: [" message ", "green"];
		const selected = this.#transcript.selected;
		const picked = selected?.name;
		this.#destination[1](selected instanceof TranscriptLink ? selected.raw : "");
		const action = this.#answering
			? "Answer pending"
			: busy && !wait && !conversation.retrying
				? "Enter queues · Ctrl+Enter now"
				: "Enter send";
		const compact = this.#renderer.width < 65;
		const wide = this.#renderer.width >= 90;
		const itemAction = () => {
			if (selected instanceof TranscriptLink || (compact && selected?.openImage)) return "Enter open";
			if (selected?.kind === "attachment") return compact ? "z/a" : "z fold · a attach";
			if (selected instanceof ScrollableTable) {
				if (compact) return "←/→";
				return this.#renderer.width >= 84 ? "←/→ or ^B/^F pan" : "←/→ pan";
			}
			return compact ? "z" : ["image", "math", "mermaid"].includes(selected?.kind ?? "") ? "z fold" : "z open/close";
		};
		const openHint = selected && !(selected instanceof TranscriptLink) && selected.openImage ? "Enter open · " : "";
		const hint = compact
			? selected
				? `${picked} selected · ${itemAction()} · Esc`
				: "Alt-p select · /help"
			: selected
				? `${picked} selected · j/k move · ${openHint}${itemAction()} · Esc back`
				: action + (wide ? " · Shift+Enter newline" : "") + " · Alt-n/p select · /help";
		const paused = wait || conversation.retrying;
		const label = wait
			? wait.manual
				? "◷ paused · auto-resume off"
				: `◷ waiting for usage reset · resumes ${resumeLabel(wait.resumeAt)}`
			: conversation.retrying
				? "◷ retrying after a temporary error"
				: busy
					? "● working"
					: "◇ idle";
		this.#chrome[1]({
			title,
			color,
			status: [
				[label, paused || busy ? "yellow" : "faint"],
				["  " + (paused ? "/continue now · /cancel" : hint), "dim"],
			],
		});
	}

	#showDetails(details: PaneDetails): void {
		const line = (...parts: Segment[]) => this.#transcript.system(() => <Spans parts={parts} />);
		const field = (key: string, value: string, ...extra: Segment[]) =>
			line([key.padEnd(10), "dim"], [value, "text"], ...extra);
		const { runId, agent, model, workspace } = details;
		const info: Segment[] = [
			["agent     ", "dim"],
			[agent, "text", true],
		];
		if (model && !agent.includes(":")) info.push([`  ${model}`, "dim"]);
		if (details.kind === "parent") {
			line(["Pirex", "cyan", true], [`  run ${runId}`, "faint"]);
			info.push([`   children: ${details.childAgent}   access: ${details.access}`, "dim"]);
		} else {
			line(["Pirex child ", "text", true], [details.id, "cyan", true], [`  launch ${details.launch}`, "faint"]);
		}
		line(...info);
		if (details.kind === "child") field("parent", "run " + runId);
		field("workspace", workspace);
		if (details.kind === "parent") {
			field("rex", details.rexSession, ["  (each delegated child opens its own tab here)", "faint"]);
		} else {
			if (details.checkout) field("worktree", details.checkout);
			field("task", (details.task.split("\n")[0] ?? "").slice(0, 200));
		}
	}

	#submitComposer(immediate = false): void {
		if (this.#startingSession || this.#opening) return;
		const cmd = this.#input.slashCommand();
		if (cmd) {
			this.#input.replaceRange(cmd.removeStart, cmd.removeEnd, "");
			this.#historyIndex = this.#history.length;
			Effect.runFork(this.#command(cmd.text.trim()));
			return;
		}
		const rawText = this.#input.strippedText();
		const trimmed = rawText.trim();
		const approval = this.#approvals[0];
		if (approval) {
			const answer = trimmed.toLowerCase();
			const isApprovalReply = answer === "y" || answer === "n" || answer === "yes" || answer === "no";
			if (!immediate || isApprovalReply) {
				this.#withoutPillSync(() => this.#input.clearNonPillText());
				this.#historyIndex = this.#history.length;
				if (!isApprovalReply) {
					this.note("answer y or n");
					return;
				}
				this.#respond(answer.startsWith("y"));
				return;
			}
		}
		const answering = this.#answering && (!trimmed.startsWith("/") || rawText.includes("\n"));
		const text = answering ? this.#questions.answer(rawText) : trimmed;
		if (text === undefined) {
			this.#withoutPillSync(() => this.#input.clearNonPillText());
			this.#historyIndex = this.#history.length;
			this.refresh();
			return;
		}
		if (!text && !this.#pending.length && !(immediate && this.#steers.length)) {
			this.#withoutPillSync(() => {
				this.#input.value = "";
			});
			this.#historyIndex = this.#history.length;
			return;
		}
		const draft = this.#input.captureDraft();
		this.#withoutPillSync(() => {
			this.#input.value = "";
		});
		this.#historyIndex = this.#history.length;
		Effect.runFork(this.#submit(text, answering, immediate, draft));
	}

	#submit(text: string, answering: boolean, immediate: boolean, draft: ComposerDraft): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			if (!answering && text.startsWith("/") && !text.includes("\n")) return yield* this.#command(text);
			const o = this.#options;
			const { conversation } = o;
			if (!answering && !immediate && conversation.busy && !conversation.usageWait && !conversation.retrying) {
				const pillIds = new Map<Attachment, string>();
				for (const attachment of this.#pending) {
					const id = this.#attachmentPills.get(attachment);
					if (id) pillIds.set(attachment, id);
				}
				this.#steers.push({ text, draft, attachments: this.#pending, pillIds });
				this.#renderQueue();
				this.#emptyTray();
				return;
			}
			const batch = immediate && !answering ? this.#steers.slice() : [];
			const attachments = [...batch.flatMap(item => item.attachments), ...this.#pending];
			if (batch.length) text = [...batch.map(item => item.text), text].filter(Boolean).join("\n\n");
			const sent = yield* Effect.result(
				this.#intercept(text, attachments).pipe(
					Effect.flatMap(handled =>
						fromSync(() => {
							if (!handled)
								o.conversation.send(text, "user", attachments, undefined, immediate ? { immediate: true } : undefined);
							if (answering) this.#questions.dismiss(!!this.#input.value);
							if (batch.length) {
								this.#steers.splice(0, batch.length);
								this.#renderQueue();
							}
							this.#emptyTray();
						}),
					),
				),
			);
			if (Result.isFailure(sent)) {
				if (!this.#input.value && !this.#renderer.isDestroyed) {
					this.#withoutPillSync(() => {
						this.#input.restoreDraft(draft);
					});
				}
				this.note(`could not send: ${errorMessage(sent.failure)}`, "red");
			}
			this.refresh();
		});
	}

	#emptyTray(): void {
		this.#pending = [];
		this.#pillAttachments.clear();
		this.#attachmentPills.clear();
		this.#renderTray();
	}

	#editLastSteer(): void {
		const item = this.#steers.pop()!;
		this.#pending = item.attachments;
		this.#attachmentPills = item.pillIds;
		this.#pillAttachments = new Map([...item.pillIds].map(([attachment, id]) => [id, attachment]));
		this.#withoutPillSync(() => this.#input.restoreDraft(item.draft));
		this.#input.gotoBufferEnd();
		this.#renderQueue();
		this.#renderTray();
	}

	#renderQueue(): void {
		this.#queue[1]([...this.#steers]);
	}

	#command(line: string): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const [typed = ""] = line.slice(1).split(" ");
			const o = this.#options;
			const rest = line.slice(1 + typed.length).trim();
			const command = findCommand(typed);
			if (!command) return this.note(`unknown command /${typed} (try /help)`, "yellow");
			const name: CommandName = command.name;
			switch (name) {
				case "model":
				case "resume":
				case "lineage":
				case "usage":
					return this.#showPicker(name, rest);
				case "pick":
					if (rest) return this.note(usage(name), "yellow");
					this.#pick[1](
						new Picker(this.#transcript, () => {
							this.#pick[1](undefined);
							if (this.#renderer.isDestroyed) return;
							this.#scheduleDrain();
							this.#suggest();
							this.refresh();
						}),
					);
					this.#suggest();
					this.refresh();
					return;
				case "new": {
					if (rest) return this.note(usage(name), "yellow");
					if (this.#steers.length) return this.note("Send or remove queued steers first", "yellow");
					if (o.newRun) {
						yield* this.#startNewRun(o.newRun);
						break;
					}
					if (!o.models?.newSession) return this.note("Starting a new session is unavailable in this pane", "yellow");
					this.#startingSession = true;
					this.#suggest();
					this.refresh();
					yield* o.models.newSession().pipe(
						Effect.match({
							onFailure: error => {
								if (!this.#renderer.isDestroyed)
									this.note(`Could not start a new session: ${displaySafe(errorMessage(error), 300)}`, "yellow");
							},
							onSuccess: () => {
								if (this.#renderer.isDestroyed) return;
								this.#clearPendingPills();
								this.#pillAttachments.clear();
								this.#attachmentPills.clear();
								this.#pending = [];
								this.#renderTray();
								while (this.#questions.pending) this.#questions.dismiss(false);
								this.#transcriptState[1](this.#transcript.clear());
								this.#transcript.system(() => (
									<span style={{ fg: COLORS.cyan }}>── new session · fresh context ──</span>
								));
							},
						}),
						Effect.ensuring(
							Effect.sync(() => {
								this.#startingSession = false;
								if (!this.#renderer.isDestroyed) {
									this.#suggest();
									this.refresh();
									this.#scheduleDrain();
								}
							}),
						),
					);
					break;
				}
				case "help":
					for (const help of helpLines()) this.note(help);
					break;
				case "attach": {
					const specs = shellWords(rest);
					if (!specs?.length) this.note(usage("attach") + " (quote paths with spaces)", "yellow");
					for (const spec of specs ?? []) {
						if (!/^#\d+$/.test(spec)) this.attachFile(spec);
						else {
							const view = this.views.find(v => v.number === Number(spec.slice(1)));
							if (view) this.#addPending(view.attachment);
							else this.note("no attachment " + spec, "yellow");
						}
					}
					break;
				}
				case "fold":
				case "unfold": {
					const target = rest || "all";
					if (isFoldTarget(target)) this.#transcript.fold(target, name === "fold");
					else this.note(usage(name), "yellow");
					break;
				}
				case "paste":
					yield* this.pasteClipboard();
					break;
				case "detach": {
					if (!rest || rest === "all") {
						this.#clearPendingPills();
						this.#pending = [];
						this.#renderTray();
						break;
					}
					const index = /^#\d+$/.test(rest) ? this.#trayNumbers[0]().indexOf(Number(rest.slice(1))) : Number(rest) - 1;
					if (Number.isInteger(index) && this.#pending[index]) this.detach(index);
					else
						this.note(
							`no attachment ${rest} (there ${this.#pending.length === 1 ? "is 1" : `are ${this.#pending.length}`})`,
							"yellow",
						);
					break;
				}
				case "exit":
					this.#exit();
					break;
				case "continue":
					if (rest) return this.note(usage(name), "yellow");
					this.#continue();
					break;
				case "cancel": {
					if (o.conversation.cancelAutoResume()) break;
					if (this.#steers.length) {
						this.#steers = [];
						this.#renderQueue();
						this.note("cleared queued steers");
					}
					if (!o.conversation.busy) {
						this.note("nothing is running");
						break;
					}
					this.note(
						o.conversation.usageWait ? "cancelling the wait for the usage reset…" : "stopping the work in progress…",
						"yellow",
					);
					const cancelled = yield* Effect.result(
						Effect.gen(function* () {
							const cancel = yield* fromSync(() => o.onCancel?.());
							if (cancel) yield* cancel;
							yield* o.conversation.interrupt();
						}),
					);
					if (Result.isFailure(cancelled)) this.note(`cancel failed: ${errorMessage(cancelled.failure)}`, "red");
					break;
				}
				case "find": {
					if (!rest) return this.note(usage("find"), "yellow");
					const matches = findEntries([...(o.replay ?? []), ...o.conversation.recorded], rest);
					if (!matches.length) this.note("No matches");
					for (const match of matches) this.note(match);
					break;
				}
				case "changes":
				case "diff": {
					const staged = name === "diff" && rest === "--staged";
					if (rest && !staged) return this.note(`${usage("changes")} or ${usage("diff")}`, "yellow");
					if (name === "diff" && o.diff) {
						const launched = yield* o
							.diff({
								staged,
								signal: this.#reviewsAbort.signal,
								onReview: prompt => this.#receiveReview(prompt),
								onError: error => {
									if (!this.#reviewsClosed && !this.#renderer.isDestroyed)
										this.note(`Hunk review error: ${displaySafe(errorMessage(error), 300)}`, "yellow");
								},
							})
							.pipe(Effect.catch(error => Effect.succeed({ ok: false as const, reason: errorMessage(error) })));
						if (this.#reviewsClosed || this.#renderer.isDestroyed) {
							if (launched.ok) launched.close();
							return;
						}
						if (launched.ok) {
							this.#reviewClosers.add(launched.close);
							this.note(
								`opened Hunk (${staged ? "staged" : "working tree"} diff) — press Ctrl+Enter in Hunk to send review comments here`,
							);
							return;
						}
						this.note(`Hunk unavailable (${displaySafe(launched.reason, 200)}); showing git diff`);
					}
					const reviewed = yield* Effect.result(gitReview(o.cwd ?? process.cwd(), name, staged));
					if (this.#renderer.isDestroyed) return;
					if (Result.isFailure(reviewed)) {
						this.note(displaySafe(errorMessage(reviewed.failure), 300), "red");
						break;
					}
					this.note(line);
					for (const output of reviewed.success) {
						const color =
							name === "changes"
								? "text"
								: output.startsWith("+")
									? "green"
									: output.startsWith("-")
										? "red"
										: output.startsWith("@@")
											? "cyan"
											: "dim";
						this.#transcript.system(() => <span style={{ fg: COLORS[color] }}>{output}</span>);
					}
					break;
				}
				case "status": {
					if (o.details) this.#showDetails(o.details());
					for (const statusLine of o.status?.() ?? []) this.note(statusLine);
					this.note(
						`conversation: ${o.conversation.usageWait?.manual ? "paused; auto-resume off" : o.conversation.usageWait ? `waiting for usage reset, resumes ${resumeLabel(o.conversation.usageWait.resumeAt)}` : o.conversation.busy ? "working" : "idle"} (${o.conversation.session.agent}, session ${o.conversation.session.sessionId})`,
					);
					break;
				}
				default:
					name satisfies never;
			}
		});
	}

	/**
	 * End a usage wait or retry delay now. A retry, and a wait with no switch queued, carry on where they stopped
	 * (`resumeNow`). A wait with a switch to another provider queued (/model while waiting) carries on there instead:
	 * the prompt applies the switch first and goes with the handoff.
	 */
	#continue(): void {
		const conversation = this.#options.conversation;
		if (conversation.usageWait && !conversation.retrying && this.#options.models?.hasQueuedProvider?.()) {
			const sent = attempt(() => conversation.send(HANDOFF_CONTINUE_PROMPT, "pirex"));
			if (Result.isFailure(sent)) {
				this.note(`could not continue: ${displaySafe(errorMessage(sent.failure), 300)}`, "red");
			}
			return;
		}
		if (!conversation.resumeNow())
			this.note("nothing is waiting: /continue carries on during a usage wait or a retry delay");
	}

	/** Whether a queued steer or Hunk review prompt may be sent right now without steering, disrupting switches, or overlapping approvals. */
	#canDrain(): boolean {
		return (
			!this.#reviewsClosed &&
			!this.#renderer.isDestroyed &&
			!this.#startingSession &&
			!this.#switching &&
			(!this.#steers.length || !this.#overlay) &&
			!this.#approvals.length &&
			!this.#options.conversation.busy
		);
	}

	/** Accept a review prompt from Hunk: send immediately when idle, or queue FIFO until this conversation is idle. */
	#receiveReview(prompt: string): void {
		if (this.#reviewsClosed || this.#renderer.isDestroyed) return;
		if (!prompt.trim()) return;
		this.#reviewQueue.push(prompt);
		if (this.#canDrain() && !this.#drainingQueue) {
			Effect.runFork(this.#drainQueue());
		} else {
			this.note("Hunk review queued (will send when idle)");
		}
	}

	#scheduleDrain(): void {
		if ((!this.#steers.length && !this.#reviewQueue.length) || this.#reviewsClosed || this.#renderer.isDestroyed)
			return;
		queueMicrotask(() => Effect.runFork(this.#drainQueue()));
	}

	#drainQueue(): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			if (this.#drainingQueue) return;
			this.#drainingQueue = true;
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					this.#drainingQueue = false;
				}),
			);
			while ((this.#steers.length || this.#reviewQueue.length) && this.#canDrain()) {
				const steer = this.#steers[0];
				const prompt = steer?.text ?? this.#reviewQueue[0]!;
				const attachments = steer?.attachments ?? [];
				const o = this.#options;
				const interception = o.intercept
					? yield* Effect.result(this.#intercept(prompt, attachments))
					: Result.succeed(false);
				if (Result.isSuccess(interception)) {
					if (this.#renderer.isDestroyed || this.#reviewsClosed) return;
					// An edit, cancellation or immediate send may have removed this item during interception.
					if (steer && this.#steers[0] !== steer) continue;
					if (!interception.success && !this.#canDrain()) break;
				}
				const sent = Result.flatMap(interception, intercepted =>
					attempt(() => {
						if (!intercepted) o.conversation.send(prompt, "user", attachments);
						if (steer) {
							this.#steers.shift();
							this.#renderQueue();
						}
					}),
				);
				if (Result.isFailure(sent)) {
					if (this.#renderer.isDestroyed) return;
					this.note(
						`could not send ${steer ? "queued steer" : "review"}: ${displaySafe(errorMessage(sent.failure), 300)}`,
						"red",
					);
					if (steer) return;
				}
				if (!steer) this.#reviewQueue.shift();
				if (!this.#renderer.isDestroyed) this.refresh();
			}
		}).pipe(Effect.scoped);
	}

	/** Close all active Hunk review inboxes for this conversation and drop any unsent queued reviews. Idempotent. */
	#closeReviews(): void {
		if (this.#reviewsClosed) return;
		this.#reviewsClosed = true;
		this.#reviewQueue = [];
		this.#reviewsAbort.abort();
		for (const close of this.#reviewClosers) {
			attempt(close);
		}
		this.#reviewClosers.clear();
	}

	/** Why this pane cannot leave its thread for another right now, if it cannot. */
	#switchRefusal(mode: "resume" | "new" | "starting" = "resume"): string | undefined {
		const conversation = this.#options.conversation;
		if (mode !== "starting" && this.#startingSession) return "Wait for the new session to start";
		if (this.#approvals.length) return "Answer the pending approval first";
		if (conversation.usageWait) return "This conversation is waiting for a usage reset: /continue or /cancel it first";
		if (conversation.busy)
			return mode === "resume"
				? "This conversation is working: wait for it to finish, or /cancel it first"
				: "Wait for the pane to be idle before starting a new session";
		if (mode !== "resume" && this.#options.models?.hasQueuedProvider?.()) return "A model switch is queued";
		if (this.#reviewQueue.length) return "A review for this conversation is waiting to be sent";
		return undefined;
	}

	#showPicker(name: PickerName, arg: string): void {
		const { usage: quota, model, lineage } = this.#pickers;
		if (name === "usage") quota.show(this.#options.models?.usage);
		else if (name === "model") {
			// While the pane works, a choice is queued and applies when the work ends.
			lineage?.close();
			quota.close();
			if (!model) return this.note("Model selection is unavailable in this pane", "yellow");
			model.show(arg);
		} else {
			if (name === "lineage" && arg) return this.note(usage(name), "yellow");
			if (name === "resume" && this.#steers.length) return this.note("Send or remove queued steers first", "yellow");
			const picker = this.#pickers[name];
			if (!picker) {
				const feature = name === "resume" ? "Switching threads" : "Lineage";
				return this.note(feature + " is unavailable in this pane", "yellow");
			}
			if (name === "resume") {
				const refusal = this.#switching ? "A thread is already opening" : this.#switchRefusal();
				if (refusal) return this.note(refusal, "yellow");
			}
			this.#closePickers(true, name);
			const shown = attempt(() => picker.show(arg));
			if (Result.isFailure(shown)) {
				picker.close();
				const source = name === "resume" ? "saved threads" : "run lineage";
				return this.note(`Could not read ${source}: ${displaySafe(errorMessage(shown.failure), 300)}`, "red");
			}
		}
		this.#suggest();
		this.refresh();
	}

	/**
	 * Open `thread` beside this one, then leave for it: run() resolves with the opened thread and the caller shows it.
	 * The current thread stays as it is until the new one is ready; anything that makes it busy meanwhile (a child's
	 * result arriving, say) cancels the switch.
	 */
	#switchTo(thread: HistoryThread): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const history = this.#options.history;
			const picker = this.#pickers.resume;
			if (!history || !picker || this.#switching) return;
			const refusal = this.#switchRefusal();
			if (refusal) return picker.fail(refusal);
			yield* this.#openThread(history.open(thread), { picker, thread });
		});
	}

	#startNewRun(create: () => Effect.Effect<OpenedThread, unknown>): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			if (this.#switching) return this.note("A thread is already opening", "yellow");
			const refusal = this.#switchRefusal("new");
			if (refusal) return this.note(refusal, "yellow");
			yield* this.#openThread(create());
		});
	}

	#openThread(
		open: Effect.Effect<OpenedThread, unknown>,
		resume?: { picker: HistoryPicker; thread: HistoryThread },
	): Effect.Effect<void> {
		return Effect.gen({ self: this }, function* () {
			const done = yield* Deferred.make<void>();
			this.#switch = done;
			yield* Effect.addFinalizer(() => Deferred.succeed(done, undefined));
			this.#switching = true;
			if (!resume) {
				this.#startingSession = true;
				this.#closePickers(true);
			}
			let opening: Fiber.Fiber<OpenedThread, unknown> | undefined;
			const attemptToOpen = {
				cancelled: false,
				cancel() {
					this.cancelled = true;
					opening?.interruptUnsafe();
				},
			};
			this.#openingThread = attemptToOpen;
			resume?.picker.opened(resume.thread);
			this.#suggest();
			this.refresh();

			const failed = (reason: string, error = false) => {
				this.#openingThread = undefined;
				this.#switching = false;
				if (!resume) this.#startingSession = false;
				if (this.#renderer.isDestroyed) return;
				if (!resume) this.note(`Could not start a new session: ${reason}`, "yellow");
				else if (!attemptToOpen.cancelled) {
					const message = error ? `Could not open that thread: ${reason}` : reason;
					if (resume.picker.active) resume.picker.fail(message, error ? "red" : undefined);
					else this.note(message, error ? "red" : "yellow");
				}
				this.#suggest();
				this.refresh();
				this.#scheduleDrain();
			};

			opening = yield* Effect.forkChild(open, { startImmediately: true });
			const exit = yield* Fiber.await(opening);
			if (Exit.isFailure(exit)) {
				if (attemptToOpen.cancelled) return failed("Cancelled");
				return failed(displaySafe(errorMessage(Cause.squash(exit.cause)), 300), true);
			}
			const opened = exit.value;
			const refusal = this.#switchRefusal(resume ? "resume" : "starting");
			if (this.#renderer.isDestroyed || attemptToOpen.cancelled || refusal) {
				// Keep switching until the thread is released so another resume cannot race it.
				yield* Effect.ignore(opened.cancel());
				return failed(refusal ?? "Cancelled");
			}
			this.#openingThread = undefined;
			this.#closeReviews();
			opened.commit();
			this.#exitReason = "switch";
			yield* Deferred.succeed(this.#leave, opened);
		}).pipe(Effect.scoped);
	}

	#exit(): void {
		const refusal = this.#options.canExit?.();
		if (refusal) this.note(refusal, "yellow");
		else {
			this.#closeReviews();
			this.#exitReason = "exit";
			Deferred.doneUnsafe(this.#leave, Effect.succeed(undefined));
		}
	}

	/**
	 * Resolves when the person leaves (/exit, Ctrl-D), the terminal goes away, or /resume opened another thread (the
	 * result: the caller shows it next, and closes this conversation). Gives the terminal back.
	 */
	run(): Effect.Effect<OpenedThread | undefined> {
		return Effect.gen({ self: this }, function* () {
			const next = yield* Deferred.await(this.#leave).pipe(Effect.ensuring(Effect.sync(() => this.close())));
			yield* Effect.ignore(fromPromise(() => this.#renderer.closed));
			// Wait for an abandoned thread to be released before the caller exits.
			if (this.#switch) yield* Deferred.await(this.#switch);
			return next;
		});
	}

	/** Give the terminal back. Idempotent. */
	close(): void {
		if (this.#renderer.isDestroyed) return;
		this.#closePickers();
		// OpenTUI destroys the renderer itself on hangup. Keep the record for Rex's shutdown
		// snapshot in that case, and leave a committed /resume replacement intact.
		if (this.#options.resume && !this.#renderer.isDestroyed && this.#exitReason !== "switch") reportResume();
		if (this.#reported && !this.#renderer.isDestroyed) {
			attempt(() => this.#renderer.setProgramStatus({ state: "clear" }));
		}
		if (this.#options.title && !this.#renderer.isDestroyed) {
			attempt(() => this.#renderer.setTerminalTitle(""));
		}
		this.#renderer.destroy();
	}
}
