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
	constructor(
		readonly parent: TextRenderable,
		readonly href: string,
		readonly raw: string,
		private readonly column: number,
		private readonly draw: (active: boolean) => void,
	) {}

	canSelect(): boolean {
		return isVisible(this.parent);
	}

	setSelected(active: boolean): void {
		this.draw(active);
	}

	reveal(log: ScrollBoxRenderable): void {
		const row = this.parent.lineInfo.lineStartCols.findLastIndex(start => start <= this.column);
		const y = this.parent.y + Math.max(0, row) - log.viewport.y;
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
	const links: TranscriptLink[] = [];
	const seen = new Set<Span["destination"]>();
	let column = 0;
	let x = 0;
	for (const { text, destination, href } of spans) {
		const lines = text.split("\n");
		const width = stringWidth(lines[0]!);
		if (destination && href && !seen.has(destination)) {
			seen.add(destination);
			const start = x;
			links.push(
				new TranscriptLink(node, href, destination.raw, column, active => {
					node.content = styled(spans, color, active ? destination : undefined);
					if (active) pan?.(start, width);
				}),
			);
		}
		column += width;
		x += width;
		for (let i = 1; i < lines.length; i++) {
			x = stringWidth(lines[i]!);
			column += x + 1;
		}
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
	const positions = new Map<number, { column: number; x: number; width: number }>();
	let column = 0;
	let x = 0;
	for (let idx = 0; idx < chunks.length; idx++) {
		const lines = chunks[idx]!.text.split("\n");
		const width = stringWidth(lines[0]!);
		positions.set(idx, { column, x, width });
		column += width;
		x += width;
		for (let i = 1; i < lines.length; i++) {
			x = stringWidth(lines[i]!);
			column += x + 1;
		}
	}
	return entries.flatMap(({ href, raw, indices }) => {
		const first = indices[0];
		if (first === undefined) return [];
		const pos = positions.get(first);
		if (!pos) return [];
		const activeSet = new Set(indices);
		const normal = new StyledText([...chunks]);
		const focused = new StyledText(
			chunks.map((chunk, i) => (activeSet.has(i) ? { ...chunk, bg: COLORS.blue, fg: COLORS.bg } : chunk)),
		);
		return [
			new TranscriptLink(node, href, raw, pos.column, active => {
				node.content = active ? focused : normal;
				if (active) pan?.(pos.x, pos.width);
			}),
		];
	});
}
