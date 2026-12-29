// Safe, synchronous, ephemeral loader for local Markdown images inside the workspace (`cwd`).
//
// Nothing is persisted to disk and nothing is exposed to models: the returned Attachment carries verified image
// metadata and binds its verified bytes in memory so `Thumbnails.get(attachment)` decodes them directly without
// re-opening the file on disk.
import fs from "node:fs";
import path from "node:path";
import { imageInfo } from "@opentui/core";
import {
	IMAGE_EXTENSIONS,
	imageSize,
	isImageMime,
	LIMITS,
	safeName,
	sniffMime,
	type ImageMime,
} from "@/attachments.ts";
import type { Attachment } from "@/domain.ts";
import { attempt, Result } from "@/effect.ts";
import { errorCode, leavesDir, realPath } from "@/fsutil.ts";
import { bindEphemeralImage } from "@/images.ts";

const URI_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WIN_DRIVE = /^[a-zA-Z]:[\\/]/;
/** A network location. On Windows even looking one up contacts the server it names, with the user's credentials. */
const NETWORK_PATH = process.platform === "win32" ? /^[\\/]{2}/ : /^\/\//;
const CONTROL = /[\x00-\x1f\x7f]/;
const READ_CHUNK_BYTES = 64 * 1024;

const FORMAT_TO_MIME: Record<string, ImageMime> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

/** Whether any segment of a relative path names a `.pirex` state directory (case-insensitively for macOS/Windows). */
function hasPrivatePirexSegment(relativePath: string): boolean {
	return relativePath.split(/[\\/]/).some(segment => segment.toLowerCase() === ".pirex");
}

/** Whether `targetReal` is strictly inside `cwdReal` and does not traverse any `.pirex` directory. */
function isAllowedTarget(targetReal: string, cwdReal: string): boolean {
	const rel = path.relative(cwdReal, targetReal);
	if (!rel || leavesDir(rel)) return false;
	return !hasPrivatePirexSegment(rel);
}

/** Parse a local `file:` URL (empty host or `localhost` only) into a filesystem path, or undefined if disallowed. */
function parseLocalFileUrl(raw: string): string | undefined {
	// Require a slash after `file:` so malformed forms like `file:relative.png` are rejected.
	if (!/^file:\//i.test(raw)) return undefined;
	const url = URL.parse(raw);
	if (!url || url.protocol !== "file:") return undefined;
	if (url.username || url.password || url.port) return undefined;
	const host = url.hostname.toLowerCase();
	if (host !== "" && host !== "localhost") return undefined;
	const filePath = Result.getOrUndefined(attempt(() => Bun.fileURLToPath(url)));
	if (!filePath || CONTROL.test(filePath) || NETWORK_PATH.test(filePath)) return undefined;
	return filePath;
}

type Candidate = { readonly path: string; readonly isRelative: boolean };

/** Resolve `href` into one (or, for percent-encoded non-URL paths, up to two) candidate filesystem paths. */
function candidatePaths(href: string, cwdReal: string): Candidate[] | undefined {
	if (CONTROL.test(href)) return undefined;
	const raw = href.trim();
	if (!raw || NETWORK_PATH.test(raw)) return undefined;

	const isWinDrive = process.platform === "win32" && WIN_DRIVE.test(raw);
	if (!isWinDrive && URI_SCHEME.test(raw)) {
		const filePath = parseLocalFileUrl(raw);
		return filePath ? [{ path: filePath, isRelative: false }] : undefined;
	}

	const toCandidate = (spec: string): Candidate => {
		const absolute = path.isAbsolute(spec);
		return { path: absolute ? path.normalize(spec) : path.resolve(cwdReal, spec), isRelative: !absolute };
	};

	const candidates: Candidate[] = [toCandidate(raw)];
	if (raw.includes("%")) {
		// Malformed percent-encoding leaves only the literal path.
		attempt(() => {
			const decoded = decodeURIComponent(raw);
			if (decoded !== raw && !CONTROL.test(decoded) && !NETWORK_PATH.test(decoded)) {
				const decodedWinDrive = process.platform === "win32" && WIN_DRIVE.test(decoded);
				if (decodedWinDrive || !URI_SCHEME.test(decoded)) {
					candidates.push(toCandidate(decoded));
				}
			}
		});
	}
	return candidates;
}

/** Read at most `maxBytes` from an already-open file descriptor; returns undefined if empty or larger than `maxBytes`. */
function readFdBounded(fd: number, initialSize: number, maxBytes: number): Buffer | undefined {
	if (initialSize <= 0 || initialSize > maxBytes) return undefined;
	const first = Buffer.allocUnsafe(initialSize);
	let total = 0;
	while (total < initialSize) {
		const n = fs.readSync(fd, first, total, initialSize - total, total);
		if (n === 0) break;
		total += n;
	}
	if (total === 0) return undefined;
	if (total < initialSize) return first.subarray(0, total);

	// Check for concurrent growth past `initialSize`, still strictly capped at `maxBytes`.
	const chunks: Buffer[] = [first];
	for (;;) {
		const remaining = maxBytes - total;
		const toRead = Math.min(READ_CHUNK_BYTES, remaining + 1);
		const extra = Buffer.allocUnsafe(toRead);
		const n = fs.readSync(fd, extra, 0, toRead, total);
		if (n === 0) break;
		total += n;
		if (total > maxBytes) return undefined;
		chunks.push(extra.subarray(0, n));
	}
	return chunks.length === 1 ? first : Buffer.concat(chunks, total);
}

type LoadOutcome =
	| { readonly kind: "ok"; readonly attachment: Attachment }
	| { readonly kind: "not-found" | "rejected" };

function loadCandidate(candidate: Candidate, cwdAbs: string, cwdReal: string): LoadOutcome {
	// Lexical pre-checks: block relative traversal out of `cwdReal` and any lexical `.pirex` path before probing disk.
	if (candidate.isRelative) {
		const rel = path.relative(cwdReal, candidate.path);
		if (!rel || leavesDir(rel) || hasPrivatePirexSegment(rel)) return { kind: "rejected" };
	} else {
		const relFromAbs = path.relative(cwdAbs, candidate.path);
		if (!leavesDir(relFromAbs) && hasPrivatePirexSegment(relFromAbs)) return { kind: "rejected" };
		const relFromReal = path.relative(cwdReal, candidate.path);
		if (!leavesDir(relFromReal) && hasPrivatePirexSegment(relFromReal)) return { kind: "rejected" };
	}

	const resolved = attempt(() => realPath(candidate.path));
	if (Result.isFailure(resolved)) return { kind: errorCode(resolved.failure) === "ENOENT" ? "not-found" : "rejected" };
	const targetReal = resolved.success;

	if (!isAllowedTarget(targetReal, cwdReal)) return { kind: "rejected" };

	// Open the canonical (symlink-free) path with O_NOFOLLOW (defeats final-component symlink swap) and O_NONBLOCK
	// (prevents blocking on FIFOs/pipes before fstat confirms it is a regular file).
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
	const opened = attempt(() => fs.openSync(targetReal, flags));
	if (Result.isFailure(opened)) return { kind: errorCode(opened.failure) === "ENOENT" ? "not-found" : "rejected" };
	const fd = opened.success;

	let bytes: Buffer | undefined;
	try {
		bytes = Result.getOrUndefined(
			attempt(() => {
				const stat = fs.fstatSync(fd, { bigint: true });
				if (!stat.isFile()) return undefined;
				if (stat.size <= 0n || stat.size > BigInt(LIMITS.maxBytes)) return undefined;

				// Narrow intermediate-directory rename races: re-verify cwd and targetReal still resolve identically and match
				// the opened descriptor's device/inode.
				if (realPath(cwdAbs) !== cwdReal) return undefined;
				const verifiedReal = realPath(targetReal);
				if (verifiedReal !== targetReal || !isAllowedTarget(verifiedReal, cwdReal)) return undefined;
				const lstat = fs.lstatSync(targetReal, { bigint: true });
				if (!lstat.isFile() || lstat.dev !== stat.dev || lstat.ino !== stat.ino) return undefined;

				return readFdBounded(fd, Number(stat.size), LIMITS.maxBytes);
			}),
		);
		if (!bytes?.length) return { kind: "rejected" };
	} finally {
		fs.closeSync(fd);
	}

	const rawBase = path.basename(targetReal);
	const mime = sniffMime(bytes, rawBase);
	if (!isImageMime(mime)) return { kind: "rejected" };

	const headerSize = imageSize(bytes, mime);
	if (!headerSize || headerSize.width * headerSize.height > LIMITS.maxImagePixels) return { kind: "rejected" };

	const info = Result.getOrUndefined(attempt(() => imageInfo(bytes)));
	if (!info) return { kind: "rejected" };
	if (
		FORMAT_TO_MIME[info.format] !== mime ||
		info.width <= 0 ||
		info.height <= 0 ||
		info.width * info.height > LIMITS.maxImagePixels ||
		info.sourceWidth * info.sourceHeight > LIMITS.maxImagePixels
	) {
		return { kind: "rejected" };
	}

	let name = safeName(rawBase, "image");
	if (!path.extname(name)) name += IMAGE_EXTENSIONS[mime];
	const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	const attachment: Attachment = {
		kind: "image",
		name,
		path: targetReal,
		mime,
		bytes: bytes.length,
		sha256,
		width: info.width,
		height: info.height,
		source: targetReal,
	};
	bindEphemeralImage(attachment, bytes);
	return { kind: "ok", attachment };
}

/**
 * Safely load a local Markdown image referenced by `href` within `cwd` as an ephemeral `Attachment`.
 *
 * Accepts relative paths, absolute paths, and local `file:` URLs inside `cwd` only. Rejects remote URLs, traversal
 * outside `cwd`, symlink escapes, private `.pirex` run data, non-regular files, oversized files/dimensions, and
 * unsupported or malformed formats. Performs no disk writes; pass the returned `Attachment` directly (uncloned) to
 * `Thumbnails.get` so decoding uses the already-verified in-memory bytes.
 */
export function loadLocalImage(href: string, cwd: string): Attachment | undefined {
	if (!cwd || CONTROL.test(cwd)) return undefined;
	const cwdAbs = path.resolve(cwd);
	const cwdReal = Result.getOrUndefined(
		attempt(() => {
			const real = realPath(cwdAbs);
			return fs.statSync(real).isDirectory() ? real : undefined;
		}),
	);
	if (!cwdReal) return undefined;

	const candidates = candidatePaths(href, cwdReal);
	if (!candidates) return undefined;

	for (const candidate of candidates) {
		const outcome = loadCandidate(candidate, cwdAbs, cwdReal);
		if (outcome.kind === "ok") return outcome.attachment;
		if (outcome.kind === "rejected") return undefined;
	}
	return undefined;
}
