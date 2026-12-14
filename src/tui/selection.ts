import {
	type CliRenderer,
	createClipboard,
	createHostClipboard,
	createRendererClipboardAdapter,
	type RendererClipboardBoundary,
	RGBA,
	type Selection,
	type TerminalColors,
	TextAttributes,
} from "@opentui/core";

/** A Rex session can gain attached clients after startup. Forward to them even after a native copy. */
export async function copyText(
	renderer: RendererClipboardBoundary,
	text: string,
	host = createHostClipboard({ timeoutMs: 3000 }),
	termProgram = process.env["TERM_PROGRAM"],
): Promise<"clipboard" | "terminal"> {
	const rex = termProgram?.toLowerCase() === "rex";
	const clipboard = createClipboard({ host, terminal: createRendererClipboardAdapter(renderer) });
	try {
		const result = await clipboard.writeText(
			text,
			rex ? { destination: "all-available", allowRemoteHost: true } : { destination: "best-available" },
		);
		if (result.host.status === "written") return "clipboard";
		if (result.terminal.status === "attempted") return "terminal";
		throw new Error("Clipboard unavailable");
	} finally {
		await clipboard.dispose().catch(() => {});
	}
}

function luminance(color: RGBA): number {
	const [r, g, b] = color.map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: RGBA, b: RGBA): number {
	const x = luminance(a);
	const y = luminance(b);
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// Codex's selection blues and their xterm-256 equivalents. Prefer the other blue if the
// terminal's background is too similar. Both fills exceed 4.5:1 against the navy text.
function selectionColors(background: string, rgb: boolean) {
	const canvas = RGBA.fromHex(background);
	const [r, g, b] = canvas.toInts();
	const light = 0.299 * r + 0.587 * g + 0.114 * b > 128;
	const pale = rgb ? RGBA.fromHex("#a4cdfb") : RGBA.fromIndex(153);
	const blue = rgb ? RGBA.fromHex("#63a8f8") : RGBA.fromIndex(75);
	const preferred = light ? pale : blue;
	const alternate = light ? blue : pale;
	const ratio = contrast(preferred, canvas);
	const bg = ratio < 1.25 && contrast(alternate, canvas) > ratio ? alternate : preferred;
	return { bg, fg: rgb ? RGBA.fromHex("#00002e") : RGBA.fromIndex(17) };
}

export function configureSelection(renderer: CliRenderer): void {
	let background: string | null = null;
	let reverse = true;
	// OpenTUI sets colors but has no per-selection attribute option. Match its exact selected
	// color pair in the frame, keeping links, wide characters and unrelated styling intact.
	const fallback = { bg: RGBA.defaultBackground(), fg: RGBA.defaultForeground() };
	let colors = fallback;
	function apply() {
		if (renderer.isDestroyed) return;
		const caps = renderer.capabilities;
		reverse = !background || !!(caps && !caps.rgb && !caps.ansi256);
		colors = background && !reverse ? selectionColors(background, caps?.rgb ?? true) : fallback;
		renderer.setSelectionColors(colors.bg, colors.fg);
	}
	function update(palette: TerminalColors) {
		background = palette.defaultBackground;
		apply();
	}
	apply();
	renderer.on("capabilities", apply);
	renderer.on("palette", update);
	void renderer.getPalette().then(update, () => {});
	renderer.addPostProcessFn(buffer => {
		const selection = renderer.getSelection();
		if (!selection?.selectedRenderables.length) return;
		const fill = colors.bg.buffer;
		const ink = colors.fg.buffer;
		const { BOLD, DIM, INVERSE } = TextAttributes;
		buffer.withBuffers(({ width, height, attributes, bg, fg }) => {
			for (const node of selection.selectedRenderables) {
				const left = Math.max(0, node.x);
				const right = Math.min(width, node.x + node.width);
				const bottom = Math.min(height, node.y + node.height);
				for (let y = Math.max(0, node.y); y < bottom; y++) {
					for (let i = y * width + left; i < y * width + right; i++) {
						if (!matches(bg, i, fill) || !matches(fg, i, ink)) continue;
						attributes[i] = (attributes[i]! & ~(DIM | INVERSE)) | BOLD | (reverse ? INVERSE : 0);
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
