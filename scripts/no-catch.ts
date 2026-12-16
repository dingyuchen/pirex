import { globSync } from "node:fs";
import { parse } from "@babel/parser";
import { traverseFast } from "@babel/types";

// Check the syntax tree so cleanup-only finally blocks and Promise.catch remain valid.
for (const path of globSync("**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}", {
	exclude: ["**/node_modules/**", "**/dist/**", "**/.pirex/**", "**/.git/**"],
})) {
	const file = Bun.file(path);
	const ast = parse(await file.text(), {
		sourceType: "unambiguous",
		sourceFilename: path,
		plugins: path.endsWith("x") ? ["typescript", "jsx"] : ["typescript"],
	});
	traverseFast(ast, node => {
		if (node.type !== "CatchClause") return;
		const start = node.loc!.start;
		console.error(`${path}:${start.line}:${start.column + 1}: error no-catch: Use Effect instead of try/catch.`);
		process.exitCode = 1;
	});
}
