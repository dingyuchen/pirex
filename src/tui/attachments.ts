// Attachment views of the chat UI: the inline transcript view (expanded picture with a caption, or a one-line folded
// chip; files are always one line) and the item of the pending tray above the input (thumbnail for images, chip with `×` for files).
// Folding toggles `visible` on prebuilt renderables, so nothing is rebuilt.
import path from "node:path";
import {
	BoxRenderable,
	ImageRenderable,
	type ImageRenderableOptions,
	MAX_LINK_URL_BYTES,
	NativeImage,
	type OptimizedBuffer,
	type RenderContext,
	type StyledText,
	TextRenderable,
} from "@opentui/core";
import { displaySafe, formatBytes } from "../attachments.js";
import type { Attachment } from "../domain.js";
import { cellAspect, cellPixels, fitCells, imageProtocol, type Thumbnails } from "../images.js";
import { fileHref } from "./links.js";
import { loadLocalImage } from "./local-images.js";
import { COLORS, highlight, isVisible, type Selectable, span, styled } from "./style.js";

/** Tray thumbnail, in cells. */
const CHIP_IMAGE = { cols: 10, rows: 3 } as const;

const dims = (attachment: Attachment): string =>
	attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : "";
const joined = (...parts: string[]): string => parts.filter(Boolean).join(" · ");

/** The decoded thumbnail of an image attachment, or why there is none (always a reason for files). */
function thumbnailOf(attachment: Attachment, thumbnails: Thumbnails): NativeImage | string | undefined {
	if (attachment.kind !== "image") return undefined;
	const thumbnail = thumbnails.get(attachment);
	return thumbnail instanceof NativeImage ? thumbnail : thumbnail.message;
}

/** Leave activation to the terminal so Rex can open the original on the viewing device. */
export function fullResolutionLink(ctx: RenderContext, href: string, right = false): TextRenderable | undefined {
	if (Buffer.byteLength(href) > MAX_LINK_URL_BYTES) return undefined;
	return new TextRenderable(ctx, {
		content: styled([{ text: "↗ Open full resolution", color: "blue", href }]),
		maxWidth: "100%",
		textAlign: right ? "right" : "left",
		wrapMode: "none",
		flexShrink: 0,
	});
}

/** Reserve whole cells for layout while painting graphics at their exact pixel dimensions. */
export class InlineImage extends ImageRenderable {
	#pixels: { width: number; height: number } | undefined;
	#padded: NativeImage | undefined;
	#right: boolean;

	constructor(ctx: RenderContext, options: ImageRenderableOptions, right: boolean) {
		super(ctx, options);
		this.#right = right;
	}

	refit(source: { width: number; height: number }, maxCols: number): void {
		this.#padded?.dispose();
		this.#padded = undefined;
		const cell = this.effectiveProtocol === "blocks" ? undefined : cellPixels(this._ctx);
		if (cell) {
			const width = Math.max(1, Math.min(source.width, Math.floor(maxCols * cell.width)));
			const height = Math.max(1, Math.round((source.height * width) / source.width));
			this.#pixels = { width, height };
			this.width = Math.min(maxCols, Math.ceil(width / cell.width));
			this.height = Math.ceil(height / cell.height);
		} else {
			this.#pixels = undefined;
			const { cols, rows } = fitCells(source.width, source.height, maxCols, Infinity, cellAspect(this._ctx));
			this.width = cols;
			this.height = rows;
		}
		this.requestRender();
	}

	protected override renderSelf(buffer: OptimizedBuffer): void {
		if (!this.#pixels) {
			super.renderSelf(buffer);
			return;
		}
		let image = this.image;
		if (!image || this._paintWidth <= 0 || this._paintHeight <= 0) return;
		let { width, height } = this.#pixels;
		const cell = cellPixels(this._ctx);
		if (cell && this.effectiveProtocol === "kitty") {
			const boxWidth = Math.round(this._paintWidth * cell.width);
			const boxHeight = Math.round(this._paintHeight * cell.height);
			if (boxWidth > width || boxHeight > height) {
				this.#padded ??= this.#pad(image, width, height, boxWidth, boxHeight);
				if (this.#padded) {
					image = this.#padded;
					width = image.width;
					height = image.height;
				}
			}
		}
		const [x, y] = this._paintOrigin(buffer);
		buffer.drawImage(
			image,
			x,
			y,
			this._paintWidth,
			this._paintHeight,
			width,
			height,
			0,
			0,
			image.width,
			image.height,
			this.protocol,
		);
	}

	/** Kitty scales to the placement's cell rectangle. Fill its fractional edge cells with transparency. */
	#pad(
		image: NativeImage,
		width: number,
		height: number,
		boxWidth: number,
		boxHeight: number,
	): NativeImage | undefined {
		const extraWidth = Math.max(0, boxWidth - width);
		const bottom = Math.max(0, boxHeight - height);
		let resized: NativeImage | undefined;
		try {
			if (image.width !== width || image.height !== height) resized = image.resize({ width, height, kernel: "area" });
			return (resized ?? image).extend({
				...(this.#right ? { left: extraWidth } : { right: extraWidth }),
				bottom,
				background: [0, 0, 0, 0],
			});
		} catch {
			// Oversized canvases can exceed native image limits. Draw the original preview in that case.
			return undefined;
		} finally {
			resized?.dispose();
		}
	}

	protected override destroySelf(): void {
		this.#padded?.dispose();
		super.destroySelf();
	}
}

export type TranscriptAttachmentOptions = {
	attachment: Attachment;
	number: number;
	/** `pasted`, `from tool`, `from agent`, `from <childId>`, a file name, or "". */
	origin: string;
	/** Your side: picture and caption aligned right. */
	right: boolean;
	/** Cells before the view (for a tool's media). */
	indent: number;
	/** Display images are part of the reply. Their Markdown is already in the group. */
	inline: boolean;
	folded: boolean;
	/** The group's inner width, in cells. */
	width: number;
	thumbnails: Thumbnails;
	/** Put this attachment in the tray. */
	attach: () => void;
	/** Open the image in the default viewer (like Markdown links) when clicked. */
	openLink?: (href: string) => void;
};

/** One attachment in the transcript: expanded or folded for a decodable image, one line for anything else. */
export class TranscriptAttachment extends BoxRenderable implements Selectable {
	readonly openImage?: () => void;
	readonly attachment: Attachment;
	readonly number: number;
	readonly name: string;
	#indent: number;
	#folded: boolean;
	#selected = false;
	#source: { width: number; height: number } | undefined;
	#expanded: BoxRenderable | undefined;
	#image: InlineImage | undefined;
	#caption: BoxRenderable | undefined;
	#foldedLine: TextRenderable | undefined;
	/** The line that shows the selection: the caption's name line (expanded) or the one line. */
	#nameLine: TextRenderable;
	#nameContent: StyledText;
	#nameText: string;
	#foldedContent: StyledText | undefined;
	#foldedText = "";

	constructor(ctx: RenderContext, options: TranscriptAttachmentOptions) {
		const { attachment, number, origin, right, indent, folded, width, thumbnails, attach } = options;
		super(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			maxWidth: width,
			alignSelf: right ? "flex-end" : "flex-start",
			...(right ? { paddingRight: indent } : { paddingLeft: indent }),
		});
		this.attachment = attachment;
		this.number = number;
		this.name = `#${number}`;
		this.#indent = indent;
		this.#folded = false;
		const name = displaySafe(attachment.name, 48);
		const thumbnail = thumbnailOf(attachment, thumbnails);

		if (!(thumbnail instanceof NativeImage)) {
			// A file, or an image that cannot be decoded: one line, never folded.
			this.#nameText = `▤ #${number} ${joined(name, attachment.mime, formatBytes(attachment.bytes))}`;
			this.#nameContent = styled([
				span(`▤ #${number} `, "blue"),
				span(name, "text"),
				span(` · ${joined(attachment.mime, formatBytes(attachment.bytes))}`, "dim"),
				...(typeof thumbnail === "string" ? [span(`  (no preview: ${displaySafe(thumbnail, 120)})`, "faint")] : []),
			]);
			this.#nameLine = new TextRenderable(ctx, {
				content: this.#nameContent,
				maxWidth: "100%",
				textAlign: right ? "right" : "left",
				wrapMode: "none",
				flexShrink: 0,
			});
			this.add(this.#nameLine);
			return;
		}

		const href = fileHref(attachment.path);
		if (options.openLink) this.openImage = () => options.openLink?.(href);
		this.#folded = folded;
		this.#source = { width: attachment.width ?? thumbnail.width, height: attachment.height ?? thumbnail.height };
		const edge = right ? "flex-end" : "flex-start";
		this.#expanded = new BoxRenderable(ctx, { flexDirection: "column", alignItems: edge, flexShrink: 0 });
		this.#image = new InlineImage(
			ctx,
			{
				source: thumbnail,
				width: 1,
				height: 1,
				protocol: imageProtocol(),
				fit: "fill",
				flexShrink: 0,
				onMouseDown: event => {
					if (event.button !== 0 || event.modifiers.ctrl) return;
					event.preventDefault();
					event.stopPropagation();
					this.openImage?.();
				},
			},
			right,
		);
		this.#caption = new BoxRenderable(ctx, { flexDirection: "column", alignItems: edge, flexShrink: 0 });
		this.#nameText = `▣ #${number} ${name}`;
		this.#nameContent = styled([span(`▣ #${number} `, "cyan"), span(name, "text")]);
		this.#nameLine = new TextRenderable(ctx, {
			content: this.#nameContent,
			maxWidth: "100%",
			textAlign: right ? "right" : "left",
			wrapMode: "none",
			flexShrink: 0,
		});
		const meta = new TextRenderable(ctx, {
			maxWidth: "100%",
			textAlign: right ? "right" : "left",
			content: styled([span(joined(dims(attachment), formatBytes(attachment.bytes), displaySafe(origin)), "dim")]),
			wrapMode: "none",
			flexShrink: 0,
		});
		const actions = new BoxRenderable(ctx, { flexDirection: "row", flexShrink: 0 });
		actions.add(
			new TextRenderable(ctx, {
				content: styled([span("[a]ttach", "dim")]),
				wrapMode: "none",
				onMouseDown: () => attach(),
			}),
		);
		actions.add(
			new TextRenderable(ctx, {
				content: styled([span("[z] fold", "dim")]),
				wrapMode: "none",
				marginLeft: 2,
				onMouseDown: () => this.setFolded(true),
			}),
		);
		this.#caption.add(this.#nameLine);
		this.#caption.add(meta);
		this.#caption.add(actions);
		this.#expanded.add(this.#image);
		const link = fullResolutionLink(ctx, href, right);
		if (link) this.#expanded.add(link);
		this.#caption.visible = !options.inline;
		this.#expanded.add(this.#caption);

		this.#foldedText = `[▣ #${number} ${joined(name, dims(attachment))} ▸]`;
		this.#foldedContent = styled([span(this.#foldedText, "cyan")]);
		this.#foldedLine = new TextRenderable(ctx, {
			content: this.#foldedContent,
			maxWidth: "100%",
			textAlign: right ? "right" : "left",
			wrapMode: "none",
			flexShrink: 0,
			onMouseDown: () => this.setFolded(false),
		});
		this.add(this.#expanded);
		this.add(this.#foldedLine);
		this.refit(width);
		this.#show();
	}

	get folded(): boolean {
		return this.#folded;
	}

	canSelect(): boolean {
		return isVisible(this);
	}

	/** Whether it can fold (a decodable image). */
	get foldable(): boolean {
		return this.#expanded !== undefined;
	}

	/** Lay out again for a group inner width of `width` cells (after a resize). */
	refit(width: number): void {
		this.maxWidth = width;
		if (!this.#expanded || !this.#image || !this.#caption || !this.#source) return;
		const inner = Math.max(1, width - this.#indent);
		this.#caption.maxWidth = inner;
		this.#image.refit(this.#source, inner);
	}

	setFolded(value: boolean): void {
		if (!this.foldable || value === this.#folded) return;
		this.#folded = value;
		this.#show();
	}

	toggle(): void {
		this.setFolded(!this.#folded);
	}

	setSelected(value: boolean): void {
		this.#selected = value;
		this.#paintSelection();
	}

	#show(): void {
		if (this.#expanded) this.#expanded.visible = !this.#folded;
		if (this.#foldedLine) this.#foldedLine.visible = this.#folded;
		this.#paintSelection();
	}

	#paintSelection(): void {
		this.#nameLine.content = this.#selected && !this.#folded ? highlight(this.#nameText) : this.#nameContent;
		if (this.#foldedLine && this.#foldedContent)
			this.#foldedLine.content = this.#selected && this.#folded ? highlight(this.#foldedText) : this.#foldedContent;
	}
}

export type MarkdownImageOptions = {
	/** Decoded thumbnail from Thumbnails.get. Ephemeral Attachments are discarded by the caller immediately. */
	thumbnail: NativeImage;
	/** Natural image dimensions in pixels. */
	source: { readonly width: number; readonly height: number };
	/** Display-safe label for the folded chip (alt text or file name). */
	label: string;
	/** Verified local file path to open when the image is clicked. */
	path?: string;
	/** Open the image in the default viewer (like Markdown links) when clicked. */
	openLink?: (href: string) => void;
	/** Indentation in cells (e.g. inside lists or blockquotes). */
	indent?: number;
	/** Blank rows before the image. */
	marginTop?: number;
	/** Container inner width in cells. */
	width: number;
};

/** One ephemeral local image rendered inline from Markdown (no attachment number, persistence or reattach). */
export class MarkdownImage extends BoxRenderable implements Selectable {
	readonly openImage?: () => void;
	readonly name = "image";
	readonly #indent: number;
	readonly #source: { readonly width: number; readonly height: number };
	readonly #image: InlineImage;
	readonly #link: TextRenderable | undefined;
	readonly #foldedLine: TextRenderable;
	readonly #foldedContent: StyledText;
	readonly #foldedText: string;
	#folded = false;
	#selected = false;

	constructor(ctx: RenderContext, options: MarkdownImageOptions) {
		const indent = options.indent ?? 0;
		super(ctx, {
			flexDirection: "column",
			flexShrink: 0,
			maxWidth: options.width,
			alignSelf: "flex-start",
			...(indent ? { paddingLeft: indent } : {}),
			...(options.marginTop ? { marginTop: options.marginTop } : {}),
		});
		this.#indent = indent;
		const { path, openLink } = options;
		if (path) {
			const href = fileHref(path);
			this.#link = fullResolutionLink(ctx, href);
			if (openLink) this.openImage = () => openLink(href);
		}
		this.#source = options.source;
		this.#image = new InlineImage(
			ctx,
			{
				source: options.thumbnail,
				width: 1,
				height: 1,
				protocol: imageProtocol(),
				fit: "fill",
				flexShrink: 0,
				onMouseDown: event => {
					if (event.button !== 0 || event.modifiers.ctrl) return;
					event.preventDefault();
					event.stopPropagation();
					this.openImage?.();
				},
			},
			false,
		);
		const label = displaySafe(options.label, 48) || "image";
		this.#foldedText = `[▣ ${joined(label, `${options.source.width}×${options.source.height}`)} ▸]`;
		this.#foldedContent = styled([span(this.#foldedText, "cyan")]);
		this.#foldedLine = new TextRenderable(ctx, {
			content: this.#foldedContent,
			maxWidth: "100%",
			wrapMode: "none",
			flexShrink: 0,
			onMouseDown: () => this.setFolded(false),
		});
		this.add(this.#image);
		if (this.#link) this.add(this.#link);
		this.add(this.#foldedLine);
		this.refit(options.width);
		this.#show();
	}

	get folded(): boolean {
		return this.#folded;
	}

	canSelect(): boolean {
		return isVisible(this);
	}

	refit(width: number): void {
		this.maxWidth = width;
		this.#image.refit(this.#source, Math.max(1, width - this.#indent));
	}

	setFolded(value: boolean): void {
		if (value === this.#folded) return;
		this.#folded = value;
		this.#show();
	}

	toggle(): void {
		this.setFolded(!this.#folded);
	}

	setSelected(value: boolean): void {
		this.#selected = value;
		this.#paintSelection();
	}

	#show(): void {
		this.#image.visible = !this.#folded;
		if (this.#link) this.#link.visible = !this.#folded;
		this.#foldedLine.visible = this.#folded;
		this.#paintSelection();
	}

	#paintSelection(): void {
		this.#foldedLine.content = this.#selected && this.#folded ? highlight(this.#foldedText) : this.#foldedContent;
	}
}

/** Maximum distinct local image loads and rendered inline Markdown previews per message. */
export const MAX_MARKDOWN_IMAGES = 8;

export type ResolvedMarkdownImage = {
	readonly thumbnail: NativeImage;
	readonly source: { readonly width: number; readonly height: number };
	readonly label: string;
	readonly path: string;
};

/**
 * Create a per-message Markdown image resolver bound to `cwd` and `thumbnails`.
 * Caps load attempts and rendered previews per message, deduplicates repeated hrefs within the message,
 * passes each ephemeral Attachment straight to Thumbnails.get without cloning, and discards it immediately.
 */
export function markdownImageResolver(
	cwd: string,
	thumbnails: Thumbnails,
	loader: (href: string, cwd: string) => Attachment | undefined = loadLocalImage,
): (image: { readonly alt: string; readonly href: string }) => ResolvedMarkdownImage | undefined {
	const cache = new Map<
		string,
		{
			readonly thumbnail: NativeImage;
			readonly source: { readonly width: number; readonly height: number };
			readonly name: string;
			readonly path: string;
		} | null
	>();
	let attempts = 0;
	let previews = 0;
	return ({ alt, href }) => {
		if (previews >= MAX_MARKDOWN_IMAGES) return undefined;
		const key = href.trim();
		if (!key || /^(?:https?|mailto|data):/i.test(key)) return undefined;
		const cached = cache.get(key);
		if (cached !== undefined) {
			if (!cached) return undefined;
			previews++;
			return { thumbnail: cached.thumbnail, source: cached.source, label: alt || cached.name, path: cached.path };
		}
		if (attempts >= MAX_MARKDOWN_IMAGES) return undefined;
		attempts++;
		const attachment = loader(href, cwd);
		if (!attachment) {
			cache.set(key, null);
			return undefined;
		}
		const thumbnail = thumbnails.get(attachment);
		const width = attachment.width;
		const height = attachment.height;
		const name = attachment.name;
		const filePath = attachment.path;
		if (!(thumbnail instanceof NativeImage)) {
			cache.set(key, null);
			return undefined;
		}
		const resolved = {
			thumbnail,
			source: { width: width ?? thumbnail.width, height: height ?? thumbnail.height },
			name,
			path: filePath,
		};
		cache.set(key, resolved);
		previews++;
		return { thumbnail: resolved.thumbnail, source: resolved.source, label: alt || resolved.name, path: resolved.path };
	};
}

/** Where a pending attachment came from, for the tray: `pasted`, or the source's file name. */
function trayOrigin(attachment: Attachment): string {
	const source = attachment.source;
	if (!source) return "";
	if (source === "clipboard" || source === "paste") return "pasted";
	return displaySafe(path.basename(source), 22);
}

/** One pending attachment in the tray: a thumbnail + two-line caption for images, or a compact chip with `×` for files. */
export function trayItem(
	ctx: RenderContext,
	attachment: Attachment,
	n: number,
	thumbnails: Thumbnails,
	remove: () => void,
): BoxRenderable {
	const item = new BoxRenderable(ctx, { flexDirection: "row", flexShrink: 0, alignItems: "flex-start" });
	const name = displaySafe(attachment.name, 22);
	const thumbnail = thumbnailOf(attachment, thumbnails);
	if (!(thumbnail instanceof NativeImage)) {
		const isImage = attachment.kind === "image";
		item.add(
			new TextRenderable(ctx, {
				content: styled([
					span(isImage ? `▣ #${n} ` : `▤ #${n} `, isImage ? "cyan" : "blue"),
					span(isImage ? name : `${name} `, "text"),
				]),
				wrapMode: "none",
				flexShrink: 0,
			}),
		);
		if (!isImage) {
			item.add(
				new TextRenderable(ctx, {
					content: styled([span("×", "red")]),
					bg: COLORS.bg,
					wrapMode: "none",
					flexShrink: 0,
					onMouseDown: () => remove(),
				}),
			);
		}
		return item;
	}
	const source = { width: attachment.width ?? thumbnail.width, height: attachment.height ?? thumbnail.height };
	const { cols, rows } = fitCells(source.width, source.height, CHIP_IMAGE.cols, CHIP_IMAGE.rows, cellAspect(ctx));
	item.add(
		new ImageRenderable(ctx, {
			source: thumbnail,
			width: cols,
			height: rows,
			protocol: imageProtocol(),
			fit: "fit",
			flexShrink: 0,
		}),
	);
	const caption = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, marginLeft: 2 });
	caption.add(
		new TextRenderable(ctx, { content: styled([span(`#${n} `, "cyan"), span(name, "text")]), wrapMode: "none" }),
	);
	caption.add(
		new TextRenderable(ctx, {
			content: styled([span(joined(trayOrigin(attachment), dims(attachment)), "dim")]),
			wrapMode: "none",
		}),
	);
	item.add(caption);
	return item;
}
