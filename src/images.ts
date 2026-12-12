// Image previews in the terminal, through OpenTUI: decoding (OpenTUI's native PNG, JPEG, GIF and WebP decoder),
// bounded thumbnails, the renderable that shows one attachment, and reading a screenshot from the clipboard.
//
// Use Kitty graphics in Rex, including during the first frame before terminal discovery completes.
// Elsewhere OpenTUI detects Kitty or sixel and falls back to truecolor half-blocks.
//
// Sizes are aspect-correct: a picture of W×H pixels takes `cols` × `rows` cells with cols / rows = W / H × the cell's
// height-to-width ratio (from the terminal's pixel size when it reports one, else 2).
//
// Bounds: only attachments of kind `image` (PNG, JPEG, GIF or WebP, within LIMITS.maxImagePixels by their header) are
// decoded; OpenTUI checks the real size again before decoding. Each decoded image is reduced at once to a thumbnail of
// at most thumbnailMax() pixels on its longer side and the full image released, and at most CACHE_MAX thumbnails are
// kept (shared by every view of the same content).
import {
	BoxRenderable,
	type BoxOptions,
	createHostClipboard,
	ImageRenderable,
	type ImageRenderProtocol,
	resolveImageRenderProtocol,
	imageInfo,
	NativeImage,
	type RenderContext,
	type StyledText,
	TextRenderable,
} from "@opentui/core";
import fs from "node:fs";
import { displaySafe, IMAGE_MIMES, LIMITS, readAttachment } from "./attachments.js";
import type { Attachment } from "./domain.js";
import { errorMessage } from "./fsutil.js";
import { testHooks } from "./testhooks.js";

const PROTOCOLS: readonly ImageRenderProtocol[] = ["auto", "kitty", "sixel", "blocks"];

/** Explicit overrides win. A nested multiplexer may not forward graphics to Rex. */
export function imageProtocol(): ImageRenderProtocol {
	const wanted = process.env["PIREX_IMAGE_PROTOCOL"];
	const rex = process.env["TERM_PROGRAM"]?.toLowerCase() === "rex" && !process.env["TMUX"] && !process.env["STY"];
	return PROTOCOLS.find((protocol) => protocol === wanted) ?? (rex ? "kitty" : "auto");
}

export function effectiveProtocol(ctx: RenderContext): Exclude<ImageRenderProtocol, "auto"> {
	return resolveImageRenderProtocol(imageProtocol(), ctx.capabilities, Boolean(ctx.resolution?.width && ctx.resolution.height));
}

/** What cellAspect reads of a renderer. */
export type TerminalGeometry = {
	readonly resolution?: { readonly width: number; readonly height: number } | null | undefined;
	readonly terminalWidth?: number | undefined;
	readonly terminalHeight?: number | undefined;
};

/** A terminal cell's height divided by its width: from the terminal's pixel size when known, else 2. */
export function cellAspect(ctx: TerminalGeometry): number {
	const { resolution, terminalWidth, terminalHeight } = ctx;
	if (!resolution || !terminalWidth || !terminalHeight || resolution.width <= 0 || resolution.height <= 0) return 2;
	const ratio = resolution.height / terminalHeight / (resolution.width / terminalWidth);
	return Number.isFinite(ratio) && ratio > 0.5 && ratio < 4 ? ratio : 2;
}

/**
 * The cells a `width`×`height` picture takes, keeping its shape on screen: at most `maxCols`×`maxRows`, and never
 * larger than its natural size (one picture pixel per half-block pixel: `width` columns, `height / aspect` rows).
 */
export function fitCells(width: number, height: number, maxCols: number, maxRows: number, aspect = 2): { cols: number; rows: number } {
	if (width <= 0 || height <= 0 || maxCols <= 0 || maxRows <= 0) return { cols: 0, rows: 0 };
	maxCols = Math.min(maxCols, width);
	maxRows = Math.min(maxRows, Math.max(1, Math.round(height / aspect)));
	// Columns per row that keep the shape: each cell is `aspect` times as tall as it is wide.
	const shape = (width / height) * aspect;
	let rows = maxRows;
	let cols = rows * shape;
	if (cols > maxCols) {
		cols = maxCols;
		rows = cols / shape;
	}
	return { cols: Math.max(1, Math.round(cols)), rows: Math.max(1, Math.round(rows)) };
}

/**
 * The longer side of a kept thumbnail, in pixels: enough for the largest picture Pirex draws (64×16 cells are 64×32
 * half-block pixels; kitty and sixel draw real pixels, so they keep more).
 */
export const thumbnailMax = (): number => (imageProtocol() === "blocks" ? 128 : 512);
/** How many decoded thumbnails are kept. */
export const CACHE_MAX = 64;

/** Decoded, size-bounded thumbnails by content hash. Least recently used ones are released first. */
export class Thumbnails {
	#cache = new Map<string, NativeImage | Error>();
	#max: number;

	constructor(max = CACHE_MAX) {
		this.#max = max;
	}

	/** The thumbnail of an image attachment (shared: retain it to keep it), or why there is none. */
	get(attachment: Attachment): NativeImage | Error {
		const cached = this.#cache.get(attachment.sha256);
		if (cached) {
			this.#cache.delete(attachment.sha256);
			this.#cache.set(attachment.sha256, cached);
			return cached;
		}
		const made = this.#make(attachment);
		this.#cache.set(attachment.sha256, made);
		while (this.#cache.size > this.#max) {
			const [key, oldest] = this.#cache.entries().next().value ?? [];
			if (key === undefined) break;
			this.#cache.delete(key);
			if (oldest instanceof NativeImage) oldest.dispose();
		}
		return made;
	}

	#make(attachment: Attachment): NativeImage | Error {
		if (attachment.kind !== "image" || !(IMAGE_MIMES as readonly string[]).includes(attachment.mime)) return new Error("not an image Pirex can show");
		try {
			const bytes = readAttachment(attachment);
			const info = imageInfo(bytes);
			if (info.width * info.height > LIMITS.maxImagePixels) return new Error(`${info.width}×${info.height} is too large to preview`);
			const full = NativeImage.decode(bytes);
			const longer = Math.max(full.width, full.height);
			const max = thumbnailMax();
			if (longer <= max) return full;
			const scale = max / longer;
			try {
				return full.resize({
					width: Math.max(1, Math.round(full.width * scale)),
					height: Math.max(1, Math.round(full.height * scale)),
					kernel: "area",
				});
			} finally {
				full.dispose();
			}
		} catch (error) {
			return new Error(displaySafe(errorMessage(error), 120));
		}
	}

	dispose(): void {
		for (const image of this.#cache.values()) if (image instanceof NativeImage) image.dispose();
		this.#cache.clear();
	}
}

export type AttachmentViewOptions = Omit<BoxOptions, "flexDirection"> & {
	attachment: Attachment;
	thumbnails: Thumbnails;
	/** The most cells the picture may take. */
	maxCols: number;
	maxRows: number;
	/** Lines under the picture (or instead of it, for a file). */
	caption: StyledText | string;
	/** Shown instead of the picture when it cannot be decoded. */
	unavailable?: (reason: string) => StyledText | string;
};

/** One attachment: its picture, when it is an image that decodes, and its caption. */
export class AttachmentView extends BoxRenderable {
	readonly attachment: Attachment;
	#image: ImageRenderable | undefined;
	#source: { width: number; height: number } | undefined;
	#maxRows: number;
	#ctx: RenderContext;

	constructor(ctx: RenderContext, options: AttachmentViewOptions) {
		const { attachment, thumbnails, maxCols, maxRows, caption, unavailable, ...box } = options;
		super(ctx, { ...box, flexDirection: "column", flexShrink: 0 });
		this.#ctx = ctx;
		this.attachment = attachment;
		this.#maxRows = maxRows;
		if (attachment.kind === "image") {
			const thumbnail = thumbnails.get(attachment);
			if (thumbnail instanceof NativeImage) {
				// The picture keeps the source's shape; the thumbnail may be smaller, never differently shaped.
				this.#source = { width: attachment.width ?? thumbnail.width, height: attachment.height ?? thumbnail.height };
				const { cols, rows } = fitCells(this.#source.width, this.#source.height, maxCols, maxRows, cellAspect(ctx));
				this.#image = new ImageRenderable(ctx, { source: thumbnail, width: cols, height: rows, protocol: imageProtocol(), fit: "fit", flexShrink: 0 });
				this.add(this.#image);
			} else if (unavailable) {
				this.add(new TextRenderable(ctx, { content: unavailable(thumbnail.message), wrapMode: "none" }));
			}
		}
		this.add(new TextRenderable(ctx, { content: caption, wrapMode: "none", flexShrink: 0 }));
	}

	/** The cells the picture takes now (0×0 without one). */
	get cells(): { cols: number; rows: number } {
		return this.#image ? { cols: Number(this.#image.width), rows: Number(this.#image.height) } : { cols: 0, rows: 0 };
	}

	/** Size the picture again for at most `maxCols` columns (after the terminal was resized). */
	refit(maxCols: number): void {
		if (!this.#image || !this.#source) return;
		const { cols, rows } = fitCells(this.#source.width, this.#source.height, maxCols, this.#maxRows, cellAspect(this.#ctx));
		this.#image.width = cols;
		this.#image.height = rows;
	}
}

/** A screenshot read from the clipboard. */
export type ClipboardImage = { readonly bytes: Uint8Array; readonly mime: string };

/**
 * The image on the system clipboard, through OpenTUI's native clipboard (macOS pasteboard, Wayland, X11, Windows).
 * Resolves to a reason when there is none (an empty or text-only clipboard, or no clipboard on this system).
 */
export async function readClipboardImage(): Promise<ClipboardImage | string> {
	const fake = testHooks().clipboardImage;
	if (fake) {
		try {
			return { bytes: fs.readFileSync(fake), mime: "image/png" };
		} catch (error) {
			return `test clipboard: ${errorMessage(error)}`;
		}
	}
	const clipboard = createHostClipboard({ timeoutMs: 3000, maxReadBytes: LIMITS.maxBytes, maxImagePixels: LIMITS.maxImagePixels });
	try {
		const result = await clipboard.read({ preferredTypes: ["image/png", "image/jpeg", "image/gif", "image/webp"] });
		switch (result.status) {
			case "read":
				return { bytes: result.representation.bytes, mime: result.representation.mimeType };
			case "empty":
				return "the clipboard holds no image";
			case "unsupported":
				return "this system's clipboard cannot be read here (use /attach PATH)";
			case "limit-exceeded":
				return `the clipboard image is over ${LIMITS.maxBytes / (1024 * 1024)} MB`;
			case "failed":
				return `could not read the clipboard: ${errorMessage(result.error)}`;
			default:
				return `could not read the clipboard (${result.status})`;
		}
	} finally {
		await clipboard.dispose().catch(() => {});
	}
}
