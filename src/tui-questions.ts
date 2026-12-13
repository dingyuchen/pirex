import { TextRenderable, type RenderContext } from "@opentui/core";
import { displaySafe } from "./attachments.js";
import type { AsyncQuestion } from "./domain.js";
import { span, styled } from "./tui-style.js";

/** A live request stays here independently of turn boundaries and transcript scrolling. */
export class QuestionList {
	readonly panel: TextRenderable;
	#requests: (readonly AsyncQuestion[])[] = [];
	#answers: string[] = [];
	#choice = 0;
	/** A line already being composed when the request arrived still belongs to chat. */
	deferred = false;

	constructor(ctx: RenderContext) {
		this.panel = new TextRenderable(ctx, { visible: false, paddingLeft: 1, flexShrink: 0, wrapMode: "word" });
	}

	get pending(): boolean {
		return this.#requests.length > 0;
	}

	add(questions: readonly AsyncQuestion[], drafting: boolean): void {
		if (!this.pending) this.deferred = drafting;
		this.#requests.push(questions);
	}

	dismiss(drafting: boolean): void {
		this.#requests.shift();
		this.#answers = [];
		this.#choice = 0;
		this.deferred = drafting;
	}

	get #current(): AsyncQuestion | undefined {
		return this.#requests[0]?.[this.#answers.length];
	}

	move(step: number): boolean {
		const count = this.#current?.options?.length;
		if (!count) return false;
		this.#choice = (this.#choice + step + count) % count;
		return true;
	}

	/** Only Enter commits a choice. Keep the final question open if sending throws. */
	answer(text: string): string | undefined {
		const request = this.#requests[0];
		const question = this.#current;
		const value = text ? text.trim() : question?.options?.[this.#choice];
		if (!request || !question || !value) return;
		const line = `${question.title} — ${value}`;
		if (this.#answers.length + 1 < request.length) {
			this.#answers.push(line);
			this.#choice = 0;
			return;
		}
		return [...this.#answers, line].join("\n");
	}

	draw(hidden: boolean, typing: boolean): void {
		const question = this.#current;
		this.panel.visible = !!question && !hidden;
		if (!question || hidden) return;
		const index = this.#answers.length + 1;
		const total = this.#requests[0]?.length ?? 0;
		const parts = [span(`? ${index}/${total}  ${displaySafe(question.title, 300)}`, "cyan", { bold: true })];
		const options = question.options ?? [];
		const count = Math.min(options.length, 5, Math.max(1, (this.panel.ctx.terminalHeight ?? 24) - 12));
		const first = Math.max(0, Math.min(options.length - count, this.#choice - Math.floor(count / 2)));
		if (!this.deferred) {
			options.slice(first, first + count).forEach((option, i) => {
				const selected = !typing && first + i === this.#choice;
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
		this.panel.content = styled(parts);
	}
}
