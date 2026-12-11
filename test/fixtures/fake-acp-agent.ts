#!/usr/bin/env node
// A deterministic ACP agent for Pirex's offline tests, built on the official ACP SDK (so Pirex's ACP client is checked
// against the reference implementation). Register it with `pirex agents add fake -- node <this file>`.
//
// What it does with a prompt:
//   - Lines `delegate: TASK` or `delegate[agent=REF]: TASK`: as the parent, call Pirex's `delegate` tool through the
//     MCP server Pirex gave the session, once per line, then answer `delegated N task(s)`.
//   - A message from Pirex about a child (`[Pirex] Child ...`): answer `parent saw: <first line of the child's final
//     message>`.
//   - Anything else is a task: report a tool call, write `pirex-fixture/<slug>.txt` in the session's cwd (appending
//     one line per prompt), and answer `done: <first line>`. `[slow:MS]` waits MS first, in steps, so a test can steer,
//     cancel, or kill it mid-task; cancellation answers with stopReason `cancelled`.
// Sessions can be loaded (any ID): the agent keeps no history of its own.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

type McpServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
type Session = { cwd: string; mcpServers: McpServer[]; cancel?: AbortController; prompts: number };
const sessions = new Map<string, Session>();

const slug = (text: string): string =>
	text
		.toLowerCase()
		.replace(/\[[^\]]*\]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40) || "task";

const stripInstructions = (text: string): string => text.replace(/<instructions>[\s\S]*?<\/instructions>\s*/g, "").trim();

async function callDelegate(session: Session, task: string, agentRef: string | undefined): Promise<string> {
	const server = session.mcpServers.find((s) => s.name === "pirex");
	if (!server) return "no pirex MCP server";
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	for (const { name, value } of server.env) env[name] = value;
	const transport = new StdioClientTransport({ command: server.command, args: server.args, env, stderr: "ignore" });
	const client = new Client({ name: "fake-acp-agent", version: "1.0.0" });
	await client.connect(transport);
	try {
		const result = await client.callTool({ name: "delegate", arguments: agentRef ? { task, agent: agentRef } : { task } });
		const content = Array.isArray(result.content) ? result.content : [];
		return content.map((block: { text?: unknown }) => (typeof block.text === "string" ? block.text : "")).join("");
	} finally {
		await client.close();
	}
}

const sleep = (ms: number, signal: AbortSignal): Promise<boolean> =>
	new Promise((resolve) => {
		if (signal.aborted) return resolve(false);
		const timer = setTimeout(() => resolve(true), ms);
		signal.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve(false);
		});
	});

const app = agent({ name: "fake-acp-agent" })
	.onRequest(methods.agent.initialize, () => ({
		protocolVersion: 1,
		agentCapabilities: { loadSession: true },
		agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
	}))
	.onRequest(methods.agent.session.new, ({ params }) => {
		const sessionId = randomUUID();
		sessions.set(sessionId, { cwd: params.cwd, mcpServers: params.mcpServers as McpServer[], prompts: 0 });
		return { sessionId };
	})
	.onRequest(methods.agent.session.load, ({ params }) => {
		sessions.set(params.sessionId, { cwd: params.cwd, mcpServers: params.mcpServers as McpServer[], prompts: 0 });
	})
	.onNotification(methods.agent.session.cancel, ({ params }) => {
		sessions.get(params.sessionId)?.cancel?.abort();
	})
	.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
		const session = sessions.get(params.sessionId);
		if (!session) throw new Error(`unknown session ${params.sessionId}`);
		session.prompts++;
		const text = stripInstructions(params.prompt.map((block) => ("text" in block && typeof block.text === "string" ? block.text : "")).join("\n"));
		const say = (message: string) =>
			client.notify(methods.client.session.update, {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } },
			});
		const cancel = new AbortController();
		session.cancel = cancel;

		const delegations = [...text.matchAll(/^delegate(?:\[agent=([^\]]+)\])?:\s*(.+)$/gm)];
		if (delegations.length) {
			for (const [i, match] of delegations.entries()) {
				const id = `delegate-${i}`;
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: { sessionUpdate: "tool_call", toolCallId: id, title: `delegate ${match[2]}`, kind: "other", status: "in_progress" },
				});
				const reply = await callDelegate(session, match[2] ?? "", match[1]);
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: reply } }] },
				});
			}
			await say(`delegated ${delegations.length} task(s)`);
			return { stopReason: "end_turn" };
		}
		if (text.startsWith("[Pirex]")) {
			const final = /Its final message:\n(.*)/.exec(text)?.[1] ?? /Ended (\w+)/.exec(text)?.[0] ?? "no final message";
			await say(`parent saw: ${final}`);
			return { stopReason: "end_turn" };
		}

		const firstLine = text.split("\n").find((line) => line.trim() && !line.startsWith("Pirex restarted")) ?? text;
		const slow = Number(/\[slow:(\d+)\]/.exec(text)?.[1] ?? 0);
		const file = path.join(session.cwd, "pirex-fixture", `${slug(firstLine)}.txt`);
		await client.notify(methods.client.session.update, {
			sessionId: params.sessionId,
			update: { sessionUpdate: "tool_call", toolCallId: "write", title: `write ${path.relative(session.cwd, file)}`, kind: "edit", status: "in_progress" },
		});
		for (let waited = 0; waited < slow; waited += 200) {
			if (!(await sleep(200, cancel.signal))) {
				await client.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: { sessionUpdate: "tool_call_update", toolCallId: "write", status: "failed" },
				});
				return { stopReason: "cancelled" };
			}
		}
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${firstLine.trim()}\n`);
		await client.notify(methods.client.session.update, {
			sessionId: params.sessionId,
			update: { sessionUpdate: "tool_call_update", toolCallId: "write", status: "completed", content: [{ type: "content", content: { type: "text", text: `wrote ${file}` } }] },
		});
		await say(`done: ${firstLine.replace(/\[slow:\d+\]/g, "").trim()}`);
		return { stopReason: "end_turn" };
	});

const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
app.connect(stream);
