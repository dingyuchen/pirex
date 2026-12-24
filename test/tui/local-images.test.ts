// Safe local Markdown image loader: path/URL rules, workspace containment, .pirex isolation, bounds, and Thumbnails.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { compile } from "@earendil-works/pi-schema";
import { NativeImage } from "@opentui/core";
import { LIMITS } from "@/attachments.ts";
import { AttachmentSchema } from "@/domain.ts";
import { CACHE_MAX, Thumbnails } from "@/images.ts";
import { loadLocalImage } from "@/tui/local-images.ts";
import { encodePng, redOverBlue } from "../fixtures/png.ts";
import { linkDir, linkFile, makeFifo, WINDOWS } from "../fixtures/platform.ts";

const attachmentValidator = compile(AttachmentSchema);

// Valid minimal decodable 1x1 JPEG, GIF and WebP fixtures.
const VALID_JPEG = Buffer.from(
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
	"base64",
);
const VALID_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const VALID_WEBP = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");

let root = "";
let cwd = "";
let sibling = "";
let outside = "";
let png40x20: Buffer;

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "pirex-local-images-"));
	cwd = path.join(root, "ws");
	sibling = path.join(root, "ws-evil");
	outside = path.join(root, "outside");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(sibling, { recursive: true });
	fs.mkdirSync(outside, { recursive: true });
	png40x20 = redOverBlue(40, 20);
});

afterAll(() => {
	// Restore permissions in case any read-only test failed partway through.
	const roDir = path.join(root, "readonly-ws");
	if (fs.existsSync(roDir)) fs.chmodSync(roDir, 0o755);
	fs.rmSync(root, { recursive: true, force: true });
});

const write = (base: string, rel: string, data: string | Uint8Array): string => {
	const file = path.join(base, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, data);
	return file;
};

test("loads relative, absolute and local file URLs inside cwd across PNG, JPEG, GIF and WebP", () => {
	const shot = write(cwd, "shot.png", png40x20);
	const nested = write(cwd, "sub/dir/nested.png", png40x20);
	const dotdotName = write(cwd, "..notes.png", png40x20);
	const spaced = write(cwd, "dir with space/my shot.png", png40x20);
	const literalPct = write(cwd, "100%20real.png", png40x20);
	// A colon in a Windows file name names a stream of the file before it.
	const colonName = write(cwd, WINDOWS ? "12-30.png" : "12:30.png", png40x20);
	const subColon = write(cwd, WINDOWS ? "sub/a-b.png" : "sub/a:b.png", png40x20);
	const noExt = write(cwd, "raw-image", png40x20);
	const wrongExt = write(cwd, "disguised.data", png40x20);
	const jpg = write(cwd, "pic.jpg", VALID_JPEG);
	const gif = write(cwd, "pic.gif", VALID_GIF);
	const webp = write(cwd, "pic.webp", VALID_WEBP);
	const inWorkspaceLink = path.join(cwd, "latest.png");
	const linked = linkFile(nested, inWorkspaceLink);

	const realShot = fs.realpathSync(shot);
	const expectedSha = new Bun.CryptoHasher("sha256").update(png40x20).digest("hex");

	for (const href of [
		"shot.png",
		"./shot.png",
		"sub/../shot.png",
		shot,
		realShot,
		Bun.pathToFileURL(shot).href,
		Bun.pathToFileURL(realShot).href,
		Bun.pathToFileURL(realShot).href.replace("file://", "file://localhost"),
		Bun.pathToFileURL(realShot).href.replace("file://", "file://LOCALHOST"),
		Bun.pathToFileURL(realShot).href.replace("file://", "FILE://"),
		`${Bun.pathToFileURL(realShot).href}#dark`,
		`${Bun.pathToFileURL(realShot).href}?v=1`,
	]) {
		const att = loadLocalImage(href, cwd);
		assert.ok(att, `expected ${href} to load`);
		assert.ok(attachmentValidator.check(att));
		assert.equal(att.kind, "image");
		assert.equal(att.mime, "image/png");
		assert.equal(att.name, "shot.png");
		assert.equal(att.path, realShot);
		assert.equal(att.bytes, png40x20.length);
		assert.equal(att.sha256, expectedSha);
		assert.equal(att.width, 40);
		assert.equal(att.height, 20);
	}

	// Symlinked cwd alias: cwd passed as symlink, href passed as real path (and vice versa).
	const cwdLink = path.join(root, "ws-link");
	linkDir(cwd, cwdLink);
	assert.equal(loadLocalImage(realShot, cwdLink)?.path, realShot);
	assert.equal(loadLocalImage(path.join(cwdLink, "shot.png"), fs.realpathSync(cwd))?.path, realShot);

	// Subdirectories, leading `..` filenames, spaces/percent-encoding, colons, symlinks within cwd.
	assert.equal(loadLocalImage("sub/dir/nested.png", cwd)?.path, fs.realpathSync(nested));
	const dotdotAtt = loadLocalImage("..notes.png", cwd);
	assert.equal(dotdotAtt?.name, "..notes.png");
	assert.equal(dotdotAtt?.path, fs.realpathSync(dotdotName));
	assert.equal(loadLocalImage("dir with space/my shot.png", cwd)?.path, fs.realpathSync(spaced));
	assert.equal(loadLocalImage("dir%20with%20space/my%20shot.png", cwd)?.path, fs.realpathSync(spaced));
	assert.equal(loadLocalImage(Bun.pathToFileURL(spaced).href, cwd)?.path, fs.realpathSync(spaced));
	assert.equal(loadLocalImage("100%20real.png", cwd)?.path, fs.realpathSync(literalPct));
	assert.equal(loadLocalImage(path.basename(colonName), cwd)?.path, fs.realpathSync(colonName));
	assert.equal(loadLocalImage(`sub/${path.basename(subColon)}`, cwd)?.path, fs.realpathSync(subColon));
	if (linked) assert.equal(loadLocalImage("latest.png", cwd)?.path, fs.realpathSync(nested));

	// Content sniffing regardless of filename extension; missing extension gets filled in.
	assert.equal(loadLocalImage("raw-image", cwd)?.name, "raw-image.png");
	assert.equal(loadLocalImage("raw-image", cwd)?.path, fs.realpathSync(noExt));
	assert.equal(loadLocalImage("disguised.data", cwd)?.mime, "image/png");
	assert.equal(loadLocalImage("disguised.data", cwd)?.path, fs.realpathSync(wrongExt));

	// JPEG, GIF and WebP decoding metadata.
	const jpgAtt = loadLocalImage("pic.jpg", cwd);
	assert.equal(jpgAtt?.mime, "image/jpeg");
	assert.equal(jpgAtt?.path, fs.realpathSync(jpg));
	assert.equal(jpgAtt?.width, 1);
	assert.equal(jpgAtt?.height, 1);

	const gifAtt = loadLocalImage("pic.gif", cwd);
	assert.equal(gifAtt?.mime, "image/gif");
	assert.equal(gifAtt?.path, fs.realpathSync(gif));

	const webpAtt = loadLocalImage("pic.webp", cwd);
	assert.equal(webpAtt?.mime, "image/webp");
	assert.equal(webpAtt?.path, fs.realpathSync(webp));

	// Display-unsafe bidi/control characters in filenames are sanitized in Attachment.name.
	const bidi = write(cwd, "a\u202eb.png", png40x20);
	const bidiAtt = loadLocalImage(bidi, cwd);
	assert.ok(bidiAtt);
	assert.equal(bidiAtt.name, "ab.png");
});

test("rejects remote URLs, non-file schemes, non-local file hosts, malformed URLs and invalid inputs", () => {
	const shot = write(cwd, "local.png", png40x20);
	const realShot = fs.realpathSync(shot);

	for (const href of [
		"",
		"   ",
		"local.png\0",
		"local.png\n",
		"https://example.com/local.png",
		"http://localhost:8080/local.png",
		"http://127.0.0.1/local.png",
		"ftp://example.com/local.png",
		"data:image/png;base64,iVBORw0KGgo=",
		"blob:https://example.com/1234",
		"javascript:alert(1)",
		"mailto:user@example.com",
		"//example.com/local.png",
		`file://example.com${realShot}`,
		`file://127.0.0.1${realShot}`,
		`file://user@localhost${realShot}`,
		`file://localhost:80${realShot}`,
		"file:local.png",
		"file://./local.png",
		`file://${realShot}%00.png`,
		`file://${path.dirname(realShot)}%2flocal.png`,
		"~/local.png",
	]) {
		assert.equal(loadLocalImage(href, cwd), undefined, `expected ${JSON.stringify(href)} to be rejected`);
	}

	assert.equal(loadLocalImage("local.png", ""), undefined);
	assert.equal(loadLocalImage("local.png", path.join(root, "does-not-exist")), undefined);
	assert.equal(loadLocalImage("local.png", shot), undefined, "cwd must be a directory");
});

test("rejects traversal outside cwd, sibling prefix collisions and symlink escapes", () => {
	const outsideImg = write(outside, "secret.png", png40x20);
	const siblingImg = write(sibling, "secret.png", png40x20);

	// File symlink escaping cwd, directory symlink escaping cwd, chained symlinks, broken link, loop.
	linkFile(outsideImg, path.join(cwd, "escape-file.png"));
	linkDir(outside, path.join(cwd, "escape-dir"));
	linkFile(path.join(cwd, "escape-file.png"), path.join(cwd, "escape-chain.png"));
	linkFile(path.join(cwd, "missing-target.png"), path.join(cwd, "dangling.png"));
	linkFile(path.join(cwd, "loop-b.png"), path.join(cwd, "loop-a.png"));
	linkFile(path.join(cwd, "loop-a.png"), path.join(cwd, "loop-b.png"));

	for (const href of [
		"../outside/secret.png",
		"sub/../../outside/secret.png",
		"..%2Foutside%2Fsecret.png",
		"../ws-evil/secret.png",
		outsideImg,
		siblingImg,
		Bun.pathToFileURL(outsideImg).href,
		Bun.pathToFileURL(siblingImg).href,
		`file://${fs.realpathSync(cwd)}/../outside/secret.png`,
		"\\\\server\\share\\secret.png",
		"escape-file.png",
		"escape-dir/secret.png",
		"escape-chain.png",
		"dangling.png",
		"loop-a.png",
	]) {
		assert.equal(loadLocalImage(href, cwd), undefined, `expected ${href} to be rejected`);
	}
});

test("rejects private .pirex run data directly, by case variation, nested or via symlinks", () => {
	const privateImg = write(cwd, ".pirex/runs/r1/attachments/secret.png", png40x20);
	const nestedPrivate = write(cwd, "sub/.pirex/runs/r1/attachments/secret.png", png40x20);
	const normalImg = write(cwd, "public.png", png40x20);
	const dotPirexFile = write(cwd, ".pirex.png", png40x20);
	const dotPirexSiblingDir = write(cwd, ".pirex-assets/ok.png", png40x20);

	linkFile(privateImg, path.join(cwd, "leak-file.png"));
	linkDir(path.join(cwd, ".pirex"), path.join(cwd, "leak-dir"));
	linkFile(normalImg, path.join(cwd, ".pirex/out-link.png"));

	for (const href of [
		".pirex/runs/r1/attachments/secret.png",
		"./.pirex/runs/r1/attachments/secret.png",
		".PIREX/runs/r1/attachments/secret.png",
		".pirex%2Fruns%2Fr1%2Fattachments%2Fsecret.png",
		privateImg,
		Bun.pathToFileURL(privateImg).href,
		"sub/.pirex/runs/r1/attachments/secret.png",
		nestedPrivate,
		"leak-file.png",
		"leak-dir/runs/r1/attachments/secret.png",
		".pirex/out-link.png",
	]) {
		assert.equal(loadLocalImage(href, cwd), undefined, `expected ${href} to be rejected`);
	}

	// Names that merely share the `.pirex` prefix are not private `.pirex` run directories.
	assert.equal(loadLocalImage(".pirex.png", cwd)?.path, fs.realpathSync(dotPirexFile));
	assert.equal(loadLocalImage(".pirex-assets/ok.png", cwd)?.path, fs.realpathSync(dotPirexSiblingDir));
});

test("rejects non-regular files (directories, FIFOs) without blocking", () => {
	fs.mkdirSync(path.join(cwd, "folder.png"), { recursive: true });
	const fifo = path.join(cwd, "pipe.png");
	makeFifo(fifo);

	assert.equal(loadLocalImage(".", cwd), undefined);
	assert.equal(loadLocalImage(cwd, cwd), undefined);
	assert.equal(loadLocalImage("folder.png", cwd), undefined);
	assert.equal(loadLocalImage("pipe.png", cwd), undefined, "FIFO must be refused without blocking");
	assert.equal(loadLocalImage("does-not-exist.png", cwd), undefined);
});

test("enforces size bounds, content/format checks, malformed image rejection and pixel limits", () => {
	write(cwd, "empty.png", "");

	const oversized = path.join(cwd, "oversized.png");
	fs.writeFileSync(oversized, png40x20);
	fs.truncateSync(oversized, LIMITS.maxBytes + 1);

	write(cwd, "fake-text.png", "not actually a png");
	write(cwd, "vector.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
	write(cwd, "fake-svg.png", '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
	write(cwd, "fake-pdf.png", "%PDF-1.7\n...");
	write(cwd, "fake-bmp.png", Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00]));
	write(cwd, "truncated.png", png40x20.subarray(0, 30));

	// Header claims 8000x8000 = 64,000,000 pixels (> LIMITS.maxImagePixels = 50,000,000).
	const pixelBomb = Buffer.from(png40x20);
	pixelBomb.writeUInt32BE(8000, 16);
	pixelBomb.writeUInt32BE(8000, 20);
	write(cwd, "pixel-bomb.png", pixelBomb);

	const hugeBomb = Buffer.from(png40x20);
	hugeBomb.writeUInt32BE(100_000, 16);
	hugeBomb.writeUInt32BE(100_000, 20);
	write(cwd, "huge-bomb.png", hugeBomb);

	for (const href of [
		"empty.png",
		"oversized.png",
		"fake-text.png",
		"vector.svg",
		"fake-svg.png",
		"fake-pdf.png",
		"fake-bmp.png",
		"truncated.png",
		"pixel-bomb.png",
		"huge-bomb.png",
	]) {
		assert.equal(loadLocalImage(href, cwd), undefined, `expected ${href} to be rejected`);
	}
});

test("performs no disk writes (works on read-only workspace) and decodes safely via Thumbnails.get without re-reading disk", () => {
	// Read-only workspace proves loadLocalImage performs zero writes (no .pirex or temp files).
	const roDir = path.join(root, "readonly-ws");
	fs.mkdirSync(roDir, { recursive: true });
	const roFile = write(roDir, "ro.png", png40x20);
	fs.chmodSync(roDir, 0o555);
	try {
		const att = loadLocalImage("ro.png", roDir);
		assert.ok(att);
		assert.equal(att.path, fs.realpathSync(roFile));
		assert.deepEqual(fs.readdirSync(roDir), ["ro.png"]);
	} finally {
		fs.chmodSync(roDir, 0o755);
	}

	// Thumbnails.get decodes PNG, JPEG, GIF and WebP returned by loadLocalImage.
	const thumbs = new Thumbnails();
	try {
		for (const [file, data, expectedW, expectedH] of [
			["decode.png", png40x20, 40, 20],
			["decode.jpg", VALID_JPEG, 1, 1],
			["decode.gif", VALID_GIF, 1, 1],
			["decode.webp", VALID_WEBP, 1, 1],
		] as const) {
			write(cwd, file, data);
			const att = loadLocalImage(file, cwd);
			assert.ok(att, `expected ${file} to load`);
			const img = thumbs.get(att);
			assert.ok(img instanceof NativeImage, `expected ${file} to decode, got ${String(img)}`);
			assert.equal(img.width, expectedW);
			assert.equal(img.height, expectedH);
			assert.equal(thumbs.get(att), img, "subsequent Thumbnails.get reuses cached thumbnail");
		}
	} finally {
		thumbs.dispose();
	}

	// Post-load file deletion or symlink swap does NOT affect Thumbnails.get (decodes from verified in-memory bytes).
	const raceFile = write(
		cwd,
		"race.png",
		encodePng(12, 8, () => [0, 255, 0, 255]),
	);
	const raceAtt = loadLocalImage("race.png", cwd);
	assert.ok(raceAtt);
	fs.rmSync(raceFile);
	linkFile(write(outside, "poison.png", redOverBlue(99, 77)), raceFile);

	const raceThumbs = new Thumbnails();
	try {
		const decoded = raceThumbs.get(raceAtt);
		assert.ok(decoded instanceof NativeImage, `expected in-memory decode, got ${String(decoded)}`);
		assert.equal(decoded.width, 12);
		assert.equal(decoded.height, 8);
	} finally {
		raceThumbs.dispose();
	}

	// Bounded ephemeral buffer eviction: once evicted, an ephemeral attachment never falls back to reading disk.
	const held = [];
	for (let i = 0; i <= CACHE_MAX; i++) {
		const buf = encodePng(4, 4, () => [i & 255, 0, 0, 255]);
		write(cwd, `evict-${i}.png`, buf);
		const att = loadLocalImage(`evict-${i}.png`, cwd);
		assert.ok(att);
		held.push(att);
	}
	const evictedThumbs = new Thumbnails();
	try {
		const oldest = evictedThumbs.get(held[0]!);
		assert.ok(oldest instanceof Error, "evicted ephemeral attachment must not re-read disk");
		const newest = evictedThumbs.get(held.at(-1)!);
		assert.ok(newest instanceof NativeImage, "most recent ephemeral attachment still decodes");
	} finally {
		evictedThumbs.dispose();
	}
});
