// Attachments: files and images that go with a message. The person attaches them in the composer (a path, a pasted
// path or drag-and-drop, or a clipboard screenshot); `pirex run --attach` attaches them to the task; the parent passes
// them on with `delegate`; and agents send images back (ACP image blocks, Claude image blocks, Codex image views).
//
// Every attachment is copied into the conversation's own `attachments/` directory (beside its transcript) before it is
// used, so what was sent is what was recorded, and a reopened pane shows it again even if the original moved. Copies
// are named by content hash, so attaching the same file twice stores it once.
//
// Boundaries, all enforced here:
//   - only regular files (symlinks are followed; directories, devices, FIFOs and sockets are refused);
//   - at most LIMITS.maxBytes per file, checked on the opened file descriptor, and LIMITS.maxPerMessage per message;
//   - the type is sniffed from the content (magic numbers, UTF-8 validity), never trusted from the name;
//   - images are PNG, JPEG, GIF or WebP whose header gives a size within LIMITS.maxImagePixels. Anything else is a file;
//   - names are reduced to a base name without control or bidi characters before they are stored or shown.
// Pixels are never decoded here: images.ts decodes them for previews, under the same limits.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attempt, Result } from "./effect.ts";
import { isWithin, randomHex, renameOver } from "./fsutil.ts";
import type { Attachment, RunManifest } from "./domain.ts";

export const attachmentsDir = (transcript: string): string => path.join(path.dirname(transcript), "attachments");

export const LIMITS = {
	/** Largest file attached (20 MiB). */
	maxBytes: 20 * 1024 * 1024,
	/** Most attachments on one message. */
	maxPerMessage: 10,
	/** Largest image, in pixels (width × height), that is treated as an image (and decoded for a preview). */
	maxImagePixels: 50_000_000,
	/** Text files up to this size are sent to the agent inline, as text; larger ones by path only. */
	maxInlineText: 256 * 1024,
	/** Most images an agent sends back that a child's result carries to the parent. */
	maxResultImages: 4,
} as const;

/** Image types Pirex previews and sends as images. */
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageMime = (typeof IMAGE_MIMES)[number];
export const isImageMime = (mime: string): mime is ImageMime => (IMAGE_MIMES as readonly string[]).includes(mime);
export const IMAGE_EXTENSIONS: Record<ImageMime, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

export class AttachmentError extends Error {}

/** `1.2 MB`, `340 KB`, `12 B`. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Control characters (C0, DEL, C1) and the bidi controls that can make a name display as something else.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;

/** `text` without control or bidi characters, clipped to `max`: safe to put on a terminal. */
export function displaySafe(text: string, max = 80): string {
	const clean = text.replace(UNSAFE, "?");
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** A name to store and show: the base name, display-safe, without separators; `fallback` when nothing is left. */
export function safeName(name: string, fallback = "attachment"): string {
	const base = path.basename(name.replace(/\\/g, "/")).replace(UNSAFE, "").replace(/[/:]/g, "_").trim();
	const clipped = base.slice(-120);
	return clipped && clipped !== "." && clipped !== ".." ? clipped : fallback;
}

// ── content sniffing ───────────────────────────────────────────────────────────────────────────────────────────────

const startsWith = (bytes: Uint8Array, ...prefix: number[]): boolean => prefix.every((byte, i) => bytes[i] === byte);
const ascii = (bytes: Uint8Array, at: number, text: string): boolean =>
	[...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));

function imageMime(bytes: Uint8Array): ImageMime | undefined {
	if (startsWith(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (startsWith(bytes, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (ascii(bytes, 0, "GIF87a") || ascii(bytes, 0, "GIF89a")) return "image/gif";
	if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP")) return "image/webp";
	return undefined;
}

const TEXT_TYPES: Record<string, string> = {
	".md": "text/markdown",
	".markdown": "text/markdown",
	".json": "application/json",
	".csv": "text/csv",
	".html": "text/html",
	".htm": "text/html",
	".xml": "application/xml",
	".svg": "image/svg+xml",
	".yaml": "text/yaml",
	".yml": "text/yaml",
};

function isUtf8Text(bytes: Uint8Array): boolean {
	if (bytes.includes(0)) return false;
	return Result.isSuccess(attempt(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

/** The MIME type of `bytes`, from their content (`name` only refines the kind of text). */
export function sniffMime(bytes: Uint8Array, name: string): string {
	const image = imageMime(bytes);
	if (image) return image;
	if (ascii(bytes, 0, "%PDF-")) return "application/pdf";
	if (isUtf8Text(bytes)) return TEXT_TYPES[path.extname(name).toLowerCase()] ?? "text/plain";
	return "application/octet-stream";
}

/** Whether an attachment of this type can be sent to an agent as text. */
export const isTextMime = (mime: string): boolean =>
	mime.startsWith("text/") || mime === "application/json" || mime === "application/xml" || mime === "image/svg+xml";

// ── image headers ──────────────────────────────────────────────────────────────────────────────────────────────────

const u16be = (b: Uint8Array, i: number): number => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
const u16le = (b: Uint8Array, i: number): number => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, i: number): number => u16le(b, i) | ((b[i + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, i: number): number => ((u16be(b, i) << 16) >>> 0) + u16be(b, i + 2);

/** Width and height from an image's header, without decoding it; undefined when the header is not readable. */
export function imageSize(bytes: Uint8Array, mime: ImageMime): { width: number; height: number } | undefined {
	let size: { width: number; height: number } | undefined;
	switch (mime) {
		case "image/png":
			if (ascii(bytes, 12, "IHDR")) size = { width: u32be(bytes, 16), height: u32be(bytes, 20) };
			break;
		case "image/gif":
			if (bytes.length >= 10) size = { width: u16le(bytes, 6), height: u16le(bytes, 8) };
			break;
		case "image/webp":
			if (ascii(bytes, 12, "VP8 ") && bytes.length >= 30)
				size = { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
			else if (ascii(bytes, 12, "VP8L") && bytes.length >= 25) {
				const bits = (bytes[21] ?? 0) | ((bytes[22] ?? 0) << 8) | ((bytes[23] ?? 0) << 16) | ((bytes[24] ?? 0) << 24);
				size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
			} else if (ascii(bytes, 12, "VP8X") && bytes.length >= 30)
				size = { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
			break;
		case "image/jpeg": {
			// Walk the segments to the first start-of-frame marker (SOF0-SOF15, except DHT, JPG and DAC).
			let i = 2;
			while (i + 9 < bytes.length) {
				if (bytes[i] !== 0xff) return undefined;
				const marker = bytes[i + 1] ?? 0;
				if (marker === 0xff) {
					i++;
					continue;
				}
				if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) {
					i += 2;
					continue;
				}
				if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
					size = { width: u16be(bytes, i + 7), height: u16be(bytes, i + 5) };
					break;
				}
				i += 2 + u16be(bytes, i + 2);
			}
			break;
		}
	}
	return size && size.width > 0 && size.height > 0 ? size : undefined;
}

// ── importing ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** On Windows a backslash separates directories, so it never escapes the character after it. */
const WINDOWS = process.platform === "win32";

/**
 * The file a person or agent named: surrounding quotes removed, `file://` URLs and `~/` expanded, shell-escaped spaces
 * (as terminals paste dragged files) unescaped when the escaped form does not exist, relative to `cwd`.
 */
export function resolveAttachmentPath(spec: string, cwd: string): string {
	let p = spec.trim();
	if (p.length >= 2 && ((p.startsWith("'") && p.endsWith("'")) || (p.startsWith('"') && p.endsWith('"'))))
		p = p.slice(1, -1);
	if (p.startsWith("file://")) p = Bun.fileURLToPath(p);
	if (p === "~" || p.startsWith("~/") || (WINDOWS && p.startsWith("~\\"))) p = path.join(os.homedir(), p.slice(1));
	const resolved = path.resolve(cwd, p);
	if (!WINDOWS && !fs.existsSync(resolved) && /\\./.test(p)) return path.resolve(cwd, p.replace(/\\(.)/g, "$1"));
	return resolved;
}

/** Pirex tools that import attachments run without a permission prompt. */
export function checkToolPath(spec: string, runDir: string, run: RunManifest, workspace = run.workspace): void {
	if (run.access !== "supervised") return;
	const file = resolveAttachmentPath(spec, workspace);
	if (!isWithin(file, workspace) && !isWithin(file, run.workspace) && !isWithin(file, runDir)) {
		throw new Error(
			`${path.basename(file)} is outside the workspace; under supervised access only workspace files and the user's attachments can be passed on`,
		);
	}
}

/** Read a regular file of at most LIMITS.maxBytes, checked on the open descriptor (no swap between check and read). */
function readBounded(file: string): Buffer {
	const opened = attempt(() => fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)));
	if (Result.isFailure(opened)) {
		const error = opened.failure;
		const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
		throw new AttachmentError(
			code === "ENOENT"
				? `no such file: ${displaySafe(file)}`
				: `cannot open ${displaySafe(file)} (${code || "error"})`,
		);
	}
	const fd = opened.success;
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) throw new AttachmentError(`${displaySafe(file)} is not a regular file`);
		if (stat.size > LIMITS.maxBytes) {
			throw new AttachmentError(
				`${displaySafe(path.basename(file))} is ${formatBytes(stat.size)}; Pirex attaches files up to ${formatBytes(LIMITS.maxBytes)}`,
			);
		}
		const buffer = Buffer.alloc(stat.size);
		let read = 0;
		while (read < stat.size) {
			const n = fs.readSync(fd, buffer, read, stat.size - read, read);
			if (n === 0) break;
			read += n;
		}
		return buffer.subarray(0, read);
	} finally {
		fs.closeSync(fd);
	}
}

/** Store `bytes` in `storeDir` (by content hash) and describe them. */
export function importBytes(
	bytes: Uint8Array,
	storeDir: string,
	{ name, source, imageOnly }: { name: string; source?: string | undefined; imageOnly?: boolean | undefined },
): Attachment {
	if (bytes.length > LIMITS.maxBytes) {
		throw new AttachmentError(
			`${displaySafe(name)} is ${formatBytes(bytes.length)}; Pirex attaches files up to ${formatBytes(LIMITS.maxBytes)}`,
		);
	}
	if (bytes.length === 0) throw new AttachmentError(`${displaySafe(name)} is empty`);
	const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	const mime = sniffMime(bytes, name);
	// A stored copy attached again (the parent passing its attachment to a child) keeps its own name.
	const copy = /^([0-9a-f]{16})-(.+)$/.exec(name);
	let stored = safeName(copy && copy[1] === sha256.slice(0, 16) && copy[2] ? copy[2] : name);
	// Give a nameless image (a clipboard screenshot, an agent's image) its proper extension.
	if (isImageMime(mime) && !path.extname(stored)) stored += IMAGE_EXTENSIONS[mime];
	const size = isImageMime(mime) ? imageSize(bytes, mime) : undefined;
	const image = size !== undefined && size.width * size.height <= LIMITS.maxImagePixels;
	if (imageOnly && !image) throw new AttachmentError("expected a PNG, JPEG, GIF or WebP within the image limits");
	const file = path.join(storeDir, `${sha256.slice(0, 16)}-${stored}`);
	if (!fs.existsSync(file)) {
		fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
		const tmp = `${file}.${process.pid}.${randomHex(4)}.tmp`;
		fs.writeFileSync(tmp, bytes, { mode: 0o600 });
		renameOver(tmp, file);
	}
	return {
		kind: image ? "image" : "file",
		name: stored,
		path: file,
		mime,
		bytes: bytes.length,
		sha256,
		...(image ? size : {}),
		...(source ? { source } : {}),
	};
}

/** Copy the file `spec` names (see resolveAttachmentPath) into `storeDir` and describe it. */
export function importFile(
	spec: string,
	storeDir: string,
	{ cwd = process.cwd(), source, imageOnly }: { cwd?: string; source?: string; imageOnly?: boolean } = {},
): Attachment {
	const file = resolveAttachmentPath(spec, cwd);
	return importBytes(readBounded(file), storeDir, { name: path.basename(file), source: source ?? file, imageOnly });
}

/** Bytes from base64 an agent sent, or undefined when they would exceed LIMITS.maxBytes (they are then not decoded). */
export function decodeBase64(data: string): Buffer | undefined {
	if (!data || data.length > Math.ceil(LIMITS.maxBytes / 3) * 4 + 4) return undefined;
	const bytes = Buffer.from(data, "base64");
	return bytes.length ? bytes : undefined;
}

/** Re-read a stored attachment for sending, checking it is still what was recorded. */
export function readAttachment(attachment: Attachment): Buffer {
	const bytes = readBounded(attachment.path);
	if (bytes.length !== attachment.bytes)
		throw new AttachmentError(`${displaySafe(attachment.name)} changed since it was attached`);
	return bytes;
}

/** A stored text attachment's content, when it is small enough to send inline. */
export function inlineText(attachment: Attachment): string | undefined {
	if (attachment.kind !== "file" || !isTextMime(attachment.mime) || attachment.bytes > LIMITS.maxInlineText)
		return undefined;
	return Result.getOrUndefined(attempt(() => readAttachment(attachment).toString("utf8")));
}

/** A one-line description of an attachment for people: `shot.png · 1280×800 · 412 KB`. */
export function describeAttachment(attachment: Attachment): string {
	const dims = attachment.width && attachment.height ? `${attachment.width}×${attachment.height} · ` : "";
	const type = attachment.kind === "image" ? "" : `${attachment.mime} · `;
	return `${displaySafe(attachment.name, 48)} · ${dims}${type}${formatBytes(attachment.bytes)}`;
}

/**
 * The note that goes with an attachment in the text an agent receives, so it knows the attachment's name and where
 * Pirex keeps it (an agent can open it there, or pass it on with `delegate`).
 */
export function attachmentNotes(attachments: readonly Attachment[]): string {
	return attachments
		.map((a, i) => {
			const dims = a.width && a.height ? `, ${a.width}x${a.height}` : "";
			return `[Attachment ${i + 1}: ${a.kind} "${displaySafe(a.name, 120)}" (${a.mime}${dims}, ${formatBytes(a.bytes)}) saved at ${a.path}]`;
		})
		.join("\n");
}

/** The text an agent receives for a message with attachments: the message, then a note per attachment. */
export const textWithNotes = (text: string, attachments: readonly Attachment[]): string =>
	attachments.length ? [text.trim(), attachmentNotes(attachments)].filter(Boolean).join("\n\n") : text;

/**
 * Words split as a shell would: whitespace separates, quotes group, a backslash escapes. Undefined when a quote is open.
 * On Windows a backslash is an ordinary character, and a quote inside a word (`C:\Users\O'Neil`) is too.
 */
export function shellWords(text: string): string[] | undefined {
	const words: string[] = [];
	let current: string | undefined;
	let quote: "'" | '"' | undefined;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i] ?? "";
		if (quote) {
			if (ch === quote) quote = undefined;
			else current += ch;
		} else if (/\s/.test(ch)) {
			if (current !== undefined) words.push(current);
			current = undefined;
		} else {
			const opens = !WINDOWS || current === undefined;
			current ??= "";
			if (opens && (ch === "'" || ch === '"')) quote = ch;
			else current += !WINDOWS && ch === "\\" && i + 1 < text.length ? text[++i] : ch;
		}
	}
	if (quote) return undefined;
	if (current !== undefined) words.push(current);
	return words;
}

/** How a pasted path starts. A Windows network path is left as text: looking at it would contact the server it names. */
const PATH_START = WINDOWS ? /^(file:\/\/\/|~[\\/]|[a-z]:[\\/]|\.{1,2}[\\/])/i : /^(file:\/\/|~\/|\/|\.{1,2}\/)/;

/**
 * The files a paste names, when it is nothing but paths to existing regular files (one per line, or separated by
 * spaces with shell quoting or escaping, as terminals paste dragged files); undefined for ordinary text.
 */
export function pastedPaths(text: string, cwd: string): string[] | undefined {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 8192) return undefined;
	const tokens = shellWords(trimmed);
	if (!tokens?.length || tokens.length > LIMITS.maxPerMessage) return undefined;
	const files: string[] = [];
	for (const token of tokens) {
		if (!PATH_START.test(token)) return undefined;
		const resolved = attempt(() => resolveAttachmentPath(token, cwd));
		if (Result.isFailure(resolved)) return undefined;
		const file = resolved.success;
		// `file:////server/share` names a network path too, once it is decoded.
		if (WINDOWS && token.startsWith("file:") && /^[\\/]{2}/.test(file)) return undefined;
		if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
		files.push(file);
	}
	return files;
}
