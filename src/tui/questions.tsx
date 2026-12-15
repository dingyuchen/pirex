import { useTerminalDimensions } from "@opentui/solid";
import { batch, createSignal } from "solid-js";
import { createMutable } from "solid-js/store";
import { displaySafe } from "../attachments.js";
import type { AsyncQuestion } from "../domain.js";
import type { PickerViewProps } from "./picker-list.js";
import { Spans } from "./rich-text.js";
import { span } from "./style.js";

/** A live request stays here independently of turn boundaries and transcript scrolling. */
export class QuestionList {
	#requests = createSignal<readonly (readonly AsyncQuestion[])[]>([]);
	#state = createMutable({
		answers: [] as string[],
		choice: 0,
		deferred: false,
		hidden: false,
		typing: false,
	});

	/** A line already being composed when the request arrived still belongs to chat. */
	get deferred(): boolean {
		return this.#state.deferred;
	}
	set deferred(value: boolean) {
		this.#state.deferred = value;
	}

	get pending(): boolean {
		return this.#requests[0]().length > 0;
	}

	add(questions: readonly AsyncQuestion[], drafting: boolean): void {
		batch(() => {
			if (!this.pending) this.deferred = drafting;
			this.#requests[1](requests => [...requests, questions]);
		});
	}

	dismiss(drafting: boolean): void {
		batch(() => {
			this.#requests[1](requests => requests.slice(1));
			this.#state.answers = [];
			this.#state.choice = 0;
			this.deferred = drafting;
		});
	}

	get #current(): AsyncQuestion | undefined {
		return this.#requests[0]()[0]?.[this.#state.answers.length];
	}

	move(step: number): boolean {
		const count = this.#current?.options?.length;
		if (!count) return false;
		this.#state.choice = (this.#state.choice + step + count) % count;
		return true;
	}

	/** Only Enter commits a choice. Keep the final question open if sending throws. */
	answer(text: string): string | undefined {
		const request = this.#requests[0]()[0];
		const question = this.#current;
		const value = text ? text.trim() : question?.options?.[this.#state.choice];
		if (!request || !question || !value) return;
		const line = `${question.title} — ${value}`;
		if (this.#state.answers.length + 1 < request.length) {
			batch(() => {
				this.#state.answers.push(line);
				this.#state.choice = 0;
			});
			return;
		}
		return [...this.#state.answers, line].join("\n");
	}

	draw(hidden: boolean, typing: boolean): void {
		batch(() => {
			this.#state.hidden = hidden;
			this.#state.typing = typing;
		});
	}

	#spans(height: number) {
		const question = this.#current;
		if (!question || this.#state.hidden) return [];
		const typing = this.#state.typing;
		const index = this.#state.answers.length + 1;
		const total = this.#requests[0]()[0]?.length ?? 0;
		const parts = [span(`? ${index}/${total}  ${displaySafe(question.title, 300)}`, "cyan", { bold: true })];
		const options = question.options ?? [];
		const count = Math.min(options.length, 5, Math.max(1, height - 12));
		const first = Math.max(0, Math.min(options.length - count, this.#state.choice - Math.floor(count / 2)));
		if (!this.deferred) {
			options.slice(first, first + count).forEach((option, i) => {
				const selected = !typing && first + i === this.#state.choice;
				parts.push(
					span(`\n${selected ? "›" : " "} ${displaySafe(option, 300)}`, selected ? "blue" : "text", { bold: selected }),
				);
			});
		}
		const action = index < total ? "next" : "send";
		const hint = this.deferred
			? "Finish your message first"
			: `${count && !typing ? "↑↓ choose or " : ""}type · Enter ${action}`;
		parts.push(span(`\n${hint} · Esc dismiss`, "dim"));
		return parts;
	}

	readonly View = (props: PickerViewProps) => {
		const dimensions = useTerminalDimensions();
		return (
			<text
				visible={!!this.#current && !this.#state.hidden}
				zIndex={props.zIndex ?? 0}
				paddingLeft={1}
				flexShrink={0}
				wrapMode="word"
			>
				<Spans spans={this.#spans(dimensions().height)} />
			</text>
		);
	};
}
