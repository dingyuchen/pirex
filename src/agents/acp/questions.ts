import { asyncQuestions, type AsyncQuestion } from "@/domain.ts";
import { type Obj, obj, str } from "@/agents/json.ts";

const normalizeLabel = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Whether a tool_call / tool_call_update represents an interactive `ask_question` tool call. */
export function isAskQuestionTool(update: Obj): boolean {
	const name = str(update["name"]);
	if (name === "ask_question" || name === "AskUserQuestion") return true;
	const title = str(update["title"])?.trim();
	return title === "Run ask_question" || title === "ask_question";
}

/** Extract `AsyncQuestion[]` from an `ask_question` tool call's `rawInput` or `args`. */
export function acpToolQuestions(update: Obj): AsyncQuestion[] | undefined {
	const rawInput = obj(update["rawInput"]);
	const args = obj(update["args"]);
	const source = Object.keys(rawInput).length ? rawInput : args;
	const list = Array.isArray(source["questions"])
		? source["questions"]
		: str(source["question"]) || str(source["title"])
			? [source]
			: [];
	const questions: AsyncQuestion[] = [];
	for (const raw of list) {
		const item = obj(raw);
		const title = normalizeLabel(str(item["question"]) ?? str(item["title"]) ?? str(item["prompt"]) ?? "");
		if (!title) continue;
		const rawOptions = item["options"];
		let options: string[] | null = null;
		if (Array.isArray(rawOptions)) {
			const labels = rawOptions
				.map(opt => {
					if (typeof opt === "string") return normalizeLabel(opt);
					const o = obj(opt);
					return normalizeLabel(str(o["label"]) ?? str(o["title"]) ?? str(o["value"]) ?? "");
				})
				.filter(Boolean);
			if (labels.length) options = labels;
		}
		questions.push({ title, options });
	}
	return asyncQuestions.check(questions) ? questions : undefined;
}

/**
 * Whether `text` is a plain-text dump of `questions` (e.g. `Question?\n- [1] Option A\n- [2] Option B`) emitted by an
 * ACP agent that fell back to chat instead of `elicitation/create`.
 */
export function isQuestionTextDump(text: string, questions: readonly AsyncQuestion[]): boolean {
	const lines = text
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	const expected = new Set(questions.flatMap(q => [q.title, ...(q.options ?? [])]).map(normalizeLabel));
	return lines.every(line => {
		const stripped = normalizeLabel(line.replace(/^(?:-\s*\[\d+\]|\[\d+\]|\d+[.)]|[-*])\s+/, ""));
		return expected.has(normalizeLabel(line)) || expected.has(stripped);
	});
}

export type ElicitationChoice = {
	readonly value: string;
	readonly label: string;
};

export type ElicitationField = {
	readonly key: string;
	readonly otherKey?: string;
	readonly title: string;
	readonly kind: "single" | "multi" | "text" | "boolean" | "number" | "integer";
	readonly choices?: readonly ElicitationChoice[];
};

export type ParsedElicitation = {
	readonly fields: readonly ElicitationField[];
	readonly questions: readonly AsyncQuestion[];
};

function parseEnumChoices(prop: Obj): ElicitationChoice[] {
	const variants = Array.isArray(prop["oneOf"]) ? prop["oneOf"] : prop["anyOf"];
	const names = Array.isArray(prop["enumNames"]) ? prop["enumNames"] : [];
	const values = Array.isArray(variants)
		? variants.map(obj)
		: Array.isArray(prop["enum"])
			? prop["enum"].map((value, index) => ({ const: value, title: names[index] }))
			: [];
	return values.flatMap(item => {
		const value = str(item["const"]);
		const label = normalizeLabel(str(item["title"]) ?? value ?? "");
		return value !== undefined && label ? [{ value, label }] : [];
	});
}

/**
 * Parse an ACP `elicitation/create` (`mode: "form"`) request into Pirex `AsyncQuestion[]` plus field descriptors so
 * answers submitted through `QuestionList` can be mapped back into the form's `content` object.
 *
 * Companion `<key>_other` string fields (used by Antigravity for write-in "Other" answers) are paired with `<key>`
 * instead of creating a duplicate question.
 */
export function parseElicitationForm(params: Obj): ParsedElicitation | undefined {
	const schema = obj(params["requestedSchema"]);
	const properties = obj(schema["properties"]);
	const keys = Object.keys(properties);
	if (!keys.length) return undefined;
	const fallbackMessage = normalizeLabel(str(params["message"]) ?? "");
	const consumed = new Set<string>();
	const fields: ElicitationField[] = [];
	const questions: AsyncQuestion[] = [];

	for (const key of keys) {
		if (consumed.has(key)) continue;
		const prop = obj(properties[key]);
		const type = str(prop["type"]);
		const rawTitle = str(prop["title"]) || str(prop["description"]) || (keys.length === 1 && fallbackMessage) || key;
		const title = normalizeLabel(rawTitle);
		if (!title) continue;

		const single = type === "string" || (!type && (Array.isArray(prop["oneOf"]) || Array.isArray(prop["enum"])));
		const choices = single ? parseEnumChoices(prop) : type === "array" ? parseEnumChoices(obj(prop["items"])) : [];
		if (choices.length) {
			const otherKey = `${key}_other`;
			const companion = obj(properties[otherKey]);
			const hasOther =
				companion["type"] === "string" && !Array.isArray(companion["oneOf"]) && !Array.isArray(companion["enum"]);
			if (hasOther) consumed.add(otherKey);
			fields.push({ key, ...(hasOther ? { otherKey } : {}), title, kind: single ? "single" : "multi", choices });
			questions.push({ title, options: choices.map(c => c.label) });
		} else {
			const kind = type === "boolean" || type === "number" || type === "integer" ? type : "text";
			fields.push({ key, title, kind });
			questions.push({ title, options: kind === "boolean" ? ["Yes", "No"] : null });
		}
	}
	if (!asyncQuestions.check(questions)) return undefined;
	return { fields, questions };
}

function matchChoice(input: string, choices: readonly ElicitationChoice[]): ElicitationChoice | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const lower = trimmed.toLowerCase();
	return (
		choices.find(c => c.label === trimmed) ??
		choices.find(c => c.label.toLowerCase() === lower) ??
		choices.find(c => c.value === trimmed) ??
		(/^\d+$/.test(trimmed) ? choices[Number(trimmed) - 1] : undefined)
	);
}

function matchMultiChoices(
	input: string,
	choices: readonly ElicitationChoice[],
): { selected: string[]; others: string[] } {
	const trimmed = input.trim();
	if (!trimmed) return { selected: [], others: [] };
	const whole = matchChoice(trimmed, choices);
	if (whole) return { selected: [whole.value], others: [] };

	const byLength = [...choices].sort((a, b) => b.label.length - a.label.length);
	const selected = new Set<string>();
	const others: string[] = [];
	let rest = trimmed;

	while (rest.length > 0) {
		const lower = rest.toLowerCase();
		const prefix = byLength.find(choice => {
			if (!lower.startsWith(choice.label.toLowerCase())) return false;
			const next = rest[choice.label.length];
			return next === undefined || next === "," || next === ";";
		});
		if (prefix) {
			selected.add(prefix.value);
			rest = rest
				.slice(prefix.label.length)
				.replace(/^[,;\s]+/, "")
				.trim();
			continue;
		}
		const sep = rest.search(/[,;]/);
		const token = (sep === -1 ? rest : rest.slice(0, sep)).trim();
		rest = sep === -1 ? "" : rest.slice(sep + 1).trim();
		if (!token) continue;
		const matched = matchChoice(token, choices);
		if (matched) selected.add(matched.value);
		else others.push(token);
	}
	return { selected: [...selected], others };
}

function extractAnswers(fields: readonly ElicitationField[], text: string): string[] {
	const lines = text.split(/\r?\n/);
	// 1. Match `QuestionList` output: `<title> — <answer>`, one per question in order.
	const matched: string[] = [];
	let cursor = 0;
	for (const [i, field] of fields.entries()) {
		const prefix = `${field.title} — `;
		if (!lines[cursor]?.startsWith(prefix)) break;
		const start = cursor++;
		const next = fields[i + 1];
		while (cursor < lines.length && (!next || !lines[cursor]!.startsWith(`${next.title} — `))) cursor++;
		matched.push(lines.slice(start, cursor).join("\n").slice(prefix.length).trim());
	}
	if (matched.length === fields.length) return matched;

	const trimmed = text.trim();
	if (fields.length === 1) return [trimmed];

	const nonEmpty = lines.map(l => l.trim()).filter(Boolean);
	// 2. Numbered lines (`1. ...`, `Q1: ...`, `A1: ...`).
	const numbered = new Map<number, string>();
	for (const line of nonEmpty) {
		const m = /^(?:[QqAa]?)(\d+)[.):-]\s*(.+)$/.exec(line);
		if (!m) {
			numbered.clear();
			break;
		}
		numbered.set(Number(m[1]), m[2]!.trim());
	}
	if (numbered.size === fields.length && fields.every((_, i) => numbered.has(i + 1))) {
		return fields.map((_, i) => numbered.get(i + 1)!);
	}

	// 3. One line per question.
	if (nonEmpty.length === fields.length) return nonEmpty;

	// 4. Plain-text fallback: deliver the reply to every question.
	return fields.map(() => trimmed);
}

/** Map a user's reply (from `QuestionList` or plain text) into an ACP `elicitation/create` response. */
export function buildElicitationResponse(
	parsed: ParsedElicitation,
	text: string,
): { action: "accept"; content: Record<string, unknown> } {
	const answers = extractAnswers(parsed.fields, text);
	const content: Record<string, unknown> = {};

	parsed.fields.forEach((field, index) => {
		const answer = (answers[index] ?? "").trim();
		if (!answer) return;
		switch (field.kind) {
			case "single": {
				const choice = matchChoice(answer, field.choices ?? []);
				if (choice) content[field.key] = choice.value;
				else if (field.otherKey) content[field.otherKey] = answer;
				else content[field.key] = answer;
				break;
			}
			case "multi": {
				const { selected, others } = matchMultiChoices(answer, field.choices ?? []);
				if (selected.length) content[field.key] = selected;
				if (others.length) {
					if (field.otherKey) content[field.otherKey] = others.join(", ");
					else if (!selected.length) content[field.key] = others;
				}
				break;
			}
			case "boolean": {
				const low = answer.toLowerCase();
				if (low === "yes" || low === "y" || low === "true" || low === "1") content[field.key] = true;
				else if (low === "no" || low === "n" || low === "false" || low === "0") content[field.key] = false;
				break;
			}
			case "number":
			case "integer": {
				const value = Number(answer);
				if (Number.isFinite(value)) content[field.key] = field.kind === "integer" ? Math.round(value) : value;
				break;
			}
			case "text":
				content[field.key] = answer;
				break;
		}
	});

	return { action: "accept", content };
}
