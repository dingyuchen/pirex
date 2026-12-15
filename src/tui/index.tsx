// Pirex's interactive terminal UI, built on OpenTUI (https://opentui.com): one conversation, live, in a terminal.
//
// The header and child counts sit above a sticky transcript. Your groups align right, agents and children left.
// Enter sends or queues; Ctrl+Enter flushes queued steers; Shift+Enter inserts a new line. Ctrl-C clears, Ctrl-D leaves, y/n answers an approval. Up/Down recall sent messages.
// Typing / opens fuzzy command suggestions above the composer (see tui/commands.ts for the table).
// /attach, path drops and Ctrl-V add previews to the tray and inline pills for images. Delete a pill or click × on a file to remove one.
// From the composer, Alt-p selects the newest transcript item and Alt-n selects the oldest. k / j
// and ↑↓ move through the selection. z or Space folds or opens, a reattaches an attachment, Esc returns.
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
	type RenderContext,
	type ScrollBoxRenderable,
} from "@opentui/core";
import { type JSX, render, useTerminalDimensions } from "@opentui/solid";
import { type Accessor, batch, createMemo, createSignal, For, Index, onCleanup, onMount, Show } from "solid-js";
import { approvalBadge } from "../approvals.js";
import type { Limit } from "../agents/limits.js";
import { describeAttachment, displaySafe, LIMITS, pastedPaths, shellWords } from "../attachments.js";
import type { ApprovalRequest } from "../agents/types.js";
import { type Conversation, resumeLabel } from "../conversation.js";
import type { ApprovalOutcome, Attachment, TranscriptEntry, UsageWait } from "../domain.js";
import { errorMessage } from "../fsutil.js";
import type { HistoryThread, OpenedThread, ThreadHistory } from "../history.js";
import type { LineageSource } from "../lineage.js";
import { type ClipboardImage, readClipboardImage, Thumbnails } from "../images.js";
import { reportResume, type ResumeTarget } from "../resume.js";
import { shortWorkspace, terminalTitle } from "../title.js";
import type { ModelSource } from "../models.js";
import type { UsageReport } from "../usage.js";
import { configureSelection, copyText, includeCrossedRows } from "./selection.js";
import { shortcut } from "./keys.js";

import { createBindings, type PrefixState, modeOwner, opensPicker, type KeyContext, type Action } from "./bindings.js";
import { ApprovalPicker, WhichKey } from "./picker-list.js";
import { QuestionList } from "./questions.js";
import { ModelPicker } from "./models.js";
import { HistoryPicker } from "./history.js";
import { LineagePicker } from "./lineage.js";
import { findEntries, gitReview } from "../review.js";
import type { DiffLauncher } from "../hunk/launch.js";
import { agentLabel, attachmentKey } from "./layout.js";
import { TrayItem, type TranscriptAttachmentView } from "./attachments.js";
import { ScrollableTable, TABLE_PAN_STEP } from "./tables.js";
import { TranscriptLink, openImage, openLink } from "./links.js";
import { MathCache, initMathEngine } from "./latex.js";
import { MermaidCache } from "./mermaid.js";
import { destroyMarkdownResources } from "./markdown.js";
import { Transcript, TranscriptView } from "./groups.js";
import { type ComposerDraft, type ComposerInput, composerInnerWidth, composerMaxLines } from "./composer.js";
import { complete, findCommand, helpLines, suggest, SuggestionList, usage, type CommandName } from "./commands.js";
import { findMention, MentionModelCache, suggestMentions } from "./mentions.js";
import { COLORS, type ColorName, span, type Span } from "./style.js";
import { Spans } from "./rich-text.js";
export { COLORS, type ColorName, span, type Span };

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

function ParentHeader(props: {
	summary: Extract<HeaderSummary, { kind: "parent" }>;
	limits: readonly Limit[];
	width: number;
}) {
	const badge = createMemo(() => {
		const label = approvalBadge(props.summary.asking);
		return label ? label + "  " : "";
	});
	const working = () => (props.summary.working ? `◐ ${props.summary.working} working` : "");
	const waiting = () =>
		props.summary.resumesAt
			? `${working() ? " " : ""}◷ ${props.summary.waiting} waiting · resumes ${resumeLabel(props.summary.resumesAt)}`
			: "";
	const done = () => (props.summary.done ? `${working() || waiting() ? " " : ""}✓ ${props.summary.done} done` : "");
	const failed = () =>
		props.summary.failed ? `${working() || waiting() || done() ? " " : ""}✗ ${props.summary.failed} failed` : "";
	return (
		<>
			<Show when={badge()}>
				<span style={{ fg: COLORS.yellow, bold: true }}>{badge()}</span>
			</Show>
			<Show when={working()}>
				<span style={{ fg: COLORS.yellow }}>{working()}</span>
			</Show>
			<Show when={waiting()}>
				<span style={{ fg: COLORS.yellow }}>{waiting()}</span>
			</Show>
			<Show when={done()}>
				<span style={{ fg: COLORS.green }}>{done()}</span>
			</Show>
			<Show when={failed()}>
				<span style={{ fg: COLORS.red }}>{failed()}</span>
			</Show>
			<HeaderLimits
				limits={props.limits}
				width={props.width}
				occupied={badge().length + working().length + waiting().length + done().length + failed().length}
			/>
		</>
	);
}

function ChildHeader(props: {
	summary: Extract<HeaderSummary, { kind: "child" }>;
	limits: readonly Limit[];
	width: number;
}) {
	const label = () => `${props.summary.name || "child"} ${props.summary.id} · launch ${props.summary.launch}`;
	return (
		<>
			<span style={{ fg: COLORS.dim }}>{label()}</span>
			<HeaderLimits limits={props.limits} width={props.width} occupied={label().length} />
		</>
	);
}

function limitLabel(limit: Limit): string {
	return `  ${limit.window} ${limit.used}%`;
}

function HeaderLimits(props: { limits: readonly Limit[]; width: number; occupied: number }) {
	const visible = createMemo(() => {
		let used = props.occupied;
		const count = props.limits.findIndex(limit => (used += limitLabel(limit).length) > props.width - 16);
		return count === -1 ? props.limits : props.limits.slice(0, count);
	});
	return (
		<Index each={visible()}>
			{limit => <span style={{ fg: limit().used >= 90 ? COLORS.yellow : COLORS.dim }}>{limitLabel(limit())}</span>}
		</Index>
	);
}

function HeaderRight(props: { summary: HeaderSummary | readonly Span[]; limits: readonly Limit[]; width: number }) {
	const summary = () => props.summary;
	const parent = () => {
		const value = summary();
		return "kind" in value && value.kind === "parent" ? value : undefined;
	};
	const child = () => {
		const value = summary();
		return "kind" in value && value.kind === "child" ? value : undefined;
	};
	const preformatted = () => {
		const value = summary();
		return "kind" in value ? [] : value;
	};
	return (
		<>
			<Show when={parent()}>
				{(value: Accessor<Extract<HeaderSummary, { kind: "parent" }>>) => (
					<ParentHeader summary={value()} limits={props.limits} width={props.width} />
				)}
			</Show>
			<Show when={child()}>
				{(value: Accessor<Extract<HeaderSummary, { kind: "child" }>>) => (
					<ChildHeader summary={value()} limits={props.limits} width={props.width} />
				)}
			</Show>
			<Show when={!("kind" in summary())}>
				<Spans spans={preformatted()} />
				<HeaderLimits
					limits={props.limits}
					width={props.width}
					occupied={preformatted().reduce((sum, part) => sum + part.text.length, 0)}
				/>
			</Show>
		</>
	);
}

const messagePlaceholder = "type a message, /help for commands";

/** What `/continue` sends when a usage wait ends on the provider queued with /model rather than the one that waited. */
export const HANDOFF_CONTINUE_PROMPT =
	"[Pirex] The previous agent's work was paused because its account hit a usage limit, and the user switched this " +
	"conversation to you. Continue where it left off.";

/** The line under an attachment in the transcript: `▣ shot.png · 1280×800 · 412 KB`. */
export const attachmentCaption = (attachment: Attachment): Span[] => [
	span(attachment.kind === "image" ? "▣ " : "▤ ", attachment.kind === "image" ? "cyan" : "blue"),
	span(describeAttachment(attachment), "dim"),
];

type ComposerRole = "message" | "approval" | "question";
type Popup = "approval" | "question" | "model" | "history" | "lineage" | "prefix";
type ComposerChrome = { title: string; color: ColorName; status?: ComposerStatus };
type ComposerStatus =
	| { kind: "opening" | "starting" }
	| {
			kind: "message";
			busy: boolean;
			retrying: boolean;
			wait: UsageWait | undefined;
			hint: string;
			usageFrame: number | undefined;
	  };
type Notice = { kind: "undefined-key"; keys: string } | { kind: "sent" | "copied" | "copy-failed" };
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

function ComposerStatusLine(props: { status: ComposerStatus | undefined }) {
	const message = () => {
		const status = props.status;
		return status?.kind === "message" ? status : undefined;
	};
	return (
		<>
			<Show when={props.status?.kind === "opening"}>
				<span style={{ fg: COLORS.yellow }}>Wait for the thread to open, or Esc to stay here</span>
			</Show>
			<Show when={props.status?.kind === "starting"}>
				<span style={{ fg: COLORS.yellow }}>Wait for the new session before sending</span>
			</Show>
			<Show when={message()}>
				{(status: Accessor<Extract<ComposerStatus, { kind: "message" }>>) => (
					<>
						<Show when={status().usageFrame !== undefined}>
							<span style={{ fg: COLORS.cyan }}>{`${"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[status().usageFrame!]} Checking usage…  `}</span>
						</Show>
						<Show
							when={status().wait}
							fallback={
								<span style={{ fg: status().busy || status().retrying ? COLORS.yellow : COLORS.faint }}>
									{status().retrying ? "◷ retrying after a temporary error" : status().busy ? "● working" : "◇ idle"}
								</span>
							}
						>
							{(wait: Accessor<UsageWait>) => (
								<span
									style={{ fg: COLORS.yellow }}
								>{`◷ waiting for usage reset · resumes ${resumeLabel(wait().resumeAt)}`}</span>
							)}
						</Show>
						<span style={{ fg: COLORS.dim }}>
							{"  " + (status().wait || status().retrying ? "/continue now · /cancel" : status().hint)}
						</span>
					</>
				)}
			</Show>
		</>
	);
}

function NoticeLine(props: { notice: Notice }) {
	const label = () => {
		switch (props.notice.kind) {
			case "undefined-key":
				return " " + displaySafe(props.notice.keys, 80) + " is undefined";
			case "copy-failed":
				return " Could not copy to clipboard";
			case "sent":
				return " Sent to terminal";
			case "copied":
				return " Copied to clipboard";
		}
	};
	return (
		<span style={{ fg: props.notice.kind === "sent" || props.notice.kind === "copied" ? COLORS.green : COLORS.yellow }}>
			{label()}
		</span>
	);
}

function UsageReset(props: { reset: number; now: number }) {
	const time = new Date(props.reset * 1000);
	const date = time.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const minutes = Math.ceil((time.getTime() - props.now) / 60000);
	const hours = Math.floor(minutes / 60);
	const remaining =
		minutes <= 0
			? "reset due"
			: minutes < 60
				? `in ${minutes}m`
				: hours < 24
					? `in ${hours}h ${minutes % 60}m`
					: `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
	return <span style={{ fg: COLORS.dim }}>{`  Resets ${date} · ${remaining}`}</span>;
}

type QueuedSteer = {
	text: string;
	attachments: Attachment[];
	draft: ComposerDraft;
	pillIds: Map<Attachment, string>;
};

export type ChatOptions = {
	header: { left: ChatTitle | readonly Span[]; right?: () => HeaderSummary | readonly Span[] };
	/** Terminal window/tab title (OSC 0) set while this pane is open (cleared on exit). */
	title?: string | undefined;
	resume?: ResumeTarget;
	models?: ModelSource;
	details?: readonly (readonly Span[])[] | (() => PaneDetails | readonly (readonly Span[])[]);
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
	/** `/resume`: this workspace's saved threads, and how to open one in this pane. */
	history?: ThreadHistory;
	/** `/new` / `/clear` in a parent pane: create and open a fresh run in place of this one. */
	newRun?: (signal: AbortSignal) => Promise<OpenedThread>;
	/** Show the fresh-context divider on open (after `/new` switched to a fresh run). */
	fresh?: boolean;
	/** Initial composer text (e.g. text drafted while `/new` was starting). */
	draft?: string | undefined;
	/** `/lineage`: this run's parent and subagents, and how to focus or reopen one. */
	lineage?: LineageSource;
	/** Reads a screenshot from the clipboard (default: the system clipboard). */
	clipboard?: () => Promise<ClipboardImage | string>;
	/** Puts copied transcript text on the clipboard (default: system clipboard and OSC 52 in Rex). */
	copy?: (text: string) => Promise<void>;
	openLink?: (href: string) => Promise<void>;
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
	readonly #left = createSignal<ChatTitle | readonly Span[]>([]);
	readonly #right = createSignal<{ summary: HeaderSummary | readonly Span[]; limits: readonly Limit[] } | null>();
	readonly #notice = createSignal<Notice>();
	readonly #destination = createSignal("");
	readonly #queue = createSignal<readonly QueuedSteer[]>([]);
	readonly #trayItems = createSignal<readonly Attachment[]>([]);
	readonly #composerHeight = createSignal(3);
	readonly #placeholder = createSignal(messagePlaceholder);
	readonly #chrome = createSignal<ComposerChrome>({ title: " message ", color: "green" });
	readonly #role = createSignal<ComposerRole>("message");
	readonly #popup = createSignal<Popup>("prefix");
	readonly #shield = createSignal(false);
	readonly #transcriptState = createSignal<TranscriptView>();
	#steers: QueuedSteer[] = [];
	#thumbnails = new Thumbnails();
	readonly #math = new MathCache();
	readonly #mermaid = new MermaidCache();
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
	#picker?: ModelPicker;
	#threads?: HistoryPicker;
	#lineage?: LineagePicker;
	#exitReason: "exit" | "switch" | "closed" | undefined;
	#startingSession = false;
	/** A thread chosen with /resume is opening: the composer waits. */
	#switching = false;
	/** The /resume switch in flight, if any: run() waits for it, so a thread opened late is released. */
	#switch: Promise<void> | undefined;
	/** The opening thread was given up on (Esc): it is released when it arrives. */
	#openingThread: AbortController | undefined;
	#suggestions: SuggestionList;
	#mentions: MentionModelCache;
	#questions: QuestionList;
	#approvalDraft: ComposerDraft | undefined;
	/** The line the suggestion list was closed for (Esc, history recall): it stays closed until the line changes. */
	#dismissed: string | undefined;
	#usage: AbortController | undefined;
	#history: string[] = [];
	#historyIndex = 0;
	#draft = "";
	#approvals: ApprovalRequest[] = [];
	/** Whether this pane told the terminal it is blocked on an approval. */
	#blockedReported = false;
	#offConversation: () => void = () => {};
	#reviewsAbort = new AbortController();
	#reviewClosers = new Set<() => void>();
	#reviewsClosed = false;
	#reviewQueue: string[] = [];
	#drainingQueue = false;
	#closed: Promise<void>;
	#leave: (next?: OpenedThread) => void = () => {};

	private constructor(renderer: CliRenderer, options: ChatOptions) {
		this.#renderer = renderer;
		this.#bindings = createBindings(renderer, {
			read: () => this.#keyContext(),
			before: key => this.#beforeKey(key),
			path: () => this.#prefix?.path,
			release: () => this.#releaseTranscript(),
			pending: prefix => {
				this.#cancelPrefix(false);
				this.#prefix = prefix;
				this.#syncPopups();
			},
			miss: key => {
				if (this.#prefix) {
					if (key.name !== "escape")
						this.#showNotice({ kind: "undefined-key", keys: [...this.#prefix.path, key.name].join(" ") });
					this.#cancelPrefix();
					key.preventDefault();
				} else this.#releaseTranscript();
			},
			run: (action, key) => {
				if (this.#whichKey.visible && opensPicker(action)) {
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
		this.#left[1](options.header.left);
		this.#questions = new QuestionList();
		this.#suggestions = new SuggestionList(index => this.#acceptSuggestion(index, "click"));
		this.#mentions = new MentionModelCache(options.models);
		this.#approvalPicker = new ApprovalPicker(answer => {
			if (this.#stackedApproval) this.#approvalInput.value = answer;
		});
		this.#stackedQuestions = new QuestionList();
		if (options.models) {
			this.#picker = new ModelPicker(options.models, error => {
				if (renderer.isDestroyed) return;
				if (error) this.note(displaySafe(error, 300), "yellow");
				if (!this.#cancellingPicker) this.#sessionChanged();
				this.#suggest();
				this.#scheduleDrain();
				this.refresh();
			});
		}
		if (options.history) {
			this.#threads = new HistoryPicker(
				options.history.threads,
				thread => void this.#switchTo(thread),
				cancelled => {
					if (renderer.isDestroyed) return;
					if (cancelled) this.#openingThread?.abort();
					else this.#cancelPrefix();
					this.#scheduleDrain();
					this.#suggest();
					this.refresh();
				},
			);
		}
		if (options.lineage) {
			this.#lineage = new LineagePicker(options.lineage, result => {
				if (renderer.isDestroyed) return;
				if (result) this.#cancelPrefix();
				if (result?.action === "focused") this.note(`focused ${result.address}`);
				else if (result?.action === "reopened") this.note(`reopened ${result.address} in a new Rex pane`);
				this.#scheduleDrain();
				this.#suggest();
				this.refresh();
			});
		}
		this.#whichKey = new WhichKey(key => {
			if (this.#prefix && !this.#covered) this.#bindings.send(key);
		});
		this.#closed = new Promise<void>(resolve => renderer.once("destroy", resolve));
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
				openLink: href => this.#openHref(href, openImage),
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
		const Models = this.#picker?.View;
		const History = this.#threads?.View;
		const Lineage = this.#lineage?.View;
		const KeyHints = this.#whichKey.View;
		const left = this.#left[0];
		const right = this.#right[0];
		const queue = this.#queue[0];
		const title = () => {
			const value = left();
			return "agent" in value ? value : undefined;
		};
		const preformattedTitle = () => {
			const value = left();
			return "agent" in value ? [] : value;
		};
		const width = () => dimensions().width;
		return (
			<box width="100%" height="100%" flexDirection="column">
				<box flexDirection="row" height={1} flexShrink={0}>
					<text wrapMode="none" flexShrink={1} minWidth={0}>
						<Show when={title()} fallback={<Spans spans={preformattedTitle()} />}>
							{(title: Accessor<ChatTitle>) => <HeaderTitle title={title()} />}
						</Show>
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
							{(content: Accessor<{ summary: HeaderSummary | readonly Span[]; limits: readonly Limit[] }>) => (
								<HeaderRight summary={content().summary} limits={content().limits} width={width()} />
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
						<ComposerStatusLine status={this.#chrome[0]().status} />
					</text>
					<text flexShrink={0} wrapMode="none" selectable={false}>
						<Show when={this.#notice[0]()}>{(notice: Accessor<Notice>) => <NoticeLine notice={notice()} />}</Show>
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
				<ApprovalPanel zIndex={zIndex("approval")} />
				<StackedQuestions zIndex={zIndex("question")} />
				{Models && <Models zIndex={zIndex("model")} />}
				{History && <History zIndex={zIndex("history")} />}
				{Lineage && <Lineage zIndex={zIndex("lineage")} />}
				<KeyHints zIndex={zIndex("prefix")} />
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
						focused={this.#role[0]() === "message"}
						placeholder={this.#placeholder[0]()}
						textColor={COLORS.text}
						cursorColor={COLORS.text}
						onInput={() => this.#composerChanged()}
						onCursorChange={() => {
							if (this.#suggestions.open) this.#suggest();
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
						onSubmit={() => void this.#answerQuestion()}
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
		const resize = () => {
			this.#transcript.relayout(renderer.width - 2);
			this.#syncComposerHeight();
			this.refresh();
		};
		const capabilities = () => {
			this.#transcript.relayout(renderer.width - 2);
			this.#syncComposerHeight();
		};
		// The pixel-size reply can arrive after resize and capability events.
		let resolution = this.#ctx.resolution;
		const frame = async () => {
			if (resolution === this.#ctx.resolution) return;
			resolution = this.#ctx.resolution;
			this.#transcript.relayout(renderer.width - 2);
		};
		const blur = () => this.#cancelPrefix();
		// Mouse reporting hands drags to OpenTUI, which highlights the text but copies nothing.
		const selection = () => void this.#copySelection();
		const paste = (event: PasteEvent) => {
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
			if (!renderer.isDestroyed) this.#transcript.relayout(renderer.width - 2);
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
		void renderer
			.getPalette()
			.then(palette => applyPalette(palette))
			.catch(() => {});
		void initMathEngine()
			.then(refitMath)
			.catch(() => {});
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
			this.#openingThread?.abort();
			this.#usage?.abort();
			this.#mentions.close();
			this.#closeReviews();
			// Unanswered requests are withdrawn when the conversation closes.
			this.#approvals = [];
			this.#offConversation();
			this.#thumbnails.dispose();
			this.#math.dispose();
			this.#mermaid.dispose();
			void destroyMarkdownResources(this.#ctx);
		});
	}

	/** Take over the terminal (alternate screen) and show the conversation; or use `renderer` (tests). */
	static async open(options: ChatOptions, renderer?: CliRenderer): Promise<ChatUI> {
		const ui = new ChatUI(
			renderer ??
				(await createCliRenderer({
					exitOnCtrlC: false,
					exitSignals: ["SIGTERM", "SIGHUP", "SIGQUIT"],
					useMouse: true,
				})),
			options,
		);
		await render(() => ui.#view(), ui.#renderer);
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
	}

	#setTerminalTitle(title: string | undefined): void {
		if (!title || this.#renderer.isDestroyed) return;
		const safe = terminalTitle(title);
		if (!safe) return;
		try {
			this.#renderer.setTerminalTitle(safe);
		} catch {}
	}

	#start(): void {
		const o = this.#options;
		this.#setTerminalTitle(o.title);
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
			} else if (event.type === "tool-output") this.#transcript.toolChunk(event.id, event.text);
			else if (event.type === "approval") this.#ask(event.request);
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
		this.#suggest();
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
		try {
			const summary = right();
			this.#right[1]({
				summary: "kind" in summary ? summary : [...summary],
				limits: this.#options.conversation.session.limits ?? [],
			});
		} catch {
			this.#right[1](null);
		}
	}

	/** A thread chosen with /resume is opening and not given up on: the composer waits for it. */
	get #opening(): boolean {
		return !this.#startingSession && this.#switching && !this.#openingThread?.signal.aborted;
	}

	/** Whether a picker (models, threads, lineage) owns the keyboard. */
	get #activePicker() {
		if (this.#picker?.active) return this.#picker;
		if (this.#threads?.active) return this.#threads;
		if (this.#lineage?.active) return this.#lineage;
		return undefined;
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
		const picker = this.#activePicker;
		const top =
			role !== "message"
				? role
				: picker === undefined
					? undefined
					: picker === this.#picker
						? "model"
						: picker === this.#threads
							? "history"
							: "lineage";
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

	#releaseTranscript() {
		if (this.#transcript.selected) {
			this.#transcript.select(undefined);
			this.refresh();
		}
	}

	#beforeKey(key: KeyEvent): "consume" | "textarea" | undefined {
		const input = shortcut(key);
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
		const picker = this.#activePicker;
		if (picker) {
			this.#cancellingPicker = input.name === "escape" || (input.ctrl && input.name === "c");
			try {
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
		else if (name === "up" || name === "down") {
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
		const item = this.#transcript.selected;
		const step = name === "up" || name === "k" || name === "p" ? -1 : 1;
		switch (action) {
			case "model":
			case "lineage":
			case "new":
			case "resume":
				void this.#command("/" + action);
				break;
			case "suggest.move":
				this.#suggestions.move(step);
				break;
			case "suggest.complete":
				this.#acceptSuggestion(this.#suggestions.index, "tab");
				break;
			case "suggest.accept":
				return this.#acceptSuggestion(this.#suggestions.index, "enter");
			case "suggest.dismiss":
				this.#dismissed = this.#input.value;
				this.#suggest();
				break;
			case "question.dismiss":
				this.#questions.dismiss(!!this.#input.value || !!this.#pending.length);
				this.refresh();
				break;
			case "question.move":
				if (!this.#input.value && this.#questions.move(step)) this.refresh();
				break;
			case "transcript.move":
				this.#transcript.select(this.#transcript.step(item, step));
				this.refresh();
				break;
			case "transcript.release":
				this.#transcript.select(undefined);
				this.refresh();
				break;
			case "table.pan":
				if (item instanceof ScrollableTable) {
					if (name === "home" || name === "end") item.scrollTo(name === "home" ? 0 : Infinity);
					else item.pan(name === "left" ? -TABLE_PAN_STEP : TABLE_PAN_STEP);
				}
				this.refresh();
				break;
			case "image.open":
				if (item && !(item instanceof TranscriptLink)) item.openImage?.();
				break;
			case "link.open":
				if (item instanceof TranscriptLink) this.#openHref(item.href);
				break;
			case "item.toggle":
				if (item && !(item instanceof TranscriptLink)) item.toggle();
				this.#transcript.select(this.#transcript.selected);
				this.refresh();
				break;
			case "item.attach":
				if (item?.kind === "attachment" && "attachment" in item) this.#addPending(item.attachment as Attachment);
				break;
			case "history.move":
				this.#recall(step);
				break;
			case "send":
				this.#submitComposer(true);
				break;
			case "clear":
				this.#historyIndex = this.#history.length;
				if (this.#input.value) this.#input.value = "";
				else
					this.#transcript.system(() => (
						<span style={{ fg: COLORS.faint }}>(Ctrl-C clears the line; /cancel stops the work, /exit leaves)</span>
					));
				break;
			case "exit":
				this.#exit();
				break;
			case "paste":
				void this.pasteClipboard();
				break;
			case "detach":
				this.detach(this.#pending.length - 1);
				break;
			case "edit":
				this.#editLastSteer();
				break;
			case "page": {
				const page = Math.max(1, Number(this.#log.height) - 2);
				this.#log.scrollBy(name === "pageup" ? -page : page);
				break;
			}
			default:
				action satisfies never;
		}
		return true;
	}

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

	/** Open, update or close the suggestion list for what the composer holds. */
	#suggest(): void {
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
				this.#mentions.ensureLoaded(() => {
					if (!this.#renderer.isDestroyed) this.#suggest();
				});
				found = suggestMentions(
					value,
					cursor,
					{
						cwd,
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
			const end = found.end ?? this.#input.cursorIndex;
			this.#input.replaceRange(found.start, end, item.insert + " ");
			this.#input.focus();
			return true;
		}
		const cmd = this.#input.slashCommand();
		if (!cmd) return false;
		if (how === "enter" && found.kind === "argument" && !found.word && !this.#suggestions.moved) return false;
		const next = complete(cmd.text, found, item);
		const openModels = found.kind === "command" && item.command?.name === "model" && !!this.#picker;
		const run = openModels || (how === "enter" && (found.kind === "command" ? !item.command?.required : !item.partial));
		if (run) {
			this.#input.replaceRange(cmd.removeStart, cmd.removeEnd, "");
			this.#historyIndex = this.#history.length;
			void this.#command(next.trim());
		} else {
			this.#input.replaceRange(cmd.start, cmd.end, next);
			this.#input.focus();
		}
		return true;
	}

	/** Print a native line or externally formatted text in the transcript. */
	line(content: readonly Span[] | (() => JSX.Element)): void {
		this.#transcript.system(typeof content === "function" ? content : () => <Spans spans={content} />);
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

	/** Put an attachment in the composer's tray (and insert an inline pill for images). */
	#openHref(href: string, opener = openLink): void {
		void (this.#options.openLink ?? opener)(href).catch(() => {
			if (!this.#renderer.isDestroyed) this.note("Could not open link", "yellow");
		});
	}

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

	/** Copy on drag end and briefly show the result without adding a transcript entry. */
	async #copySelection(): Promise<void> {
		const text = this.#renderer.getSelection()?.getSelectedText();
		if (!text) return;
		let notice: Notice;
		try {
			const target = this.#options.copy ? await this.#options.copy(text) : await copyText(this.#renderer, text);
			notice = { kind: target === "terminal" ? "sent" : "copied" };
		} catch {
			notice = { kind: "copy-failed" };
		}
		if (this.#renderer.isDestroyed) return;
		this.#showNotice(notice);
	}

	#showNotice(notice: Notice): void {
		this.#notice[1](notice);
		clearTimeout(this.#noticeTimer);
		this.#noticeTimer = setTimeout(() => {
			if (!this.#renderer.isDestroyed) this.#notice[1](undefined);
		}, 1800);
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
		if (this.#pending.length && count !== this.#transcript.numbers.size) this.#renderTray();
		if (entry.kind === "busy" || entry.kind === "idle") this.refresh();
	}

	#dismissQuestion(): void {
		this.#stackedQuestions.dismiss(false);
		this.#questionInput.value = "";
		this.refresh();
	}

	async #answerQuestion(): Promise<void> {
		const text = this.#stackedQuestions.answer(this.#questionInput.value);
		if (!text) {
			this.#questionInput.value = "";
			this.refresh();
			return;
		}
		this.#sendingAnswer = true;
		try {
			const intercepted = this.#options.intercept?.(text, []);
			const handled = intercepted instanceof Promise ? await intercepted : intercepted;
			if (this.#renderer.isDestroyed) return;
			if (!handled) this.#options.conversation.send(text, "user", []);
			this.#dismissQuestion();
		} catch (error) {
			if (!this.#renderer.isDestroyed) this.note(`could not send: ${errorMessage(error)}`, "red");
		} finally {
			this.#sendingAnswer = false;
		}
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
			try {
				this.#options.conversation.send(text, "user", [], undefined, { immediate: true });
			} catch (error) {
				this.note(`could not send: ${errorMessage(error)}`, "red");
			}
		} else this.note("answer y or n");
	}

	#respond(allow: boolean): void {
		const approval = this.#approvals.shift();
		if (!approval) return;
		approval.respond(allow);
		this.#reportApprovals();
		this.note(allow ? "allowed" : "declined", allow ? "green" : "yellow");
		this.refresh();
	}

	#ask(request: ApprovalRequest): void {
		const stacked = !!this.#prefix || this.#stackedQuestions.pending || !!this.#stackedApproval;
		if (!stacked) {
			this.#picker?.close();
			// The keys answer the question now; a switch still opening is given up (new work would refuse it anyway).
			this.#threads?.close(true);
			this.#lineage?.close();
		} else if (this.#opening) this.#threads?.close(true);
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
		this.#reportApprovals();
		this.refresh();
	}

	/** A question was answered (here, or by the conversation withdrawing it when its work ended). */
	#settled(request: ApprovalRequest, outcome: ApprovalOutcome): void {
		const index = this.#approvals.indexOf(request);
		if (index < 0) return;
		this.#approvals.splice(index, 1);
		if (outcome === "cancelled") this.note(`no longer asking: allow ${request.title}`, "dim");
		this.#reportApprovals();
		this.refresh();
	}

	/**
	 * Tell the terminal (OSC 7501) that this pane waits on the person while a question is open, so Rex marks its tab and
	 * session even when nobody is looking at it; clear the report once nothing waits.
	 */
	#reportApprovals(): void {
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
		if (!first && !this.#blockedReported) return;
		try {
			if (first) {
				const message = `allow ${first.title}`.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, 300);
				this.#blockedReported = this.#renderer.setProgramStatus({
					state: "blocked",
					kind: "permission",
					app: "pirex",
					message,
				});
			} else {
				this.#renderer.setProgramStatus({ state: "clear" });
				this.#blockedReported = false;
			}
		} catch {}
	}

	/** Redraw the status line and the input box's title for the conversation's state. */
	refresh(): void {
		if (this.#renderer.isDestroyed) return;
		this.#syncPopups();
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
				status: { kind: "opening" },
			});
			return;
		}
		if (this.#startingSession) {
			this.#chrome[1]({
				title: " starting a new session… ",
				color: "yellow",
				status: { kind: "starting" },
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
		const itemAction =
			selected instanceof TranscriptLink
				? "Enter open"
				: selected?.kind === "attachment"
					? "z fold · a attach"
					: selected?.kind === "image" || selected?.kind === "math" || selected?.kind === "mermaid"
						? "z fold"
						: selected instanceof ScrollableTable
							? this.#renderer.width >= 84
								? "←/→ or ^B/^F pan"
								: "←/→ pan"
							: "z open/close";
		const compactAction =
			selected instanceof TranscriptLink || selected?.openImage
				? "Enter open"
				: selected?.kind === "attachment"
					? "z/a"
					: selected?.kind === "image" || selected?.kind === "math" || selected?.kind === "mermaid"
						? "z"
						: selected instanceof ScrollableTable
							? "←/→"
							: "z";
		const openHint = selected && !(selected instanceof TranscriptLink) && selected.openImage ? "Enter open · " : "";
		const hint = compact
			? selected
				? `${picked} selected · ${compactAction} · Esc`
				: "Alt-p select · /help"
			: selected
				? `${picked} selected · j/k move · ${openHint}${itemAction} · Esc back`
				: action + (wide ? " · Shift+Enter newline" : "") + " · Alt-n/p select · /help";
		this.#chrome[1]({
			title,
			color,
			status: {
				kind: "message",
				busy,
				retrying: conversation.retrying,
				wait,
				hint,
				usageFrame: this.#usage ? Math.floor(Date.now() / 100) % 10 : undefined,
			},
		});
	}

	#showDetails(details: PaneDetails): void {
		if (details.kind === "parent") {
			this.#transcript.system(() => (
				<>
					<span style={{ fg: COLORS.cyan, bold: true }}>Pirex</span>
					<span style={{ fg: COLORS.faint }}>{`  run ${details.runId}`}</span>
				</>
			));
		} else {
			this.#transcript.system(() => (
				<>
					<span style={{ fg: COLORS.text, bold: true }}>{"Pirex child "}</span>
					<span style={{ fg: COLORS.cyan, bold: true }}>{details.id}</span>
					<span style={{ fg: COLORS.faint }}>{`  launch ${details.launch}`}</span>
				</>
			));
		}
		this.#transcript.system(() => (
			<>
				<span style={{ fg: COLORS.dim }}>{"agent     "}</span>
				<span style={{ fg: COLORS.text, bold: true }}>{details.agent}</span>
				{details.model && !details.agent.includes(":") && (
					<span style={{ fg: COLORS.dim }}>{`  ${details.model}`}</span>
				)}
				{details.kind === "parent" && (
					<span style={{ fg: COLORS.dim }}>{`   children: ${details.childAgent}   access: ${details.access}`}</span>
				)}
			</>
		));
		if (details.kind === "child") {
			this.#transcript.system(() => (
				<>
					<span style={{ fg: COLORS.dim }}>{"parent    "}</span>
					<span style={{ fg: COLORS.text }}>{`run ${details.runId}`}</span>
				</>
			));
		}
		this.#transcript.system(() => (
			<>
				<span style={{ fg: COLORS.dim }}>{"workspace "}</span>
				<span style={{ fg: COLORS.text }}>{details.workspace}</span>
			</>
		));
		if (details.kind === "parent") {
			this.#transcript.system(() => (
				<>
					<span style={{ fg: COLORS.dim }}>{"rex       "}</span>
					<span style={{ fg: COLORS.text }}>{details.rexSession}</span>
					<span style={{ fg: COLORS.faint }}>{"  (each delegated child opens its own tab here)"}</span>
				</>
			));
		} else {
			if (details.checkout) {
				this.#transcript.system(() => (
					<>
						<span style={{ fg: COLORS.dim }}>{"worktree  "}</span>
						<span style={{ fg: COLORS.text }}>{details.checkout}</span>
					</>
				));
			}
			this.#transcript.system(() => (
				<>
					<span style={{ fg: COLORS.dim }}>{"task      "}</span>
					<span style={{ fg: COLORS.text }}>{(details.task.split("\n")[0] ?? "").slice(0, 200)}</span>
				</>
			));
		}
	}

	#showUsageReports(reports: readonly UsageReport[]): void {
		const now = Date.now();
		const labelWidth = Math.max(
			6,
			...reports.flatMap(report => report.limits.map(limit => displaySafe(limit.window).length)),
		);
		const compact = this.#renderer.width < labelWidth + 70;
		const cells = compact ? 10 : 16;
		for (const report of reports) {
			this.#transcript.system(() => <span style={{ fg: COLORS.blue, bold: true }}>{displaySafe(report.label)}</span>);
			if (!report.limits.length && !report.note) {
				this.#transcript.system(() => <span style={{ fg: COLORS.dim }}>{"  No plan limits reported"}</span>);
			}
			for (const limit of report.limits) {
				const left = Math.max(0, Math.min(100, 100 - limit.used));
				const filled = Math.round((left * cells) / 100);
				const label = displaySafe(limit.window);
				const reset = limit.reset;
				this.#transcript.system(() => {
					const color = left <= 10 ? COLORS.red : left <= 25 ? COLORS.yellow : COLORS.green;
					return (
						<>
							<span style={{ fg: COLORS.text }}>{`  ${label.padEnd(compact ? label.length : labelWidth)}  `}</span>
							<span style={{ fg: color }}>{"█".repeat(filled)}</span>
							<span style={{ fg: COLORS.dim }}>{"░".repeat(cells - filled)}</span>
							<span style={{ fg: color }}>{`  ${String(left).padStart(3)}% left`}</span>
							{!compact && reset ? <UsageReset reset={reset} now={now} /> : undefined}
						</>
					);
				});
				if (compact && reset) this.#transcript.system(() => <UsageReset reset={reset} now={now} />);
			}
			const note = report.note;
			if (note) this.#transcript.system(() => <span style={{ fg: COLORS.dim }}>{"  " + displaySafe(note)}</span>);
		}
	}

	async #showUsage(): Promise<void> {
		const read = this.#options.models?.usage;
		if (!read) return this.note("Account usage unavailable in this pane");
		this.#usage?.abort();
		const request = (this.#usage = new AbortController());
		const timer = setInterval(() => this.refresh(), 100);
		request.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
		this.refresh();
		try {
			const reports = await read(request.signal);
			if (request.signal.aborted) return;
			this.#showUsageReports(reports);
		} catch (error) {
			if (!request.signal.aborted) this.note(displaySafe(errorMessage(error)), "yellow");
		} finally {
			clearInterval(timer);
			if (this.#usage === request) {
				this.#usage = undefined;
				if (!this.#renderer.isDestroyed) this.refresh();
			}
		}
	}

	#submitComposer(immediate = false): void {
		if (this.#startingSession || this.#opening) return;
		const cmd = this.#input.slashCommand();
		if (cmd) {
			this.#input.replaceRange(cmd.removeStart, cmd.removeEnd, "");
			this.#historyIndex = this.#history.length;
			void this.#command(cmd.text.trim());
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
		void this.#submit(text, answering, immediate, draft);
	}

	async #submit(text: string, answering: boolean, immediate: boolean, draft: ComposerDraft): Promise<void> {
		if (!answering && text.startsWith("/") && !text.includes("\n")) return this.#command(text);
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
		try {
			const intercepted = o.intercept?.(text, attachments);
			if (!(intercepted instanceof Promise ? await intercepted : intercepted))
				o.conversation.send(text, "user", attachments, undefined, immediate ? { immediate: true } : undefined);
			if (answering) this.#questions.dismiss(!!this.#input.value);
			if (batch.length) {
				this.#steers.splice(0, batch.length);
				this.#renderQueue();
			}
			this.#emptyTray();
		} catch (error) {
			if (!this.#input.value && !this.#renderer.isDestroyed) {
				this.#withoutPillSync(() => {
					this.#input.restoreDraft(draft);
				});
			}
			this.note(`could not send: ${errorMessage(error)}`, "red");
		}
		this.refresh();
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

	async #command(line: string): Promise<void> {
		const [typed = ""] = line.slice(1).split(" ");
		const o = this.#options;
		const rest = line.slice(1 + typed.length).trim();
		const command = findCommand(typed);
		if (!command) return this.note(`unknown command /${typed} (try /help)`, "yellow");
		const name: CommandName = command.name;
		switch (name) {
			case "model":
				// While the pane works, a choice is queued and applies when the work ends.
				this.#lineage?.close();
				if (this.#picker) {
					this.#picker.show(rest);
					this.#suggest();
					this.refresh();
				} else this.note("Model selection is unavailable in this pane", "yellow");
				break;
			case "new": {
				if (rest) return this.note(usage(name), "yellow");
				if (this.#steers.length) return this.note("Send or remove queued steers first", "yellow");
				if (o.newRun) {
					await this.#startNewRun(o.newRun);
					break;
				}
				if (!o.models?.newSession) return this.note("Starting a new session is unavailable in this pane", "yellow");
				this.#startingSession = true;
				this.#suggest();
				this.refresh();
				try {
					await o.models.newSession();
					if (this.#renderer.isDestroyed) return;
					this.#clearPendingPills();
					this.#pillAttachments.clear();
					this.#attachmentPills.clear();
					this.#pending = [];
					this.#renderTray();
					while (this.#questions.pending) this.#questions.dismiss(false);
					this.#transcriptState[1](this.#transcript.clear());
					this.#transcript.system(() => <span style={{ fg: COLORS.cyan }}>── new session · fresh context ──</span>);
				} catch (error) {
					if (!this.#renderer.isDestroyed)
						this.note(`Could not start a new session: ${displaySafe(errorMessage(error), 300)}`, "yellow");
				} finally {
					this.#startingSession = false;
					if (!this.#renderer.isDestroyed) {
						this.#suggest();
						this.refresh();
						this.#scheduleDrain();
					}
				}
				break;
			}
			case "work":
				if (rest === "expand" || rest === "collapse" || rest === "auto") this.#transcript.work(rest);
				else this.note(usage("work"), "yellow");
				break;
			case "tools":
				if (!rest) this.#transcript.tools();
				else if (rest === "expand" || rest === "list" || rest === "collapse") this.#transcript.tools(rest);
				else this.note(usage("tools"), "yellow");
				break;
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
				const n = !rest || rest === "all" ? undefined : Number(rest);
				if (!this.#transcript.fold(n, name === "fold") && n !== undefined)
					this.note("no attachment #" + rest, "yellow");
				break;
			}
			case "paste":
				await this.pasteClipboard();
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
			case "resume":
				this.#resume(rest);
				break;
			case "lineage":
				if (rest) return this.note(usage(name), "yellow");
				this.#showLineage();
				break;
			case "cancel":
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
				try {
					await o.onCancel?.();
					await o.conversation.interrupt();
				} catch (error) {
					this.note(`cancel failed: ${errorMessage(error)}`, "red");
				}
				break;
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
					const launched = await o
						.diff({
							staged,
							signal: this.#reviewsAbort.signal,
							onReview: prompt => this.#receiveReview(prompt),
							onError: error => {
								if (!this.#reviewsClosed && !this.#renderer.isDestroyed)
									this.note(`Hunk review error: ${displaySafe(errorMessage(error), 300)}`, "yellow");
							},
						})
						.catch(error => ({ ok: false as const, reason: errorMessage(error) }));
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
				try {
					const lines = await gitReview(o.cwd ?? process.cwd(), name, staged);
					if (this.#renderer.isDestroyed) return;
					this.note(line);
					for (const output of lines) {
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
				} catch (error) {
					if (!this.#renderer.isDestroyed) this.note(displaySafe(errorMessage(error), 300), "red");
				}
				break;
			}
			case "usage":
				return this.#showUsage();
			case "status": {
				const details = typeof o.details === "function" ? o.details() : o.details;
				if (details && "kind" in details) this.#showDetails(details);
				else for (const detail of details ?? []) this.line(detail);
				for (const statusLine of o.status?.() ?? []) this.note(statusLine);
				this.note(
					`conversation: ${o.conversation.usageWait ? `waiting for usage reset, resumes ${resumeLabel(o.conversation.usageWait.resumeAt)}` : o.conversation.busy ? "working" : "idle"} (${o.conversation.session.agent}, session ${o.conversation.session.sessionId})`,
				);
				break;
			}
			default:
				name satisfies never;
		}
	}

	/**
	 * End a usage wait or retry delay now. A retry, and a wait with no switch queued, carry on where they stopped
	 * (`resumeNow`). A wait with a switch to another provider queued (/model while waiting) carries on there instead:
	 * the prompt applies the switch first and goes with the handoff.
	 */
	#continue(): void {
		const conversation = this.#options.conversation;
		if (conversation.usageWait && !conversation.retrying && this.#options.models?.hasQueuedProvider?.()) {
			try {
				conversation.send(HANDOFF_CONTINUE_PROMPT, "pirex");
			} catch (error) {
				this.note(`could not continue: ${displaySafe(errorMessage(error), 300)}`, "red");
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
			void this.#drainQueue();
		} else {
			this.note("Hunk review queued (will send when idle)");
		}
	}

	#scheduleDrain(): void {
		if ((!this.#steers.length && !this.#reviewQueue.length) || this.#reviewsClosed || this.#renderer.isDestroyed)
			return;
		queueMicrotask(() => void this.#drainQueue());
	}

	async #drainQueue(): Promise<void> {
		if (this.#drainingQueue) return;
		this.#drainingQueue = true;
		try {
			while ((this.#steers.length || this.#reviewQueue.length) && this.#canDrain()) {
				const steer = this.#steers[0];
				const prompt = steer?.text ?? this.#reviewQueue[0]!;
				const attachments = steer?.attachments ?? [];
				const o = this.#options;
				try {
					const intercepted = o.intercept && (await o.intercept(prompt, attachments));
					if (this.#renderer.isDestroyed || this.#reviewsClosed) return;
					// An edit, cancellation or immediate send may have removed this item during interception.
					if (steer && this.#steers[0] !== steer) continue;
					if (!intercepted) {
						if (!this.#canDrain()) break;
						o.conversation.send(prompt, "user", attachments);
					}
					if (steer) {
						this.#steers.shift();
						this.#renderQueue();
					}
				} catch (error) {
					if (this.#renderer.isDestroyed) return;
					this.note(
						`could not send ${steer ? "queued steer" : "review"}: ${displaySafe(errorMessage(error), 300)}`,
						"red",
					);
					if (steer) return;
				}
				if (!steer) this.#reviewQueue.shift();
				if (!this.#renderer.isDestroyed) this.refresh();
			}
		} finally {
			this.#drainingQueue = false;
		}
	}

	/** Close all active Hunk review inboxes for this conversation and drop any unsent queued reviews. Idempotent. */
	#closeReviews(): void {
		if (this.#reviewsClosed) return;
		this.#reviewsClosed = true;
		this.#reviewQueue = [];
		this.#reviewsAbort.abort();
		for (const close of this.#reviewClosers) {
			try {
				close();
			} catch {}
		}
		this.#reviewClosers.clear();
	}

	/** Why this pane cannot leave its thread for another right now, if it cannot. */
	#switchRefusal(): string | undefined {
		const conversation = this.#options.conversation;
		if (this.#startingSession) return "Wait for the new session to start";
		if (this.#approvals.length) return "Answer the pending approval first";
		if (conversation.usageWait) return "This conversation is waiting for a usage reset: /continue or /cancel it first";
		if (conversation.busy) return "This conversation is working: wait for it to finish, or /cancel it first";
		if (this.#reviewQueue.length) return "A review for this conversation is waiting to be sent";
		return undefined;
	}

	#resume(query: string): void {
		if (this.#steers.length) return this.note("Send or remove queued steers first", "yellow");
		if (!this.#threads) return this.note("Switching threads is unavailable in this pane", "yellow");
		if (this.#switching) return this.note("A thread is already opening", "yellow");
		const refusal = this.#switchRefusal();
		if (refusal) return this.note(refusal, "yellow");
		this.#picker?.close();
		this.#lineage?.close();
		try {
			this.#threads.show(query);
		} catch (error) {
			this.#threads.close();
			return this.note(`Could not read saved threads: ${displaySafe(errorMessage(error), 300)}`, "red");
		}
		this.#suggest();
		this.refresh();
	}

	#showLineage(): void {
		if (!this.#lineage) return this.note("Lineage is unavailable in this pane", "yellow");
		this.#picker?.close();
		this.#threads?.close(true);
		try {
			this.#lineage.show();
		} catch (error) {
			this.#lineage.close();
			return this.note(`Could not read run lineage: ${displaySafe(errorMessage(error), 300)}`, "red");
		}
		this.#suggest();
		this.refresh();
	}

	/**
	 * Open `thread` beside this one, then leave for it: run() resolves with the opened thread and the caller shows it.
	 * The current thread stays as it is until the new one is ready; anything that makes it busy meanwhile (a child's
	 * result arriving, say) cancels the switch.
	 */
	async #switchTo(thread: HistoryThread): Promise<void> {
		const history = this.#options.history;
		const picker = this.#threads;
		if (!history || !picker || this.#switching) return;
		const refusal = this.#switchRefusal();
		if (refusal) return picker.fail(refusal);
		const switching = this.#openThread(history, picker, thread);
		this.#switch = switching;
		await switching;
	}

	async #startNewRun(create: (signal: AbortSignal) => Promise<OpenedThread>): Promise<void> {
		if (this.#switching) return this.note("A thread is already opening", "yellow");
		const refusal = this.#newRunRefusal();
		if (refusal) return this.note(refusal, "yellow");
		const starting = this.#openNewRun(create);
		this.#switch = starting;
		await starting;
	}

	#newRunRefusal(starting = false): string | undefined {
		const o = this.#options;
		if (!starting && this.#startingSession) return "Wait for the new session to start";
		if (this.#approvals.length) return "Answer the pending approval first";
		if (o.conversation.usageWait)
			return "This conversation is waiting for a usage reset: /continue or /cancel it first";
		if (o.conversation.busy) return "Wait for the pane to be idle before starting a new session";
		if (o.models?.hasQueuedProvider?.()) return "A model switch is queued";
		if (this.#reviewQueue.length) return "A review for this conversation is waiting to be sent";
		return undefined;
	}

	async #openNewRun(create: (signal: AbortSignal) => Promise<OpenedThread>): Promise<void> {
		this.#startingSession = true;
		this.#switching = true;
		this.#picker?.close();
		this.#threads?.close(true);
		this.#openingThread = new AbortController();
		this.#lineage?.close();
		this.#suggest();
		this.refresh();
		let opened: OpenedThread;
		try {
			opened = await create(this.#openingThread.signal);
		} catch (error) {
			this.#openingThread = undefined;
			this.#startingSession = false;
			this.#switching = false;
			if (this.#renderer.isDestroyed) return;
			this.note(`Could not start a new session: ${displaySafe(errorMessage(error), 300)}`, "yellow");
			this.#suggest();
			this.refresh();
			this.#scheduleDrain();
			return;
		}
		this.#openingThread = undefined;
		const late = this.#renderer.isDestroyed ? "closed" : this.#newRunRefusal(true);
		if (late) {
			await opened.cancel().catch(() => {});
			this.#startingSession = false;
			this.#switching = false;
			if (this.#renderer.isDestroyed) return;
			if (late !== "closed") this.note(`Could not start a new session: ${late}`, "yellow");
			this.#suggest();
			this.refresh();
			this.#scheduleDrain();
			return;
		}
		this.#closeReviews();
		opened.commit();
		this.#exitReason = "switch";
		this.#leave(opened);
	}

	async #openThread(history: ThreadHistory, picker: HistoryPicker, thread: HistoryThread): Promise<void> {
		this.#switching = true;
		const controller = new AbortController();
		this.#openingThread = controller;
		picker.opened(thread);
		this.#suggest();
		this.refresh();
		let opened: OpenedThread;
		try {
			opened = await history.open(thread, controller.signal);
		} catch (error) {
			this.#switching = false;
			if (this.#renderer.isDestroyed) return;
			this.#openingThread = undefined;
			const message = `Could not open that thread: ${displaySafe(errorMessage(error), 300)}`;
			if (!controller.signal.aborted) {
				if (picker.active) picker.fail(message, "red");
				else this.note(message, "red");
			}
			this.#suggest();
			this.refresh();
			this.#scheduleDrain();
			return;
		}
		const late = this.#renderer.isDestroyed || controller.signal.aborted ? "abandoned" : this.#switchRefusal();
		if (late) {
			// Still switching until the thread is released: a new /resume could not open it (or anything) meanwhile.
			await opened.cancel().catch(() => {});
			this.#openingThread = undefined;
			this.#switching = false;
			if (this.#renderer.isDestroyed) return;
			if (late !== "abandoned") {
				if (picker.active) picker.fail(late);
				else this.note(late, "yellow");
			}
			this.#suggest();
			this.refresh();
			this.#scheduleDrain();
			return;
		}
		this.#openingThread = undefined;
		this.#closeReviews();
		opened.commit();
		this.#exitReason = "switch";
		this.#leave(opened);
	}

	#exit(): void {
		const refusal = this.#options.canExit?.();
		if (refusal) this.note(refusal, "yellow");
		else {
			this.#closeReviews();
			this.#exitReason = "exit";
			this.#leave();
		}
	}

	/**
	 * Resolves when the person leaves (/exit, Ctrl-D), the terminal goes away, or /resume opened another thread (the
	 * result: the caller shows it next, and closes this conversation). Gives the terminal back.
	 */
	async run(): Promise<OpenedThread | undefined> {
		const next = await Promise.race([
			new Promise<OpenedThread | undefined>(resolve => (this.#leave = resolve)),
			this.#closed.then(() => {
				if (this.#exitReason === undefined) this.#exitReason = "closed";
				return undefined;
			}),
		]);
		this.close();
		await this.#renderer.closed.catch(() => {});
		// A thread still opening (given up with Esc, or the terminal went away) is released before the caller exits.
		await this.#switch;
		return next;
	}

	/** Give the terminal back. Idempotent. */
	close(): void {
		if (this.#renderer.isDestroyed) return;
		this.#picker?.close();
		this.#threads?.close();
		this.#lineage?.close();
		// OpenTUI destroys the renderer itself on hangup. Keep the record for Rex's shutdown
		// snapshot in that case, and leave a committed /resume replacement intact.
		if (this.#options.resume && !this.#renderer.isDestroyed && this.#exitReason !== "switch") reportResume();
		if (this.#options.title && !this.#renderer.isDestroyed) {
			try {
				this.#renderer.setTerminalTitle("");
			} catch {}
		}
		this.#renderer.destroy();
	}
}
