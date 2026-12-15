import path from "node:path";
import {
	type BoxRenderable,
	type CliRenderer,
	ImageRenderable,
	type ImageRenderableOptions,
	type ImageRenderProtocol,
	MAX_LINK_URL_BYTES,
	NativeImage,
	type OptimizedBuffer,
	type RenderContext,
	resolveImageRenderProtocol,
} from "@opentui/core";
import { extend, useRenderer } from "@opentui/solid";
import { type Accessor, batch, createComputed, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import { displaySafe, formatBytes } from "../attachments.js";
import type { Attachment } from "../domain.js";
import { cellAspect, cellPixels, fitCells, imageProtocol, type TerminalGeometry, type Thumbnails } from "../images.js";
import { fileHref } from "./links.js";
import { loadLocalImage } from "./local-images.js";
import { Spans } from "./rich-text.js";
import { COLORS, isVisible, type Selectable, type Span } from "./style.js";

/** Tray thumbnail, in cells. */
const CHIP_IMAGE = { cols: 10, rows: 3 } as const;

type ImageSize = { readonly width: number; readonly height: number };
const dims = (attachment: Attachment): string =>
	attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : "";
const joined = (...parts: string[]): string => parts.filter(Boolean).join(" · ");

/** The decoded thumbnail of an image attachment, or why there is none. */
function thumbnailOf(attachment: Attachment, thumbnails: Thumbnails): NativeImage | string | undefined {
	if (attachment.kind !== "image") return undefined;
	const thumbnail = thumbnails.get(attachment);
	return thumbnail instanceof NativeImage ? thumbnail : thumbnail.message;
}

/** Leave activation to the terminal so Rex can open the original on the viewing device. */
export function FullResolutionLink(props: { href: string; right?: boolean }) {
	return (
		<Show when={Buffer.byteLength(props.href) <= MAX_LINK_URL_BYTES}>
			<text maxWidth="100%" textAlign={props.right ? "right" : "left"} wrapMode="none" flexShrink={0}>
				<Show when={props.href} fallback={<span style={{ fg: COLORS.blue }}>↗ Open full resolution</span>}>
					<a href={props.href} style={{ fg: COLORS.blue, underline: true }}>
						↗ Open full resolution
					</a>
				</Show>
			</text>
		</Show>
	);
}

/** Highlight a label whose normal text comes from preformatted spans. */
export function SelectionText(props: { selected: boolean; label: string; spans: readonly Span[] }) {
	return (
		<Show when={props.selected} fallback={<Spans spans={props.spans} />}>
			<span style={{ fg: COLORS.bg, bg: COLORS.blue }}>{props.label}</span>
		</Show>
	);
}

type ExactImageOptions = ImageRenderableOptions & { pixels?: (ImageSize & { readonly right: boolean }) | undefined };

/** Paint graphics at exact pixel dimensions in a whole-cell layout rectangle. */
class ExactImageRenderable extends ImageRenderable {
	#pixels: ExactImageOptions["pixels"];
	#padded: NativeImage | undefined;
	#paddedSource: NativeImage | undefined;
	#paddedKey = "";

	set pixels(value: ExactImageOptions["pixels"]) {
		this.#pixels = value;
		this.#padded?.dispose();
		this.#padded = undefined;
		this.#paddedSource = undefined;
		this.#paddedKey = "";
		this.requestRender();
	}

	protected override renderSelf(buffer: OptimizedBuffer): void {
		if (!this.#pixels) {
			super.renderSelf(buffer);
			return;
		}
		let image = this.image;
		if (!image || this._paintWidth <= 0 || this._paintHeight <= 0) return;
		let { width, height, right } = this.#pixels;
		const cell = cellPixels(this._ctx);
		if (cell && this.effectiveProtocol === "kitty") {
			const boxWidth = Math.round(this._paintWidth * cell.width);
			const boxHeight = Math.round(this._paintHeight * cell.height);
			if (boxWidth > width || boxHeight > height) {
				const key = `${width}:${height}:${boxWidth}:${boxHeight}:${right}`;
				if (image !== this.#paddedSource || key !== this.#paddedKey) {
					this.#padded?.dispose();
					this.#padded = this.#pad(image, width, height, boxWidth, boxHeight, right);
					this.#paddedSource = image;
					this.#paddedKey = key;
				}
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
		right: boolean,
	): NativeImage | undefined {
		const extraWidth = Math.max(0, boxWidth - width);
		const bottom = Math.max(0, boxHeight - height);
		let resized: NativeImage | undefined;
		try {
			if (image.width !== width || image.height !== height) resized = image.resize({ width, height, kernel: "area" });
			return (resized ?? image).extend({
				...(right ? { left: extraWidth } : { right: extraWidth }),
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

declare module "@opentui/solid" {
	interface OpenTUIComponents {
		exact_image: new (ctx: RenderContext, options: ExactImageOptions) => ExactImageRenderable;
	}
}
extend({ exact_image: ExactImageRenderable });

const frameObservers = new WeakMap<
	CliRenderer,
	{
		readonly observers: Set<() => void>;
		readonly frame: () => Promise<void>;
	}
>();

/** Check late terminal replies before native layout and paint begin. */
export function observeRenderState(stateKey: () => string) {
	const renderer = useRenderer();
	const [revision, refresh] = createSignal(0);
	let key = untrack(stateKey);
	const sync = () => {
		const next = untrack(stateKey);
		if (next === key) return;
		key = next;
		refresh(value => value + 1);
	};

	let watch = frameObservers.get(renderer);
	if (!watch) {
		const observers = new Set<() => void>();
		const frame = async () => {
			batch(() => {
				for (const observer of observers) observer();
			});
		};
		watch = { observers, frame };
		frameObservers.set(renderer, watch);
		renderer.setFrameCallback(frame);
	}
	const { observers, frame } = watch;
	observers.add(sync);
	onCleanup(() => {
		observers.delete(sync);
		if (observers.size === 0) {
			renderer.removeFrameCallback(frame);
			frameObservers.delete(renderer);
		}
	});
	return { revision, refresh: () => refresh(value => value + 1), sync };
}

export function geometryKey({ terminalWidth, terminalHeight, resolution }: TerminalGeometry): string {
	return `${terminalWidth}:${terminalHeight}:${resolution?.width}:${resolution?.height}`;
}

export function InlineImage(props: {
	readonly image: NativeImage;
	readonly source: ImageSize;
	readonly maxCols: number;
	readonly protocol?: ImageRenderProtocol;
	readonly right?: boolean;
	readonly visible?: boolean;
	readonly onMouseDown?: () => void;
}) {
	const renderer = useRenderer();
	const protocol = () => props.protocol ?? imageProtocol();
	const effective = () => resolveImageRenderProtocol(protocol(), renderer.capabilities, !!cellPixels(renderer));
	const geometry = observeRenderState(() => `${geometryKey(renderer)}:${effective()}`);
	const size = createMemo(() => {
		geometry.revision();
		const { width, height } = props.source;
		const cell = effective() === "blocks" ? undefined : cellPixels(renderer);
		if (!cell) return { ...fitCells(width, height, props.maxCols, Infinity, cellAspect(renderer)), pixels: undefined };
		const pixelWidth = Math.max(1, Math.min(width, Math.floor(props.maxCols * cell.width)));
		const pixelHeight = Math.max(1, Math.round((height * pixelWidth) / width));
		return {
			cols: Math.min(props.maxCols, Math.ceil(pixelWidth / cell.width)),
			rows: Math.ceil(pixelHeight / cell.height),
			pixels: { width: pixelWidth, height: pixelHeight, right: props.right ?? false },
		};
	});
	return (
		<exact_image
			source={props.image}
			width={size().cols}
			height={size().rows}
			pixels={size().pixels}
			visible={props.visible ?? true}
			protocol={protocol()}
			fit="fill"
			flexShrink={0}
			onMouseDown={() => props.onMouseDown?.()}
		/>
	);
}

export interface FoldableView extends Selectable {
	readonly node: BoxRenderable;
	readonly scrollTarget: BoxRenderable;
	readonly folded: boolean;
	readonly foldable: boolean;
	refit(width: number): void;
	setFolded(value: boolean): void;
}

export function createRefitWidth(input: () => number, sync?: () => void) {
	const preferred = createMemo(() => Math.max(1, input()));
	const [width, setWidth] = createSignal(preferred());
	createComputed(() => setWidth(preferred()));
	const refit = (next: number) => {
		batch(() => {
			setWidth(Math.max(1, next));
			sync?.();
		});
	};
	return { width, refit };
}

export function createFoldableState(
	options: { readonly width: number; readonly folded?: boolean },
	foldable: () => boolean,
	sync?: () => void,
) {
	const [folded, setFolded] = createSignal(options.folded ?? false);
	const [selected, setSelected] = createSignal(false);
	const { width, refit } = createRefitWidth(() => options.width, sync);
	const changeFold = (value: boolean) => {
		if (foldable()) setFolded(value);
	};
	function bind<T extends string>(
		box: BoxRenderable,
		kind: T,
		name: string,
		canSelect = () => true,
	): FoldableView & { readonly kind: T } {
		return {
			kind,
			name,
			node: box,
			scrollTarget: box,
			get folded() {
				return foldable() && folded();
			},
			get foldable() {
				return foldable();
			},
			canSelect: () => canSelect() && !box.isDestroyed && isVisible(box),
			refit,
			setFolded: changeFold,
			toggle: () => changeFold(!folded()),
			setSelected,
		};
	}
	return { width, folded, selected, bind, refit, setFolded: changeFold };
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
	visible?: boolean;
	/** The group's inner width, in cells. */
	width: number;
	thumbnails: Thumbnails;
	/** Put this attachment in the tray. */
	attach: () => void;
	/** Open the image in the default viewer (like Markdown links) on Enter. */
	openLink?: (href: string) => void;
};

export interface TranscriptAttachmentView extends FoldableView {
	readonly kind: "attachment";
	readonly attachment: Attachment;
	readonly number: number;
}

/** A transcript file chip or an attachment preview with folding and reattach controls. */
export function TranscriptAttachment(
	props: TranscriptAttachmentOptions & {
		itemRef?: (item: TranscriptAttachmentView) => void;
	},
) {
	const attachment = () => props.attachment;
	const name = () => displaySafe(attachment().name, 48);
	const thumbnail = createMemo(() => thumbnailOf(attachment(), props.thumbnails));
	const image = () => {
		const preview = thumbnail();
		return preview instanceof NativeImage ? preview : undefined;
	};
	const state = createFoldableState(props, () => !!image());
	const width = () => Math.max(1, state.width() - props.indent);
	const edge = () => (props.right ? "flex-end" : "flex-start");
	const align = () => (props.right ? "right" : "left");
	const tag = () => `#${props.number}`;
	const href = () => fileHref(attachment().path);
	const fileDetails = () => joined(attachment().mime, formatBytes(attachment().bytes));
	const foldedText = () => `[▣ ${tag()} ${joined(name(), dims(attachment()))} ▸]`;
	const previewFailure = () => {
		const reason = thumbnail();
		return typeof reason === "string" ? displaySafe(reason, 120) : undefined;
	};

	return (
		<box
			ref={box => {
				const item = Object.assign(state.bind(box, "attachment", tag()), {
					attachment: props.attachment,
					number: props.number,
					...(image() && props.openLink ? { openImage: () => props.openLink?.(href()) } : {}),
				});
				props.itemRef?.(item);
			}}
			flexDirection="column"
			flexShrink={0}
			maxWidth={state.width()}
			visible={props.visible ?? true}
			alignSelf={edge()}
			paddingLeft={props.right ? 0 : props.indent}
			paddingRight={props.right ? props.indent : 0}
		>
			<Show
				when={image()}
				fallback={
					<text maxWidth="100%" textAlign={align()} wrapMode="none" flexShrink={0}>
						<Show
							when={state.selected()}
							fallback={
								<>
									<span style={{ fg: COLORS.blue }}>{`▤ ${tag()} `}</span>
									<span style={{ fg: COLORS.text }}>{name()}</span>
									<span style={{ fg: COLORS.dim }}>{` · ${fileDetails()}`}</span>
									<Show when={previewFailure() !== undefined}>
										<span style={{ fg: COLORS.faint }}>{`  (no preview: ${previewFailure()})`}</span>
									</Show>
								</>
							}
						>
							<span style={{ fg: COLORS.bg, bg: COLORS.blue }}>{`▤ ${tag()} ${joined(name(), fileDetails())}`}</span>
						</Show>
					</text>
				}
			>
				{(preview: Accessor<NativeImage>) => (
					<>
						<box flexDirection="column" alignItems={edge()} flexShrink={0} visible={!state.folded()}>
							<InlineImage
								image={preview()}
								source={{
									width: attachment().width ?? preview().width,
									height: attachment().height ?? preview().height,
								}}
								maxCols={width()}
								right={props.right}
							/>
							<FullResolutionLink href={href()} right={props.right} />
							<box flexDirection="column" alignItems={edge()} flexShrink={0} maxWidth={width()} visible={!props.inline}>
								<text maxWidth="100%" textAlign={align()} wrapMode="none" flexShrink={0}>
									<Show
										when={state.selected() && !state.folded()}
										fallback={
											<>
												<span style={{ fg: COLORS.cyan }}>{`▣ ${tag()} `}</span>
												<span style={{ fg: COLORS.text }}>{name()}</span>
											</>
										}
									>
										<span style={{ fg: COLORS.bg, bg: COLORS.blue }}>{`▣ ${tag()} ${name()}`}</span>
									</Show>
								</text>
								<text fg={COLORS.dim} maxWidth="100%" textAlign={align()} wrapMode="none" flexShrink={0}>
									{joined(dims(attachment()), formatBytes(attachment().bytes), displaySafe(props.origin))}
								</text>
								<box flexDirection="row" flexShrink={0}>
									<text fg={COLORS.dim} wrapMode="none" onMouseDown={() => props.attach()}>
										[a]ttach
									</text>
									<text fg={COLORS.dim} wrapMode="none" marginLeft={2} onMouseDown={() => state.setFolded(true)}>
										[z] fold
									</text>
								</box>
							</box>
						</box>
						<text
							maxWidth="100%"
							textAlign={align()}
							wrapMode="none"
							flexShrink={0}
							visible={state.folded()}
							onMouseDown={() => state.setFolded(false)}
						>
							<span
								style={{
									fg: state.selected() ? COLORS.bg : COLORS.cyan,
									bg: state.selected() ? COLORS.blue : undefined,
								}}
							>
								{foldedText()}
							</span>
						</text>
					</>
				)}
			</Show>
		</box>
	);
}

export type MarkdownImageOptions = {
	/** Decoded thumbnail from Thumbnails.get. Ephemeral Attachments are discarded by the caller immediately. */
	thumbnail: NativeImage;
	/** Natural image dimensions in pixels. */
	source: { readonly width: number; readonly height: number };
	/** Display-safe label for the folded chip (alt text or file name). */
	label: string;
	/** Verified local file path for the full-resolution link. */
	path?: string;
	/** Open the image in the default viewer (like Markdown links) on Enter. */
	openLink?: (href: string) => void;
	/** Indentation in cells (e.g. inside lists or blockquotes). */
	indent?: number;
	/** Blank rows before the image. */
	marginTop?: number;
	/** Container inner width in cells. */
	width: number;
};

export interface MarkdownImageView extends FoldableView {
	readonly kind: "image";
}

/** One ephemeral local image preview in a Markdown document. */
export function MarkdownImage(props: MarkdownImageOptions & { itemRef?: (item: MarkdownImageView) => void }) {
	const state = createFoldableState(props, () => true);
	const href = () => (props.path ? fileHref(props.path) : "");
	const foldedText = () => {
		const label = displaySafe(props.label, 48) || "image";
		return `[▣ ${joined(label, `${props.source.width}×${props.source.height}`)} ▸]`;
	};
	return (
		<box
			ref={box =>
				props.itemRef?.(
					Object.assign(
						state.bind(box, "image", "image"),
						props.path && props.openLink ? { openImage: () => props.openLink?.(href()) } : {},
					),
				)
			}
			flexDirection="column"
			flexShrink={0}
			maxWidth={state.width()}
			alignSelf="flex-start"
			paddingLeft={props.indent ?? 0}
			marginTop={props.marginTop ?? 0}
		>
			<InlineImage
				image={props.thumbnail}
				source={props.source}
				maxCols={Math.max(1, state.width() - (props.indent ?? 0))}
				visible={!state.folded()}
			/>
			<Show when={href() && !state.folded()}>
				<FullResolutionLink href={href()} />
			</Show>
			<text
				maxWidth="100%"
				wrapMode="none"
				flexShrink={0}
				visible={state.folded()}
				onMouseDown={() => state.setFolded(false)}
			>
				<span
					style={{ fg: state.selected() ? COLORS.bg : COLORS.cyan, bg: state.selected() ? COLORS.blue : undefined }}
				>
					{foldedText()}
				</span>
			</text>
		</box>
	);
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

/** One pending attachment, with a thumbnail for images and a remove control for files. */
export function TrayItem(props: {
	readonly attachment: Attachment;
	readonly number: number;
	readonly thumbnails: Thumbnails;
	readonly remove: () => void;
	readonly ref?: (node: BoxRenderable) => void;
}) {
	const renderer = useRenderer();
	const geometry = observeRenderState(() => geometryKey(renderer));
	const attachment = () => props.attachment;
	const name = () => displaySafe(attachment().name, 22);
	const isImage = () => attachment().kind === "image";
	const thumbnail = createMemo(() => thumbnailOf(attachment(), props.thumbnails));
	const image = () => {
		const preview = thumbnail();
		return preview instanceof NativeImage ? preview : undefined;
	};

	return (
		<box ref={node => props.ref?.(node)} flexDirection="row" flexShrink={0} alignItems="flex-start">
			<Show
				when={image()}
				fallback={
					<>
						<text wrapMode="none" flexShrink={0}>
							<span style={{ fg: isImage() ? COLORS.cyan : COLORS.blue }}>
								{`${isImage() ? "▣" : "▤"} #${props.number} `}
							</span>
							<span style={{ fg: COLORS.text }}>{isImage() ? name() : `${name()} `}</span>
						</text>
						<Show when={!isImage()}>
							<text fg={COLORS.red} bg={COLORS.bg} wrapMode="none" flexShrink={0} onMouseDown={() => props.remove()}>
								×
							</text>
						</Show>
					</>
				}
			>
				{(preview: Accessor<NativeImage>) => {
					const size = createMemo(() => {
						geometry.revision();
						return fitCells(
							attachment().width ?? preview().width,
							attachment().height ?? preview().height,
							CHIP_IMAGE.cols,
							CHIP_IMAGE.rows,
							cellAspect(renderer),
						);
					});
					return (
						<>
							<image
								source={preview()}
								width={size().cols}
								height={size().rows}
								protocol={imageProtocol()}
								fit="fit"
								flexShrink={0}
							/>
							<box flexDirection="column" flexShrink={0} marginLeft={2}>
								<text wrapMode="none">
									<span style={{ fg: COLORS.cyan }}>{`#${props.number} `}</span>
									<span style={{ fg: COLORS.text }}>{name()}</span>
								</text>
								<text fg={COLORS.dim} wrapMode="none">
									{joined(trayOrigin(attachment()), dims(attachment()))}
								</text>
							</box>
						</>
					);
				}}
			</Show>
		</box>
	);
}
