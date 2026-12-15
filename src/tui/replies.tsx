// A child's result in the parent's transcript. Only its display folds; the saved delivery remains complete.
import type { JSX } from "@opentui/solid";
import { type Accessor, createSignal, For, Show } from "solid-js";
import type { Thumbnails } from "../images.ts";
import { markdownImageResolver } from "./attachments.tsx";
import type { MathCache } from "./latex.ts";
import type { parseDelivery } from "./layout.ts";
import type { MermaidCache } from "./mermaid.tsx";
import { COLORS, type ColorName } from "./style.ts";
import { DisclosureState, type MediaEntry, TranscriptMedia } from "./tools.tsx";
import { MarkdownEntry, type TextEntry, TranscriptMarkdown, TranscriptText } from "./work.tsx";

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
	readonly #legacy: MarkdownEntry | undefined;
	#choice: boolean | undefined;

	constructor(
		from: string,
		readonly delivery: Delivery | undefined,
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
		const addText = (render: () => JSX.Element) => this.rows.push({ kind: "text", render });
		addText(() => <span style={{ fg: COLORS.dim }}>{`task: ${delivery.summary}`}</span>);
		if (oneLine(delivery.status) !== status.word)
			addText(() => <span style={{ fg: COLORS[status.color] }}>{delivery.status}</span>);
		if (delivery.warning) addText(() => <span style={{ fg: COLORS.yellow }}>{delivery.warning}</span>);
		if (delivery.answer) markdown(delivery.answer);
		else addText(() => <span style={{ fg: COLORS.faint }}>(no final message)</span>);
	}

	get legacyPreview(): string {
		return oneLine(this.#legacy?.rendered?.plainText.trimStart().split("\n")[0] ?? "");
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
	const delivery = reply.delivery;
	const status = delivery ? replyStatus(delivery.status) : { mark: "● ", word: "report", color: "green" as const };
	const answer = delivery?.answer.trim();
	const lines = answer ? answer.split("\n").length : 0;

	return (
		<box ref={node => (reply.node = node)} flexDirection="column" flexShrink={0}>
			<text height={1} wrapMode="none" flexShrink={0} onMouseDown={() => reply.toggle()}>
				<span style={{ fg: reply.selected ? COLORS.bg : COLORS.dim, bg: reply.selected ? COLORS.blue : undefined }}>
					{reply.expanded ? "▾ " : "▸ "}
					<span style={{ fg: reply.selected ? undefined : COLORS[status.color] }}>
						{status.mark}
						<span style={{ bold: !reply.selected }}>{status.word}</span>
					</span>
					<Show
						when={delivery}
						fallback={
							<Show when={reply.legacyPreview}>
								<span style={{ fg: reply.selected ? undefined : COLORS.text }}>{` · ${reply.legacyPreview}`}</span>
							</Show>
						}
					>
						{(data: Accessor<Delivery>) => (
							<>
								<span style={{ fg: reply.selected ? undefined : COLORS.text }}>{` · ${data().summary}`}</span>
								<Show when={data().warning}>
									<span style={{ fg: reply.selected ? undefined : COLORS.yellow }}>{" · ⚠"}</span>
								</Show>
								{lines ? ` · ${lines} line${lines === 1 ? "" : "s"}` : " · no final message"}
							</>
						)}
					</Show>
					<Show when={reply.media.length}>
						<span style={{ fg: reply.selected ? undefined : COLORS.cyan }}>{` · ▣ ${reply.media.length}`}</span>
					</Show>
				</span>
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
