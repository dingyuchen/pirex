// `pirex-offline`: a deterministic scripted provider built on pi-ai's faux provider.
//
// Responses are computed from the transcript the Harness sends, never from a queue position, so a process that crashes
// and reopens its store gets the same answer for the same context. That makes it suitable for restart tests.
//
// Models:
//   planner       parent agent. Delegates every `delegate:` line of the user's task (or the whole task when there is
//                 none) with the `delegate` tool, then summarizes the delegated results.
//                 `delegate[model=provider/id]: text` passes a per-delegation model override.
//   coder-small   child agents. Call the `codex` tool once with the task, then report its result, naming the model.
//   coder-large
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

export const OFFLINE_PROVIDER = "pirex-offline";

const textOf = (content) =>
	typeof content === "string"
		? content
		: content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("");

/** Parse `delegate:` directives from a task. */
export function parseDelegations(task) {
	const found = [];
	for (const line of task.split("\n")) {
		const match = /^\s*delegate(?:\[model=([^\]]+)\])?\s*:\s*(.+)$/i.exec(line);
		if (match) found.push({ task: match[2].trim(), ...(match[1] ? { model: match[1].trim() } : {}) });
	}
	return found.length > 0 ? found : [{ task: task.trim() }];
}

function lastUser(messages) {
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return i;
	return -1;
}

function planner(messages) {
	const userIndex = lastUser(messages);
	const last = messages.at(-1);
	if (last.role === "user") {
		const calls = parseDelegations(textOf(last.content)).map((delegation, index) =>
			fauxToolCall("delegate", delegation, { id: `delegate_${userIndex}_${index + 1}` }),
		);
		return fauxAssistantMessage(calls, { stopReason: "toolUse" });
	}
	// Tool results of this run, in call order.
	const results = messages.slice(userIndex + 1).filter((message) => message.role === "toolResult");
	const lines = results.map(
		(result, index) => `${index + 1}. ${result.isError ? "[error] " : ""}${textOf(result.content).trim()}`,
	);
	return fauxAssistantMessage(fauxText(`Delegation summary (${results.length} delegated):\n${lines.join("\n")}`));
}

function coder(messages, model) {
	const userIndex = lastUser(messages);
	const last = messages.at(-1);
	if (last.role === "user") {
		return fauxAssistantMessage([fauxToolCall("codex", { prompt: textOf(last.content) }, { id: `codex_${userIndex}` })], {
			stopReason: "toolUse",
		});
	}
	const result = messages.slice(userIndex + 1).find((message) => message.role === "toolResult");
	const body = textOf(result?.content ?? "").trim();
	const verdict = result?.isError ? "codex failed" : "codex completed";
	return fauxAssistantMessage(fauxText(`[${model.provider}/${model.id}] ${verdict}: ${body}`));
}

/** A faux provider whose every response is a pure function of the request context. */
export function createOfflineProvider() {
	const faux = fauxProvider({
		provider: OFFLINE_PROVIDER,
		models: [
			{ id: "planner", name: "Pirex offline planner", contextWindow: 200_000, maxTokens: 8_192 },
			{ id: "coder-small", name: "Pirex offline coder (small)", contextWindow: 200_000, maxTokens: 8_192 },
			{ id: "coder-large", name: "Pirex offline coder (large)", contextWindow: 200_000, maxTokens: 8_192 },
		],
	});
	const step = (context, _options, _state, model) =>
		model.id === "planner" ? planner(context.messages) : coder(context.messages, model);
	const refill = () => faux.appendResponses(Array.from({ length: 256 }, () => step));
	refill();
	// Keep the queue topped up; every entry is the same pure function.
	const original = faux.provider.streamSimple.bind(faux.provider);
	faux.provider.streamSimple = (...args) => {
		if (faux.getPendingResponseCount() < 16) refill();
		return original(...args);
	};
	const originalStream = faux.provider.stream.bind(faux.provider);
	faux.provider.stream = (...args) => {
		if (faux.getPendingResponseCount() < 16) refill();
		return originalStream(...args);
	};
	return faux;
}
