import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ScrollBoxRenderable, StyledText, type TextChunk, type TextRenderable } from "@opentui/core";
import stringWidth from "string-width";
import { COLORS, isVisible, styled, type ColorName, type Span } from "./style.js";

/** Convert a local filesystem path into a `file://` URL suitable for `openLink`. */
export function fileHref(filePath: string): string {
	return pathToFileURL(path.resolve(filePath)).href;
}

// Only verified image paths should be transferred to the Rex client, never arbitrary link targets.
export async function openImage(href: string): Promise<void> {
	const rex = process.env["REX_BLOCK"]?.trim() && Bun.which("rex");
	if (!rex) return openLink(href);
	const child = Bun.spawn([rex, "open", "--", fileURLToPath(href)], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	if ((await child.exited) !== 0) throw new Error("Could not open image");
}

export async function openLink(href: string): Promise<void> {
	const command =
		process.platform === "darwin"
			? ["open"]
			: process.platform === "win32"
				? ["rundll32.exe", "url.dll,FileProtocolHandler"]
				: ["xdg-open"];
	const child = Bun.spawn([...command, href], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	if ((await child.exited) !== 0) throw new Error("Could not open link");
}

/** A focusable range in an existing text renderable. Keep native wrapping, selection and OSC 8 intact. */
export class TranscriptLink {
	readonly name = "link";
	#range: { chunks: readonly TextChunk[]; start: number; end: number; x: number; width: number } | undefined;

	constructor(
		readonly parent: TextRenderable,
		readonly href: string,
		readonly raw: string,
		private readonly indices: readonly number[],
		private readonly draw: (active: boolean) => void,
		private readonly pan?: (x: number, width: number) => void,
	) {}

	canSelect(): boolean {
		return isVisible(this.parent);
	}

	setSelected(active: boolean): void {
		this.draw(active);
		if (!active) this.#range = undefined;
		if (active && this.pan) {
			const { x, width } = this.#measure();
			this.pan(x, width);
		}
	}

	/** Inline math can replace chunks on refit. Reuse offsets while only the wrapping or scroll changes. */
	#measure() {
		const chunks = this.parent.chunks;
		if (this.#range?.chunks === chunks) return this.#range;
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
		const width = stringWidth(chunks[first]!.text.split("\n", 1)[0]!);
		return (this.#range = { chunks, start, end, x, width });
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

export function linksIn(
	node: TextRenderable,
	spans: readonly Span[],
	color: ColorName = "text",
	pan?: (x: number, width: number) => void,
): TranscriptLink[] {
	if (!spans.some(s => s.destination)) return [];
	const occurrences = new Map<Span["destination"], number[]>();
	const links: TranscriptLink[] = [];
	for (const [i, { destination, href }] of spans.entries()) {
		if (!destination || !href) continue;
		const seen = occurrences.get(destination);
		if (seen) {
			seen.push(i);
			continue;
		}
		const indices = [i];
		occurrences.set(destination, indices);
		const draw = (active: boolean) => {
			node.content = styled(spans, color, active ? destination : undefined);
		};
		links.push(new TranscriptLink(node, href, destination.raw, indices, draw, pan));
	}
	return links;
}

export type ChunkLink = {
	readonly href: string;
	readonly raw: string;
	/** Chunk indices in the TextRenderable belonging to this single link occurrence. */
	readonly indices: readonly number[];
};

export function linksInChunks(
	node: TextRenderable,
	chunks: readonly TextChunk[],
	entries: readonly ChunkLink[],
	pan?: (x: number, width: number) => void,
): TranscriptLink[] {
	if (!entries.length) return [];
	const normal = new StyledText([...chunks]);
	return entries.flatMap(({ href, raw, indices }) => {
		if (!indices.length) return [];
		const activeSet = new Set(indices);
		const focused = new StyledText(
			chunks.map((chunk, i) => (activeSet.has(i) ? { ...chunk, bg: COLORS.blue, fg: COLORS.bg } : chunk)),
		);
		const draw = (active: boolean) => {
			node.content = active ? focused : normal;
		};
		return [new TranscriptLink(node, href, raw, indices, draw, pan)];
	});
}
