import type { Renderable } from "@opentui/core";
import { isVisible, type Selectable } from "./style.ts";

/** A code or text block, or a quote: selectable, with contents that c copies. */
export class CopyableBlock implements Selectable {
	constructor(
		readonly node: Renderable,
		readonly kind: "code" | "text" | "quote",
		/** The block's source, without its fences or quote markers. */
		readonly content: string,
		private readonly draw: (active: boolean) => void,
	) {}

	get name(): string {
		return this.kind;
	}

	canSelect(): boolean {
		return !!this.content && isVisible(this.node);
	}

	toggle(): void {
		// Blocks do not fold. z and Space have no effect.
	}

	setSelected(value: boolean): void {
		this.draw(value);
	}
}

/** Remove a quote's own markers. After its first line, `raw` also has the markers of the `depth - 1` quotes around it. */
export function quoteSource(raw: string, depth: number): string {
	return raw
		.split("\n")
		.map((line, i) => {
			// Lazy continuation lines can have fewer markers than the depth.
			for (let left = i ? depth : 1; left > 0; left--) line = line.replace(/^[ \t]*> ?/, "");
			return line;
		})
		.join("\n");
}
