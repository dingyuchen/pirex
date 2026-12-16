import {
	type CliRenderer,
	createClipboard,
	createHostClipboard,
	createRendererClipboardAdapter,
	type RendererClipboardBoundary,
	RGBA,
	type Selection,
	TextAttributes,
} from "@opentui/core";
import { Effect, fromPromise, fromSync } from "../effect.ts";

/** A Rex session can gain attached clients after startup. Forward to them even after a native copy. */
export function copyText(
	renderer: RendererClipboardBoundary,
	text: string,
	host?: ReturnType<typeof createHostClipboard>,
	termProgram = process.env["TERM_PROGRAM"],
): Effect.Effect<"clipboard" | "terminal", unknown> {
	const rex = termProgram?.toLowerCase() === "rex";
	return Effect.acquireUseRelease(
		fromSync(() =>
			createClipboard({
				host: host ?? createHostClipboard({ timeoutMs: 3000 }),
				terminal: createRendererClipboardAdapter(renderer),
			}),
		),
		clipboard =>
			Effect.gen(function* () {
				const result = yield* fromPromise(() =>
					clipboard.writeText(
						text,
						rex ? { destination: "all-available", allowRemoteHost: true } : { destination: "best-available" },
					),
				);
				if (result.host.status === "written") return "clipboard" as const;
				if (result.terminal.status === "attempted") return "terminal" as const;
				return yield* Effect.fail(new Error("Clipboard unavailable"));
			}),
		clipboard => Effect.ignore(fromPromise(() => clipboard.dispose())),
	);
}

export function configureSelection(renderer: CliRenderer): void {
	// Setting only the background leaves each glyph's original foreground intact.
	// Reverse video then uses that color as the highlight, including ANSI colors in Markdown.
	const fill = RGBA.defaultBackground();
	renderer.setSelectionColors(fill, undefined);
	renderer.addPostProcessFn(buffer => {
		const selection = renderer.getSelection();
		if (!selection?.selectedRenderables.length) return;
		buffer.withBuffers(({ width, height, attributes, bg }) => {
			for (const node of selection.selectedRenderables) {
				const left = Math.max(0, node.x);
				const right = Math.min(width, node.x + node.width);
				const bottom = Math.min(height, node.y + node.height);
				for (let y = Math.max(0, node.y); y < bottom; y++) {
					for (let i = y * width + left; i < y * width + right; i++) {
						if (!matches(bg, i, fill.buffer)) continue;
						attributes[i] = attributes[i]! | TextAttributes.INVERSE;
					}
				}
			}
		});
	});
}

function matches(plane: Uint16Array, cell: number, color: Uint16Array): boolean {
	const i = cell * 4;
	return plane[i] === color[0] && plane[i + 1] === color[1] && plane[i + 2] === color[2] && plane[i + 3] === color[3];
}

/** OpenTUI culls nodes outside the drag rectangle before asking them which text is selected.
 * Widen only this drag's search bounds. Text nodes still use the actual anchor and focus
 * to trim the first and last rows, in either direction. */
export function includeCrossedRows(selection: Selection, renderer: CliRenderer): void {
	Object.defineProperty(selection, "bounds", {
		configurable: true,
		get() {
			const { anchor, focus } = selection;
			const multiline = anchor.y !== focus.y;
			return {
				x: multiline ? 0 : Math.min(anchor.x, focus.x),
				y: Math.min(anchor.y, focus.y),
				width: multiline ? renderer.width : Math.abs(anchor.x - focus.x) + 1,
				height: Math.abs(anchor.y - focus.y) + 1,
			};
		},
	});
}
