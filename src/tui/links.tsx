import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ScrollBoxRenderable, type TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import { Effect, fromPromise } from "../effect.ts";
import { isVisible } from "./style.ts";

/** Convert a local filesystem path into a `file://` URL suitable for `openLink`. */
export function fileHref(filePath: string): string {
	return pathToFileURL(path.resolve(filePath)).href;
}

// Only verified image paths should be transferred to the Rex client, never arbitrary link targets.
export function openImage(href: string): Effect.Effect<void, unknown> {
	return Effect.suspend(() => {
		const rex = process.env["REX_BLOCK"]?.trim() && Bun.which("rex");
		if (!rex) return openLink(href);
		return launch(() => [rex, "open", "--", fileURLToPath(href)], "image");
	});
}

function launch(command: () => string[], kind: string) {
	return Effect.gen(function* () {
		const code = yield* fromPromise(
			() => Bun.spawn(command(), { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited,
		);
		if (code !== 0) return yield* Effect.fail(new Error(`Could not open ${kind}`));
	});
}

export function openLink(href: string): Effect.Effect<void, unknown> {
	const command =
		process.platform === "darwin"
			? ["open"]
			: process.platform === "win32"
				? ["rundll32.exe", "url.dll,FileProtocolHandler"]
				: ["xdg-open"];
	return launch(() => [...command, href], "link");
}

/** A focusable range in an existing text renderable. Keep native wrapping, selection and OSC 8 intact. */
export class TranscriptLink {
	readonly name = "link";
	readonly kind = "link";

	constructor(
		readonly parent: TextRenderable,
		readonly href: string,
		readonly raw: string,
		private readonly indices: readonly number[],
		private readonly draw: (active: boolean) => void,
		private readonly pan?: (x: number, width: number) => void,
		readonly label = raw,
	) {}

	canSelect(): boolean {
		return isVisible(this.parent);
	}

	setSelected(active: boolean, reveal = true): void {
		this.draw(active);
		if (active && reveal && this.pan) {
			const { x, width } = this.#measure();
			this.pan(x, width);
		}
	}

	/** Read current text because inline math can change the occupied cells on refit. */
	#measure() {
		// A measurement can run before the native text node has painted a focus or layout change.
		const { chunks } = this.parent.textNode.prepareWithInheritedStyle({ attributes: 0 });
		const first = this.indices[0]!;
		const last = this.indices.at(-1)!;
		const prefix = chunks
			.slice(0, first)
			.map(chunk => chunk.text)
			.join("");
		const label = chunks
			.slice(first, last + 1)
			.map(chunk => chunk.text)
			.join("");
		// OpenTUI counts each explicit newline as one column in its line offsets.
		const start = stringWidth(prefix.replaceAll("\n", " "));
		const end = start + stringWidth(label.replaceAll("\n", " "));
		const x = stringWidth(prefix.slice(prefix.lastIndexOf("\n") + 1));
		const width = stringWidth(label.split("\n", 1)[0]!);
		return { start, end, x, width };
	}

	/** Half-open screen row range of this occurrence within a potentially much longer text block. */
	rows(): [number, number] {
		const { start, end } = this.#measure();
		const { lineStartCols } = this.parent.lineInfo;
		const row = (column: number) =>
			this.parent.y +
			Math.max(
				0,
				lineStartCols.findLastIndex(col => col <= column),
			);
		return [row(start), row(Math.max(start, end - 1)) + 1];
	}

	reveal(log: ScrollBoxRenderable): void {
		const y = this.rows()[0] - log.viewport.y;
		if (y < 0) log.scrollBy(y);
		else if (y >= log.viewport.height) log.scrollBy(y - log.viewport.height + 1);
	}
}

export type ChunkLink = {
	readonly href: string;
	readonly raw: string;
	readonly label?: string;
	/** Chunk indices in the TextRenderable belonging to this single link occurrence. */
	readonly indices: readonly number[];
};

export function linksInChunks(
	node: TextRenderable,
	entries: readonly ChunkLink[],
	setFocus: (entry: ChunkLink | undefined) => void,
	pan?: (x: number, width: number) => void,
): TranscriptLink[] {
	return entries
		.filter(entry => entry.indices.length)
		.map(
			entry =>
				new TranscriptLink(
					node,
					entry.href,
					entry.raw,
					entry.indices,
					active => {
						setFocus(active ? entry : undefined);
					},
					pan,
					entry.label,
				),
		);
}
