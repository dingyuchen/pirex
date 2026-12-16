// Image previews in the terminal, through OpenTUI: decoding (OpenTUI's native PNG, JPEG, GIF and WebP decoder),
// bounded thumbnails, and reading a screenshot from the clipboard.
//
// Use Kitty graphics in Rex, including during the first frame before terminal discovery completes.
// Elsewhere OpenTUI detects Kitty or sixel and falls back to truecolor half-blocks.
//
// Inline graphics use the terminal's reported pixel size. Half-block previews use the cell's aspect ratio instead.
//
// Bounds: only attachments of kind `image` (PNG, JPEG, GIF or WebP, within LIMITS.maxImagePixels by their header) are
// decoded; OpenTUI checks the real size again before decoding. Each decoded image is reduced at once to a thumbnail of
// at most thumbnailMax() pixels on its longer side and the full image released, and at most CACHE_MAX thumbnails are
// kept (shared by every view of the same content).
import {
	createHostClipboard,
	type ImageRenderProtocol,
	type RenderContext,
	resolveImageRenderProtocol,
	imageInfo,
	NativeImage,
} from "@opentui/core";
import { attempt, Effect, fromPromise, fromSync, Result } from "./effect.ts";
import { displaySafe, IMAGE_MIMES, isImageMime, LIMITS, readAttachment } from "./attachments.ts";
import type { Attachment } from "./domain.ts";
import { errorMessage } from "./fsutil.ts";
import { testHooks } from "./testhooks.ts";

const PROTOCOLS: readonly ImageRenderProtocol[] = ["auto", "kitty", "sixel", "blocks"];

/** Explicit overrides win. A nested multiplexer may not forward graphics to Rex. */
export function imageProtocol(): ImageRenderProtocol {
	const wanted = process.env["PIREX_IMAGE_PROTOCOL"];
	const rex = process.env["TERM_PROGRAM"]?.toLowerCase() === "rex" && !process.env["TMUX"] && !process.env["STY"];
	return PROTOCOLS.find(protocol => protocol === wanted) ?? (rex ? "kitty" : "auto");
}

export function effectiveProtocol(ctx: RenderContext): Exclude<ImageRenderProtocol, "auto"> {
	return resolveImageRenderProtocol(
		imageProtocol(),
		ctx.capabilities,
		Boolean(ctx.resolution?.width && ctx.resolution.height),
	);
}

/** What cellAspect reads of a renderer. */
export type TerminalGeometry = {
	readonly resolution?: { readonly width: number; readonly height: number } | null | undefined;
	readonly terminalWidth?: number | undefined;
	readonly terminalHeight?: number | undefined;
};

export function cellPixels({
	resolution,
	terminalWidth,
	terminalHeight,
}: TerminalGeometry): { width: number; height: number } | undefined {
	if (!resolution || !terminalWidth || !terminalHeight || resolution.width <= 0 || resolution.height <= 0) return;
	return { width: resolution.width / terminalWidth, height: resolution.height / terminalHeight };
}

/** A terminal cell's height divided by its width: from the terminal's pixel size when known, else 2. */
export function cellAspect(ctx: TerminalGeometry): number {
	const cell = cellPixels(ctx);
	if (!cell) return 2;
	const ratio = cell.height / cell.width;
	return ratio > 0.5 && ratio < 4 ? ratio : 2;
}

/**
 * The cells a `width`×`height` picture takes, keeping its shape on screen: at most `maxCols`×`maxRows`, and never
 * larger than its natural size (one picture pixel per half-block pixel: `width` columns, `height / aspect` rows).
 */
export function fitCells(
	width: number,
	height: number,
	maxCols: number,
	maxRows: number,
	aspect = 2,
): { cols: number; rows: number } {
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
 * The longer side of a kept thumbnail, in pixels: enough for full-width inline pictures (half-blocks need at most a few
 * hundred pixels; kitty and sixel draw real pixels on high-DPI terminals, so they keep up to 2048).
 */
export const thumbnailMax = (): number => (imageProtocol() === "blocks" ? 512 : 2048);
/** How many decoded thumbnails are kept. */
export const CACHE_MAX = 32;

type EphemeralEntry = { readonly ref: WeakRef<Attachment>; readonly bytes: number };
const EPHEMERAL_MAX_BYTES = 64 * 1024 * 1024;
const ephemeralAttachments = new WeakSet<Attachment>();
const ephemeralBytes = new WeakMap<Attachment, Uint8Array>();
const ephemeralQueue: EphemeralEntry[] = [];
let ephemeralTotalBytes = 0;

/**
 * Bind verified in-memory bytes to an ephemeral Attachment so Thumbnails.get decodes them directly without re-opening
 * the file on disk (avoiding path/content races). Retained raw bytes stay bounded even if a caller keeps the
 * Attachment alive; ephemeral attachments never fall back to reading `attachment.path` from disk.
 */
export function bindEphemeralImage(attachment: Attachment, bytes: Uint8Array): void {
	for (let i = ephemeralQueue.length - 1; i >= 0; i--) {
		const entry = ephemeralQueue[i]!;
		const target = entry.ref.deref();
		if (!target || target === attachment) {
			ephemeralTotalBytes -= entry.bytes;
			ephemeralQueue.splice(i, 1);
		}
	}
	ephemeralAttachments.add(attachment);
	ephemeralBytes.set(attachment, bytes);
	ephemeralQueue.push({ ref: new WeakRef(attachment), bytes: bytes.byteLength });
	ephemeralTotalBytes += bytes.byteLength;
	while (
		ephemeralQueue.length > 1 &&
		(ephemeralQueue.length > CACHE_MAX || ephemeralTotalBytes > EPHEMERAL_MAX_BYTES)
	) {
		const oldest = ephemeralQueue.shift()!;
		ephemeralTotalBytes -= oldest.bytes;
		const target = oldest.ref.deref();
		if (target) ephemeralBytes.delete(target);
	}
}

/** Take ownership of an image, releasing the original if resizing is necessary.
 * Thumbnails round to the nearest pixel, SVG previews round down to stay within cell boundaries. */
export function fitImage(image: NativeImage, maxWidth: number, maxHeight: number, round = Math.floor): NativeImage {
	const scale = Math.min(maxWidth / image.width, maxHeight / image.height);
	if (scale >= 1) return image;
	try {
		return image.resize({
			width: Math.max(1, Math.min(maxWidth, round(image.width * scale))),
			height: Math.max(1, Math.min(maxHeight, round(image.height * scale))),
			kernel: "area",
		});
	} finally {
		image.dispose();
	}
}

/** One owning reference per cached value. Cache decode failures too, but never pending work. */
export class ImageCache<T extends object> {
	#entries = new Map<string, T>();
	constructor(
		private readonly max: number,
		private readonly release: (value: T) => void,
	) {}

	get size() {
		return this.#entries.size;
	}

	protected lookup(key: string, create: () => T): T {
		const hit = this.#entries.get(key);
		const result = hit ?? create();
		if (hit) this.#entries.delete(key);
		this.#entries.set(key, result);
		while (this.size > this.max) {
			const oldest = this.#entries.entries().next().value;
			if (!oldest) break;
			this.#entries.delete(oldest[0]);
			this.release(oldest[1]);
		}
		return result;
	}

	dispose(): void {
		for (const value of this.#entries.values()) this.release(value);
		this.#entries.clear();
	}
}

/** Decoded, size-bounded thumbnails by content hash. Least recently used ones are released first. */
export class Thumbnails extends ImageCache<NativeImage | Error> {
	constructor(max = CACHE_MAX) {
		super(max, image => {
			if (image instanceof NativeImage) image.dispose();
		});
	}

	/** The thumbnail of an image attachment (shared: retain it to keep it), or why there is none. */
	get(attachment: Attachment): NativeImage | Error {
		return this.lookup(attachment.sha256, () => this.#make(attachment));
	}

	#make(attachment: Attachment): NativeImage | Error {
		if (attachment.kind !== "image" || !isImageMime(attachment.mime)) return new Error("not an image Pirex can show");
		const preview = attempt(() => {
			const bytes = ephemeralAttachments.has(attachment) ? ephemeralBytes.get(attachment) : readAttachment(attachment);
			if (!bytes) return new Error("image is no longer in memory");
			if (bytes.byteLength === 0 || bytes.byteLength > LIMITS.maxBytes) return new Error("image exceeds size limit");
			const info = imageInfo(bytes);
			if (
				info.width <= 0 ||
				info.height <= 0 ||
				info.width * info.height > LIMITS.maxImagePixels ||
				info.sourceWidth * info.sourceHeight > LIMITS.maxImagePixels
			)
				return new Error(`${info.width}×${info.height} is too large to preview`);
			const max = thumbnailMax();
			return fitImage(NativeImage.decode(bytes), max, max, Math.round);
		});
		return Result.getOrElse(preview, error => new Error(displaySafe(errorMessage(error), 120)));
	}
}

/** A screenshot read from the clipboard. */
export type ClipboardImage = { readonly bytes: Uint8Array; readonly mime: string };

/**
 * The image on the system clipboard, through OpenTUI's native clipboard (macOS pasteboard, Wayland, X11, Windows).
 * Resolves to a reason when there is none (an empty or text-only clipboard, or no clipboard on this system).
 */
export function readClipboardImage(): Effect.Effect<ClipboardImage | string, unknown> {
	return Effect.gen(function* () {
		const fake = testHooks().clipboardImage;
		if (fake) {
			const bytes = yield* Effect.result(fromPromise(() => Bun.file(fake).bytes()));
			return Result.isFailure(bytes)
				? `test clipboard: ${errorMessage(bytes.failure)}`
				: { bytes: bytes.success, mime: "image/png" };
		}
		return yield* Effect.acquireUseRelease(
			fromSync(() =>
				createHostClipboard({
					timeoutMs: 3000,
					maxReadBytes: LIMITS.maxBytes,
					maxImagePixels: LIMITS.maxImagePixels,
				}),
			),
			clipboard =>
				Effect.gen(function* () {
					const result = yield* fromPromise(() => clipboard.read({ preferredTypes: [...IMAGE_MIMES] }));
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
				}),
			clipboard => Effect.ignore(fromPromise(() => clipboard.dispose())),
		);
	});
}
