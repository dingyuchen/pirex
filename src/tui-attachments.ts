// Attachment views of the chat UI: the inline transcript view (expanded picture with a caption, or a one-line folded
// chip; files are always one line) and the item of the pending tray above the input (thumbnail with a `×`).
// Folding toggles `visible` on prebuilt renderables, so nothing is rebuilt.
import path from "node:path";
import { BoxRenderable, ImageRenderable, NativeImage, type RenderContext, type StyledText, TextRenderable } from "@opentui/core";
import { displaySafe, formatBytes } from "./attachments.js";
import type { Attachment } from "./domain.js";
import { cellAspect, effectiveProtocol, fitCells, imageProtocol, type Thumbnails } from "./images.js";
import { COLORS, highlight, isVisible, type Selectable, span, styled } from "./tui-style.js";

/** Largest inline picture, and the tray thumbnail, in cells. */
const PICTURE = { cols: 40, rows: 8 } as const;
const CHIP_IMAGE = { cols: 10, rows: 3 } as const;
/** Width taken beside the picture by the caption column (and its gap). */
const CAPTION_COLS = 26;
const MIN_PICTURE_COLS = 12;

const dims = (attachment: Attachment): string =>
	attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : "";
const joined = (...parts: string[]): string => parts.filter(Boolean).join(" · ");

/** The decoded thumbnail of an image attachment, or why there is none (always a reason for files). */
function thumbnailOf(attachment: Attachment, thumbnails: Thumbnails): NativeImage | string | undefined {
	if (attachment.kind !== "image") return undefined;
	const thumbnail = thumbnails.get(attachment);
	return thumbnail instanceof NativeImage ? thumbnail : thumbnail.message;
}

export type TranscriptAttachmentOptions = {
	attachment: Attachment;
	number: number;
	/** `pasted`, `from tool`, `from agent`, `from <childId>`, a file name, or "". */
	origin: string;
	/** Your side: caption left of the picture, aligned right. */
	right: boolean;
	/** Cells before the view (for a tool's media). */
	indent: number;
	folded: boolean;
	/** The group's inner width, in cells. */
	width: number;
	thumbnails: Thumbnails;
	/** Put this attachment in the tray. */
	attach: () => void;
};

/** One attachment in the transcript: expanded or folded for a decodable image, one line for anything else. */
export class TranscriptAttachment extends BoxRenderable implements Selectable {
	readonly attachment: Attachment;
	readonly number: number;
	readonly name: string;
	#ctx: RenderContext;
	#right: boolean;
	#indent: number;
	#folded: boolean;
	#selected = false;
	#source: { width: number; height: number } | undefined;
	#expanded: BoxRenderable | undefined;
	#image: ImageRenderable | undefined;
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
		this.#ctx = ctx;
		this.attachment = attachment;
		this.number = number;
		this.name = `#${number}`;
		this.#right = right;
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
			this.#nameLine = new TextRenderable(ctx, { content: this.#nameContent, maxWidth: "100%", textAlign: right ? "right" : "left", wrapMode: "none", flexShrink: 0 });
			this.add(this.#nameLine);
			return;
		}

		this.#folded = folded;
		this.#source = { width: attachment.width ?? thumbnail.width, height: attachment.height ?? thumbnail.height };
		this.#expanded = new BoxRenderable(ctx, { flexShrink: 0 });
		this.#image = new ImageRenderable(ctx, {
			source: thumbnail,
			width: 1,
			height: 1,
			protocol: imageProtocol(),
			fit: "fit",
			flexShrink: 0,
			onMouseDown: () => this.setFolded(true),
		});
		this.#caption = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
		this.#nameText = `▣ #${number} ${name}`;
		this.#nameContent = styled([span(`▣ #${number} `, "cyan"), span(name, "text")]);
		this.#nameLine = new TextRenderable(ctx, { content: this.#nameContent, maxWidth: "100%", textAlign: right ? "right" : "left", wrapMode: "none", flexShrink: 0 });
		const meta = new TextRenderable(ctx, {
			maxWidth: "100%", textAlign: right ? "right" : "left",
			content: styled([span(joined(dims(attachment), formatBytes(attachment.bytes), displaySafe(origin)), "dim")]),
			wrapMode: "none",
			flexShrink: 0,
		});
		const actions = new BoxRenderable(ctx, { flexDirection: "row", flexShrink: 0 });
		actions.add(new TextRenderable(ctx, { content: styled([span("[a]ttach", "dim")]), wrapMode: "none", onMouseDown: () => attach() }));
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
		this.#expanded.add(this.#caption);

		this.#foldedText = `[▣ #${number} ${joined(name, dims(attachment))} ▸]`;
		this.#foldedContent = styled([span(this.#foldedText, "cyan")]);
		this.#foldedLine = new TextRenderable(ctx, {
			content: this.#foldedContent, maxWidth: "100%", textAlign: right ? "right" : "left",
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
		const narrow = inner - CAPTION_COLS < MIN_PICTURE_COLS;
		const maxCols = Math.max(1, Math.min(PICTURE.cols, narrow ? inner : inner - CAPTION_COLS));
		const { cols, rows } = fitCells(this.#source.width, this.#source.height, maxCols, PICTURE.rows, cellAspect(this.#ctx));
		this.#caption.maxWidth = narrow ? inner : inner - cols - 2;
		this.#image.width = cols;
		this.#image.height = rows;
		const edge = this.#right ? "flex-end" : "flex-start";
		if (narrow) {
			this.#expanded.flexDirection = "column";
			this.#expanded.alignItems = edge;
			this.#caption.alignItems = edge;
			this.#caption.marginLeft = 0;
			this.#caption.marginRight = 0;
		} else {
			this.#expanded.flexDirection = this.#right ? "row-reverse" : "row";
			this.#expanded.alignItems = "flex-end";
			this.#caption.alignItems = edge;
			this.#caption.marginLeft = this.#right ? 0 : 2;
			this.#caption.marginRight = this.#right ? 2 : 0;
		}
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

/** Where a pending attachment came from, for the tray: `pasted`, or the source's file name. */
function trayOrigin(attachment: Attachment): string {
	const source = attachment.source;
	if (!source) return "";
	if (source === "clipboard" || source === "paste") return "pasted";
	return displaySafe(path.basename(source), 22);
}

/** One pending attachment in the tray: a thumbnail with a clickable `×`, and a two-line caption (or one line). */
export function trayItem(ctx: RenderContext, attachment: Attachment, n: number, thumbnails: Thumbnails, remove: () => void): BoxRenderable {
	const item = new BoxRenderable(ctx, { flexDirection: "row", flexShrink: 0, alignItems: "flex-start" });
	const name = displaySafe(attachment.name, 22);
	const cross = (absolute: boolean): TextRenderable =>
		new TextRenderable(ctx, {
			content: styled([span("×", "red")]),
			bg: COLORS.bg,
			wrapMode: "none",
			flexShrink: 0,
			...(absolute ? { position: "absolute" as const, top: 0, right: 0, zIndex: 1 } : {}),
			onMouseDown: () => remove(),
		});
	const thumbnail = thumbnailOf(attachment, thumbnails);
	if (!(thumbnail instanceof NativeImage)) {
		item.add(
			new TextRenderable(ctx, {
				content: styled([span(`▤ #${n} `, "blue"), span(`${name} `, "text")]),
				wrapMode: "none",
				flexShrink: 0,
			}),
		);
		item.add(cross(false));
		return item;
	}
	const source = { width: attachment.width ?? thumbnail.width, height: attachment.height ?? thumbnail.height };
	const { cols, rows } = fitCells(source.width, source.height, CHIP_IMAGE.cols, CHIP_IMAGE.rows, cellAspect(ctx));
	const blocks = effectiveProtocol(ctx) === "blocks";
	const wrapper = new BoxRenderable(ctx, { position: "relative", width: blocks ? cols : cols + 1, height: rows, flexShrink: 0 });
	wrapper.add(new ImageRenderable(ctx, { source: thumbnail, width: cols, height: rows, protocol: imageProtocol(), fit: "fit", flexShrink: 0 }));
	wrapper.add(cross(true));
	item.add(wrapper);
	const caption = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, marginLeft: 2 });
	caption.add(new TextRenderable(ctx, { content: styled([span(`#${n} `, "cyan"), span(name, "text")]), wrapMode: "none" }));
	caption.add(new TextRenderable(ctx, { content: styled([span(joined(trayOrigin(attachment), dims(attachment)), "dim")]), wrapMode: "none" }));
	item.add(caption);
	return item;
}
