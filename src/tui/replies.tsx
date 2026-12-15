// A child's result in the parent's transcript. Only its display folds; the saved delivery remains complete.
import { createSignal, For } from "solid-js";
import type { Thumbnails } from "../images.js";
import { markdownImageResolver } from "./attachments.js";
import type { MathCache } from "./latex.js";
import type { parseDelivery } from "./layout.js";
import type { MermaidCache } from "./mermaid.js";
import { type ColorName, span, type Span } from "./style.js";
import { DisclosureLabel, DisclosureState, type MediaEntry, TranscriptMedia } from "./tools.js";
import { MarkdownEntry, type TextEntry, TranscriptMarkdown, TranscriptText } from "./work.js";

export type Delivery = NonNullable<ReturnType<typeof parseDelivery>>;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export function replyStatus(status: string): { mark: string; word: string; color: ColorName } {
	if (status === "finished") return { mark: "✓ ", word: "finished", color: "green" };
	if (status.startsWith("worker missing")) return { mark: "✗ ", word: "worker missing", color: "red" };
	const ended = /^ended (\w+)/.exec(status)?.[1];
	if (ended === "cancelled" || ended === "cancelled_before_start")
		return { mark: "✗ ", word: "cancelled", color: "yellow" };
	return { mark: "✗ ", word: ended ?? oneLine(status), color: "red" };
}

export class ChildReply extends DisclosureState {
	readonly name: string;
	readonly rows: (TextEntry | MarkdownEntry)[] = [];
	readonly #media = createSignal<readonly MediaEntry[]>([]);
	readonly #label: readonly Span[] | undefined;
	readonly #legacy: MarkdownEntry | undefined;
	#choice: boolean | undefined;

	constructor(
		from: string,
		delivery: Delivery | undefined,
		text: string,
		onChange: () => void,
		options: {
			cwd: string;
			thumbnails: Thumbnails;
			math?: MathCache;
			mermaid?: MermaidCache;
			openLink?: (href: string) => void;
		},
	) {
		super(false, onChange);
		this.name = `${from} result`;
		const markdown = (source: string) => {
			const entry = new MarkdownEntry(source, {
				...(options.math ? { math: options.math } : {}),
				...(options.mermaid ? { mermaid: options.mermaid } : {}),
				...(options.openLink ? { openLink: options.openLink } : {}),
				resolveImage: markdownImageResolver(options.cwd, options.thumbnails),
				onChange,
			});
			this.rows.push(entry);
			return entry;
		};
		if (!delivery) {
			// Older deliveries use their first line as the label and keep the full report in the body.
			this.#legacy = text ? markdown(text) : undefined;
			return;
		}
		const status = replyStatus(delivery.status);
		const lines = delivery.answer.trim() ? delivery.answer.trim().split("\n").length : 0;
		this.#label = [
			span(status.mark, status.color),
			span(status.word, status.color, { bold: true }),
			span(` · ${delivery.summary}`, "text"),
			...(delivery.warning ? [span(" · ⚠", "yellow")] : []),
			span(lines ? ` · ${lines} line${lines === 1 ? "" : "s"}` : " · no final message", "dim"),
		];
		const addText = (part: Span) => this.rows.push({ kind: "text", spans: [part], linked: true });
		addText(span(`task: ${delivery.summary}`, "dim"));
		if (oneLine(delivery.status) !== status.word) addText(span(delivery.status, status.color));
		if (delivery.warning) addText(span(delivery.warning, "yellow"));
		if (delivery.answer) markdown(delivery.answer);
		else addText(span("(no final message)", "faint"));
	}

	get label(): readonly Span[] {
		if (this.#label) return this.#label;
		const first = oneLine(this.#legacy?.rendered?.plainText.trimStart().split("\n")[0] ?? "");
		return [span("● ", "green"), span("report", "green", { bold: true }), span(first ? ` · ${first}` : "", "text")];
	}

	get media() {
		return this.#media[0]();
	}
	get opened(): boolean | undefined {
		return this.#choice;
	}

	override expand(value: boolean): void {
		this.#choice = value;
		super.expand(value);
	}

	addMedia(entry: MediaEntry): void {
		this.#media[1](media => [...media, entry]);
	}
}

export function ChildReplyRows(props: { reply: ChildReply; width: number }) {
	const reply = props.reply;
	const label = () => [
		span(reply.expanded ? "▾ " : "▸ ", "dim"),
		...reply.label,
		...(reply.media.length ? [span(` · ▣ ${reply.media.length}`, "cyan")] : []),
	];

	return (
		<box ref={node => (reply.node = node)} flexDirection="column" flexShrink={0}>
			<text height={1} wrapMode="none" flexShrink={0} onMouseDown={() => reply.toggle()}>
				<DisclosureLabel spans={label()} selected={reply.selected} />
			</text>
			<box flexDirection="column" flexShrink={0} paddingLeft={2} visible={reply.expanded}>
				<For each={reply.rows}>
					{row =>
						row instanceof MarkdownEntry ? (
							<TranscriptMarkdown entry={row} width={Math.max(1, props.width - 2)} />
						) : (
							<TranscriptText entry={row} />
						)
					}
				</For>
			</box>
			<For each={reply.media}>
				{entry => <TranscriptMedia entry={entry} width={props.width} visible={reply.expanded} />}
			</For>
		</box>
	);
}
