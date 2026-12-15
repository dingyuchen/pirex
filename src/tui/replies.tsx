// A child's result in the parent's transcript. Only its display folds; the saved delivery remains complete.
import { Show } from "solid-js";
import type { parseDelivery } from "./layout.ts";
import { COLORS, type ColorName } from "./style.ts";
import { DisclosureBody, DisclosureLabel, MediaDisclosure } from "./tools.tsx";
import { type MarkdownEntry, oneLine, TranscriptRows, type TextEntry } from "./work.tsx";

type Delivery = NonNullable<ReturnType<typeof parseDelivery>>;

export function replyStatus(status: string): { mark: string; word: string; color: ColorName } {
	if (status === "finished") return { mark: "✓ ", word: "finished", color: "green" };
	if (status.startsWith("worker missing")) return { mark: "✗ ", word: "worker missing", color: "red" };
	const ended = /^ended (\w+)/.exec(status)?.[1];
	if (ended === "cancelled" || ended === "cancelled_before_start")
		return { mark: "✗ ", word: "cancelled", color: "yellow" };
	return { mark: "✗ ", word: ended ?? oneLine(status), color: "red" };
}

export class ChildReply extends MediaDisclosure {
	readonly name: string;
	readonly rows: (TextEntry | MarkdownEntry)[] = [];
	readonly status;
	readonly answer?: MarkdownEntry;

	constructor(
		from: string,
		readonly delivery: Delivery | undefined,
		text: string,
		markdown: (text: string) => MarkdownEntry,
		onChange: () => void,
	) {
		super(false, onChange);
		this.name = `${from} result`;
		this.status = delivery ? replyStatus(delivery.status) : { mark: "● ", word: "report", color: "green" as const };
		const add = (color: ColorName, value: string) =>
			this.rows.push({
				kind: "text",
				render: () => <span style={{ fg: COLORS[color] }}>{value}</span>,
			});
		if (delivery) {
			add("dim", `task: ${delivery.summary}`);
			if (oneLine(delivery.status) !== this.status.word) add(this.status.color, delivery.status);
			if (delivery.warning) add("yellow", delivery.warning);
			if (!delivery.answer) add("faint", "(no final message)");
		}
		const source = delivery?.answer ?? text;
		if (source) {
			this.answer = markdown(source);
			this.rows.push(this.answer);
		}
	}

	get summary() {
		// Older deliveries use their first rendered line as the label.
		return this.delivery?.summary ?? oneLine(this.answer?.rendered?.plainText.trimStart().split("\n")[0] ?? "");
	}
}

export function ChildReplyRows(props: { reply: ChildReply; width: number }) {
	const reply = props.reply;
	const { delivery, status } = reply;
	const answer = delivery?.answer.trim();
	const lines = answer ? answer.split("\n").length : 0;

	return (
		<box ref={node => (reply.node = node)} flexDirection="column" flexShrink={0}>
			<text height={1} wrapMode="none" flexShrink={0} onMouseDown={() => reply.toggle()}>
				<DisclosureLabel item={reply}>
					<span style={{ fg: reply.state.selected ? undefined : COLORS[status.color] }}>
						{status.mark}
						<span style={{ bold: !reply.state.selected }}>{status.word}</span>
					</span>
					<Show when={delivery || reply.summary}>
						<span style={{ fg: reply.state.selected ? undefined : COLORS.text }}>{` · ${reply.summary}`}</span>
					</Show>
					<Show when={delivery?.warning}>
						<span style={{ fg: reply.state.selected ? undefined : COLORS.yellow }}>{" · ⚠"}</span>
					</Show>
					<Show when={delivery}>{lines ? ` · ${lines} line${lines === 1 ? "" : "s"}` : " · no final message"}</Show>
					<Show when={reply.media.length}>
						<span style={{ fg: reply.state.selected ? undefined : COLORS.cyan }}>{` · ▣ ${reply.media.length}`}</span>
					</Show>
				</DisclosureLabel>
			</text>
			<DisclosureBody item={reply} width={props.width}>
				<TranscriptRows rows={reply.rows} width={props.width} />
			</DisclosureBody>
		</box>
	);
}
