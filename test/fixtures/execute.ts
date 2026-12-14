import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

/** Exercise the same script entry point an ACP agent sees. */
export function executePirex(client: Client, call: { name: string; arguments: Record<string, unknown> }) {
	const code = `return await tools.pirex.${call.name}(${JSON.stringify(call.arguments)})`;
	return client.callTool({ name: "pirex_execute", arguments: { code } });
}
