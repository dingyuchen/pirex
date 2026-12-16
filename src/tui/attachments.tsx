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
import {
	type Accessor,
	batch,
	createComputed,
	createEffect,
	createMemo,
	createSignal,
	onCleanup,
	Show,
	untrack,
} from "solid-js";
import { displaySafe, formatBytes } from "../attachments.ts";
import type { Attachment } from "../domain.ts";
import { attempt, Effect, Result } from "../effect.ts";
import { cellAspect, cellPixels, fitCells, imageProtocol, type TerminalGeometry, type Thumbnails } from "../images.ts";
import { fileHref } from "./links.tsx";
import { loadLocalImage } from "./local-images.ts";
import { COLORS, isVisible, type Selectable } from "./style.ts";

/** Tray thumbnail, in cells. */
const CHIP_IMAGE = { cols: 10, rows: 3 } as const;

type ImageSize = { readonly width: number; readonly height: number };
const dims = (attachment: Attachment): string =>
	attachment.width && attachment.height ? `${attachment.width}×${attachment.height}` : "";
const joined = (...parts: string[]): string => parts.filter(Boolean).join(" · ");

function imageSize(attachment: Attachment, preview: NativeImage): ImageSize {
	return { width: attachment.width ?? preview.width, height: attachment.height ?? preview.height };
}

function createThumbnail(props: { attachment: Attachment; thumbnails: Thumbnails }) {
	const thumbnail = createMemo(() =>
		props.attachment.kind === "image" ? props.thumbnails.get(props.attachment) : undefined,
	);
	const image = () => {
		const preview = thumbnail();
		return preview instanceof NativeImage ? preview : undefined;
	};
	const previewFailure = () => {
		const result = thumbnail();
		return result && !(result instanceof NativeImage) ? displaySafe(result.message, 120) : undefined;
	};
	return { image, previewFailure };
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

type ImagePixels = ImageSize & { readonly right: boolean };
type ExactImageOptions = ImageRenderableOptions & { pixels?: ImagePixels | undefined };

/** Paint graphics at exact pixel dimensions in a whole-cell layout rectangle. */
class ExactImageRenderable extends ImageRenderable {
	#pixels: ExactImageOptions["pixels"];
	#padding: { source: NativeImage; key: string; image: NativeImage | undefined } | undefined;

	set pixels(value: ExactImageOptions["pixels"]) {
		this.#pixels = value;
		this.#padding?.image?.dispose();
		this.#padding = undefined;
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
				if (image !== this.#padding?.source || key !== this.#padding.key) {
					this.#padding?.image?.dispose();
					const padded = this.#pad(image, this.#pixels, boxWidth, boxHeight);
					this.#padding = { source: image, key, image: padded };
				}
				if (this.#padding.image) {
					image = this.#padding.image;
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
	#pad(image: NativeImage, pixels: ImagePixels, boxWidth: number, boxHeight: number) {
		const { width, height, right } = pixels;
		const extraWidth = Math.max(0, boxWidth - width);
		const bottom = Math.max(0, boxHeight - height);
		let resized: NativeImage | undefined;
		try {
			// Oversized canvases can exceed native image limits. Fall back to the original preview.
			return Result.getOrUndefined(
				attempt(() => {
					if (image.width !== width || image.height !== height)
						resized = image.resize({ width, height, kernel: "area" });
					return (resized ?? image).extend({
						...(right ? { left: extraWidth } : { right: extraWidth }),
						bottom,
						background: [0, 0, 0, 0],
					});
				}),
			);
		} finally {
			resized?.dispose();
		}
	}

	protected override destroySelf(): void {
		this.#padding?.image?.dispose();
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
		readonly frame: Parameters<CliRenderer["setFrameCallback"]>[0];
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
		const update = Effect.sync(() => {
			batch(() => {
				for (const observer of observers) observer();
			});
		});
		const frame = () => Effect.runPromise(update);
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
	return { width, folded, selected, bind, refit, foldable, setFolded: changeFold };
}

export type GraphicOptions = {
	/** Container inner width in cells. */
	readonly width: number;
	/** Indentation in cells (e.g. inside lists or blockquotes). */
	readonly indent?: number;
	/** Blank rows before the block. */
	readonly marginTop?: number;
	/** Dim styling (e.g. inside thinking/work or blockquotes). */
	readonly dim?: boolean;
	/** Called when foldability/graphics state changes so transcript selection can reconcile. */
	readonly onChange?: () => void;
};

/** Keep a foldable graphic in sync with terminal geometry, engine readiness and the current theme. */
export function createGraphic<T extends ImageSize & { image: NativeImage }>(
	props: GraphicOptions & { cache?: { ready: boolean; onReady(listener: () => void): () => void } },
	themeKey: () => string | undefined,
	render: (cell: ImageSize, maxCols: number) => T | "pending" | undefined,
) {
	const renderer = useRenderer();
	const renderState = observeRenderState(() => `${geometryKey(renderer)}:${props.cache?.ready}:${themeKey()}`);
	const state = createFoldableState(props, () => !!graphic(), renderState.sync);
	const maxCols = () => Math.max(1, state.width() - (props.indent ?? 0));
	const result = createMemo(() => {
		renderState.revision();
		const cell = cellPixels(renderer);
		const next = cell && render(cell, maxCols());
		if (!next || next === "pending") return next;
		// A sibling may evict this cache entry before Solid applies the image source.
		const image = next.image.retain();
		onCleanup(() => image.dispose());
		return { ...next, image };
	});
	const graphic = createMemo(() => {
		const next = result();
		return next === "pending" ? undefined : next;
	});
	createEffect(() => {
		if (result() === "pending" && props.cache) onCleanup(props.cache.onReady(renderState.refresh));
	});
	let wasGraphic = false;
	createEffect(() => {
		const active = !!graphic();
		if (active === wasGraphic) return;
		wasGraphic = active;
		untrack(() => props.onChange?.());
	});

	return { state, graphic, maxCols, revision: renderState.revision };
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
	const { image, previewFailure } = createThumbnail(props);
	const state = createFoldableState(props, () => !!image());
	const width = () => Math.max(1, state.width() - props.indent);
	const edge = () => (props.right ? "flex-end" : "flex-start");
	const align = () => (props.right ? "right" : "left");
	const tag = () => `#${props.number}`;
	const href = () => fileHref(attachment().path);
	const fileDetails = () => joined(attachment().mime, formatBytes(attachment().bytes));
	const caption = (picture: boolean) => {
		const prefix = () => `${picture ? "▣" : "▤"} ${tag()} `;
		return (
			<text maxWidth="100%" textAlign={align()} wrapMode="none" flexShrink={0}>
				<Show
					when={state.selected() && (!picture || !state.folded())}
					fallback={
						<>
							<span style={{ fg: picture ? COLORS.cyan : COLORS.blue }}>{prefix()}</span>
							<span style={{ fg: COLORS.text }}>{name()}</span>
							<Show when={!picture}>
								<span style={{ fg: COLORS.dim }}>{` · ${fileDetails()}`}</span>
								<Show when={previewFailure() !== undefined}>
									<span style={{ fg: COLORS.faint }}>{`  (no preview: ${previewFailure()})`}</span>
								</Show>
							</Show>
						</>
					}
				>
					<span style={{ fg: COLORS.bg, bg: COLORS.blue }}>
						{prefix() + (picture ? name() : joined(name(), fileDetails()))}
					</span>
				</Show>
			</text>
		);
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
			<Show when={image()} fallback={caption(false)}>
				{(preview: Accessor<NativeImage>) => (
					<>
						<box flexDirection="column" alignItems={edge()} flexShrink={0} visible={!state.folded()}>
							<InlineImage
								image={preview()}
								source={imageSize(attachment(), preview())}
								maxCols={width()}
								right={props.right}
							/>
							<FullResolutionLink href={href()} right={props.right} />
							<box flexDirection="column" alignItems={edge()} flexShrink={0} maxWidth={width()} visible={!props.inline}>
								{caption(true)}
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
						<FoldedImage state={state} right={props.right} label={`▣ ${tag()} ${joined(name(), dims(attachment()))}`} />
					</>
				)}
			</Show>
		</box>
	);
}

export function FoldedImage(props: {
	state: ReturnType<typeof createFoldableState>;
	label: string;
	right?: boolean;
	dim?: boolean;
	selectable?: boolean;
}) {
	const state = props.state;
	return (
		<text
			maxWidth="100%"
			textAlign={props.right ? "right" : "left"}
			wrapMode="none"
			flexShrink={0}
			selectable={props.selectable ?? true}
			visible={state.folded() && state.foldable()}
			onMouseDown={() => state.setFolded(false)}
		>
			<span
				style={{
					fg: state.selected() ? COLORS.bg : props.dim ? COLORS.dim : COLORS.cyan,
					bg: state.selected() ? COLORS.blue : undefined,
				}}
			>
				{`[${props.label} ▸]`}
			</span>
		</text>
	);
}

export type MarkdownImageOptions = Omit<ResolvedMarkdownImage, "path"> & {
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
	readonly label: string;
	readonly path: string | undefined;
}

/** One ephemeral local image preview in a Markdown document. */
export function MarkdownImage(props: MarkdownImageOptions & { itemRef?: (item: MarkdownImageView) => void }) {
	const state = createFoldableState(props, () => true);
	const href = () => (props.path ? fileHref(props.path) : "");
	const label = () => joined(displaySafe(props.label, 48) || "image", `${props.source.width}×${props.source.height}`);
	return (
		<box
			ref={box =>
				props.itemRef?.(
					Object.assign(
						state.bind(box, "image", "image"),
						{ label: props.label, path: props.path },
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
			<FoldedImage state={state} label={`▣ ${label()}`} />
		</box>
	);
}

/** Maximum distinct local image loads and rendered inline Markdown previews per message. */
export const MAX_MARKDOWN_IMAGES = 8;

export type ResolvedMarkdownImage = {
	readonly thumbnail: NativeImage;
	readonly source: ImageSize;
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
	const cache = new Map<string, ResolvedMarkdownImage | null>();
	let previews = 0;
	return ({ alt, href }) => {
		if (previews >= MAX_MARKDOWN_IMAGES) return undefined;
		const key = href.trim();
		if (!key || /^(?:https?|mailto|data):/i.test(key)) return undefined;
		let image = cache.get(key);
		if (image === undefined) {
			// Cache failed loads too. Each distinct key consumes one attempt.
			if (cache.size >= MAX_MARKDOWN_IMAGES) return undefined;
			const attachment = loader(href, cwd);
			const thumbnail = attachment && thumbnails.get(attachment);
			image =
				attachment && thumbnail instanceof NativeImage
					? { thumbnail, source: imageSize(attachment, thumbnail), label: attachment.name, path: attachment.path }
					: null;
			cache.set(key, image);
		}
		if (!image) return undefined;
		previews++;
		return { ...image, label: alt || image.label };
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
	const { image } = createThumbnail(props);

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
						const { width, height } = imageSize(attachment(), preview());
						return fitCells(width, height, CHIP_IMAGE.cols, CHIP_IMAGE.rows, cellAspect(renderer));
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
